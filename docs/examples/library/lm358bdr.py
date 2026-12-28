# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only

"""TI LM358BDR: two amplifiers and a separate supply unit, one D0008A SOIC package."""

import json
from pathlib import Path
import sys

from boardx.library import Bundle, Device, Footprint, Source, Symbol, mm, row


URL = "https://www.ti.com/lit/ds/symlink/lm358.pdf"


def build():
    sources = {
        "pins": Source("pin_table", URL, "SLOS068AB 2024-10", "Fig. 4-1 D top view and Table 4-1", 3),
        "body": Source("mechanical", URL, "4214825/C 2019-02", "D0008A A/B body maxima 5.00 x 3.98 mm", 54),
        "land": Source("land_pattern", URL, "4214825/C 2019-02", "D0008A example exposed metal land pattern, bracketed mm", 55),
        "centers": Source("formula", "Boardx D0008A example", "1", "PCB top view",
                          calculation="row spacing 5.4 mm => x=±2.7; four centered positions at 1.27 mm pitch; anticlockwise 1..8",
                          basis=("land", "pins")),
        "gap": Source("board_rule", "Boardx evaluation only", "1", "0.15 mm trial minimum copper spacing"),
    }
    sym = Symbol("LM358B", units=("A", "B", "PWR"))
    spec = {"1": ("OUT1", "output"), "2": ("IN1−", "input"), "3": ("IN1+", "input"), "4": ("V−", "power"),
            "5": ("IN2+", "input"), "6": ("IN2−", "input"), "7": ("OUT2", "output"), "8": ("V+", "power")}
    for unit, out, minus, plus in (("A", "1", "2", "3"), ("B", "7", "6", "5")):
        sym.graphic("polygon", [(-5, -5), (-5, 5), (4, 0)], unit=unit, width=0.25)
        sym.graphic("text", [(-4, 2)], unit=unit, text="−", size=1.5, width=0.2)
        sym.graphic("text", [(-4, -3)], unit=unit, text="+", size=1.5, width=0.2)
        for n, at, inward, length in ((out, (10, 0), 180, 6), (minus, (-10, 2), 0, 5), (plus, (-10, -2), 0, 5)):
            sym.pin(n, spec[n][0], at, unit=unit, inward=inward, length=length, electrical=spec[n][1], source="pins", show_name=False)
    sym.graphic("rect", [(-3, 3), (3, -3)], unit="PWR", width=0.25)
    for n, y, inward in (("8", 8, 270), ("4", -8, 90)):
        sym.pin(n, spec[n][0], (0, y), unit="PWR", inward=inward, length=5, electrical=spec[n][1], source="pins")
    fp = Footprint("D0008A_TI", "D0008A", orientation_source="land")
    ys = [mm(y) for _, y in row(4, 1.27, axis="y")][::-1]
    pads = {}
    for x, numbers in ((-2.7, "1234"), (2.7, "8765")):
        for n, y in zip(numbers, ys, strict=True):
            pads[n] = fp.pad(n, (mm(x), y), (mm(1.55), mm(0.60)), shape="roundrect", corner_radius=mm(0.05), source="centers")
    fp.pin_one = pads["1"].id
    fp.mark = fp.graphic("circle", [(mm(-2.9), mm(2.8)), (mm(-2.75), mm(2.8))], layer="top_silk", width=mm(0.12)).id
    fp.graphic("rect", [(mm(-1.99), mm(2.5)), (mm(1.99), mm(-2.5))], layer="component_shape", width=mm(0.10), source="body")
    dev = Device("LM358BDR", "Texas Instruments", "LM358BDR", fp.package, sym.id, fp.id,
                 {p.id: (pads[p.number].id,) for p in sym.pins}, datasheet=URL)
    points = {"1": (-2700000, 1905000), "2": (-2700000, 635000), "3": (-2700000, -635000), "4": (-2700000, -1905000),
              "5": (2700000, -1905000), "6": (2700000, -635000), "7": (2700000, 635000), "8": (2700000, 1905000)}
    expected = {n: {"center_size_nm": (*at, 1550000, 600000), "corner_radius_nm": 50000,
                    "shape": "roundrect", "rotation": 0, "layer": "top", "hole": None} for n, at in points.items()}
    return Bundle(sym, fp, dev, sources, spec, expected, minimum_copper_gap_nm=mm(0.15),
                  copper_gap_source="gap", expected_first_terminal="1")


if __name__ == "__main__":
    with Path(sys.argv[1]).open("x", encoding="utf-8") as file:
        json.dump(build().to_dict(), file, indent=2, ensure_ascii=False)
