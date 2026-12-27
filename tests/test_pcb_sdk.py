# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

"""Offline PCB SDK specification tests using the bundled Python package."""

from dataclasses import replace
import json
from pathlib import Path
import re
import sys
import unittest
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src-tauri/resources/python/Lib/site-packages"))

from pcb import (  # noqa: E402
    Board, BoardKey, BoardSnapshot, Candidate, ChangeSet, Coverage, Disk, Keepout,
    Layers, NonPlatedHole, Outline, Pad, Part, Polygon, PolygonRegion, PouredCopper, Project, Report, Rules, Scope, Stroke, ThroughVia, Track,
    deg, mil, mm, point,
)
from pcb.easyeda import project_observation  # noqa: E402
from boardx.pcb_sdk_runner import _board  # noqa: E402
from boardx.pcb_sdk_script import run_agent_script  # noqa: E402


def at(x, y):
    return point(mm(x), mm(y))


def rectangle(x1, y1, x2, y2):
    return Polygon((at(x1, y1), at(x2, y1), at(x2, y2), at(x1, y2)))


def part(id_, ref, x, y, net, **kwargs):
    pad = Pad(id_ + ".1", "1", net, at(0, 0), Disk(at(0, 0), mm("0.40")))
    return Part(id_, ref, at(x, y), rectangle("-.35", "-.35", ".35", ".35"), (pad,), **kwargs)


def fixture():
    snapshot = BoardSnapshot(
        BoardKey("fixture-project", "fixture-pcb"), Layers(("Top", "Bottom")),
        Outline(rectangle(0, 0, 40, 30)),
        parts=(part("u1", "U1", 10, 10, "VDD", locked=True), part("c1", "C1", 13, 14, "VDD")),
        rules=Rules("DECPL-2L manufacturing profile", mm(".2"), mm(".15"), mm(".2")),
        coverage=Coverage(outline=True, layers=True, parts=True, copper=True, areas=True, connectivity=True),
    )
    scope = Scope("decoupling-u1", rectangle(4, 4, 30, 26), {"c1"}, {"VDD"}, {"Top", "Bottom"})
    return Board(snapshot, scope)


def direct(board, points, *, layer="Top", width=".25"):
    draft = board.fork("trace")
    draft.trace(net="VDD", layer=layer, width=mm(width), points=points)
    return draft


def codes(report):
    return {item.code for item in report.issues}


