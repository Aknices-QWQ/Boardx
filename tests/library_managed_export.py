# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Bind a managed DBV NPTH capture to its saved PCB before manufacturing audit."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
from re import fullmatch
from runpy import run_path
from zipfile import BadZipFile

from boardx.library.easyeda import _latest, documents


def _bounded(path, limit):
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"capture input exceeds {limit} bytes: {path.name}")
    return data


def _unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON capture key")
    return result


def _object(data):
    parsed = json.loads(data.decode("utf-8-sig"), object_pairs_hook=_unique_keys)
    if type(parsed) is not dict:
        raise ValueError("expected a JSON capture object")
    return parsed


def _saved_snapshot(manifest, project_uuid, pcb_uuid, designator):
    manifest = manifest.absolute()
    if manifest.suffix.lower() != ".eprj3" or manifest.resolve(strict=True) != manifest:
        raise ValueError("expected the registered, non-redirected .eprj3 manifest")
    manifest_bytes = _bounded(manifest, 8_000_000)
    project = _object(manifest_bytes)
    pcb = project.get("profile", {}).get("pcbs", {}).get(pcb_uuid)
    if project.get("format") != "folder" or type(pcb) is not dict or pcb.get("uuid") != pcb_uuid:
        raise ValueError("requested PCB identity does not match the project manifest")
    title = pcb.get("title", "")
    if not isinstance(title, str) or not fullmatch(r"[^<>:\"/\\|?*\x00-\x1f]{1,160}", title) or title in {".", ".."}:
        raise ValueError("unsupported PCB filename in the project manifest")
    pcb_path = manifest.parent / "pcb" / f"{title}.epcb2"
    if pcb_path.resolve(strict=True) != pcb_path:
        raise ValueError("saved PCB path is redirected")
    pcb_bytes = _bounded(pcb_path, 8_000_000)
    boards = [group for group in documents(pcb_bytes.decode("utf-8")) if group[0].data["docType"] == "PCB"]
    if len(boards) != 1 or boards[0][0].data["uuid"] != pcb_uuid:
        raise ValueError("saved PCB document identity does not match the manifest")
    active = {key: atom.data for key, atom in _latest(boards[0]).items() if atom.data != ""}
    matches = [data["parentId"] for (kind, _), data in active.items()
               if kind == "ATTR" and data.get("key") == "Designator" and data.get("value") == designator
               and ("COMPONENT", data.get("parentId")) in active]
    if len(matches) != 1 or any(kind == "DELETE_DOC" for kind, _ in active):
        raise ValueError("saved PCB does not contain one active instance of the requested designator")
    instance = active[("COMPONENT", matches[0])]
    angle = instance.get("angle")
    if type(angle) not in (int, float) or angle != 0 or any(type(instance.get(axis)) not in (int, float) for axis in ("x", "y")):
        raise ValueError("manufacturing fixture requires a saved unrotated placement")
    anchor = tuple(round(instance[axis] * 25400) for axis in ("x", "y"))
    snapshot = {"projectUuid": project_uuid, "pcbUuid": pcb_uuid, "manifestSha256": sha256(manifest_bytes).hexdigest(),
                "pcbSha256": sha256(pcb_bytes).hexdigest()}
    return snapshot, {"instanceId": matches[0], "designator": designator, "rotation": 0}, anchor


def verify_managed_export(archive, manifest, save_receipt, export_receipt, *,
                          session_id, project_uuid, pcb_uuid, capture_id, designator):
    """Check the saved capture envelope; inputs must come from a trusted capture path."""
    if (not fullmatch(r"ses_[A-Za-z0-9]+", session_id) or not fullmatch(r"[0-9a-f]{32}", capture_id)
            or not all(fullmatch(r"[0-9a-f]{16,64}", value) for value in (project_uuid, pcb_uuid)) or not designator):
        raise ValueError("expected independently selected managed session, capture, project, PCB and designator")
    snapshot, placement, anchor = _saved_snapshot(manifest, project_uuid, pcb_uuid, designator)
    saved_bytes = _bounded(save_receipt, 64_000)
    save = _object(saved_bytes)
    export = _object(_bounded(export_receipt, 64_000))
    for receipt in (save, export):
        if receipt.get("sessionId") != session_id or receipt.get("captureId") != capture_id:
            raise ValueError("managed capture or session identity mismatch")
    if save.get("kind") != "boardx-managed-pcb-save-v1" or save.get("saved") is not True or save.get("snapshot") != snapshot:
        raise ValueError("successful save receipt does not match the project and persisted PCB")
    if export.get("kind") != "boardx-managed-gerber-v1" or export.get("method") != "pcb_ManufactureData.getGerberFile/default":
        raise ValueError("expected a default native Gerber export receipt")
    save_digest = sha256(saved_bytes).hexdigest()
    if export.get("saveReceiptSha256") != save_digest:
        raise ValueError("save receipt SHA-256 mismatch")
    if export.get("before") != snapshot or export.get("after") != snapshot or export.get("placement") != placement:
        raise ValueError("export target, saved revision or PCB placement mismatch")
    raw = _bounded(archive, 2_000_000)
    digest = sha256(raw).hexdigest()
    if export.get("archive") != {"sha256": digest, "bytes": len(raw)}:
        raise ValueError("original manufacturing archive SHA-256 or size mismatch")

    audit = run_path(str(Path(__file__).with_name("library_dbv_gerber.py")))
    try:
        manufacturing = audit["verify_archive"](archive, anchor, digest, npth_fixture=True)
    except (BadZipFile, KeyError, OSError, ValueError) as error:
        manufacturing = {"passed": False, "error": str(error)}
    return {"passed": manufacturing["passed"], "captureVerified": True, "snapshot": snapshot,
            "saveReceiptSha256": save_digest, "archiveSha256": digest, "manufacturing": manufacturing}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("archive", "manifest", "save_receipt", "export_receipt"):
        parser.add_argument(name, type=Path)
    for name in ("session-id", "project-uuid", "pcb-uuid", "capture-id", "designator"):
        parser.add_argument(f"--{name}", required=True)
    try:
        result = verify_managed_export(**vars(parser.parse_args()))
    except (KeyError, TypeError, AttributeError, OSError, ValueError, OverflowError) as error:
        print(json.dumps({"passed": False, "captureVerified": False, "error": str(error)}, ensure_ascii=False, indent=2))
        raise SystemExit(2)
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if result["passed"] else 1)
