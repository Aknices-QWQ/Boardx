# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import hashlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src-tauri/resources/python/Lib/site-packages"))

from schematic import Component, Entity, Layout, Project, State  # noqa: E402
from schematic_sdk_refresh_bench import FixtureSource, record  # noqa: E402
from boardx.schematic_sdk_runner import SheetAdapter, native  # noqa: E402


class PinSelectionTests(unittest.TestCase):
    def setUp(self):
        self.pins = [("1", "IN"), ("2", "1"), ("3", "GND"), ("4", "GND")]
        state = State()
        identities = [f"pin-{number}" for number, _ in self.pins]
        state.objects["part"] = Entity("component", {"ref": "U1"}, links={"pins": identities})
        for identity, (number, name) in zip(identities, self.pins):
            state.objects[identity] = Entity("pin", {"number": number, "name": name},
                                            {"x": int(number) * 10, "y": -15})
        library_pins = [{"pinNumber": number, "pinName": name, "x": int(number) * 10, "y": -15}
                        for number, name in self.pins]
        geometry = {"pins": library_pins, "bodyBBox": {"minX": 0, "minY": 0, "maxX": 40, "maxY": 20}}
        project = SimpleNamespace(current=state, resolve_device=lambda _: {"geometry": geometry})
        self.placed = Component(project, "part")
        self.layout = Layout(project)
        self.planned = self.layout.component("U1", "C123")

    def test_plan_and_placement_use_the_same_explicit_selection(self):
        for select in (self.placed.pin, self.planned.pin):
            self.assertEqual(select(1, by="number").position, (10, -15))
            self.assertEqual(select("1", by="name").position, (20, -15))
            self.assertEqual(select("in").position, (10, -15))
        self.assertEqual(self.layout.pin("U1", "1", by="name").position, (20, -15))

    def test_ambiguous_names_require_identification_and_never_pick_first(self):
        for select in (self.placed.pin, self.planned.pin):
            with self.assertRaisesRegex(KeyError, "by='number'"):
                select(1)
            with self.assertRaisesRegex(KeyError, "不唯一"):
                select("GND", by="name")
            with self.assertRaisesRegex(KeyError, "找不到引脚"):
                select("IN", by="number")
            with self.assertRaises(ValueError):
                select(1, by="invalid")

    def test_placed_pins_can_be_enumerated_and_passed_along(self):
        self.assertEqual([(pin.number, pin.name) for pin in self.placed.pins], self.pins)
        self.assertEqual([pin.position for pin in self.placed.pins if pin.name == "GND"], [(30, -15), (40, -15)])