class PcbSdkTests(unittest.TestCase):
    def test_decoupling_example_executes_exactly_as_documented_and_replays(self):
        board = fixture()
        spec = (ROOT / "docs/pcb-sdk-design.md").read_text(encoding="utf-8")
        snippet = re.search(r"```python\n(.*?)\n```", spec, re.DOTALL)[1]
        namespace = {}
        exec(compile(snippet, "pcb-sdk-design.md", "exec"), namespace)
        first = namespace["run"](Project("fixture-project"), board)
        second = namespace["run"](Project("fixture-project"), board)
        self.assertEqual(len(first), 2)
        self.assertEqual([x.to_dict() for x in first], [x.to_dict() for x in second])
        self.assertEqual(first[0].label, "c1-x12")
        self.assertAlmostEqual(first[0].report.trace_length_nm / mm(1), 2.414214, places=6)
        self.assertAlmostEqual(first[1].report.trace_length_nm / mm(1), 3.414214, places=6)
        encoded = json.dumps(first[0].change_set.to_dict())
        restored = ChangeSet.from_dict(json.loads(encoded))
        self.assertEqual(restored.id, first[0].id)
        self.assertTrue(board.verify(restored).passed)
        self.assertEqual(board.part("C1").anchor, at(13, 14))

    def test_agent_python_subset_runs_the_documented_candidate_search(self):
        board = fixture()
        spec = (ROOT / "docs/pcb-sdk-design.md").read_text(encoding="utf-8")
        snippet = re.search(r"```python\n(.*?)\n```", spec, re.DOTALL)[1]
        candidates = run_agent_script(snippet, Project("fixture-project"), board)
        self.assertEqual([candidate.label for candidate in candidates], ["c1-x12", "c1-x13"])
        self.assertTrue(all(board.verify(candidate.change_set).passed for candidate in candidates))

    def test_agent_python_subset_rejects_external_calls_and_unbounded_control_flow(self):
        board = fixture()
        for statement, error in (
            ("return open('unused')", "function open is unavailable"),
            ("return pcb.snapshot", "unsupported PCB script expression"),
            ("for x in range(9999):\n        return x", "function range is unavailable"),
            ("while True:\n        return 1", "unsupported PCB script statement"),
            ("import os\n    return 0", "unsupported PCB script statement"),
        ):
            with self.subTest(statement=statement), self.assertRaisesRegex(ValueError, error):
                run_agent_script(f"def run(project, pcb):\n    {statement}\n", Project("fixture-project"), board)

    def test_coordinate_units_and_bottom_transform(self):
        base = fixture()
        local = Pad("offset-pad", "2", "VDD", at(1, 2), Disk(at(1, 2), mm(".2")))
        changed = replace(base.snapshot.parts[0], side="bottom", rotation=deg(90), pads=(local,))
        snapshot = replace(base.snapshot, parts=(changed, base.snapshot.parts[1]))
        view = Board(snapshot, base.scope).part_by_id(changed.id)
        self.assertEqual(view.pad("2").center, point(changed.anchor.x - mm(2), changed.anchor.y - mm(1)))
        self.assertEqual(view.pad("2").layer, "Bottom")
        self.assertEqual(mil(1), 25_400)
        self.assertEqual(mm("-.0000005"), -1)
        self.assertEqual(mm(".000000499"), 0)
        for value in (float("nan"), float("inf"), "not a number", True):
            with self.subTest(value=value), self.assertRaises(ValueError):
                mm(value)
        with self.assertRaisesRegex(ValueError, "quarter-turn"):
            replace(changed, rotation=deg(15))

    def test_duplicate_pad_numbers_require_explicit_selection(self):
        base = fixture()
        capacitor = base.part("C1").part
        another = replace(capacitor.pads[0], id="extra-pad")
        snapshot = replace(base.snapshot, parts=(replace(capacitor, pads=capacitor.pads + (another,)), base.part("U1").part))
        device = Board(snapshot, base.scope).part("C1")
        self.assertEqual([p.id for p in device.pads("1")], ["c1.1", "extra-pad"])
        with self.assertRaisesRegex(LookupError, "AMBIGUOUS_PAD"):
            device.pad("1")

    def test_shape_validation_and_concave_board(self):
        base = fixture()
        outline = Outline(Polygon((at(0, 0), at(24, 0), at(24, 24), at(17, 24),
                                   at(17, 7), at(15, 7), at(15, 24), at(0, 24))))
        board = Board(replace(base.snapshot, outline=outline), base.scope)
        self.assertIn("COPPER_OUTSIDE_BOARD", codes(direct(board, [at(12, 12), at(20, 12)]).check()))
        with self.assertRaises(ValueError):
            Polygon((at(0, 0), at(4, 4), at(0, 4), at(4, 0)))
        with self.assertRaisesRegex(ValueError, "double back"):
            Polygon((at(0, 0), at(4, 0), at(1, 0), at(4, 4), at(0, 4)))

    def test_board_cutout_and_swept_copper_scope(self):
        base = fixture()
        outline = Outline(base.snapshot.outline.outer, (rectangle(20, 10, 22, 12),))
        board = Board(replace(base.snapshot, outline=outline), base.scope)
        self.assertIn("COPPER_OUTSIDE_BOARD", codes(direct(board, [at(18, 11), at(23, 11)]).check()))
        self.assertIn("EDIT_OUTSIDE_SCOPE", codes(direct(board, [at(10, "4.1"), at(15, "4.1")]).check()))

    def test_scope_and_lock_are_checked_before_staging(self):
        base = fixture()
        scope = replace(base.scope, movable_parts={"u1", "c1"}, layers={"Top"})
        board = Board(base.snapshot, scope)
        with self.assertRaisesRegex(ValueError, "PART_LOCKED"):
            board.fork("locked").move(board.part("U1"), anchor=at(9, 10))
        with self.assertRaisesRegex(ValueError, "EDIT_OUTSIDE_SCOPE"):
            direct(board, [at(10, 10), at(11, 10)], layer="Bottom")
        with self.assertRaisesRegex(ValueError, "nonzero"):
            direct(board, [at(10, 10), at(10, 10)])

    def test_copper_clearance_is_exact_at_threshold_and_layer_sensitive(self):
        base = fixture()
        existing = Track("ground", "GND", "Top", mm(".2"), (at(9, 18), at(18, 18)))
        board = Board(replace(base.snapshot, tracks=(existing,)), base.scope)
        self.assertTrue(direct(board, [at(10, "18.35"), at(17, "18.35")], width=".2").check().passed)
        self.assertIn("COPPER_CLEARANCE", codes(direct(board, [at(10, "18.349999"), at(17, "18.349999")], width=".2").check()))
        self.assertIn("COPPER_SHORT", codes(direct(board, [at(12, 17), at(12, 19)]).check()))
        self.assertTrue(direct(board, [at(12, 17), at(12, 19)], layer="Bottom").check().passed)

    def test_copper_rule_width_and_keepout(self):
        base = fixture()
        block = Keepout("blocked", rectangle(20, 10, 22, 12), {"Top"})
        board = Board(replace(base.snapshot, keepouts=(block,)), base.scope)
        draft = direct(board, [at(18, 11), at(23, 11)], width=".1")
        self.assertEqual(codes(draft.check()), {"TRACE_WIDTH", "COPPER_KEEPOUT"})
        move_draft = board.fork("blocked")
        move_draft.move(board.part("C1"), anchor=at(21, 11))
        self.assertIn("PLACEMENT_KEEPOUT", codes(move_draft.check()))

    def test_connectivity_checks_copper_not_shared_net_labels(self):
        board = fixture()
        disconnected = direct(board, [at(10, 10), at(10, 11)])
        disconnected.require_connection("u1.1", "c1.1")
        self.assertIn("CONNECTION_OPEN", codes(disconnected.check()))
        wrong_layer = direct(board, [at(10, 10), at(13, 14)], layer="Bottom")
        wrong_layer.require_connection("u1.1", "c1.1")
        self.assertIn("CONNECTION_OPEN", codes(wrong_layer.check()))
        connected = direct(board, [at(10, 10), at(13, 14)])
        connected.require_connection("u1.1", "c1.1")
        self.assertTrue(connected.check().passed)

    def test_cross_net_requirements_and_unassigned_copper(self):
        base = fixture()
        middle = part("other", "R1", 12, 12, "GND")
        unknown = part("nc", "R2", 12, 15, None)
        board = Board(replace(base.snapshot, parts=base.snapshot.parts + (middle, unknown)), base.scope)
        draft = direct(board, [at(10, 10), at(12, 12), at(12, 15)])
        draft.require_connection("u1.1", "other.1")
        failures = draft.check().issues
        self.assertIn("CONNECTION_NET_MISMATCH", {i.code for i in failures})
        self.assertTrue(any(i.code == "COPPER_SHORT" and "nc.1" in i.objects for i in failures))

    def test_moving_a_connected_part_cannot_silently_leave_existing_copper(self):
        base = fixture()
        track = Track("original-track", "VDD", "Top", mm(".25"), (at(10, 10), at(13, 14)))
        board = Board(replace(base.snapshot, tracks=(track,)), base.scope)
        draft = board.fork("disconnected")
        draft.move(board.part("C1"), anchor=at(14, 14))
        self.assertIn("PROTECTED_CONNECTION_OPEN", codes(draft.check()))
        draft.trace(net="VDD", layer="Top", width=mm(".25"), points=[at(13, 14), at(14, 14)])
        self.assertTrue(draft.check().passed)

    def test_incomplete_coverage_never_accepts_a_candidate(self):
        base = fixture()
        snapshot = replace(base.snapshot, coverage=replace(base.snapshot.coverage, copper=False), rules=None)
        board = Board(snapshot, base.scope)
        draft = direct(board, [at(10, 10), at(11, 10)])
        self.assertEqual(codes(draft.check()), {"INCOMPLETE_COVERAGE", "RULES_UNAVAILABLE"})
        self.assertTrue(all(i.status == "unknown" for i in draft.check().issues))
        with self.assertRaisesRegex(ValueError, "CHECK_FAILED"):
            draft.candidate(score=0)

    def test_normalized_snapshot_json_round_trip_and_rejects_unmodeled_geometry(self):
        base = fixture()
        keepout = Keepout("blocked", rectangle(20, 10, 22, 12), {"Bottom"})
        shape = rectangle("-.15", "-.1", ".15", ".1")
        capacitor = base.part("C1").part
        changed = replace(capacitor, pads=(replace(capacitor.pads[0], copper=shape),))
        snapshot = replace(base.snapshot, parts=(changed, base.part("U1").part), keepouts=(keepout,))
        data = json.loads(json.dumps(snapshot.to_dict()))
        rebuilt = BoardSnapshot.from_dict(data)
        self.assertEqual(rebuilt, snapshot)
        self.assertEqual(rebuilt.id, snapshot.id)
        data["vias"] = [{"not": "implemented"}]
        with self.assertRaisesRegex(ValueError, "expected fields"):
            BoardSnapshot.from_dict(data)

    def test_replay_rejects_stale_and_forged_candidates(self):
        base = fixture()
        draft = direct(base, [at(10, 10), at(11, 10)])
        change = draft.change_set()
        edited = Board(replace(base.snapshot, rules=replace(base.snapshot.rules, min_width=mm(".35"))), base.scope)
        with self.assertRaisesRegex(ValueError, "STALE_SNAPSHOT"):
            edited.verify(change)
        different = Board(replace(base.snapshot, source="saved"), base.scope)
        with self.assertRaisesRegex(ValueError, "STALE_SNAPSHOT"):
            different.verify(change)
        malformed = change.to_dict()
        malformed["operations"][0]["primitiveId"] = "foreign"
        with self.assertRaisesRegex(ValueError, "expected fields"):
            ChangeSet.from_dict(malformed)
        malformed["operations"][0].pop("primitiveId")
        malformed["operations"][0]["widthNm"] = mm(".1")
        forged = Candidate("fake", ChangeSet.from_dict(malformed), Report((), 0), -999)
        self.assertEqual(base.rank([forged]), ())
        narrowed = Board(base.snapshot, replace(base.scope, area=rectangle(18, 18, 25, 25)))
        with self.assertRaisesRegex(ValueError, "STALE_SNAPSHOT"):
            narrowed.verify(change)

    def test_region_observes_draft_geometry_only_for_selected_layer(self):
        board = fixture()
        area = rectangle(12, 10, 14, 12)
        draft = board.fork("test")
        draft.move(board.part("C1"), anchor=at(13, 11))
        self.assertEqual(board.region(area, layer="Top"), ())
        self.assertIn("c1.1", {item.id for item in draft.region(area, layer="Top")})
        self.assertEqual(draft.region(area, layer="Bottom"), ())

    def test_svg_preview_uses_draft_geometry_and_snapshot_metadata(self):
        board = fixture()
        draft = direct(board, [at(10, 10), at(11, 10)])
        scene = ET.fromstring(draft.render(layer="Top"))
        self.assertEqual(scene.attrib["data-snapshot"], board.snapshot.id)
        self.assertIn("trace", [x.attrib.get("data-kind") for x in scene])
        self.assertNotIn("trace", [x.attrib.get("data-kind") for x in ET.fromstring(board.render(layer="Top"))])
        self.assertEqual(len(ET.fromstring(draft.render(layer="Bottom"))), 1)

    def test_long_spans_still_intersect_indexed_local_copper(self):
        base = fixture()
        long_track = Track("long", "GND", "Top", mm(".25"), (at(-100, 19), at(100, 19)))
        board = Board(replace(base.snapshot, tracks=(long_track,)), base.scope)
        self.assertIn("COPPER_SHORT", codes(direct(board, [at(12, 18), at(12, 20)]).check()))


