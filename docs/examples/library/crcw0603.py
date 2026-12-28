# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only

"""Vishay CRCW060310K0FKEA reflow lands. Pad numbers are a symmetric design convention."""

import json
from pathlib import Path
import sys

from boardx.library import Bundle, Device, Footprint, Source, Symbol, mm, row


URL = "https://www.vishay.com/docs/20035/dcrcwe3.pdf"
REV = "20035 rev 14-Apr-2026"


def build():
    sources = {
        "terminals": Source("formula", "Boardx passive numbering convention", "1", "nonpolar chip terminal identifiers",
                            calculation="assign left=1/right=2 to two identical nonpolar terminals in the drawing", basis=("body",)),
        "body": Source("mechanical", URL, REV, "CRCW0603 body L max 1.65 mm and W max 0.95 mm", 11),
        "land": Source("land_pattern", URL, REV, "Recommended solder pad dimensions, CRCW0603 reflow row", 11),
        "centers": Source("formula", "Boardx passive example", "1", "reflow only, not wave",
                          calculation="G=0.75 mm; pad length Y=0.75 mm, width X=1 mm; center spacing G+Y=1.50 mm", basis=("land",)),
        "gap": Source("board_rule", "Boardx evaluation only", "1", "0.15 mm trial minimum copper spacing"),
    }
    symbol = Symbol("CRCW0603")
    symbol.graphic("rect", [(-3, 1), (3, -1)], width=0.24)
    symbol.attribute("Designator", "R?", at=(0, 2), visible=True)
    pins = [symbol.pin(str(i), "", (x, 0), inward=angle, length=3, electrical="passive", source="terminals", show_name=False)
            for i, x, angle in ((1, -6, 0), (2, 6, 180))]
    fp = Footprint("CRCW0603_REFLOW", "CRCW0603", orientation_source="land", symmetric_passive=True)
    pads = [fp.pad(str(i), (mm(x), mm(y)), (mm(0.75), mm(1.0)), shape="rect", source="centers")
            for i, (x, y) in enumerate(row(2, 1.5), 1)]
    fp.graphic("rect", [(mm(-0.825), mm(0.475)), (mm(0.825), mm(-0.475))],
               layer="component_shape", width=mm(0.08), source="body")
    device = Device("CRCW060310K0FKEA", "Vishay", "CRCW060310K0FKEA", fp.package, symbol.id, fp.id,
                    {pin.id: (pad.id,) for pin, pad in zip(pins, pads, strict=True)}, designator="R", datasheet=URL,
                    properties={"Value": "10k", "Tolerance": "1%"})
    return Bundle(symbol, fp, device, sources, {"1": ("", "passive"), "2": ("", "passive")},
                  {"1": (-750000, 0, 750000, 1000000), "2": (750000, 0, 750000, 1000000)},
                  minimum_copper_gap_nm=mm(0.15), copper_gap_source="gap")


if __name__ == "__main__":
    with Path(sys.argv[1]).open("x", encoding="utf-8") as file:
        json.dump(build().to_dict(), file, indent=2, ensure_ascii=False)
