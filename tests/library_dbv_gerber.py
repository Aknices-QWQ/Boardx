# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Measure Gerber and optional NPTH drill data for the isolated DBV0005A fixture."""

import argparse
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from zipfile import ZipFile


ROUND_RECT = ("%AMRoundRect*1,1,$1,$2,$3*1,1,$1,$4,$5*1,1,$1,0-$2,0-$3*1,1,$1,0-$4,0-$5*"
              "20,1,$1,$2,$3,$4,$5,0*20,1,$1,$4,$5,0-$2,0-$3,0*20,1,$1,0-$2,0-$3,0-$4,0-$5,0*"
              "20,1,$1,0-$4,0-$5,$2,$3,0*4,1,4,$2,$3,$4,$5,0-$2,0-$3,0-$4,0-$5,$2,$3,0*%")
NUMBER = r"-?\d{1,4}(?:\.\d{1,5})?"
DRILL_DECIMAL = r"-?\d{1,4}\.\d{1,5}"
LANDS = {"1": (-1300000, 950000), "2": (-1300000, 0), "3": (-1300000, -950000),
         "4": (1300000, -950000), "5": (1300000, 950000)}
STENCIL_LAYER = "Gerber_TopPasteMaskLayer.GTP"
BOTTOM_COPPER_LAYER = "Gerber_BottomLayer.GBL"
BOTTOM_MASK_LAYER = "Gerber_BottomSolderMaskLayer.GBS"
BOTTOM_PASTE_LAYER = "Gerber_BottomPasteMaskLayer.GBP"
LAYERS = {"Gerber_TopLayer.GTL": (1100000, 600000, 50000),
          "Gerber_TopSolderMaskLayer.GTS": (1200000, 700000, 100000),
          STENCIL_LAYER: (1100000, 600000, 50000)}