def native_fixture():
    def observed(value):
        return {"status": "observed", "value": value}

    pad = {"PrimitiveId": "c.1", "ParentComponentPrimitiveId": "c", "PadNumber": "1", "Layer": 1,
           "Hole": None, "Pad": ["RECT", 20, 10, 0], "SpecialPad": [], "X": 100, "Y": 110,
           "Rotation": 90, "Net": "VDD"}
    via_pad = {**pad, "PrimitiveId": "c.2", "PadNumber": "2", "Hole": ["ROUND", 5]}
    return {"schemaVersion": 1, "source": "live", "units": "mil", "target": {"projectUuid": "p", "pcbUuid": "b"},
            "stackup": observed({"layers": [{"layerId": 1, "kind": "copper"}, {"layerId": 2, "kind": "copper"}]}),
            "objects": {
                "components": observed([{"PrimitiveId": "c", "Designator": "C1", "Layer": 1,
                                         "X": 100, "Y": 100, "Rotation": 90, "PrimitiveLock": False, "pads": [pad, via_pad]}]),
                "lines": observed([{"PrimitiveId": "track", "Layer": 1, "Net": "VDD", "LineWidth": 10,
                                    "StartX": 100, "StartY": 110, "EndX": 140, "EndY": 110}]),
                "arcs": observed([]),
                "polylines": observed([{"Layer": 11, "path": [0, 0, "L", 400, 0, 400, 300, 0, 300, 0, 0]},
                                       {"Layer": 11, "path": [300, 20, "L", 340, 20, 340, 40, 300, 40, 300, 20]}]),
            }}


