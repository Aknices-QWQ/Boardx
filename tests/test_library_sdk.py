# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only

from dataclasses import replace
from hashlib import sha256
from io import BytesIO
from itertools import combinations
import json
from pathlib import Path
from random import Random
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree
from zipfile import ZipFile

from boardx.library import Bundle, Catalog, CatalogConflict, Hole, mil, mm, pcb_view, rotate, row, validate
from boardx.library.easyeda import compile_bundle, documents, embed_on_sheet, inspect, patch_document
from boardx.library.preview import footprint_svg, symbol_svg
from boardx.library.validation import _gap, _near_pairs, _overlaps


EXAMPLE = Path(__file__).resolve().parents[1] / "docs/examples/library/sn74lvc1g04dbvr.py"
build = run_path(str(EXAMPLE))["build"]


def npth_layers(round_rect):
    header = "%FSLAX45Y45*%\n%MOMM*%\n"
    centres = [(-130000, 95000), (-130000, 0), (-130000, -95000), (130000, -95000), (130000, 95000)]

    def top_layer(aperture):
        flashes = "".join(f"G01X{x}Y{y}D03*\n" for x, y in centres)
        return f"{header}{round_rect}\n%ADD10RoundRect,{aperture}*%\nG54D10*\n{flashes}M02*\n"

    return {
        "Gerber_TopLayer.GTL": top_layer("0.1X-0.5X0.25X0.5X0.25"),
        "Gerber_TopSolderMaskLayer.GTS": top_layer("0.2X-0.5X0.25X0.5X0.25"),
        "Gerber_BottomLayer.GBL": header + "M02*\n",
        "Gerber_BottomSolderMaskLayer.GBS": header + "M02*\n",
        "Gerber_TopPasteMaskLayer.GTP": top_layer("0.1X-0.5X0.25X0.5X0.25"),
        "Drill_NPTH_Through.DRL": ";TYPE=NON_PLATED\nM48\nMETRIC,LZ,0000.00000\nT01C0.50000\n%\nG05\nG90\nT01\nX0.0Y-6.5G85X0.0Y-5.5\nM30\n",
    }


