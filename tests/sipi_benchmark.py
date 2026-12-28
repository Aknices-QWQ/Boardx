# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

"""CPU/numerical benchmark. Optional scikit-rf and openEMS run in an independent environment."""

import argparse
import ctypes as ct
import json
from pathlib import Path
import platform
import statistics
import sys
from time import perf_counter

import numpy as np
from boardx.sipi import microstrip, run

sys.path.insert(0, str(Path(__file__).resolve().parent))  # Embedded Windows Python ignores the script directory.
from test_sipi import network, line, uniform_section


def peak_memory_bytes():
    if platform.system() != "Windows":
        import resource

        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if platform.system() == "Darwin" else 1024)

    class Counters(ct.Structure):
        _fields_ = [("cb", ct.c_ulong), ("faults", ct.c_ulong)] + [(name, ct.c_size_t) for name in (
            "peak", "working", "quotaPeakPaged", "quotaPaged", "quotaPeakNonPaged", "quotaNonPaged", "pagefile", "peakPagefile")]

    counters = Counters(cb=ct.sizeof(Counters))
    current = ct.windll.kernel32.GetCurrentProcess
    current.restype = ct.c_void_p
    query = ct.windll.psapi.GetProcessMemoryInfo
    query.argtypes = (ct.c_void_p, ct.POINTER(Counters), ct.c_ulong)
    return int(counters.peak) if query(current(), ct.byref(counters), counters.cb) else None


def benchmark(repetitions):
    test_cases = {
        "line": ("channel", {"source": "ideal uniform line", "referenceOhm": 50, "bandHz": [1e6, 4e9],
                             "points": 401, "sections": [line()]}),
        "stripline_pair": ("cross_section", uniform_section(pair=True)),
        "pdn": ("pdn", network((["p", "g"], .01, 1e-6, None), (["p", "g"], .01, 0., 1e-6))),
    }
    results = []
    for name, (method, model) in test_cases.items():
        timings = []
        for _ in range(repetitions):
            start = perf_counter()
            result = run(method, model)
            timings.append(1000 * (perf_counter() - start))
        data = result["data"]
        if name == "line":
            deviation = max(abs(delay - 1e-9) for delay in data["groupDelayS21S"])
            metric = ("delay_error_s", deviation)
        elif name == "stripline_pair":
            metric = ("max_effective_er_error", max(abs(data["modes"][mode]["effectiveEr"] - 4.2) for mode in ("odd", "even")))
        else:
            f = np.array(data["frequencyHz"])
            w = 2j * np.pi * f
            expected = 1 / (1 / (.01 + w * 1e-6) + 1 / (.01 + 1 / (w * 1e-6)))
            actual = np.array(data["zRealOhm"])[:, 0, 0] + 1j * np.array(data["zImagOhm"])[:, 0, 0]
            metric = ("max_impedance_error_ohm", float(np.max(np.abs(expected - actual))))
        results.append({"case": name, "status": result["status"], "repetitions": repetitions,
                        "medianMs": statistics.median(timings), "maxMs": max(timings),
                        "processPeakWorkingSetBytesSoFar": peak_memory_bytes(), "error": dict([metric]),
                        "convergence": result["convergence"], "software": result["software"]})
    return {"platform": platform.platform(), "python": platform.python_version(), "benchmarks": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repetitions", type=int, default=5, choices=range(1, 21))
    parser.add_argument("--scikit-rf", action="store_true")
    parser.add_argument("--openems-output", type=Path, help="fresh directory for the 3D candidate run and solver data")
    parser.add_argument("--openems-via-output", type=Path, help="fresh directory for the via benchmark and raw probes")
    parser.add_argument("--openems-via-model", type=Path,
                        help="JSON request for --openems-via-output (defaults to openems_through_via.json)")
    options = parser.parse_args()
    if options.openems_via_model and not options.openems_via_output:
        parser.error("--openems-via-model requires --openems-via-output")
    measurements = benchmark(options.repetitions)
    if options.scikit_rf:
        import skrf

        sk = skrf.media.MLine(w=.00038, h=.0002, t=35e-6, ep_r=4.2, tand=0, rho=1/58e6, disp="none", diel="frequencyinvariant")
        bx = microstrip(.00038, .0002, 35e-6, 4.2)
        measurements["scikitRf"] = {"version": skrf.__version__, "boardxZOhm": bx["zOhm"],
                                     "referenceZOhm": float(sk.z0[0].real), "qualification": "same analytical model"}
    if options.openems_output:
        from boardx.sipi.fullwave import openems_microstrip

        model = {"source": "synthetic width step", "heightM": .001, "widthsM": [.0018, .0008], "lengthM": .018,
                 "referenceOhm": 50, "er": 4.2, "bandHz": [1e9, 7e9]}
        outcome = openems_microstrip(model, options.openems_output)
        (options.openems_output / "result.json").write_text(json.dumps(outcome, indent=2), encoding="utf-8")
        measurements["openEMS"] = {"convergence": outcome["convergence"], "solver": outcome["solver"],
                                    "artifact": str(options.openems_output / "result.json"),
                                    "processPeakWorkingSetBytesSoFar": peak_memory_bytes()}
    if options.openems_via_output:
        fixture = options.openems_via_model or Path(__file__).resolve().parents[1] / 'docs' / 'examples' / 'sipi' / 'openems_through_via.json'
        request = json.loads(fixture.read_text(encoding="utf-8"))
        if request.get("method") != "openems_through_via":
            parser.error("--openems-via-model must contain an openems_through_via request")
        outcome = run(request["method"], request["model"], fullwave_directory=options.openems_via_output)
        artifact = options.openems_via_output / "result.json"
        artifact.write_text(json.dumps(outcome, indent=2), encoding="utf-8")
        measurements["openEMSVia"] = {"method": request["method"], "sourceModel": str(fixture),
                                       "convergence": outcome["convergence"],
                                       "energyDecayEvidence": "verify all three native end-criteria lines in the run log",
                                       "artifact": str(artifact), "processPeakWorkingSetBytesSoFar": peak_memory_bytes()}
    print(json.dumps(measurements, indent=2))


if __name__ == "__main__":
    main()