class ThroughViaTests(unittest.TestCase):
    def setUp(self):
        base = fixture()
        snapshot = replace(base.snapshot, parts=(base.snapshot.parts[0], replace(base.snapshot.parts[1], side="bottom")),
                           rules=replace(base.snapshot.rules, min_via_drill=mm(".2"), min_via_ring=mm(".1"),
                                         via_drill_clearance=mm(".25")))
        self.board = Board(snapshot, base.scope)
        self.left = self.board.part("C1").pad("1")
        self.right = self.board.part("U1").pad("1")
        self.pivot = at(11, 12)

    def route(self, board, *, with_via=True):
        draft = board.fork("cross-layer")
        if with_via:
            draft.through_via(net="VDD", at=self.pivot, drill=mm(".3"), diameter=mm(".6"))
        for pad in (self.left, self.right):
            draft.trace(net=pad.net, layer=pad.layer, width=mm(".25"), points=[pad.center, self.pivot])
        draft.require_connection(self.left.id, self.right.id)
        return draft

    def test_verified_cross_layer_path_round_trips_and_preserves_old_snapshot_encoding(self):
        board = self.board
        candidate = self.route(board).candidate(score=1)
        patch = candidate.change_set.to_dict()
        self.assertEqual(patch["operations"][-1], {"type": "placeThroughVia", "id": "draft-via-1", "net": "VDD",
                                                  "atNm": [mm(11), mm(12)], "drillNm": mm(".3"), "diameterNm": mm(".6")})
        decoded = ChangeSet.from_dict(json.loads(json.dumps(patch)))
        self.assertEqual(decoded.id, candidate.id)
        self.assertTrue(board.verify(decoded).passed)
        self.assertIn("CONNECTION_OPEN", codes(self.route(board, with_via=False).check()))
        self.assertNotIn("vias", board.snapshot.to_dict())
        snapshot = replace(board.snapshot, vias=decoded.vias)
        rebuilt = BoardSnapshot.from_dict(json.loads(json.dumps(snapshot.to_dict())))
        self.assertEqual(rebuilt, snapshot)
        self.assertTrue(self.route(Board(rebuilt, board.scope), with_via=False).check().passed)
        self.assertEqual(board.snapshot.vias, ())
        self.assertTrue(any(hit.kind == "via" for hit in self.route(board).region(rectangle(10, 11, 12, 13), layer="Bottom")))
        self.assertFalse(any(hit.kind == "via" for hit in self.route(board).region(rectangle("10.99", "11.99", "11.01", "12.01"), layer="Bottom")))

    def test_via_drill_ring_spacing_rules_and_both_layer_scope(self):
        board = self.board
        draft = board.fork("undersized")
        draft.through_via(net="VDD", at=self.pivot, drill=mm(".10"), diameter=mm(".20"))
        draft.through_via(net="VDD", at=at("11.2", 12), drill=mm(".21"), diameter=mm(".5"))
        self.assertTrue({"VIA_DRILL", "VIA_ANNULAR_RING", "VIA_DRILL_SPACING"} <= codes(draft.check()))
        legacy = Board(replace(board.snapshot, rules=fixture().snapshot.rules), board.scope)
        self.assertIn("VIA_RULES_UNAVAILABLE", codes(self.route(legacy).check()))
        one_layer = Board(board.snapshot, replace(board.scope, layers={"Top"}))
        with self.assertRaisesRegex(ValueError, "both layers"):
            one_layer.fork("out-of-scope").through_via(net="VDD", at=self.pivot, drill=mm(".3"), diameter=mm(".6"))

    def test_opposite_layer_shorts_and_copper_inside_drill_are_rejected(self):
        board = self.board
        block = Track("bottom-obstacle", "GND", "Bottom", mm(".2"), (at(11, 11), at(11, 13)))
        blocked = Board(replace(board.snapshot, tracks=(block,)), board.scope)
        report = self.route(blocked).check()
        self.assertTrue(any(i.code == "COPPER_SHORT" and i.layer == "Bottom" and "draft-via-1" in i.objects for i in report.issues))
        draft = self.route(board)
        draft.trace(net="VDD", layer="Top", width=mm(".02"), points=[at("10.99", 12), at("11.01", 12)])
        self.assertIn("COPPER_INSIDE_VIA_DRILL", codes(draft.check()))

    def test_non_plated_hole_keeps_coincident_copper_on_opposite_layers_disconnected(self):
        for land in (None, mm("1.2")):
            with self.subTest(land=land):
                hole = NonPlatedHole('mount', Disk(self.pivot, mm(".6")), land)
                snapshot = replace(self.board.snapshot, non_plated_holes=(hole,))
                board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), self.board.scope)
                issues = self.route(board, with_via=False).check().issues
                self.assertIn("CONNECTION_OPEN", {issue.code for issue in issues})
                self.assertEqual({issue.layer for issue in issues if issue.code == "COPPER_NPTH_OVERLAP"}, {"Top", "Bottom"})
                if land is not None:
                    ring_contact = direct(board, [at('10.3', 12), at('10.55', 12)], width='.1')
                    self.assertIn("COPPER_SHORT", codes(ring_contact.check()))
                    self.assertNotIn("COPPER_NPTH_OVERLAP", codes(ring_contact.check()))
        hole = NonPlatedHole('mount', Disk(self.pivot, mm(".6")))
        board = Board(replace(self.board.snapshot, non_plated_holes=(hole,)), self.board.scope)
        for offset, expected in (("11.65", {"NPTH_DRILL_SPACING"}), ("11.8", set())):
            draft = board.fork("near the mount")
            draft.through_via(net="VDD", at=at(offset, 12), drill=mm(".3"), diameter=mm(".6"))
            self.assertEqual(codes(draft.check()), expected)

    def test_non_plated_slot_uses_the_rounded_end_for_clearance_without_a_barrel(self):
        hole = NonPlatedHole('slot', Stroke(at('10.6', 12), at('11.4', 12), mm('.6')))
        snapshot = replace(self.board.snapshot, non_plated_holes=(hole,))
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), self.board.scope)
        self.assertEqual(board.snapshot, snapshot)
        issues = self.route(board, with_via=False).check().issues
        self.assertIn('CONNECTION_OPEN', {issue.code for issue in issues})
        self.assertEqual({issue.layer for issue in issues if issue.code == 'COPPER_NPTH_OVERLAP'}, {'Top', 'Bottom'})
        for x, expected in (('12.05', {'NPTH_DRILL_SPACING'}), ('12.15', set())):
            draft = board.fork('near the rounded end')
            draft.through_via(net='VDD', at=at(x, 12), drill=mm('.3'), diameter=mm('.6'))
            self.assertEqual(codes(draft.check()), expected)

    def test_a_footprint_with_a_fixed_non_plated_slot_cannot_be_moved(self):
        hole = NonPlatedHole('slot', Stroke(at('10.6', 12), at('11.4', 12), mm('.6')), owner_id=self.board.part('C1').id)
        snapshot = replace(self.board.snapshot, non_plated_holes=(hole,))
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), self.board.scope)
        self.assertEqual(board.snapshot, snapshot)
        draft = board.fork('move footprint')
        draft.move(board.part('C1'), anchor=at(13, 11))
        self.assertIn('NPTH_OWNER_MOVE_UNSUPPORTED', codes(draft.check()))


class PouredCopperTests(unittest.TestCase):
    def test_verified_footprint_fill_projects_the_gerber_region_without_native_bbox_stroke(self):
        data = native_fixture()
        owner = data['objects']['components']['value'][0]['PrimitiveId']
        region = [[1000, 2000], [1000, 6000], [9000, 6000], [9000, 2000]]
        entry = {'id': owner + 'fill', 'ownerId': owner, 'footprintUuid': 'template', 'layer': 2, 'net': 'VDD',
                 'contourNm': region, 'edgeWidthNm': 5080}
        proof = {key: 'a' * 64 for key in ('boardRevision', 'manifestRevision', 'exportDigest')}
        data['footprintFillEvidence'] = {**proof, 'fills': [entry]}
        projected = project_observation(data)
        fill, = projected.poured_copper
        self.assertTrue(projected.parts[0].locked)
        self.assertEqual((fill.id, fill.layer, fill.net, fill.region.edge_width), (entry['id'], 'Bottom', 'VDD', 0))
        self.assertEqual(fill.region.outer.vertices, tuple(point(*p) for p in region))
        entry['contourNm'] = [region[i] for i in (0, 2, 1, 3)]
        self.assertFalse(project_observation(data).poured_copper)

    def test_fixed_pour_proves_same_net_contact_but_excludes_the_void(self):
        base = fixture()
        island = PouredCopper('poured', 'Top', 'VDD', PolygonRegion(rectangle(8, 8, 16, 16),
                                                                  (rectangle(12, 13, 14, 15),), mm('.2')))
        foreign = Track('foreign', 'GND', 'Bottom', mm('.2'), (at(25, 25), at(26, 25)))
        snapshot = replace(base.snapshot, poured_copper=(island,), tracks=(foreign,))
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), replace(base.scope, nets={'VDD', 'GND'}))
        self.assertEqual(board.snapshot, snapshot)
        for destination, connects in ((at('12.6', 14), False), (at('11.8', 14), True)):
            draft = direct(board, [at(13, 14), destination])
            draft.require_connection('c1.1', 'u1.1')
            self.assertEqual(draft.check().passed, connects)
            self.assertEqual('CONNECTION_OPEN' in codes(draft.check()), not connects)
        for y, violates in (('13.30', True), ('13.36', False)):
            draft = board.fork('foreign track in void')
            draft.trace(net='GND', layer='Top', width=mm('.2'), points=[at('12.4', y), at('13.3', y)])
            self.assertEqual(codes(draft.check()), {'COPPER_CLEARANCE'} if violates else set())
        self.assertFalse(board.region(rectangle('12.2', '13.2', '12.3', '13.3'), layer='Top'))
        self.assertTrue(any(hit.id == island.id for hit in board.region(rectangle(9, 9, '9.1', '9.1'), layer='Top')))
        self.assertIn('fill-rule="evenodd"', board.render(layer='Top'))


