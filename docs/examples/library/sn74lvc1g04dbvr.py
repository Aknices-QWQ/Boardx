# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Create a draft for the TI SN74LVC1G04DBVR using its DBV0005A land-pattern drawing."""

import argparse
import json
from pathlib import Path

from boardx.library import Bundle, Device, Footprint, Source, Symbol, mm, row


DATASHEET = "https://www.ti.com/lit/ds/symlink/sn74lvc1g04.pdf"


def build(*, explicit_stencil=False):
    sources = {
        "pins": Source("pin_table", DATASHEET, "SCES214AF 2025-10", "§4 DBV top view and Pin Functions", 3),
        "body": Source("mechanical", DATASHEET, "4214839/K 2024-08", "DBV0005A A/B outline, 3.05 x 1.75 max", 34),
        "land": Source("land_pattern", DATASHEET, "4214839/K 2024-08", "DBV0005A example board layout, PCB top view", 35),
        "center": Source("formula", "Boardx example", "1", "package origin at center of drawing crosshair",
                         calculation="x=±2.6/2 mm; y=+0.95,0,-0.95 mm as numbered; same top orientation", basis=("land",)),
        "expansion": Source("formula", "Boardx example", "1", "example NSMD and stencil openings",
                            calculation="choose +0.05 mm within TI's 0.07 mm max; zero paste expansion matches p36 example; verify board vendor limits",
                            basis=("land", "stencil")),
        "stencil": Source("land_pattern", DATASHEET, "4214839/K 2024-08", "DBV0005A example stencil, 1.1 x 0.6 apertures", 36),
        "gap": Source("board_rule", "Boardx evaluation only", "1", "0.15 mm example minimum copper gap; not a production rule"),
    }
    symbol = Symbol("SN74LVC1G04")
    symbol.graphic("polygon", [(-16, -16), (-16, 16), (12, 0)], width=0.6)
    symbol.graphic("line", [(0, 16), (0, 7)], width=0.6)
    symbol.graphic("line", [(0, -16), (0, -7)], width=0.6)
    pin_table = [
        ("1", "NC", "undefined", (-40, -18), 0, 12), ("2", "A", "input", (-40, 0), 0, 24),
        ("3", "GND", "ground", (0, -36), 90, 20), ("4", "Y", "output", (40, 0), 180, 28),
        ("5", "VCC", "power", (0, 36), 270, 20),
    ]
    pins = [symbol.pin(number, name, point, inward=angle, length=length, electrical=electrical, source="pins",
                       shape="INVERTED" if name == "Y" else "NONE", role="no_connect" if name == "NC" else "signal",
                       show_name=False, number_at=(point[0] * 0.72 - 2, point[1] * 0.78 + 2))
            for number, name, electrical, point, angle, length in pin_table]
    symbol.attribute("Designator", "U?", at=(16, 18), visible=True)
    symbol.attribute("Name", "={Value}", at=(16, -24))

    footprint = Footprint("DBV0005A_TI", "DBV0005A", orientation_source="land")
    w, h = mm(1.1), mm(0.6)
    ys = [mm(y) for _, y in row(3, 0.95, axis="y")][::-1]
    rows = [("1", -1, ys[0]), ("2", -1, ys[1]), ("3", -1, ys[2]), ("4", 1, ys[2]), ("5", 1, ys[0])]
    pads = [footprint.pad(number, (side * mm(1.3), y), (w, h), shape="roundrect", corner_radius=mm(0.05),
                          source="center", mask=(mm(0.05), None), paste=(0, None), expansion_source="expansion")
            for number, side, y in rows]
    if explicit_stencil:
        # TI p36: these explicit openings are for a separate stencil export without automatic Pad flashes.
        for x, y in ((-1300000, 950000), (-1300000, 0), (-1300000, -950000), (1300000, -950000), (1300000, 950000)):
            footprint.graphic("rect", [(x - 550000, y - 300000), (x + 550000, y + 300000)],
                              width=0, corner_radius=50000, solid=True, layer="top_paste", source="stencil")
    footprint.graphic("rect", [(mm(-0.875), mm(1.525)), (mm(0.875), mm(-1.525))],
                      layer="component_shape", width=mm(0.1), source="body")
    marker = footprint.graphic("circle", [(mm(-1.65), mm(1.55)), (mm(-1.55), mm(1.55))],
                               layer="top_silk", width=mm(0.13))
    footprint.pin_one = pads[0].id
    footprint.mark = marker.id
    device = Device("SN74LVC1G04DBVR", "Texas Instruments", "SN74LVC1G04DBVR", "DBV0005A", symbol.id, footprint.id,
                    {pin.id: (pad.id,) for pin, pad in zip(pins, pads, strict=True)}, datasheet=DATASHEET,
                    description="Single inverter gate, DBV (SOT-23-5)")
    # Independent reference transcription; no coordinates taken from the generated pads.
    pin_reference = {"1": ("NC", "undefined"), "2": ("A", "input"), "3": ("GND", "ground"), "4": ("Y", "output"), "5": ("VCC", "power")}
    corners = {"1": (-1300000, 950000), "2": (-1300000, 0), "3": (-1300000, -950000),
               "4": (1300000, -950000), "5": (1300000, 950000)}
    land_reference = {number: {"center_size_nm": (*center, 1100000, 600000), "corner_radius_nm": 50000,
                              "shape": "roundrect", "rotation": 0, "layer": "top", "hole": None}
                      for number, center in corners.items()}
    return Bundle(symbol, footprint, device, sources, pin_reference, land_reference, minimum_copper_gap_nm=mm(0.15),
                  copper_gap_source="gap", expected_first_terminal="1")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--explicit-stencil", action="store_true")
    args = parser.parse_args()
    with args.output.open("x", encoding="utf-8") as file:
        json.dump(build(explicit_stencil=args.explicit_stencil).to_dict(), file, indent=2, ensure_ascii=False)