def measure_layer(source, *, circular_flashes=False):
    """Return supported flashes and explicit rounded rectangles on one fixture layer."""
    lines = [s.strip() for s in source.splitlines() if s.strip() and not s.startswith("G04")]
    if lines[:2] != ["%FSLAX45Y45*%", "%MOMM*%"] or not lines or lines[-1] != "M02*":
        raise ValueError("expected metric absolute 4.5 Gerber")
    apertures = {}
    macro = False
    selected = None
    flashes, regions = [], []
    region = None
    for line in lines[2:-1]:
        if region is not None:
            if line == "G37*":
                regions.append(measure_region(region))
                region = None
            elif len(region) < 32:
                region.append(line)
            else:
                raise ValueError("manufacturing region exceeded the fixture's segment limit")
        elif line == "G36*":
            region = []
        elif line == ROUND_RECT and not macro:
            macro = True
        elif line in ("G75*", "%LPD*%"):
            continue
        elif match := re.fullmatch(r"%ADD(\d{2,4})(RoundRect|R|C),([^*]+)\*%", line):
            code, kind, arguments = match.groups()
            values = arguments.split("X")
            if code in apertures or not all(re.fullmatch(NUMBER, value) for value in values):
                raise ValueError("invalid aperture definition")
            coords = tuple(int(Decimal(value) * 1_000_000) for value in values)
            if kind == "RoundRect" and macro and len(coords) == 5:
                diameter, x1, y1, x2, y2 = coords
                if x1 != -x2 or y1 != y2 or diameter <= 0 or not x2 > 0 or not y2 > 0:
                    raise ValueError("unsupported RoundRect corner ordering")
                apertures[code] = (2 * x2 + diameter, 2 * y2 + diameter, diameter // 2)
            elif kind == "R" and len(coords) == 2 and min(coords) > 0:
                apertures[code] = (*coords, 0)
            elif kind == "C" and len(coords) == 1 and coords[0] > 0:
                apertures[code] = (coords[0], coords[0], coords[0] // 2) if circular_flashes else None
            else:
                raise ValueError("unsupported aperture")
        elif match := re.fullmatch(r"G54D(\d{2,4})\*", line):
            selected = apertures[match[1]]
        elif match := re.fullmatch(r"G01X(-?\d{1,9})Y(-?\d{1,9})D03\*", line):
            if selected is None:
                raise ValueError("unexpected non-rectangular flash")
            flashes.append(((int(match[1]) * 10, int(match[2]) * 10), selected))
        else:
            raise ValueError(f"unsupported Gerber statement: {line}")
    if region is not None:
        raise ValueError("unterminated manufacturing region")
    return flashes, regions


def measure_region(lines):
    start = re.fullmatch(r"G01X(-?\d{1,9})Y(-?\d{1,9})D02\*", lines[0]) if lines else None
    if not start:
        raise ValueError("manufacturing region has no initial move")
    first = previous = tuple(int(value) * 10 for value in start.groups())
    vertices = [first]
    edges, arcs = set(), set()
    for line in lines[1:]:
        straight = re.fullmatch(r"G01X(-?\d{1,9})Y(-?\d{1,9})D01\*", line)
        arc = re.fullmatch(r"G0([23])X(-?\d{1,9})Y(-?\d{1,9})I(-?\d{1,9})J(-?\d{1,9})D01\*", line)
        if straight:
            end = tuple(int(value) * 10 for value in straight.groups())
            if end == previous:
                continue  # EasyEDA emits duplicate linear vertices at some arc joins.
            segment = edges
            key = frozenset((previous, end))
        elif arc:
            x, y, i, j = (int(value) * 10 for value in arc.groups()[1:])
            end = (x, y)
            center = (previous[0] + i, previous[1] + j)
            u, v = (-i, -j), (x - center[0], y - center[1])
            cross = u[0] * v[1] - u[1] * v[0]
            if cross == 0 or u[0] * v[0] + u[1] * v[1] != 0 or (cross > 0) != (arc[1] == "3"):
                raise ValueError("manufacturing region contains more than a quarter turn or has inconsistent winding")
            segment = arcs
            key = (center, frozenset((previous, end)))
        else:
            raise ValueError(f"unsupported manufacturing region instruction: {line}")
        if key in segment:
            raise ValueError("manufacturing region repeats a nonzero segment")
        segment.add(key)
        vertices.append(end)
        previous = end
    if previous != first or len(edges) != 4 or len(arcs) != 4:
        raise ValueError("manufacturing region is not a closed four-corner outline")
    left, bottom = (min(point[axis] for point in vertices) for axis in (0, 1))
    right, top = (max(point[axis] for point in vertices) for axis in (0, 1))
    radius = min(center[0] for center, _ in arcs) - left
    width, height = right - left, top - bottom
    if not 0 < 2 * radius < min(width, height):
        raise ValueError("invalid rounded-rectangle radius")
    corners = ((left, bottom, 1, 1), (right, bottom, -1, 1), (right, top, -1, -1), (left, top, 1, -1))
    expected_arcs = {((x + sx * radius, y + sy * radius), frozenset(((x, y + sy * radius), (x + sx * radius, y))))
                     for x, y, sx, sy in corners}
    expected_edges = {frozenset(((left + radius, y), (right - radius, y))) for y in (bottom, top)}
    expected_edges.update(frozenset(((x, bottom + radius), (x, top - radius))) for x in (left, right))
    if arcs != expected_arcs or edges != expected_edges:
        raise ValueError("region arcs or edges do not match an axis-aligned rounded rectangle")
    return ((left + right) // 2, (bottom + top) // 2), (width, height, radius)


def contains_flash(region, flash):
    (cx, cy), (width, height, radius) = region
    (fx, fy), (fw, fh, flash_radius) = flash
    if flash_radius:
        return False
    # The farthest rectangle corner on each axis is enough because the region is centered and convex.
    dx = max(0, abs(fx - cx) + fw / 2 - (width / 2 - radius))
    dy = max(0, abs(fy - cy) + fh / 2 - (height / 2 - radius))
    return dx * dx + dy * dy <= radius * radius


def read_layer(archive, name, *, circular_flashes=False):
    if archive.namelist().count(name) != 1 or archive.getinfo(name).file_size > 50_000:
        raise ValueError(f"missing, repeated or oversized layer: {name}")
    return measure_layer(archive.read(name).decode("ascii"), circular_flashes=circular_flashes)


def capture_evidence(live_path, *, stencil_only=False):
    live = json.loads(live_path.read_text(encoding="utf-8"))
    receipt = "nativeStencil" if stencil_only else "nativeGerber"
    copies = [step["value"] for step in live["steps"] if step["ok"] and step["name"].endswith((":footprint-instance", ":footprint-netlist"))]
    if not copies or copies[-1]["rotation"] != 0:
        raise ValueError("need an unrotated native readback")
    anchor = tuple(round(value * 25400) for value in copies[-1]["anchor"])
    return anchor, live.get(receipt, {}).get("sha256")


def verify(archive_path, live_path, *, stencil_only=False, npth_fixture=False):
    anchor, digest = capture_evidence(live_path, stencil_only=stencil_only)
    return verify_archive(archive_path, anchor, digest, stencil_only=stencil_only, npth_fixture=npth_fixture)


def verify_archive(archive_path, anchor, expected_digest, *, stencil_only=False, npth_fixture=False):
    with archive_path.open("rb") as source:
        raw = source.read(2_000_001)
    if len(raw) > 2_000_000:
        raise ValueError("fixture archive exceeds the native capture size limit")
    digest = sha256(raw).hexdigest()
    if digest != expected_digest:
        raise ValueError("archive does not match the export receipt")
    tolerance = 20  # The archive's position and aperture values are quantized to 10 nm.
    measured = {}
    mismatches = []
    layers = {STENCIL_LAYER: LAYERS[STENCIL_LAYER]} if stencil_only else LAYERS
    with ZipFile(BytesIO(raw)) as archive:
        names = archive.namelist()
        drill = [name for name in names if name.upper().endswith(".DRL")]
        if not npth_fixture and drill:
            raise ValueError("unexpected drill data in this single-device SMD fixture")
        slot = None
        if npth_fixture:
            slot = verify_npth_slot(archive, anchor, tolerance)
        for name, dimensions in layers.items():
            flashes, regions = read_layer(archive, name, circular_flashes=npth_fixture)
            if regions and name != STENCIL_LAYER:
                raise ValueError(f"unexpected explicit regions on {name}")
            if stencil_only and flashes:
                raise ValueError("standalone stencil proof requires only the explicitly drawn apertures")
            used = 0
            measured[name] = {}
            for number, (dx, dy) in LANDS.items():
                center = (anchor[0] + dx, anchor[1] + dy)

                def matches_center(artwork):
                    return all(abs(a - b) <= tolerance for a, b in zip(artwork[0], center, strict=True))

                outlines = list(filter(matches_center, regions))
                local_flashes = list(filter(matches_center, flashes))
                used += len(outlines) + len(local_flashes)
                if not outlines and len(local_flashes) == 1:
                    xy, size = local_flashes[0]
                elif len(outlines) == 1 and len(local_flashes) <= 1:
                    xy, size = outlines[0]
                    if local_flashes and not contains_flash(outlines[0], local_flashes[0]):
                        mismatches.append({"layer": name, "pad": number, "unexpectedFlashNm": local_flashes[0][1]})
                else:
                    raise ValueError(f"{name} pad {number}: no unique opening at {center}")
                measured[name][number] = {"centerNm": xy, "widthHeightRadiusNm": size}
                if any(abs(a - b) > tolerance for a, b in zip(size, dimensions, strict=True)):
                    mismatches.append({"layer": name, "pad": number, "expectedNm": dimensions, "observedNm": size})
            if used != len(flashes) + len(regions):
                if not npth_fixture:
                    raise ValueError(f"unmatched manufacturing artwork on {name}")
                unmatched = [item for item in flashes + regions if not any(
                    all(abs(x - y - delta) <= tolerance for x, y, delta in zip(item[0], anchor, land, strict=True))
                    for land in LANDS.values())]
                mismatches.append({"layer": name, "unexpectedArtwork": len(flashes) + len(regions) - used,
                                   "unmatchedCenterAndDimensionsNm": unmatched})
        if npth_fixture:
            bottom_layers = [BOTTOM_COPPER_LAYER, BOTTOM_MASK_LAYER]
            if BOTTOM_PASTE_LAYER in names:
                bottom_layers.append(BOTTOM_PASTE_LAYER)
            for name in bottom_layers:
                flashes, regions = read_layer(archive, name, circular_flashes=True)
                if flashes or regions:
                    mismatches.append({"layer": name, "unexpectedArtwork": len(flashes) + len(regions),
                                       "unmatchedCenterAndDimensionsNm": flashes + regions})
    report = {"passed": not mismatches, "scope": "stencil_only" if stencil_only else "top_copper_mask_and_stencil",
              "sha256": digest, "drillFiles": len(drill), "toleranceNm": tolerance,
              "layers": measured, "mismatches": mismatches}
    if slot is not None:
        report["scope"] = "dbv_with_synthetic_npth_slot"
        report["npthSlot"] = slot
        extras = [m for m in mismatches if m["layer"] in {"Gerber_TopLayer.GTL", BOTTOM_COPPER_LAYER} and "unexpectedArtwork" in m]
        copper = [item for m in extras for item in m.get("unmatchedCenterAndDimensionsNm", [])]
        report["nonZeroExtraCopperFlashesFullyInsideDrill"] = bool(copper) and all(
            m["unexpectedArtwork"] == len(m["unmatchedCenterAndDimensionsNm"]) for m in extras
        ) and all(flash_inside_slot(item, slot, tolerance) for item in copper)
    return report


def verify_npth_slot(archive, anchor, tolerance):
    name = "Drill_NPTH_Through.DRL"
    if [file for file in archive.namelist() if file.upper().endswith(".DRL")] != [name]:
        raise ValueError("expected exactly one non-plated drill file")
    if archive.getinfo(name).file_size > 50_000:
        raise ValueError("oversized drill layer")
    lines = [line.strip() for line in archive.read(name).decode("ascii").splitlines() if line.strip()]
    comments = [line for line in lines if line.startswith(";")]
    informational = (";EasyEDA Pro Client ", ";Gerber Generator version ", ";Hole size ")
    declarations = [line for line in comments if not line.startswith(informational)]
    if declarations not in ([";TYPE=NON_PLATED"], [";TYPE=NON_PLATED", ";Layer: NPTH_Through"]):
        raise ValueError("expected unambiguous non-plated Excellon declarations")
    commands = [line for line in lines if not line.startswith(";")]
    if commands[:2] != ["M48", "METRIC,LZ,0000.00000"] or commands.count("%") != 1:
        raise ValueError("expected the fixture's metric Excellon header and one program separator")
    separator = commands.index("%")
    tools = {}
    for line in commands[2:separator]:
        match = re.fullmatch(rf"T(\d{{2}})C({DRILL_DECIMAL})", line)
        if not match or match[1] in tools or Decimal(match[2]) <= 0:
            raise ValueError("unexpected or duplicate Excellon tool definition")
        tools[match[1]] = int(Decimal(match[2]) * 1_000_000)
    body = commands[separator + 1:]
    if len(body) != 5 or body[:2] != ["G05", "G90"] or body[-1] != "M30":
        raise ValueError("expected one absolute Excellon slot with no other program commands")
    active = re.fullmatch(r"T(\d{2})", body[2])
    slot = re.fullmatch(rf"X({DRILL_DECIMAL})Y({DRILL_DECIMAL})G85X({DRILL_DECIMAL})Y({DRILL_DECIMAL})", body[3])
    if not active or active[1] not in tools or not slot:
        raise ValueError("expected one G85 slot with explicit decimal coordinates and a defined tool")
    width = tools[active[1]]
    x1, y1, x2, y2 = (int(Decimal(value) * 1_000_000) for value in slot.groups())
    endpoints = sorted(((x1, y1), (x2, y2)))
    expected = [(anchor[0], anchor[1] - 6_500_000), (anchor[0], anchor[1] - 5_500_000)]
    if width != 500_000 or x1 != x2 or any(abs(a - b) > tolerance for p, q in zip(endpoints, expected, strict=True) for a, b in zip(p, q, strict=True)):
        raise ValueError("synthetic slot does not match the independent Excellon dimensions and location")
    return {"plated": False, "widthNm": width, "lengthNm": abs(y2 - y1) + width, "toolTravelEndpointsNm": endpoints}


def flash_inside_slot(item, slot, tolerance):
    (x, y), (width, height, radius) = item
    (axis, low), (other_axis, high) = slot["toolTravelEndpointsNm"]
    if axis != other_axis or not 0 < width == height == radius * 2:
        return False
    clearance = slot["widthNm"] // 2 - radius - tolerance
    return clearance >= 0 and (x - axis) ** 2 + (y - min(max(y, low), high)) ** 2 <= clearance ** 2


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("live_evidence", type=Path)
    parser.add_argument("--stencil-only", action="store_true")
    parser.add_argument("--npth-fixture", action="store_true")
    args = parser.parse_args()
    if args.stencil_only and args.npth_fixture:
        parser.error("--npth-fixture needs the full manufacturing archive")
    report = verify(args.archive, args.live_evidence, stencil_only=args.stencil_only, npth_fixture=args.npth_fixture)
    print(json.dumps(report, indent=2))
    raise SystemExit(0 if report["passed"] else 1)