class NonPlatedHoleProjectionTests(unittest.TestCase):
    def test_bottom_npth_slot_preserves_owner_without_projecting_bottom_copper(self):
        data = native_fixture()
        component = data['objects']['components']['value'][0]
        component['Layer'] = 2
        owner = component['PrimitiveId']
        slot = {'PrimitiveId': 'slot', 'ParentComponentPrimitiveId': owner, 'PadNumber': 'MS', 'Net': '', 'Layer': 12,
                'Hole': ['SLOT', 20, 60], 'Pad': ['ELLIPSE', 7, 7], 'SpecialPad': [], 'Metallization': False,
                'X': 200, 'Y': 110, 'Rotation': 90, 'HoleRotation': 180, 'HoleOffsetX': 0, 'HoleOffsetY': 0, 'PrimitiveLock': False}
        component['pads'].append(slot)
        global_pad = {**slot, 'ParentComponentPrimitiveId': None}
        data['objects']['pads'] = {'status': 'observed', 'value': [global_pad]}
        projected = project_observation(data)
        self.assertEqual(projected.non_plated_holes, (NonPlatedHole('slot', Stroke(point(mil(200), mil(90)),
                                                                                 point(mil(200), mil(130)), mil(20)), owner_id=owner),))
        part, = projected.parts
        self.assertEqual((part.id, part.side, part.locked, part.pads), (owner, 'bottom', True, ()))
        previous = project_observation(data, include_bottom_npth=False)
        request = {'target': projected.target.to_dict(), 'snapshotKind': 'easyeda-observation', 'snapshot': data,
                   'scope': {'id': 'slot', 'areaNm': [[0, 0], [10000000, 0], [10000000, 7000000], [0, 7000000]],
                             'movableParts': [], 'nets': ['VDD'], 'layers': ['Top', 'Bottom']}}
        replayed, outdated = _board(request, replay_snapshot_id=previous.id)
        self.assertEqual(replayed.snapshot, previous)
        self.assertTrue(outdated)
        global_pad['X'] = 199
        self.assertEqual(project_observation(data).non_plated_holes, ())
        self.assertEqual(project_observation(data).parts, ())

    def test_bottom_rectangle_stays_at_its_observed_position_and_is_not_top_copper(self):
        data = native_fixture()
        component = data['objects']['components']['value'][0]
        component.update(Layer=2, Rotation=90)
        native = component['pads'][0]
        native.update(Layer=2, Rotation=90, X=200, Y=110, Pad=['RECT', 30, 40, 0])
        snapshot = project_observation(data)
        board = Board(snapshot, Scope('bottom', snapshot.outline.outer, (), {'VDD'}, {'Top', 'Bottom'}))
        part = board.part('C1')
        terminal = part.pad(native['PadNumber'])
        self.assertEqual(terminal.layer, 'Bottom')
        self.assertEqual(terminal.center, point(mil(200), mil(110)))
        self.assertEqual(set(terminal.copper.vertices), {point(mil(x), mil(y)) for x in (180, 220) for y in (95, 125)})
        self.assertTrue(snapshot.parts[0].locked)
        self.assertEqual(project_observation(data, include_bottom_rects=False).parts, ())

    def test_bottom_oval_has_round_ends_and_old_projection_is_replayable(self):
        data = native_fixture()
        component = data['objects']['components']['value'][0]
        component.update(Layer=2, Rotation=90)
        native = component['pads'][0]
        native.update(Layer=2, Rotation=90, X=200, Y=110, Pad=['OVAL', 24, 48])
        snapshot = project_observation(data)
        scope = Scope('oval', snapshot.outline.outer, (), {'VDD'}, {'Top', 'Bottom'})
        pad = Board(snapshot, scope).part('C1').pad(native['PadNumber'])
        self.assertEqual(pad.layer, 'Bottom')
        self.assertEqual(pad.copper.width, mil(24))
        self.assertEqual({pad.copper.start, pad.copper.end}, {point(mil(188), mil(110)), point(mil(212), mil(110))})
        self.assertTrue(pad.copper.contains(point(mil(223), mil(110))))
        self.assertFalse(pad.copper.contains(point(mil(223), mil(121))))
        previous = project_observation(data, include_bottom_ovals=False)
        request = {'target': snapshot.target.to_dict(), 'snapshotKind': 'easyeda-observation', 'snapshot': data,
                   'scope': {'id': 'oval', 'areaNm': [[0, 0], [10000000, 0], [10000000, 7000000], [0, 7000000]],
                             'movableParts': [], 'nets': ['VDD'], 'layers': ['Top', 'Bottom']}}
        replayed, outdated = _board(request, replay_snapshot_id=previous.id)
        self.assertTrue(outdated)
        self.assertEqual(replayed.snapshot, previous)

    def test_footprint_slot_uses_both_observations_and_keeps_ownership(self):
        data = native_fixture()
        component = data['objects']['components']['value'][0]
        owner = component['PrimitiveId']
        slot = {'PrimitiveId': 'slot', 'ParentComponentPrimitiveId': owner, 'PadNumber': 'MS', 'Net': '', 'Layer': 12,
                'Hole': ['SLOT', 20, 60], 'Pad': ['ELLIPSE', 7, 7], 'SpecialPad': [], 'Metallization': False,
                'X': 200, 'Y': 110, 'Rotation': 90, 'HoleRotation': 0, 'HoleOffsetX': 0, 'HoleOffsetY': 0, 'PrimitiveLock': False}
        component['pads'].append(slot)
        global_pad = {**slot, 'ParentComponentPrimitiveId': None}
        data['objects']['pads'] = {'status': 'observed', 'value': [global_pad]}
        projected = project_observation(data)
        self.assertEqual(projected.non_plated_holes[0].owner_id, owner)
        self.assertNotIn('slot', [pad.id for pad in projected.parts[0].pads])
        prior = project_observation(data, include_owned_npth=False)
        request = {'target': projected.target.to_dict(), 'snapshotKind': 'easyeda-observation', 'snapshot': data,
                   'scope': {'id': 'slot', 'areaNm': [[0, 0], [10000000, 0], [10000000, 7000000], [0, 7000000]],
                             'movableParts': [], 'nets': ['VDD'], 'layers': ['Top', 'Bottom']}}
        self.assertEqual(_board(request, replay_snapshot_id=prior.id)[0].snapshot, prior)
        self.assertTrue(_board(request, replay_snapshot_id=prior.id)[1])
        global_pad['Rotation'] = 0
        self.assertEqual(project_observation(data).non_plated_holes, ())

    def test_native_slot_projects_width_major_axis_and_only_an_opening(self):
        data = native_fixture()
        row = {'PrimitiveId': 'slot', 'ParentComponentPrimitiveId': None, 'PadNumber': 'MS', 'Net': '', 'Layer': 12,
               'Hole': ['SLOT', 20, 60], 'Pad': ['ELLIPSE', 7, 7], 'SpecialPad': [], 'Metallization': False,
               'X': 200, 'Y': 110, 'Rotation': 90, 'HoleRotation': 0, 'HoleOffsetX': 0, 'HoleOffsetY': 0, 'PrimitiveLock': False}
        data['objects']['pads'] = {'status': 'observed', 'value': [row]}
        projected = project_observation(data)
        self.assertEqual(projected.non_plated_holes, (NonPlatedHole('slot', Stroke(point(mil(200), mil(90)),
                                                                                point(mil(200), mil(130)), mil(20))),))
        previous = project_observation(data, include_npth_slots=False)
        request = {'target': projected.target.to_dict(), 'snapshotKind': 'easyeda-observation', 'snapshot': data,
                   'scope': {'id': 'slot', 'areaNm': [[0, 0], [10000000, 0], [10000000, 7000000], [0, 7000000]],
                             'movableParts': [], 'nets': ['VDD'], 'layers': ['Top', 'Bottom']}}
        board, outdated = _board(request, replay_snapshot_id=previous.id)
        self.assertEqual(board.snapshot, previous)
        self.assertTrue(outdated)
        row['Pad'] = ['ELLIPSE', 21, 21]
        self.assertEqual(project_observation(data).non_plated_holes, ())

    def test_native_round_hole_projects_as_an_opening_on_both_layers_not_a_pad_or_via(self):
        data = native_fixture()
        row = {"PrimitiveId": "mount", "ParentComponentPrimitiveId": None, "PadNumber": "MH1", "Net": "",
               "Layer": 12, "Hole": ["ROUND", 30], "Pad": ["ELLIPSE", 30, 30], "SpecialPad": [], "Metallization": False,
               "X": 200, "Y": 110, "HoleOffsetX": 0, "HoleOffsetY": 0, "PrimitiveLock": False}
        data['objects']['pads'] = {"status": "observed", "value": [row]}
        snapshot = project_observation(data)
        earlier = project_observation(data, include_npth=False)
        self.assertEqual(earlier.non_plated_holes, ())
        request = {"target": snapshot.target.to_dict(), "snapshotKind": "easyeda-observation", "snapshot": data,
                   "scope": {"id": "npth", "areaNm": [[0, 0], [10000000, 0], [10000000, 7000000], [0, 7000000]],
                             "movableParts": [], "nets": ["VDD"], "layers": ["Top", "Bottom"]}}
        replayed, outdated = _board(request, replay_snapshot_id=earlier.id)
        self.assertEqual(replayed.snapshot, earlier)
        self.assertTrue(outdated)
        self.assertEqual(snapshot.vias, ())
        self.assertEqual(snapshot.non_plated_holes[0].opening, Disk(point(mil(200), mil(110)), mil(30)))
        self.assertIsNone(snapshot.non_plated_holes[0].land_diameter)
        board = Board(snapshot, Scope('npth', snapshot.outline.outer, (), {'VDD'}, {'Top', 'Bottom'}))
        for layer in board.layers.copper:
            hits = board.region(rectangle(5, '2.7', '5.1', '2.8'), layer=layer)
            self.assertEqual([(hit.id, hit.kind, hit.net) for hit in hits], [('mount', 'non_plated_hole', None)])
            self.assertIn('data-kind="non_plated_hole"', board.render(layer=layer))
        row['Pad'] = ['ELLIPSE', 60, 60]
        self.assertEqual(project_observation(data).non_plated_holes[0].land_diameter, mil(60))
        row['Metallization'] = True
        self.assertEqual(project_observation(data).non_plated_holes, ())