class RefreshTests(unittest.TestCase):
    def test_identity_evidence_keeps_same_coordinates_on_separate_pages_distinct(self):
        with TemporaryDirectory() as path:
            root = Path(path)
            manifest = root / f"{root.name}.eprj3"
            manifest.write_text("{}", encoding="utf-8")
            adapter = FixtureSource(root, (2, 1, 2, 1))
            with Project(manifest, _adapter=SimpleNamespace(invoke=adapter.invoke, close=lambda: None),
                         _project_id="synthetic") as project:
                for index, ref in enumerate(("U1", "U2")):
                    part = project.component(ref)
                    evidence = project.identity.records[part.id]["seen"]["topology"]
                    self.assertEqual(evidence, (("1", "IO0", (f"NET{index}_0",)), ("2", "IO1", ())))
                before = project.revision
                project.refresh()
                self.assertEqual(project.revision, before)

    def test_guarded_writes_reuse_only_current_observations_and_prefetch_placed_pins(self):
        with TemporaryDirectory() as path:
            root = Path(path)
            manifest = root / f"{root.name}.eprj3"
            manifest.write_text("{}", encoding="utf-8")
            source = FixtureSource(root, (2, 0, 2, 0))
            page = root / "sch" / "Schematic" / "P1.esch2"
            sibling = page.with_name("P2.esch2")
            requests = []

            def invoke(request):
                requests.append(request)
                action = request["action"]
                if action == "project":
                    response = source.invoke(request)
                    response["canvasBaseline"] = "fixture-canvas"
                    if (hints := request.get("componentPages")) is not None:
                        response["components"] = [{"scope": hint["scope"], "value": source.parts[hint["scope"], identity]}
                                                  for hint in hints for identity in hint["ids"]
                                                  if (hint["scope"], identity) in source.parts]
                    return response
                if action == "wire":
                    wire = "w-test"
                    x1, y1, x2, y2 = request["line"]
                    with page.open("a", encoding="utf-8") as output:
                        output.write(record("WIRE", {}, wire))
                        output.write(record("ATTR", {"parentId": wire, "key": "NET", "value": request["net"]}, "net-test"))
                        output.write(record("LINE", {"lineGroup": wire, "startX": x1, "startY": y1,
                                                     "endX": x2, "endY": y2, "yAxisDirection": "up"}, "line-test"))
                    return {"wire": {"primitiveId": wire, "net": request["net"]}}
                if action != "add":
                    return source.invoke(request)
                identity = f"c{len(source.parts)}"
                x, y = request["x"], request["y"]
                properties = {"Designator": request["designator"], "Schematic SDK ID": request["stableId"]}
                pins = [{"pinId": "p1", "pinNumber": "1", "pinName": "IN", "x": x - 10, "y": y}]
                source.parts["P1", identity] = {"primitiveId": identity, "designator": request["designator"],
                    "properties": properties, "x": x, "y": y, "pins": pins, "pinGeometry": pins}
                with page.open("a", encoding="utf-8") as output:
                    output.write(record("COMPONENT", {"x": x, "y": y}, identity))
                    for key, value in properties.items():
                        output.write(record("ATTR", {"parentId": identity, "key": key, "value": value}, identity + key))
                return {"added": {"primitiveId": identity}}

            adapter = SimpleNamespace(invoke=invoke, close=lambda: None, guarded_mutation_reads=True, mutation_canvas_page="P1")
            with Project(manifest, _adapter=adapter, _project_id="synthetic") as project:
                sheet = project.sch("P1")
                first = sheet.add("C123", ref="J41", at=(100, 200), key="first")
                second = sheet.add("C123", ref="J42", at=(300, 200), key="second")
                self.assertEqual([row["action"] for row in requests], ["project", "add", "project", "add", "project"])
                self.assertEqual([requests[i]["canvasMutationBaseline"] for i in (1, 3)], ["fixture-canvas"] * 2)
                self.assertEqual(requests[-1]["componentPages"], [{"scope": "P1", "schematic": "Schematic", "page": "P1",
                                                                  "ids": [first.native_uuid, second.native_uuid]}])
                self.assertEqual(set(requests[3]["savedMutationBaseline"]), {str(manifest), str(page), str(sibling)})
                self.assertEqual(second.pin(1).position, (290, 200))
                wire = sheet.trace(first.pin(1), second.pin(1), net="TEST")
                self.assertEqual(wire.segments, [[90, 200, 290, 200]])
                self.assertEqual([row["action"] for row in requests[-2:]], ["wire", "project"])
                before = project.revision
                project.refresh()
                self.assertEqual(project.revision, before)
                self.assertEqual([row["action"] for row in requests[-2:]], ["project", "get_many"])

                with sibling.open("a", encoding="utf-8") as output:
                    output.write(record("TEXT", {"value": "external edit"}, "draft-record"))
                sheet.add("C123", ref="J43", at=(500, 200))
                self.assertEqual([row["action"] for row in requests[-4:]], ["project", "get_many", "add", "project"])
                self.assertNotIn("savedMutationBaseline", requests[-2])

    def test_guarded_adapter_rejects_changed_saved_source_before_dispatch(self):
        with TemporaryDirectory() as directory:
            manifest = Path(directory) / "Fixture.eprj3"
            page = Path(directory) / "P1.esch2"
            sibling = Path(directory) / "P2.esch2"
            manifest.write_bytes(b"manifest")
            page.write_bytes(b"page")
            sibling.write_bytes(b"sibling")
            saved = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in (manifest, page, sibling)}
            adapter = SheetAdapter({"sessionId": "fixture", "executable": "fixture", "projectUuid": "project",
                                    "sheetId": "P1", "tabProbe": ""})
            adapter.project = SimpleNamespace(manifest=manifest, pages={"P1": {"path": page}, "P2": {"path": sibling}})
            request = {"action": "wire", "projectId": "project", "page": "P1", "schematic": "Schematic",
                       "savedMutationBaseline": saved, "canvasMutationBaseline": "canvas"}
            sibling.write_bytes(b"a concurrent save on another page")
            with patch.object(native, "_command") as command:
                with self.assertRaisesRegex(native.EDAError, "保存版本已变化"):
                    adapter.invoke(request)
                command.assert_not_called()
                self.assertFalse(adapter.source_write_dispatched)
