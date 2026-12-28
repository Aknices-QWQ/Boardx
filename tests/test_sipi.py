# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import copy
import json
from math import log, pi, sqrt
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from scipy.constants import c, mu_0, epsilon_0
from scipy.special import ellipk

from boardx.sipi import microstrip, run
from boardx.sipi.geometry import reference_screen


def uniform_section(er=4.2, pair=False):
    h = .001
    conductors = ([{"role": "signal", "name": "P", "rectM": [-.0007, .00048, -.0002, .00052]},
                   {"role": "signal", "name": "N", "rectM": [.0002, .00048, .0007, .00052]}]
                  if pair else [{"role": "signal", "name": "P", "rectM": [-.00025, .00048, .00025, .00052]}])
    return {"heightM": h, "halfWidthM": .004, "topBoundary": "plane", "conductors": conductors,
            "strata": [{"toM": h, "source": "homogeneous verification dielectric", "er": er, "bandHz": [0, 8e9]}]}


def line(z=50, delay=5e-9, length=.2, r=0, g=0):
    return dict(lengthM=length, lHPerM=z * delay, cFPerM=delay / z, rOhmPerM=r, gSPerM=g)


def network(*branches):
    return {"branches": [{"nodes": nodes, "rOhm": r, "lH": l, "cF": c_} for nodes, r, l, c_ in branches],
            "source": "analytic test circuit", "referenceNode": "g", "ports": [{"nodes": ["p", "g"]}],
            "sweep": [1e3, 1e7, 301]}