class PlatedPadTests(unittest.TestCase):
    def test_solid_polygon_evidence_enables_top_copper_without_a_barrel(self):
        data = native_fixture()
        pad = data['objects']['components']['value'][0]['pads'][1]
        pad.update(Pad=['POLYGON', [180, 80, 'L', 216, 80, 216, 140, 180, 140, 180, 80]], X=200, Y=110)
        self.assertEqual(len(project_observation(data).parts[0].pads), 1)
        data['topPolygonEvidence'] = dict(boardRevision='a'*64, manifestRevision='b'*64, exportDigest='c'*64, padIds=['c.2'])
        snap = project_observation(data)
        scope = Scope('solid', snap.outline.outer, (), {'VDD'}, {'Top', 'Bottom'})
        board = Board(snap, scope)
        terminal = board.part('C1').pad('2')
        self.assertFalse(terminal.through)
        self.assertIsNone(terminal.drill)
        for layer, connected in (('Top', True), ('Bottom', False)):
            draft = board.fork(layer)
            draft.trace(net='VDD', layer=layer, width=mil(5), points=[point(mil(140), mil(110)), terminal.center])
            draft.require_connection('c.1', 'c.2')
            self.assertEqual('CONNECTION_OPEN' not in codes(draft.check()), connected)
        data['topPolygonEvidence']['boardRevision'] = 'unbound'
        self.assertEqual(len(project_observation(data).parts[0].pads), 1)

    def test_round_drilled_polygon_uses_its_real_contour_and_two_layers(self):
        data = native_fixture()
        c = data['objects']['components']['value'][0]
        outline = [180, 80, 'L', 216, 80, 216, 140, 180, 140, 180, 80]
        c['pads'][1].update(Layer=12, Metallization=True, Hole=['ROUND', 14], HoleOffsetX=0, HoleOffsetY=0,
                            Pad=['POLYGON', outline], X=200, Y=110, Rotation=90)
        snapshot = project_observation(data)
        self.assertEqual(len(project_observation(data, include_polygons=False).parts[0].pads), 1)
        rules = Rules('fixture', mil(5), mil(6), 0)
        scope = Scope('polygon', snapshot.outline.outer, (), {'VDD', 'GND'}, {'Top', 'Bottom'})
        snapshot = replace(snapshot, rules=rules, tracks=(*snapshot.tracks,
            Track('unrelated', 'GND', 'Bottom', mil(4), (point(mil(270), mil(100)), point(mil(270), mil(110))))))
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), scope)
        pad = board.part('C1').pad('2')
        self.assertEqual(pad.drill_diameter, mil(14))
        q = lambda x, y: point(mil(x), mil(y))
        for start, end, expected in ((q(140, 110), pad.center, set()),
                                     (q(198, 110), q(202, 110), {'COPPER_INSIDE_PAD_DRILL', 'CONNECTION_OPEN'})):
            draft = board.fork('contact')
            draft.trace(net='VDD', layer='Top', width=mil(5), points=[start, end])
            draft.require_connection('c.1', 'c.2')
            self.assertEqual({issue.code for issue in draft.check().issues if issue.status == 'fail'}, expected)
        for x, violates in ((223, True), (227, False)):
            draft = board.fork('clearance')
            draft.trace(net='GND', layer='Bottom', width=mil(5), points=[q(x, 107), q(x, 113)])
            self.assertEqual('COPPER_CLEARANCE' in codes(draft.check()), violates)
        c['pads'][1]['Layer'] = 1
        self.assertEqual(len(project_observation(data).parts[0].pads), 1)
        c['pads'][1]['Layer'] = 12
        c['pads'][1]['Pad'][1] = outline[:-2]
        self.assertEqual(len(project_observation(data).parts[0].pads), 1)

    def test_offset_slot_keeps_its_opening_and_direction_on_both_layers(self):
        data = native_fixture()
        c = data["objects"]["components"]["value"][0]
        c["pads"][1].update(Layer=12, Metallization=True, Hole=["SLOT", 30, 60], HoleOffsetX=2, HoleOffsetY=-1,
                            HoleRotation=90, Pad=["OVAL", 46, 80], X=200, Y=110, Rotation=0)
        snapshot = project_observation(data)
        legacy = project_observation(data, include_slots=False)
        request = {"snapshot": data, "snapshotKind": "easyeda-observation", "target": data["target"],
                   "scope": {"id": "legacy", "areaNm": [[0, 0], [1, 0], [0, 1]],
                             "movableParts": [], "nets": [], "layers": ["Top"]}}
        self.assertTrue(_board(request, replay_snapshot_id=legacy.id)[1])
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), Scope("slot", snapshot.outline.outer, (), {"VDD"}, {"Top", "Bottom"}))
        slot = board.part("C1").pad("2")
        q = lambda x, y: point(mil(x), mil(y))
        self.assertEqual(slot.slot_endpoints, (q(202, 94), q(202, 124)))
        self.assertEqual(slot.slot_width, mil(30))
        self.assertIsNone(slot.drill_diameter)
        self.assertIn('mask="url(#slot-', board.render(layer="Bottom"))

        ring = board.fork("annulus")
        ring.trace(net="VDD", layer="Top", width=mil(5), points=[q(140, 110), slot.center])
        ring.trace(net="VDD", layer="Bottom", width=mil(5), points=[slot.center, q(260, 110)])
        ring.require_connection("c.1", "c.2")
        self.assertFalse(any(i.status == "fail" for i in ring.check().issues))
        empty = board.fork("inside the slot")
        empty.trace(net="VDD", layer="Top", width=mil(5), points=[q(202, 98), q(202, 120)])
        empty.require_connection("c.1", "c.2")
        self.assertTrue({"CONNECTION_OPEN", "COPPER_INSIDE_PAD_DRILL"} <= codes(empty.check()))

        for x, expected in ((225, True), (237, False)):
            with self.subTest(x=x):
                clearance = board.fork("drill spacing must use the slot axis")
                clearance.through_via(net="VDD", at=q(x, 109), drill=mil(10), diameter=mil(20))
                with_rules = Board(replace(board.snapshot, rules=Rules("fixture", mil(5), 0, 0, mil(5), mil(2), mil(5))), board.scope)
                variant = replace(clearance.change_set(), base_snapshot_id=with_rules.snapshot.id, base_revision=with_rules.snapshot.revision)
                self.assertEqual("PAD_DRILL_SPACING" in codes(with_rules.verify(variant)), expected)

    def test_annular_land_connects_both_layers_without_filling_the_drill(self):
        base = fixture()
        local = at(0, 0)
        terminal = Pad("h.1", "1", "VDD", local, rectangle("-.6", "-.5", ".6", ".5"), drill=mm(".6"))
        header = Part("h", "H1", at(11, 12), rectangle(-1, -1, 1, 1), (terminal,), rotation=deg(90))
        upper, lower = base.snapshot.parts
        snapshot = replace(base.snapshot, parts=(upper, replace(lower, side="bottom"), header),
                           rules=replace(base.snapshot.rules, min_via_drill=mm(".2"), min_via_ring=mm(".1"), via_drill_clearance=mm(".25")))
        board = Board(BoardSnapshot.from_dict(snapshot.to_dict()), base.scope)
        self.assertTrue(board.part("H1").pad("1").through)
        draft = board.fork("top to bottom through H1")
        for ref in ("C1", "U1"):
            pad = board.part(ref).pad("1")
            draft.trace(net="VDD", layer=pad.layer, width=mm(".25"), points=[pad.center, header.anchor])
        draft.require_connection("c1.1", "u1.1")
        self.assertTrue(draft.check().passed)
        hit = board.region(rectangle("11.34", "11.98", "11.36", "12.02"), layer="Bottom")[0]
        self.assertEqual((hit.kind, hit.id, hit.drill.diameter), ("pad", "h.1", mm(".6")))
        self.assertFalse(board.region(rectangle("10.95", "11.95", "11.05", "12.05"), layer="Bottom"))
        svg_pad = ET.fromstring(board.render(layer="Bottom")).find(".//*[@data-id='h.1']")
        self.assertEqual(svg_pad.attrib["fill-rule"], "evenodd")

        broken = direct(board, [at("10.98", 12), at("11.02", 12)], layer="Bottom")
        broken.require_connection("h.1", "u1.1")
        self.assertTrue({"CONNECTION_OPEN", "COPPER_INSIDE_PAD_DRILL"} <= codes(broken.check()))

        # The rotated rectangle ends at x=11.5; a .20 mm line at x=11.74 has .14 mm clearance.
        nearby = Track("neighbor", "GND", "Top", mm(".2"), (at(16, 16), at(17, 16)))
        board = Board(replace(snapshot, tracks=(nearby,)), replace(board.scope, nets={"GND", "VDD"}))
        for x, expected in (("11.58", "COPPER_SHORT"), ("11.74", "COPPER_CLEARANCE"), ("11.75", None)):
            with self.subTest(x=x):
                draft = board.fork("opposite net on bottom")
                draft.trace(net="GND", layer="Bottom", width=mm(".2"), points=[at(x, "11.9"), at(x, "12.1")])
                issues = {issue.code for issue in draft.check().issues if "h.1" in issue.objects}
                self.assertEqual(issues, {expected} if expected else set())

        # .15 mm via radius plus .30 mm pad drill radius leaves .24 mm at a .69 mm center distance.
        for x, violates in (("11.69", True), ("11.70", False)):
            draft = board.fork("pad-to-via drill clearance")
            draft.through_via(net="VDD", at=at(x, 12), drill=mm(".30"), diameter=mm(".6"))
            self.assertEqual("PAD_DRILL_SPACING" in codes(draft.check()), violates)