class ManufacturingAuditTests(unittest.TestCase):
    def test_npth_drill_rejects_ambiguous_or_unaccounted_commands(self):
        audit = run_path(str(Path(__file__).with_name("library_dbv_gerber.py")))
        drill = (
            ";TYPE=NON_PLATED\nM48\nMETRIC,LZ,0000.00000\nT01C0.50000\n%\n"
            "G05\nG90\nT01\nX0.0Y-6.5G85X0.0Y-5.5\nM30\n"
        )

        def measure(source):
            with ZipFile(BytesIO(), "w") as archive:
                archive.writestr("Drill_NPTH_Through.DRL", source)
                return audit["verify_npth_slot"](archive, (0, 0), 20)

        self.assertEqual(measure(drill)["lengthNm"], 1_500_000)
        self.assertEqual(measure(drill.replace("Y-5.5", "Y-5.50001"))["lengthNm"], 1_499_990)
        cases = {
            "incremental coordinates": ("G90", "G91", "absolute"),
            "extra mode change": ("M30", "G91\nM30", "absolute"),
            "extra routed cut": ("M30", "G00X1.0Y-6.5\nM15\nG01X1.0Y-5.5\nM16\nM30", "no other program commands"),
            "conflicting plating": (";TYPE=NON_PLATED", ";TYPE=NON_PLATED\n;TYPE=PLATED", "non-plated"),
            "conflicting coordinate format": ("M48", ";FILE_FORMAT=2:4\nM48", "declarations"),
            "tool redefinition": ("T01C0.50000", "T01C0.60000\nT01C0.50000", "duplicate"),
            "undefined selected tool": ("T01\nX", "T02\nX", "defined tool"),
            "implicit coordinate scale": ("X0.0Y-6.5", "X0Y-650000", "decimal coordinates"),
        }
        for title, (old, new, message) in cases.items():
            with self.subTest(title=title), self.assertRaisesRegex(ValueError, message):
                measure(drill.replace(old, new))

    def test_npth_clean_and_each_single_copper_or_mask_flash(self):
        audit = run_path(str(Path(__file__).with_name("library_dbv_gerber.py")))
        layers = npth_layers(audit["ROUND_RECT"])
        with TemporaryDirectory() as directory:
            root = Path(directory)

            def verify(suffix, members):
                archive = root / f"{suffix}.zip"
                receipt = root / f"{suffix}.json"
                with ZipFile(archive, "x") as output:
                    for name, data in members.items():
                        output.writestr(name, data)
                receipt.write_text(json.dumps({
                    "nativeGerber": {"sha256": sha256(archive.read_bytes()).hexdigest()},
                    "steps": [{"name": "readback:footprint-netlist", "ok": True, "value": {"rotation": 0, "anchor": [0, 0]}}],
                }), encoding="utf-8")
                return audit["verify"](archive, receipt, npth_fixture=True)

            clean = verify("control", layers)
            self.assertTrue(clean["passed"])
            self.assertEqual(clean["npthSlot"]["lengthNm"], 1_500_000)
            self.assertFalse(clean["nonZeroExtraCopperFlashesFullyInsideDrill"])
            for layer in ("Gerber_TopLayer.GTL", "Gerber_BottomLayer.GBL", "Gerber_TopSolderMaskLayer.GTS", "Gerber_BottomSolderMaskLayer.GBS"):
                with self.subTest(layer=layer):
                    copper = layer.endswith((".GTL", ".GBL"))
                    size = "0.4" if copper else "0.5016"
                    artwork = f"%ADD12C,{size}*%\nG54D12*\nG01X0Y-600000D03*\n"
                    source = layers[layer].replace("M02*\n", artwork + "M02*\n")
                    blocked = verify(layer, {**layers, layer: source})
                    self.assertFalse(blocked["passed"])
                    self.assertEqual([m["layer"] for m in blocked["mismatches"]], [layer])
                    self.assertEqual(blocked["nonZeroExtraCopperFlashesFullyInsideDrill"], copper)
            for layer in ("Gerber_BottomLayer.GBL", "Gerber_BottomSolderMaskLayer.GBS"):
                with self.subTest(missing=layer), self.assertRaisesRegex(ValueError, "missing, repeated or oversized layer"):
                    verify(f"missing-{layer}", {name: data for name, data in layers.items() if name != layer})

    def test_managed_export_binds_identity_and_bytes_before_manufacturing(self):
        test_dir = Path(__file__).parent
        audit = run_path(str(test_dir / "library_dbv_gerber.py"))
        verify = run_path(str(test_dir / "library_managed_export.py"))["verify_managed_export"]
        target = {"project_uuid": "1" * 64, "pcb_uuid": "2" * 16,
                  "capture_id": "3" * 32, "session_id": "ses_fixture", "designator": "U77"}
        pcb_uuid = target["pcb_uuid"]
        manifest_bytes = json.dumps({"format": "folder", "profile": {"pcbs": {pcb_uuid: {"uuid": pcb_uuid, "title": "PCB1"}}}}).encode()
        pcb_bytes = (f'{{"type":"DOCHEAD"}}||{{"docType":"PCB","uuid":"{pcb_uuid}"}}|\n'
                     '{"type":"COMPONENT","id":"u77"}||{"x":0,"y":0,"angle":0}|\n'
                     '{"type":"ATTR","id":"ref"}||{"parentId":"u77","key":"Designator","value":"U77"}|\n').encode()
        snapshot = {"projectUuid": target["project_uuid"], "pcbUuid": pcb_uuid, "manifestSha256": sha256(manifest_bytes).hexdigest(),
                    "pcbSha256": sha256(pcb_bytes).hexdigest()}
        common = {"sessionId": target["session_id"], "captureId": target["capture_id"]}
        saved = {**common, "kind": "boardx-managed-pcb-save-v1", "saved": True, "snapshot": snapshot}
        exported = {**common, "kind": "boardx-managed-gerber-v1", "method": "pcb_ManufactureData.getGerberFile/default",
                    "before": snapshot, "after": snapshot, "placement": {"instanceId": "u77", "designator": "U77", "rotation": 0}}
        layers = npth_layers(audit["ROUND_RECT"])
        with TemporaryDirectory() as directory:
            root = Path(directory)
            archive, manifest, pcb = root / "gerber.zip", root / "Trial.eprj3", root / "pcb" / "PCB1.epcb2"
            pcb.parent.mkdir()
            manifest.write_bytes(manifest_bytes)
            pcb.write_bytes(pcb_bytes)
            save_path, export_path = root / "save.json", root / "export.json"

            def write_capture(members, *, save=None, export=None):
                with ZipFile(archive, "w") as zip_file:
                    for name, data in members.items():
                        zip_file.writestr(name, data)
                save_path.write_bytes(json.dumps(saved if save is None else save).encode())
                raw = archive.read_bytes()
                receipt = {**exported, "saveReceiptSha256": sha256(save_path.read_bytes()).hexdigest(),
                           "archive": {"sha256": sha256(raw).hexdigest(), "bytes": len(raw)}, **(export or {})}
                export_path.write_bytes(json.dumps(receipt).encode())

            def check(**override):
                return verify(archive, manifest, save_path, export_path, **{**target, **override})

            write_capture(layers)
            matched = check()
            self.assertTrue(matched["captureVerified"])
            self.assertTrue(matched["passed"])
            self.assertEqual(matched["manufacturing"]["npthSlot"]["lengthNm"], 1_500_000)

            for change, error in [({"project_uuid": "4" * 64}, "project and persisted PCB"),
                                  ({"pcb_uuid": "5" * 16}, "PCB identity"),
                                  ({"session_id": "ses_other"}, "session identity"),
                                  ({"capture_id": "6" * 32}, "capture or session identity")]:
                with self.subTest(change=change), self.assertRaisesRegex(ValueError, error):
                    check(**change)

            for file, data, error in [(manifest, manifest_bytes, "persisted PCB"), (pcb, pcb_bytes, "persisted PCB"),
                                      (save_path, save_path.read_bytes(), "save receipt SHA-256"),
                                      (archive, archive.read_bytes(), "manufacturing archive SHA-256")]:
                with self.subTest(stale=file.name):
                    file.write_bytes(data + b"\n")
                    with self.assertRaisesRegex(ValueError, error):
                        check()
                    file.write_bytes(data)

            raw = archive.read_bytes()
            archive.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
            with self.assertRaisesRegex(ValueError, "manufacturing archive SHA-256"):
                check()
            write_capture(layers)
            pcb.write_bytes(pcb_bytes.replace(pcb_uuid.encode(), b"7" * 16))
            with self.assertRaisesRegex(ValueError, "saved PCB document identity"):
                check()
            pcb.write_bytes(pcb_bytes)

            write_capture(layers, save={**saved, "saved": False})
            with self.assertRaisesRegex(ValueError, "successful save"):
                check()
            write_capture(layers, export={"after": {**snapshot, "pcbUuid": "5" * 16}})
            with self.assertRaisesRegex(ValueError, "export target"):
                check()

            bottom = "Gerber_BottomSolderMaskLayer.GBS"
            extra = "%ADD12C,0.5016*%\nG54D12*\nG01X0Y-600000D03*\n"
            write_capture({**layers, bottom: layers[bottom].replace("M02*", extra + "M02*")})
            blocked = check()
            self.assertTrue(blocked["captureVerified"])
            self.assertFalse(blocked["passed"])
            self.assertEqual([mismatch["layer"] for mismatch in blocked["manufacturing"]["mismatches"]], [bottom])


