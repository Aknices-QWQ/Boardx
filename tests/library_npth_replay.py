# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Build offline manufacturing controls from the recorded DBV NPTH archive."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from runpy import run_path
from zipfile import ZipFile, ZipInfo


SOURCE_SHA256 = "bced75851b54870d0397245a762cf1aa1efbb75af4200cba68cbe9e2e92337c8"
RECEIPT_SHA256 = "db0379186e8b1bd158520a93b5d4e1787a49af5919f4dabf4e1a2595be0cca98"
SLOT_FLASH = b"G01X185000Y-1271500D03*\n"
SOURCE_FLASHES = {
    "top-copper": ("Gerber_TopLayer.GTL", b"11", 400_000),
    "bottom-copper": ("Gerber_BottomLayer.GBL", b"10", 400_000),
    "top-mask": ("Gerber_TopSolderMaskLayer.GTS", b"11", 501_600),
    "bottom-mask": ("Gerber_BottomSolderMaskLayer.GBS", b"10", 501_600),
}


def fingerprint(path):
    return sha256(path.read_bytes()).hexdigest()


def replay(archive, receipt, directory):
    if (fingerprint(archive), fingerprint(receipt)) != (SOURCE_SHA256, RECEIPT_SHA256):
        raise ValueError("expected the original DBV NPTH capture and its readback evidence")
    audit = run_path(str(Path(__file__).with_name("library_dbv_gerber.py")))
    anchor, digest = audit["capture_evidence"](receipt)
    original = audit["verify_archive"](archive, anchor, digest, npth_fixture=True)
    expected_issues = {layer for layer, _, _ in SOURCE_FLASHES.values()}
    if original["passed"] or {m["layer"] for m in original["mismatches"]} != expected_issues:
        raise ValueError("the original capture must fail on exactly the four affected layers")

    with ZipFile(archive) as source:
        contents = {name: source.read(name) for name in source.namelist()}
    clean = contents.copy()
    for layer, aperture, _ in SOURCE_FLASHES.values():
        selection = b"G54D" + aperture + b"*\n" + SLOT_FLASH
        if contents[layer].count(SLOT_FLASH) != 1 or contents[layer].count(selection) != 1:
            raise ValueError(f"slot flash does not match the archived operation on {layer}")
        clean[layer] = contents[layer].replace(SLOT_FLASH, b"", 1)

    directory.mkdir()

    def measure_case(name, members):
        path = directory / f"{name}.zip"
        with ZipFile(path, "x") as output:
            for member, data in members.items():
                output.writestr(ZipInfo(member), data)
        report = audit["verify_archive"](path, anchor, fingerprint(path), npth_fixture=True)
        if report["npthSlot"] != original["npthSlot"] or report["layers"] != original["layers"]:
            raise ValueError(f"{name} changed the measured slot or any of the five DBV lands")
        return {"archive": path.name, "manufacturingAudit": report}

    cases = {"clean": measure_case("clean", clean)}
    if not cases["clean"]["manufacturingAudit"]["passed"]:
        raise ValueError("the synthetic no-flash control failed")
    for name, (layer, _, diameter) in SOURCE_FLASHES.items():
        case = measure_case(name, {**clean, layer: contents[layer]})
        result = case["manufacturingAudit"]
        expected = [{"layer": layer, "unexpectedArtwork": 1,
                     "unmatchedCenterAndDimensionsNm": [((1_850_000, -12_715_000), (diameter, diameter, diameter // 2))]}]
        if result["passed"] or result["mismatches"] != expected:
            raise ValueError(f"{name} was not rejected for its single restored flash")
        cases[name] = case

    if (fingerprint(archive), fingerprint(receipt)) != (SOURCE_SHA256, RECEIPT_SHA256):
        raise ValueError("the source archive or its evidence changed during replay")
    report = {"passed": True, "syntheticControls": True, "nativeManufacturingVerified": False,
              "sourceArchiveSha256": SOURCE_SHA256, "sourceReceiptSha256": RECEIPT_SHA256,
              "sourceInputsUnchanged": True, "originalManufacturingAudit": original, "controls": cases}
    path = directory / "report.json"
    path.write_bytes((json.dumps(report, indent=2) + "\n").encode("utf-8"))
    print("Original: rejected on top copper, bottom copper, top mask and bottom mask")
    print("Synthetic clean: passed; 0.500 x 1.500 mm non-plated slot and all five lands retained")
    for name in SOURCE_FLASHES:
        print(f"Synthetic {name}: rejected for exactly one restored flash")
    print(f"{path}  SHA-256 {fingerprint(path)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("output_directory", type=Path, help="new directory for synthetic ZIPs and report.json")
    args = parser.parse_args()
    replay(args.archive, args.receipt, args.output_directory)