class EasyedaProjectionTests(unittest.TestCase):
    def test_native_plated_projection_keeps_legacy_replay_and_omits_unsupported_drills(self):
        data = native_fixture()
        pads = data["objects"]["components"]["value"][0]["pads"]
        pads[1].update(Layer=12, Metallization=True, HoleOffsetX=0, HoleOffsetY=0,
                       Hole=["ROUND", 5], Pad=["RECT", 20, 10, 0], X=200, Y=110)
        newest = project_observation(data)
        self.assertEqual(newest.parts[0].pads[1].drill, mil(5))
        self.assertFalse(newest.coverage.copper)
        legacy = project_observation(data, include_plated_pads=False)
        request = {"snapshot": data, "snapshotKind": "easyeda-observation", "target": data["target"],
                   "scope": {"id": "legacy", "areaNm": [[0, 0], [1, 0], [0, 1]],
                             "movableParts": [], "nets": [], "layers": ["Top"]}}
        board, outdated = _board(request, replay_snapshot_id=legacy.id)
        self.assertEqual(board.snapshot.id, legacy.id)
        self.assertTrue(outdated)
        for override in ({"Metallization": False}, {"HoleOffsetX": 1}, {"Hole": ["SLOT", 4, 5]},
                         {"SpecialPad": [[2, "ELLIPSE", 9, 9]]}):
            with self.subTest(override=override):
                original = pads[1]
                pads[1] = {**original, **override}
                self.assertEqual(len(project_observation(data).parts[0].pads), 1)
                pads[1] = original

    def test_native_projection_preserves_known_geometry_and_blocks_write_validation(self):
        data = native_fixture()
        snapshot = project_observation(data)
        board = Board(snapshot, Scope("demo", snapshot.outline.outer, {"c"}, {"VDD"}, {"Top"}))
        self.assertEqual(len(snapshot.outline.holes), 1)
        self.assertEqual(len(snapshot.tracks), 1)
        self.assertEqual(board.part("C1").pad("1").center, point(mil(100), mil(110)))
        self.assertIsNone(board.part("C1").courtyard)
        with self.assertRaisesRegex(LookupError, "PAD_NOT_FOUND"):
            board.part("C1").pad("2")
        self.assertFalse(snapshot.coverage.copper)
        self.assertEqual(BoardSnapshot.from_dict(snapshot.to_dict()), snapshot)
        move = board.fork("layout")
        move.move(board.part("C1"), anchor=point(mil(100), mil(150)))
        self.assertIn("COURTYARD_UNAVAILABLE", codes(move.check()))
        self.assertFalse(move.check().passed)
        data["objects"]["components"]["value"][0]["pads"][1]["Hole"][1] = 8
        self.assertNotEqual(project_observation(data).id, snapshot.id)

    def test_oval_smd_pad_models_rounded_ends_for_checks_and_preview(self):
        data = native_fixture()
        pads = data["objects"]["components"]["value"][0]["pads"]
        pads[1].update(Hole=None, Pad=["OVAL", 20, 60], X=230, Y=210, Rotation=90, Net="GND")
        snapshot = project_observation(data)
        board = Board(snapshot, Scope("oval", snapshot.outline.outer, (), {"VDD"}, {"Top"}))
        pad = board.part("C1").pad("2")
        self.assertEqual(pad.copper, Stroke(point(mil(250), mil(210)), point(mil(210), mil(210)), mil(20)))
        self.assertTrue(pad.copper.contains(point(mil(260), mil(210))))
        self.assertFalse(pad.copper.contains(point(mil(259), mil(219))))
        self.assertEqual(BoardSnapshot.from_dict(json.loads(json.dumps(snapshot.to_dict()))), snapshot)
        draft = board.fork("touch-rounded-tip")
        draft.trace(net="VDD", layer="Top", width=mil(2), points=[point(mil(261), mil(210)), point(mil(280), mil(210))])
        self.assertIn("COPPER_SHORT", codes(draft.check()))
        draft = board.fork("clear-rounded-corner")
        draft.trace(net="VDD", layer="Top", width=mil(2), points=[point(mil(259), mil(219)), point(mil(280), mil(219))])
        self.assertNotIn("COPPER_SHORT", codes(draft.check()))
        oval = ET.fromstring(board.render(layer="Top")).find(".//*[@data-id='c.2']")
        self.assertEqual(oval.attrib["stroke-linecap"], "round")
        self.assertEqual(oval.attrib["stroke-width"], str(mil(20)))
        self.assertFalse(snapshot.coverage.copper)

    def test_old_projection_can_be_replayed_only_for_its_exact_snapshot_id(self):
        data = native_fixture()
        pad = data["objects"]["components"]["value"][0]["pads"][0]
        pad.update(Pad=["OVAL", 22, 68.7])
        legacy = project_observation(data, include_oval=False)
        request = {"snapshot": data, "snapshotKind": "easyeda-observation", "target": data["target"],
                   "scope": {"id": "old", "areaNm": [[0, 0], [1, 0], [0, 1]],
                             "movableParts": [], "nets": [], "layers": ["Top"]}}
        board, outdated = _board(request, replay_snapshot_id=legacy.id)
        self.assertEqual(board.snapshot.id, legacy.id)
        self.assertTrue(outdated)
        newest, outdated = _board(request)
        self.assertFalse(outdated)
        self.assertIsInstance(newest.part("C1").pad("1").copper, Stroke)
        with self.assertRaisesRegex(ValueError, "does not match"):
            _board(request, replay_snapshot_id="wrong")

    def test_projection_does_not_invent_an_outline_from_missing_or_unsupported_objects(self):
        data = native_fixture()
        data["objects"]["polylines"]["value"][0]["path"][-2:] = [1, 0]
        with self.assertRaisesRegex(ValueError, "open"):
            project_observation(data)
        data = native_fixture()
        data["objects"]["arcs"] = {"status": "unavailable"}
        with self.assertRaisesRegex(ValueError, "unobserved"):
            project_observation(data)


if __name__ == "__main__":
    unittest.main()