class SignalIntegrity(unittest.TestCase):
    def test_via_fixture_rejects_an_invalid_antipad_or_reference_plane_before_launch(self):
        fixture = Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_through_via.json'
        model = json.loads(fixture.read_text(encoding="utf-8"))["model"]
        with TemporaryDirectory() as root:
            output = Path(root) / 'solver'
            with self.assertRaisesRegex(ValueError, "antipad dimensions"):
                run("openems_through_via", {**model, "antipadSideM": model["landDiameterM"]}, fullwave_directory=output)
            with self.assertRaisesRegex(ValueError, "reference plane"):
                run("openems_through_via", {**model, "referencePlaneOffsetM": .0006}, fullwave_directory=output)
            evidence = {"verifiedWindowHalfExtentsM": [.012, .003], "verifiedLaunchLengthsM": [.012, .012]}
            with self.assertRaisesRegex(ValueError, "expanded openEMS domain"):
                run("openems_through_via", {**model, "boardEvidence": evidence}, fullwave_directory=output)
            evidence = {"verifiedWindowHalfExtentsM": [.012, .005], "verifiedLaunchLengthsM": [.009, .012]}
            with self.assertRaisesRegex(ValueError, "verified launches"):
                run("openems_through_via", {**model, "boardEvidence": evidence}, fullwave_directory=output)
            self.assertFalse(output.exists())

    def test_separate_reference_via_rejects_missing_or_intersecting_stitches(self):
        fixture = Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_separate_references.json'
        model = json.loads(fixture.read_text(encoding="utf-8"))["model"]
        reference = model["separateReferences"]
        with TemporaryDirectory() as root:
            output = Path(root) / 'solver'
            with self.assertRaisesRegex(ValueError, 'explicit return stitches'):
                run("openems_through_via", {**model, "separateReferences": {**reference, "stitches": []}}, fullwave_directory=output)
            shorted = {"xyM": [0., 0.], "diameterM": .00025}
            with self.assertRaisesRegex(ValueError, 'intersects a signal antipad'):
                run("openems_through_via", {**model, "separateReferences": {**reference, "stitches": [shorted]}}, fullwave_directory=output)
            with self.assertRaisesRegex(ValueError, 'board audit'):
                run("openems_through_via", {**model, "boardEvidence": {}}, fullwave_directory=output)
            self.assertFalse(output.exists())

    def test_same_side_via_requires_a_uniform_launch_before_measurement(self):
        fixture = Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_same_side_bends.json'
        model = json.loads(fixture.read_text(encoding="utf-8"))["model"]
        references = model["separateReferences"]
        bottom = references["sameSideLaunches"][1]
        with TemporaryDirectory() as root:
            output = Path(root) / 'solver'
            for invalid in ([[0, 0], [.0022, .0003]], [[0, 0], [.001, 0], [.0005, .0002]], [[.0001, 0], [.001, 0]]):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'straighten before the port'):
                    run("openems_through_via", {**model, "separateReferences": {**references, "sameSideLaunches": [invalid, bottom]}},
                        fullwave_directory=output)
            self.assertFalse(output.exists())

    def test_intermediate_reference_planes_reject_ambiguous_z_and_unresolved_openings(self):
        fixture = Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_multilayer_bends.json'
        model = json.loads(fixture.read_text(encoding="utf-8"))["model"]
        reference = model["separateReferences"]
        layers = reference["intermediateCopper"]
        with TemporaryDirectory() as root:
            output = Path(root) / 'solver'
            cases = ((layers[::-1], 'ordered bottom to top'),
                     ([{**layers[0], "signalAntipadSideM": .0003}], 'intermediate signal antipad'),
                     ([{**layers[0], "stitchAntipadSideM": .00026}], 'does not clear the return barrel'),
                     ([{**layers[0], "signalAntipadSideM": .0018, "stitchAntipadSideM": .001}], 'antipads intersect or touch'),
                     ([{**layers[0], "signalAntipadSideM": .00164, "stitchAntipadSideM": None}], 'bonded return stitch intersects',
                      [{**reference['stitches'][0], 'xyM': [0., -.0009]}, {**reference['stitches'][1], 'xyM': [0., .0009]}]))
            for case in cases:
                invalid, message, *stitches = case
                changed = {**reference, "intermediateCopper": invalid}
                if stitches:
                    changed["stitches"] = stitches[0]
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, message):
                    run("openems_through_via", {**model, "separateReferences": changed},
                        fullwave_directory=output)
            self.assertFalse(output.exists())

    def test_plane_tiling_keeps_all_clearances_open(self):
        from boardx.sipi.fullwave import _plane_with_openings

        class Copper:
            def __init__(self):
                self.boxes = []

            def AddBox(self, start, stop, priority):
                self.boxes.append((start, stop))

        copper = Copper()
        openings = [(-.6, -.6, .6, .6), (-.24, .81, .24, 1.29), (-.24, -1.29, .24, -.81)]
        _plane_with_openings(copper, 4, 2, .15, openings)
        area = 0.
        for start, stop in copper.boxes:
            x1, y1, z = start
            x2, y2, top = stop
            self.assertEqual((z, top), (.15, .15))
            self.assertGreater(x2 - x1, 0)
            self.assertGreater(y2 - y1, 0)
            for a, b, c, d in openings:
                self.assertFalse(max(x1, a) < min(x2, c) and max(y1, b) < min(y2, d))
            area += (x2 - x1) * (y2 - y1)
        self.assertAlmostEqual(area, 32 - sum((c - a) * (d - b) for a, b, c, d in openings))

    def test_multilayer_coupon_has_six_ordered_distinct_clearance_sheets(self):
        fixture = Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_multilayer_bends.json'
        model = json.loads(fixture.read_text(encoding="utf-8"))["model"]
        layers = model["separateReferences"]["intermediateCopper"]
        positions = [row["zM"] for row in layers]
        self.assertEqual(len(layers), 6)
        self.assertTrue(all(a < b for a, b in zip(positions, positions[1:])))
        self.assertEqual(len({row["signalAntipadSideM"] for row in layers}), 6)
        self.assertEqual(sum(row["stitchAntipadSideM"] is None for row in layers), 4)
        self.assertEqual(model["bandHz"], [3e9, 15e9])

    def test_hammerstad_air_and_cross_library_value(self):
        self.assertEqual(microstrip(.001, .001, 0, 1)["effectiveEr"], 1)
        result = microstrip(.00038, .0002, 35e-6, 4.2)
        self.assertAlmostEqual(result["zOhm"], 48.92851099071136, places=10)
        self.assertAlmostEqual(result["effectiveEr"], 3.079884599420435, places=10)

    def test_synthesis_quantizes_to_declared_width_and_requires_stack_units(self):
        stack = {"unit": "mil", "layers": [{"kind": "copper", "layerId": 1, "zIndex": 1, "thickness": 1.378},
                 {"kind": "dielectric", "layerId": 361, "zIndex": 2, "thickness": 7.874},
                 {"kind": "copper", "layerId": 2, "zIndex": 3, "thickness": 1.378}]}
        line = {"PrimitiveId": "wire", "Net": "S", "Layer": 1, "LineWidth": 10,
                "StartX": 0, "StartY": 0, "EndX": 50, "EndY": 0}
        board = {"schemaVersion": 1, "units": "mil", "source": "live", "objects": {"lines": {"status": "observed", "value": [line]}},
                 "stackup": {"status": "observed", "value": stack}}
        model = {"material": {"er": 4.2, "source": "synthetic test stack", "bandHz": [0, 1e9]}, "assumeBare": True,
                 "signalLayer": 1, "referenceLayer": 2, "referenceEvidence": "synthetic continuous plane",
                 "synthesis": {"targetOhm": 50, "widthRangeM": [.0001, .001], "manufacturingPitchM": .000005}}
        result = run("microstrip", model, observation=board)["summary"]["synthesis"]
        self.assertLess(abs(result["errorOhm"]), .2)
        self.assertAlmostEqual(result["widthM"] / 5e-6, round(result["widthM"] / 5e-6))
        del stack["unit"]
        geometry = run("route", {"paths": [["wire"]]}, observation=board)
        self.assertAlmostEqual(geometry["summary"]["paths"][0]["lengthM"], .00127)
        with self.assertRaisesRegex(ValueError, "stack order and thickness"):
            run("microstrip", model, observation=board)

    def test_ideal_delay_and_load_reflection(self):
        model = {"source": "ideal TEM section", "referenceOhm": 50, "bandHz": [1e6, 8e9], "points": 161,
                 "sections": [line()], "loadOhm": 75}
        result = run("channel", model)["data"]
        s = np.array(result["sReal"]) + 1j * np.array(result["sImag"])
        f = np.array(result["frequencyHz"])
        np.testing.assert_allclose(s[:, 1, 0], np.exp(-2j * pi * f * 1e-9), atol=2e-14)
        np.testing.assert_allclose(s[:, 0, 0], 0, atol=1e-14)
        np.testing.assert_allclose(result["groupDelayS21S"], 1e-9, atol=1e-20)
        self.assertEqual(result["terminationReflection"], .2)
        model["loadOhm"] = 50
        self.assertEqual(run("channel", model)["data"]["terminationReflection"], 0)

    def test_step_and_loss(self):
        # 75-ohm quarter wave between 50-ohm ports transforms a 50-ohm load to 112.5 ohms.
        model = dict(source="quarter-wave transformer", referenceOhm=50, bandHz=[2e8, 3e8], points=3,
                     sections=[line(75)])
        result = run("channel", model)["data"]
        self.assertAlmostEqual(result["sReal"][1][0][0], (112.5 - 50) / (112.5 + 50), places=12)
        model["sections"] = [line(r=5, g=.002)]
        result = run("channel", model)["data"]
        self.assertAlmostEqual(abs(complex(result["sReal"][1][1][0], result["sImag"][1][1][0])), np.exp(-.02), places=12)
        model["sections"] = [{"lengthM": .2, "source": "analytic proportional loss", "rlgcCurve": [
            [2e8, 5, 250e-9, .002, 100e-12], [3e8, 15, 250e-9, .006, 100e-12]]}]
        result = run("channel", model)["data"]
        self.assertAlmostEqual(abs(complex(result["sReal"][1][1][0], result["sImag"][1][1][0])), np.exp(-.04), places=12)
        model["bandHz"][1] = 3.1e8
        with self.assertRaisesRegex(ValueError, "without extrapolation"):
            run("channel", model)

    def test_line_step_forward_and_reflected_wave(self):
        model = dict(source="ideal test driver and receiver", lineOhm=50, delayS=1e-9, riseS=.1e-9,
                     stepV=1, sourceOhm=50, loadOhm=75, stopS=4e-9, points=401)
        data = run("line_step", model)["data"]
        self.assertAlmostEqual(data["nearV"][150], .5)
        self.assertAlmostEqual(data["farV"][150], .6)
        self.assertAlmostEqual(data["nearV"][250], .6)
        self.assertAlmostEqual(data["tdr"][-1][1], .2)
        model["loadOhm"] = 50
        result = run("line_step", model)["data"]
        self.assertTrue(all(sample == 0 for sample in result["reflectedV"]))

    def test_homogeneous_stripline_and_pair(self):
        result = run("cross_section", uniform_section())
        self.assertTrue(result["convergence"]["withinTolerance"], result["convergence"])
        self.assertAlmostEqual(result["data"]["modes"]["single"]["effectiveEr"], 4.2, places=10)
        self.assertAlmostEqual(result["data"]["modes"]["single"]["delaySPerM"] * c, sqrt(4.2), places=10)
        result = run("cross_section", uniform_section(pair=True))
        modes = result["data"]["modes"]
        self.assertLess(modes["odd"]["zOhm"], modes["even"]["zOhm"])
        self.assertAlmostEqual(modes["differentialOhm"], 2 * modes["odd"]["zOhm"])
        channel = run("coupled_channel", {"section": uniform_section(pair=True), "channel": {
            "source": "symmetric homogeneous pair", "referenceOhm": 50, "lengthM": .05, "points": 51, "bandHz": [1e6, 4e9]}})
        s = np.array(channel["data"]["sReal"]) + 1j * np.array(channel["data"]["sImag"])
        for point in s:
            np.testing.assert_allclose(point.conj().T @ point, np.eye(4), atol=3e-12)

    def test_thin_centered_stripline_against_conformal_solution(self):
        model = uniform_section()
        model["resolution"] = 32
        model["retainPotential"] = True
        model["conductors"][0]["rectM"] = [-.00025, .0004995, .00025, .0005005]
        # Cohn limit: zero-thickness 0.5 mm strip centered between 1 mm-spaced infinite planes.
        k = 1 / np.cosh(pi * .5 / 2)
        expected = sqrt(mu_0 / epsilon_0) * ellipk(k*k) / (4 * sqrt(4.2) * ellipk(1-k*k))
        result = run("cross_section", model)
        self.assertTrue(result["convergence"]["withinTolerance"])
        self.assertLess(abs(result["data"]["modes"]["single"]["zOhm"] / expected - 1), .01)
        self.assertEqual(result["preview"]["kind"], "cross_section")
        self.assertAlmostEqual(np.max(result["data"]["electrostaticField"]["potentialVByExcitation"]), 1.)

    def test_touchstone_v1_asymmetric_port_order(self):
        params = {"source": "known numeric fixture", "deembedding": "none", "ports": [
            {"name": "left", "positive": "in", "reference": "ground"}, {"name": "right", "positive": "out", "reference": "ground"}]}
        data = run("touchstone", params, touchstone=("!comment\n# GHz S MA R 75\n1 0.1 0 0.2 90\n.3 180 .4 0\n", 2))["data"]
        self.assertAlmostEqual(data["sImag"][0][1][0], .2)
        self.assertAlmostEqual(data["sReal"][0][0][1], -.3)
        self.assertEqual(data["frequencyHz"], [1e9])
        self.assertEqual(data["referenceOhm"], 75)
        with self.assertRaisesRegex(ValueError, "2.x"):
            run("touchstone", params, touchstone=("[Version] 2.0", 2))

    def test_touchstone_mixed_mode_with_explicit_polarity(self):
        params = {"source": "known asymmetric reflection", "deembedding": "none", "ports": [
            {"name": str(i), "positive": str(i), "reference": "ground"} for i in range(1, 3)], "mixedModePairs": [[1, 2]]}
        result = run("touchstone", params, touchstone=("# GHz S RI R 50\n1 .4 0 0 0 0 0 .2 0", 2))
        mixed = result["data"]["mixedMode"]
        np.testing.assert_allclose(mixed["sReal"][0], [[.3, .1], [.1, .3]], atol=1e-14)
        self.assertEqual(mixed["referenceOhmByPort"], [100, 25])
        params["mixedModePairs"] = [[2, 1]]
        reversed_pair = run("touchstone", params, touchstone=("# GHz S RI R 50\n1 .4 0 0 0 0 0 .2 0", 2))
        np.testing.assert_allclose(reversed_pair["data"]["mixedMode"]["sReal"][0], [[.3, -.1], [-.1, .3]], atol=1e-14)

    def test_touchstone_group_delay_requires_a_supported_sampling_bound(self):
        params = {"source": "known loaded channel", "deembedding": "synthetic matched ports", "ports": [
            {"name": str(i), "positive": str(i), "reference": "ground"} for i in range(1, 3)],
            "transmission": {"from": 1, "to": 2, "maxDelayS": 2e-9}}
        file = ["# Hz S RI R 50"]
        for f in (1e6, 50e6, 80e6, 100e6):
            response = .9 * np.exp(-2j * pi * f * 1e-9)
            file.append(f"{f} 0 0 {response.real} {response.imag} 0 0 0 0")
        data = run("touchstone", params, touchstone=("\n".join(file), 2))["data"]["transmission"]
        np.testing.assert_allclose(data["groupDelayS"], 1e-9, rtol=1e-12)
        params["transmission"]["maxDelayS"] = 1e-8
        data = run("touchstone", params, touchstone=("\n".join(file), 2))["data"]["transmission"]
        self.assertNotIn("groupDelayS", data)

    def test_reference_gap(self):
        board = {"tracks": {"line": {"id": "line", "kind": "lines", "net": "D", "layer": 1, "startNm": [0, 0],
                      "endNm": [100, 0], "lengthM": 1e-7}}, "verifiedRegions": {}}
        for key, (first, last) in {"a": (-10, 40), "b": (60, 110)}.items():
            board["verifiedRegions"][key] = {"layer": 2, "net": "GND", "holesNm": [],
               "outerNm": [[first, -20], [last, -20], [last, 20], [first, 20]]}
        result = reference_screen(board, dict(referenceLayer=2, referenceNet="GND", referenceIds=["a", "b"], objectIds=["line"]))
        self.assertAlmostEqual(result["sections"][0]["uncoveredM"], 20e-9)
        self.assertFalse(result["sections"][0]["oneIslandCoversCenterline"])


