# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only

"""Repeatable local SDK latency/accuracy smoke benchmark, without model or editor calls."""

from argparse import ArgumentParser
import json
from pathlib import Path
from runpy import run_path
from statistics import median
from time import perf_counter_ns

from boardx.library import Bundle, Device, Footprint, Source, Symbol, mm, row, validate
from boardx.library.easyeda import compile_bundle, inspect
from boardx.library.preview import footprint_svg, symbol_svg


def synthetic(side):
    src = Source("user", "Boardx synthetic fixture", "1", f"{side} by {side} ball grid, not a real device")
    symbol, footprint = Symbol(f"Grid{side}"), Footprint(f"Grid{side}", f"Grid{side}", orientation_source="dimensions")
    mapping, pins, lands = {}, {}, {}
    for i, (_, y) in enumerate(reversed(row(side, 1, axis="y"))):
        for j, (x, _) in enumerate(row(side, 1)):
            n = f"{chr(65 + i)}{j + 1}"
            pin = symbol.pin(n, n, (-5, -(i * side + j) * 2), inward=0, length=2, electrical="passive", source="dimensions")
            pad = footprint.pad(n, (mm(x), mm(y)), (mm(0.45), mm(0.45)), shape="circle", source="dimensions")
            mapping[pin.id] = (pad.id,)
            pins[n] = (n, "passive")
            lands[n] = (500_000 * (2 * j - side + 1), 500_000 * (side - 1 - 2 * i), 450_000, 450_000)
    footprint.pin_one = footprint.pads[0].id
    origin_x, origin_y = footprint.pads[0].at
    footprint.mark = footprint.graphic("circle", [(origin_x - mm(0.45), origin_y + mm(0.45)),
                                      (origin_x - mm(0.40), origin_y + mm(0.45))], layer="top_silk", width=mm(0.1)).id
    device = Device(footprint.name, "Boardx Synthetic", footprint.name, footprint.package, symbol.id, footprint.id,
                    mapping, datasheet="benchmark://synthetic")
    return Bundle(symbol, footprint, device, {"dimensions": src}, pins, lands, minimum_copper_gap_nm=mm(0.25),
                  copper_gap_source="dimensions", expected_first_terminal="A1")


def measure(fn, iterations):
    fn()
    times = []
    value = None
    for _ in range(iterations):
        start = perf_counter_ns()
        value = fn()
        times.append((perf_counter_ns() - start) / 1e6)
    return value, {"p50_ms": round(median(times), 3), "max_ms": round(max(times), 3)}


def bench(name, bundle, iterations):
    result, validation = measure(lambda: validate(bundle), iterations)
    if not result.passed:
        raise ValueError(result.to_dict())
    sources, compilation = measure(lambda: compile_bundle(bundle), iterations)
    native = "".join(sources.values())
    document, readback = measure(lambda: inspect(native), iterations)
    previews, render = measure(lambda: (*(symbol_svg(bundle.symbol, unit) for unit in bundle.symbol.units), footprint_svg(bundle.footprint)), iterations)
    assert document["documents"][0]["counts"]["PIN"] == len(bundle.symbol.pins)
    assert document["documents"][1]["counts"]["PAD"] == len(bundle.footprint.pads)
    return {"name": name, "pins": len(bundle.symbol.pins), "pads": len(bundle.footprint.pads), "passed": True,
            "native_bytes": len(native.encode()), "svg_bytes": sum(len(svg.encode()) for svg in previews), "validate": validation,
            "compile_including_validation": compilation, "source_readback": readback, "preview": render}


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--iterations", type=int, default=9, choices=range(1, 101), metavar="1..100")
    args = parser.parse_args()
    examples = Path(__file__).resolve().parents[1] / "docs/examples/library"
    cases = [(name, run_path(str(examples / file))["build"]()) for name, file in [
        ("TI SN74LVC1G04DBVR (datasheet)", "sn74lvc1g04dbvr.py"), ("Vishay CRCW0603 (datasheet)", "crcw0603.py"),
        ("TI LM358BDR (datasheet)", "lm358bdr.py")]]
    cases.extend([
             *[(f"synthetic {s}x{s} grid", synthetic(s)) for s in (2, 8, 16)]]
    )
    output = [bench(name, bundle, args.iterations) for name, bundle in cases]
    baseline = cases[0][1]
    pin = baseline.footprint.pads[0]
    baseline.footprint.edit_pad(pin.id, at=(-pin.at[0], pin.at[1]))
    rejected = validate(baseline)
    assert not rejected.passed and any(issue.code == "land_dimensions" for issue in rejected.issues)
    holdout = synthetic(2)
    fixture = json.loads((Path(__file__).parent / "fixtures/library-yzp0005-holdout.json").read_text(encoding="utf-8"))
    holdout.unresolved = {fixture["id"]: fixture["discrepancy"]}
    assert any(issue.code == "unresolved_evidence" for issue in validate(holdout).issues)
    try:
        compile_bundle(holdout)
    except ValueError as error:
        assert "unresolved_evidence" in str(error)
    else:
        raise AssertionError("conflicting source evidence must block the native compiler")
    print(json.dumps({"iterations": args.iterations, "local_only": True, "cases": output,
                      "mirror_negative_control": "rejected", "source_conflict_control": fixture["id"] + ": blocked"}, indent=2))
