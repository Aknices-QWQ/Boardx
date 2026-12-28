# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

"""CPU/offline example: screen mounting-path and decoupling alternatives with one declared target."""

import json

from boardx.sipi import run


def branch(node_a, node_b, resistance, inductance=0, capacitance=None):
    return {"nodes": [node_a, node_b], "rOhm": resistance, "lH": inductance, "cF": capacitance}


def main():
    # These are explicit synthetic values, not parts or measured parasitics from a real PCB.
    common = [branch("vrm", "return", .018, 6e-9), branch("vrm", "load", .012, 2e-9),
              branch("vrm", "return", .025, 1.5e-9, 47e-6)]
    cases = {
        "baseline": [],
        "remote_1u": [branch("load", "return", .025, 5e-9, 1e-6)],
        "short_loop_1u": [branch("load", "return", .018, .8e-9, 1e-6)],
        "two_short_loops": [branch("load", "return", .018, .8e-9, 1e-6), branch("load", "return", .03, .55e-9, .1e-6)],
    }
    results = []
    for name, additions in cases.items():
        # Two bias corners represent effective ceramic capacitance, separately from mounting inductance.
        scenarios = []
        for scale in (1, .6):
            capacitors = [{**item, "cF": item["cF"] * scale} for item in additions]
            model = {"source": "Boardx illustrative RLC circuit; user declares frequency band and target",
                     "referenceNode": "return", "ports": [{"nodes": ["load", "return"]}, {"nodes": ["vrm", "return"]}],
                     "branches": common + capacitors, "sweep": [20e3, 35e6, 601],
                     "target": {"source": "illustrative 30 mV for 0.3 A", "allowedRippleV": .03, "stepA": .3}}
            value = run("pdn", model)["summary"]
            scenarios.append({"effectiveCapacitanceScale": scale, **value["sampledTargetRatios"][0]})
        results.append({"name": name, "corners": scenarios, "worstSampledRatio": max(s["maxRatio"] for s in scenarios)})
    results.sort(key=lambda row: row["worstSampledRatio"])
    print(json.dumps({"rankedCandidates": results,
                      "criterion": "minimum worst sampled driving-point |Z| / target across bias corners",
                      "limitations": "Frequency-domain lumped comparison; establish actual parasitics and simulate the finite load step separately."}, indent=2))


if __name__ == "__main__":
    main()