class LibraryDraftTests(unittest.TestCase):
    def setUp(self):
        self.bundle = build()

    def issues(self):
        return {i.code: i.severity for i in validate(self.bundle).issues}

    def test_bare_native_pcb_tombstones_remove_active_records(self):
        source = (
            '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"board"}|\n'
            '{"type":"COMPONENT","id":"x","ticket":1}||{"x":10}|\n'
            '{"type":"COMPONENT","id":"x","ticket":2}|||\n'
            '{"type":"NET","id":"unused","ticket":3}||'
        )
        result = inspect(source, uuid="board")
        self.assertEqual(result["documents"][0]["counts"], {})
        self.assertEqual(result["records"], [])
        self.assertEqual(documents(source)[0][-2].data, "")

    def test_units_math_and_view(self):
        self.assertEqual(mm("0.0254"), mil(1))
        self.assertEqual(row(3, 3, center=(1, 4)), [(-2, 4), (1, 4), (4, 4)])
        self.assertEqual(rotate((2, 1), 90, (1, 1)), (1, 2))
        self.assertEqual(pcb_view(9, 7, from_view="bottom"), (-9, 7))
        with self.assertRaises(ValueError):
            pcb_view(9, 7, from_view="unknown")

    def test_json_round_trip_keeps_native_identity_and_svg(self):
        decoded = Bundle.from_dict(json.loads(json.dumps(self.bundle.to_dict())))
        self.assertEqual(validate(decoded).to_dict(), {"passed": True, "issues": []})
        self.assertEqual(compile_bundle(decoded), compile_bundle(self.bundle))
        for svg in (symbol_svg(decoded.symbol), footprint_svg(decoded.footprint)):
            parsed = ElementTree.fromstring(svg)
            self.assertTrue(parsed.tag.endswith("svg"))
            self.assertGreater(len(parsed), 8)

    def test_land_and_pin_number_reference_reject_mirrors_and_swaps(self):
        p1, p2, *_ = self.bundle.footprint.pads
        self.bundle.footprint.edit_pad(p1.id, at=(-p1.at[0], p1.at[1]))
        self.bundle.footprint.pin_one = p2.id
        self.bundle.device.pin_map[self.bundle.symbol.pins[0].id] = (p2.id,)
        for name in ("land_dimensions", "first_terminal_reference", "native_mapping", "map_pad"):
            self.assertEqual(self.issues()[name], "error")
        with self.assertRaisesRegex(ValueError, "hard gate"):
            compile_bundle(self.bundle)

    def test_mechanical_dimensions_are_not_a_land_pattern(self):
        p = self.bundle.footprint.pads[0]
        self.bundle.footprint.edit_pad(p.id, source="body")
        self.assertEqual(self.issues()["wrong_source_kind"], "error")
        self.bundle.footprint.edit_pad(p.id, source="does-not-exist")
        self.assertEqual(self.issues()["missing_source"], "missing")

    def test_cycle_and_unknown_manufacturing_inputs_block(self):
        self.bundle.sources["center"] = replace(self.bundle.sources["center"], basis=("center",))
        self.bundle.copper_gap_source = None
        self.bundle.expected_lands = {}
        self.assertEqual(self.issues()["source_cycle"], "error")
        self.assertEqual(self.issues()["missing_source"], "missing")
        self.assertEqual(self.issues()["land_reference_missing"], "review")

    def test_multiple_and_repeated_pad_numbers_use_physical_ids(self):
        p1, p2, *_ = self.bundle.footprint.pads
        self.bundle.footprint.edit_pad(p2.id, number="1")
        self.bundle.expected_lands[p1.id] = self.bundle.expected_lands.pop("1")
        self.bundle.expected_lands[p2.id] = self.bundle.expected_lands.pop("2")
        a, b, *_ = self.bundle.symbol.pins
        self.bundle.device.pin_map[a.id] = (p1.id, p2.id)
        self.bundle.device.pin_map[b.id] = ()
        self.bundle.symbol.edit_pin(b.id, role="schematic_only")
        self.assertTrue(validate(self.bundle).passed)
        self.bundle.device.pin_map[a.id] = (p1.id,)
        self.assertEqual(self.issues()["native_mapping"], "error")

    def test_bad_hole_and_untraceable_expansion(self):
        pad = self.bundle.footprint.pads[0]
        self.bundle.footprint.edit_pad(pad.id, copper="multi", expansion_source=None,
                                       hole=Hole("round", mm(0.8), mm(1.4), True, "land"))
        self.assertEqual(self.issues()["hole"], "error")
        self.assertEqual(self.issues()["missing_source"], "missing")

    def test_npth_slot_keeps_long_short_axes_and_is_not_electrical(self):
        hole = Hole("slot", mm(0.5), mm(1.5), False, "land", rotation=90)
        pad = self.bundle.footprint.pad("", (0, mm(3)), (mm(0.4), mm(0.4)), shape="circle", source="land",
                                         role="mechanical", copper="multi", hole=hole)
        fp = documents(compile_bundle(self.bundle)["footprint"])[0]
        native = next(a.data for a in fp if a.header.get("id") == pad.id)
        self.assertEqual(native["hole"], {"holeType": "SLOT", "width": round(mm(1.5) / 25400, 4), "height": round(mm(0.5) / 25400, 4)})
        self.assertFalse(native["plated"])
        self.assertEqual(native["layerId"], 12)
        self.assertEqual(native["relativeAngle"], 90)

    def test_validation_detects_different_pin_types_and_grid(self):
        pin = self.bundle.symbol.pins[1]
        self.bundle.symbol.edit_pin(pin.id, electrical="output", at=(-10.4, 0))
        self.assertEqual(self.issues()["pin_reference"], "error")
        self.assertEqual(self.issues()["pin_grid"], "warning")

    def test_source_siblings_preserved_and_stale_hash_rejected(self):
        compiled = compile_bundle(self.bundle)
        original = compiled["symbol"] + compiled["footprint"] + compiled["device"]
        revision = inspect(original)["revision"]
        key = self.bundle.footprint.pads[0].id
        page = inspect(original, uuid=self.bundle.footprint.id, record_type="PAD", limit=1)
        self.assertEqual(page["totalRecords"], 5)
        self.assertEqual(page["records"][0]["id"], key)
        edit = ("PAD", key, {"centerX": 10.75})
        new = patch_document(original, revision, self.bundle.footprint.id, [edit])
        self.assertTrue(new.startswith(compiled["symbol"] + compiled["footprint"]))
        self.assertTrue(new.endswith(compiled["device"]))
        self.assertEqual(inspect(new)["documents"][1]["counts"]["PAD"], 5)
        self.assertIn('"centerX":10.75', new)
        with self.assertRaisesRegex(ValueError, "source changed"):
            patch_document(new, revision, self.bundle.footprint.id, [edit])

    def test_embedding_preserves_original_revision_and_places_distinct_identity(self):
        # A native stream can end in a bare JSON atom, without its final pipe or LF.
        sheet = '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"0123456789abcdef"}|\n'
        sheet += '{"type":"META","id":"META","ticket":2}||{"title":"P1"}'
        result = embed_on_sheet(sheet, self.bundle, at=(300, -250), designator="U77")
        docs = documents(result)
        self.assertEqual([doc[0].data['docType'] for doc in docs], ["SYMBOL", "FOOTPRINT", "DEVICE", "SCH_PAGE"])
        triangle = next(a.data for a in docs[0] if a.header["type"] == "POLY" and a.data["closed"])
        self.assertEqual(len(triangle["points"]), 4)
        self.assertEqual(triangle["points"][0], triangle["points"][-1])
        page = docs[-1]
        part = next(a for a in page if a.header["type"] == "COMPONENT")
        self.assertEqual((part.data["x"], part.data["y"]), (300, -250))
        attrs = {a.data["key"]: a.data for a in page if a.header["type"] == "ATTR"}
        self.assertEqual(attrs["Device"]["value"], self.bundle.device.id)
        self.assertEqual(attrs["Designator"]["value"], "U77")
        self.assertEqual((attrs["Designator"]["x"], attrs["Designator"]["y"]), (316, -232))
        self.assertTrue(attrs["Designator"]["valueVisible"])
        self.assertFalse(attrs["Name"]["valueVisible"])
        with self.assertRaises(ValueError):
            embed_on_sheet(result, self.bundle, at=(300, -250), designator="U77")

    def test_multi_unit_placement_uses_one_package_identity(self):
        lm358 = run_path(str(EXAMPLE.with_name("lm358bdr.py")))["build"]()
        sheet = '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"0123456789abcdef"}|\n'
        placements = {"A": (100, 0), "B": (300, 0), "PWR": (200, 100)}
        result = embed_on_sheet(sheet, lm358, units_at=placements, designator="U77")
        sym, _, _, page = documents(result)
        ids = {a.header["id"] for a in sym if a.header["type"] == "PART"}
        parts = [a.data for a in page if a.header["type"] == "COMPONENT"]
        self.assertEqual(len(parts), 3)
        self.assertEqual({a["partId"] for a in parts}, ids)
        unique = [a.data["value"] for a in page if a.data.get("key") == "Unique ID"]
        self.assertEqual(len(unique), 3)
        self.assertEqual(len(set(unique)), 1)

    def test_native_radius_and_arc(self):
        self.bundle.footprint.graphic("arc", [(0, 0), (mm(0.5), mm(0.5)), (mm(1), 0)],
                                     layer="document", width=mm(0.15))
        self.bundle.footprint.graphic("text", [(0, mm(3))], text="mark", size=mm(0.8), layer="top_silk", width=mm(0.1))
        self.bundle.footprint.graphic("circle", [(0, mm(-3)), (mm(0.1), mm(-3))], solid=True, layer="top_silk", width=mm(0.1))
        self.bundle.symbol.graphic("text", [(1, 1)], text="part", size=1.2)
        fp = documents(compile_bundle(self.bundle)["footprint"])[0]
        pad = next(a.data for a in fp if a.header["type"] == "PAD")
        self.assertEqual(pad["defaultPad"]["radius"], 16.6667)
        self.assertTrue(any("ARC" in a.data.get("path", ()) for a in fp))
        self.assertTrue(any(a.header["type"] == "STRING" and a.data["text"] == "mark" for a in fp))
        self.assertTrue(any(a.header["type"] == "FILL" and a.data["fillStyle"] == "SOLID" for a in fp))

    def test_explicit_stencil_uses_closed_rounded_paste_regions(self):
        stencil = run_path(str(EXAMPLE))["build"](explicit_stencil=True)
        draft = type(stencil).from_dict(stencil.to_dict())
        source = compile_bundle(draft)["footprint"]
        regions = [a.data for a in documents(source)[0] if a.header["type"] == "FILL"]
        self.assertEqual(len(regions), 5)
        for region in regions:
            self.assertEqual((region["layerId"], region["fillStyle"], region["width"]), (7, "SOLID", 0))
            path, = region["path"]
            self.assertEqual(path[:2], path[-2:])
            self.assertEqual(path.count("ARC"), 4)
            self.assertTrue(all(path[i + 1] == 90 for i, token in enumerate(path) if token == "ARC"))
        self.assertIn('rx="50000"', footprint_svg(draft.footprint))

    def test_local_catalog_has_cas_revisions_and_reopen(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "catalog.sqlite"
            catalog = Catalog(path)
            one = catalog.put(self.bundle)
            self.assertEqual(one["revision"], 1)
            self.assertTrue(catalog.put(self.bundle)["alreadyStored"])
            self.bundle.device.description = "revision 2"
            with self.assertRaises(CatalogConflict):
                catalog.put(self.bundle)
            two = catalog.put(self.bundle, expected_revision=1)
            self.assertEqual(two["revision"], 2)
            independent = Catalog(path)
            self.assertEqual(independent.get(one["id"], 1)[0]["digest"], one["digest"])
            self.assertEqual(independent.get(one["id"])[1].device.description, "revision 2")
            self.assertEqual(len(independent.find("SN74LVC1G04dbvr")), 1)
            self.assertEqual(independent.find("%"), [])
            with self.assertRaises(CatalogConflict):
                independent.archive(one["id"], 1)
            independent.archive(one["id"], 2)
            self.assertEqual(independent.find(), [])
            self.assertEqual(len(independent.find(archived=True)), 1)
            independent.archive(one["id"], 2, archived=False)
            self.assertEqual(len(independent.find()), 1)

    def test_catalog_clone_copies_graph_not_first_claim_of_new_mpn(self):
        with TemporaryDirectory() as folder:
            catalog = Catalog(Path(folder) / "catalog.sqlite")
            info = catalog.put(self.bundle)
            with self.assertRaises(CatalogConflict):
                catalog.put(build())  # duplicate manufacturer/part/package, different object IDs
            cloned = catalog.clone(info["id"], info["revision"], name="Prototype", part_number="Other")
            self.assertEqual(cloned.device.symbol, cloned.symbol.id)
            self.assertEqual(cloned.device.footprint, cloned.footprint.id)
            self.assertNotEqual(cloned.device.id, self.bundle.device.id)
            self.assertEqual(set(cloned.device.pin_map), {p.id for p in cloned.symbol.pins})
            self.assertIn("new_part_identity", cloned.unresolved)
            with self.assertRaisesRegex(ValueError, "unresolved_evidence"):
                catalog.put(cloned)

    def test_spacing_sweep_matches_exhaustive_pairs(self):
        random = Random(27)
        boxes = {}
        for index in range(256):
            x, y = random.randrange(-150, 150), random.randrange(-150, 150)
            boxes[str(index)] = (x, y, x + random.randrange(1, 25), y + random.randrange(1, 25))
        for gap in (0, 1, 10, 100):
            exact = {frozenset((a, b)) for a, b in combinations(boxes, 2) if _overlaps(boxes[a], boxes[b]) or _gap(boxes[a], boxes[b]) < gap}
            self.assertEqual({frozenset(pair) for pair in _near_pairs(boxes, gap)}, exact)

    def test_diagonal_circle_clearance_can_pass_overlapping_boxes(self):
        p1, p2 = self.bundle.footprint.pads[:2]
        for p, where in ((p1, (-mm(3), -mm(3))), (p2, (-mm(2.2), -mm(2.2)))):
            size = (mm(1), mm(1))
            self.bundle.footprint.edit_pad(p.id, at=where, size=size, shape="circle", corner_radius=0)
            self.bundle.expected_lands[p.number] = (*where, *size)
        self.bundle.minimum_copper_gap_nm = mm(0.1)
        self.assertNotIn("copper_clearance", self.issues())
        self.bundle.minimum_copper_gap_nm = mm(0.2)
        self.assertEqual(self.issues()["copper_clearance"], "error")


if __name__ == "__main__":
    unittest.main()