class PowerIntegrity(unittest.TestCase):
    def test_explicit_coupled_thermal_resistance_and_energy(self):
        model = {"source": "known lumped thermal network", "toleranceK": 1e-8, "maxIterations": 100,
                 "electrical": {"fixed": {"s": 0}, "loads": [{"id": "load", "nodes": ["s", "p"], "amps": 2}],
                      "branches": [{"id": "R", "nodes": ["p", "s"], "ohm": .1, "thermalNode": "junction",
                                    "referenceC": 20, "tempCoeffPerK": .004}]},
                 "thermal": {"source": "ten kelvin per watt to a controlled sink", "fixedC": {"ambient": 20}, "initialC": 20,
                      "links": [{"id": "sink", "nodes": ["junction", "ambient"], "kelvinPerW": 10}]}}
        actual = run("electrothermal", model)
        delta = 2**2 * .1 * 10 / (1 - 2**2 * .1 * 10 * .004)
        self.assertAlmostEqual(actual["data"]["temperatureC"]["junction"], 20 + delta, places=7)
        self.assertEqual(actual["status"], "computed")
        self.assertAlmostEqual(actual["data"]["boundaryHeatOutW"]["ambient"], delta / 10, places=9)
        self.assertLess(actual["data"]["heatBalanceResidualW"], 1e-12)
        model["maxIterations"] = 2
        self.assertEqual(run("electrothermal", model)["status"], "sensitivity_exceeds_tolerance")

    def test_native_through_via_requires_finishing_dimensions(self):
        via = {"PrimitiveId": "via", "Net": "V", "X": 1, "Y": 2, "HoleDiameter": 12, "ViaType": 0}
        board = {"schemaVersion": 1, "units": "mil", "source": "live", "objects": {"vias": {"status": "observed", "value": [via]}}}
        model = {"objectIds": ["via"], "copper": {"conductivitySm": 58e6, "temperatureC": 20, "source": "test metal"}}
        with self.assertRaisesRegex(ValueError, "barrel dimensions"):
            run("dc_trace", model, observation=board)
        plating, hole, length = 25e-6, 300e-6, 1.6e-3
        model["barrels"] = [{"id": "via", "source": "dimensioned test coupon", "platingM": plating,
                             "finishedHoleM": hole, "lengthM": length}]
        r = run("dc_trace", model, observation=board)["data"]["branches"][0]
        self.assertAlmostEqual(r["ohm"], length / (58e6 * pi * plating * (hole + plating)), places=12)
        self.assertEqual(r["nodes"], ["V|1|25400|50800", "V|2|25400|50800"])
        via["DesignRuleBlindViaName"] = "blind"
        with self.assertRaisesRegex(ValueError, "via span"):
            run("dc_trace", model, observation=board)

    def test_multiple_supplies_loads_and_parallel_links(self):
        model = {"source": "lumped test", "fixed": {"s1": 3.3, "s2": 3.3, "g": 0},
                 "branches": [{"id": str(i), "nodes": pair, "ohm": r} for i, (pair, r) in enumerate([
                     (["s1", "p"], .2), (["s2", "p"], .2), (["p", "q"], .10), (["p", "q"], .10), (["gn", "g"], .02)])],
                 "loads": [{"id": "p", "nodes": ["p", "gn"], "amps": .5}, {"id": "q", "nodes": ["q", "gn"], "amps": 1}]}
        actual = run("dc_network", model)["data"]
        self.assertAlmostEqual(actual["loads"][1]["voltageV"], 3.3 - .1 * 1.5 - .05 - .02 * 1.5)
        self.assertAlmostEqual(actual["branches"][2]["amps"], .5)
        self.assertLess(actual["kclResidualA"], 1e-12)
        self.assertLess(actual["powerResidualW"], 1e-12)
        model["branches"].append({"nodes": ["other", "island"], "ohm": .25})
        with self.assertRaisesRegex(ValueError, "floating"):
            run("dc_network", model)

    def test_uniform_sheet_and_neck(self):
        length, width, thickness, sigma = .01, .002, 35e-6, 58e6
        model = {"cellM": .00025, "sheets": [{"id": "bar", "layer": 1, "net": "V", "source": "rectangular sheet",
                  "outerM": [[0, 0], [length, 0], [length, width], [0, width]], "thicknessM": thickness, "conductivitySm": sigma,
                  "electrodes": {"a": [[0, 0], [.000501, width]], "b": [[length - .000501, 0], [length, width]]}}],
                 "fixed": {"bar@a": 0}, "loads": [{"id": "test", "nodes": ["bar@a", "bar@b"], "amps": 1}], "checkLoadToleranceV": .0001}
        actual = run("dc_sheet", model)["data"]
        distance_between_centers = length - .001 + model["cellM"] / 2
        expected = distance_between_centers / (sigma * thickness * width)
        self.assertAlmostEqual(-actual["loads"][0]["voltageV"], expected, places=12)
        self.assertTrue(actual["convergence"]["withinTolerance"])
        narrow = copy.deepcopy(model)
        narrow["sheets"][0]["outerM"] = [[0, 0], [length, 0], [length, width], [.006, width], [.006, .001],
                                           [.004, .001], [.004, width], [0, width]]
        self.assertGreater(-run("dc_sheet", narrow)["data"]["loads"][0]["voltageV"], expected * 1.15)

    def test_rlc_antiresonance_and_transfer(self):
        params = network((["p", "g"], .001, 1e-6, None), (["p", "g"], .001, 0, 1e-6), (["p", "q"], .2, 0, None))
        params["ports"].append({"nodes": ["q", "g"]})
        params["sweep"] = [1e4, 1e6, 401]
        actual = run("pdn", params)["data"]
        f = np.array(actual["frequencyHz"])
        z = np.array(actual["zRealOhm"]) + 1j * np.array(actual["zImagOhm"])
        expected = 1 / (1 / (.001 + 2j * pi * f * 1e-6) + 1 / (.001 + 1 / (2j * pi * f * 1e-6)))
        np.testing.assert_allclose(z[:, 0, 0], expected, rtol=1e-12)
        np.testing.assert_allclose(z[:, 1, 0], expected, rtol=1e-12)
        self.assertLess(abs(log(f[np.argmax(np.abs(z[:, 0, 0]))] * 2 * pi * 1e-6)), log(f[1] / f[0]))


if __name__ == "__main__":
    unittest.main()
