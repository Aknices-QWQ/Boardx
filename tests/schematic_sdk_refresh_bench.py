# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

"""Paired CPU benchmark of Project.refresh with the same simulated Source responses."""

import argparse
from collections import Counter
from itertools import count
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch
from uuid import UUID


REPO = Path(__file__).resolve().parents[1]
SDK = REPO / "src-tauri/resources/python/Lib/site-packages/schematic"
CASES = {
    "basic": (1, 4, 4, 6),
    "dense": (1, 24, 64, 200),
    "multisheet": (6, 24, 16, 48),
}


def record(kind, payload, identity=None):
    header = {"type": kind}
    if identity is not None:
        header["id"] = identity
    return f"{json.dumps(header)}||{json.dumps(payload)}|\n"


class FixtureSource:
    def __init__(self, project_path, shape):
        page_count, components, pins, wires = shape
        sheet_dir = project_path / "sch" / "Schematic"
        sheet_dir.mkdir(parents=True, exist_ok=True)
        self.pages = []
        self.parts = {}
        self.calls = Counter()
        for number in range(page_count):
            page = f"P{number + 1}"
            self.pages.append({"uuid": page, "name": page, "parentSchematicUuid": "schematic"})
            source = [record("DOCHEAD", {"docType": "SCH_PAGE", "uuid": page})]
            for index in range(components):
                part_id, ref = f"c{index}", f"U{number * components + index + 1}"
                x = 100 * index
                source.append(record("COMPONENT", {"x": x, "y": 0}, part_id))
                source.append(record("ATTR", {"parentId": part_id, "key": "Designator", "value": ref}, f"a{index}"))
                pin_geometry = [{"pinId": str(pin), "pinNumber": str(pin + 1), "pinName": f"IO{pin}",
                                 "x": x, "y": pin * 10, "side": "left", "length": 20} for pin in range(pins)]
                self.parts[page, part_id] = {"primitiveId": part_id, "designator": ref, "x": x, "y": 0,
                                             "pins": pin_geometry, "pinGeometry": pin_geometry}
            for index in range(wires):
                part, pin = divmod(index % (components * pins), pins)
                x, y = part * 100, pin * 10
                wire_id = f"w{index}"
                source.append(record("WIRE", {}, wire_id))
                source.append(record("ATTR", {"parentId": wire_id, "key": "NET", "value": f"NET{number}_{index}"}, f"n{index}"))
                for segment, (x1, x2) in enumerate(((x - 30, x), (x, x + 20))):
                    source.append(record("LINE", {"lineGroup": wire_id, "startX": x1, "endX": x2,
                                                   "startY": y, "endY": y, "yAxisDirection": "up"}, f"l{index}_{segment}"))
            (sheet_dir / f"{page}.esch2").write_text("".join(source), encoding="utf-8")

    def invoke(self, request):
        action = request["action"]
        self.calls[action] += 1
        if action == "project":
            return {"project": {"uuid": "synthetic", "name": "Synthetic"}, "pages": self.pages,
                    "schematics": [{"uuid": "schematic", "name": "Schematic"}]}
        if action == "get_many":
            return [{"scope": sheet["scope"], "value": self.parts[sheet["scope"], part]}
                    for sheet in request["pages"] for part in sheet["ids"]]
        raise AssertionError(f"Unexpected native action {action}")


def sample(package, case, fixture, repeats):
    sys.path.insert(0, str(package.parent))
    from schematic import IdentityMap, Project, State, state
    import schematic

    if Path(schematic.__file__).resolve().parent != package:
        raise RuntimeError("Imported SDK differs from requested variant")
    adapter = FixtureSource(fixture, CASES[case])
    project = Project.__new__(Project)
    project.root, project.project_id, project.adapter = fixture, "synthetic", adapter
    project.current, project.identity = State(), IdentityMap()
    samples_ms = []
    serial = count(1)
    def next_uuid():
        return UUID(int=next(serial))

    with patch("uuid.uuid4", next_uuid), patch.object(state, "uuid4", next_uuid):
        project.refresh()
        adapter.calls.clear()
        for _ in range(repeats):
            started = perf_counter()
            project.refresh()
            samples_ms.append((perf_counter() - started) * 1000)
    return {"samplesMs": samples_ms, "stateAndIdentityDigest": project.revision,
            "nativeCalls": dict(adapter.calls), "counts": dict(Counter(item.kind for item in project.state.objects.values()))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-sdk", type=Path, help="path to the baseline schematic Python package")
    parser.add_argument("--candidate-sdk", type=Path, default=SDK)
    parser.add_argument("--repeats", type=int, default=9)
    parser.add_argument("--sample", nargs=3, metavar=("PACKAGE", "CASE", "FIXTURE"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be positive")
    if args.sample:
        package, case, fixture = args.sample
        print(json.dumps(sample(Path(package).resolve(), case, Path(fixture), args.repeats)))
        return
    if not args.baseline_sdk:
        parser.error("--baseline-sdk is required")
    root = Path(os.environ["LOCALAPPDATA"]) / "Temp/opencode" if "LOCALAPPDATA" in os.environ else None
    with TemporaryDirectory(prefix="boardx-schematic-bench-", dir=root if root and root.is_dir() else None) as directory:
        results = {}
        for case, shape in CASES.items():
            fixture = Path(directory) / case
            runs = {}
            for name, path in (("baseline", args.baseline_sdk), ("candidate", args.candidate_sdk)):
                output = subprocess.check_output([sys.executable, "-B", __file__, "--sample", str(path), case,
                                                  str(fixture), "--repeats", str(args.repeats)], text=True)
                runs[name] = json.loads(output)
                runs[name]["p50Ms"] = median(runs[name]["samplesMs"])
            fields = ("stateAndIdentityDigest", "nativeCalls", "counts")
            if any(runs["baseline"][field] != runs["candidate"][field] for field in fields):
                raise AssertionError(f"{case}: state, identities or native call counts changed")
            results[case] = {"shape": dict(zip(("pages", "componentsPerPage", "pinsPerComponent", "wiresPerPage"), shape)), **runs}
        print(json.dumps({"kind": "simulated_source_cpu", "results": results}, indent=2))


if __name__ == "__main__":
    main()
