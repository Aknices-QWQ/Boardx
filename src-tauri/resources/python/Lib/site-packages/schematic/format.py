"""Lossless reader for the locally verified EDA v3 log record format."""

import json
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Record:
    kind: str
    identity: str | None
    ticket: int | None
    data: dict


@dataclass(frozen=True)
class Document:
    kind: str
    identity: str | None
    data: dict
    records: tuple[Record, ...]


def parse(source: str):
    documents = []
    header = None
    records = {}
    for line_number, line in enumerate(source.split("\n"), 1):
        line = line.strip().lstrip("\ufeff")
        if not line:
            continue
        try:
            envelope, body = line.split("||", 1)
            envelope = json.loads(envelope)
            body = body[:-1] if body.endswith("|") else body
            data = json.loads(body) if body else None
        except ValueError as exc:
            raise ValueError(f"invalid EDA record at line {line_number}: {exc}") from exc
        record = Record(envelope["type"], envelope.get("id"), envelope.get("ticket"), data)
        if record.kind == "DOCHEAD":
            if data is None:
                raise ValueError(f"empty DOCHEAD at line {line_number}")
            if header is not None:
                documents.append(Document(header.get("docType", ""), header.get("uuid"), header, tuple(records.values())))
            header, records = data, {}
        elif header is None:
            raise ValueError(f"record before DOCHEAD at line {line_number}")
        else:
            key = (record.kind, record.identity if record.identity is not None else line_number)
            if data is None:
                records.pop(key, None)
            else:
                records[key] = record
    if header is not None:
        documents.append(Document(header.get("docType", ""), header.get("uuid"), header, tuple(records.values())))
    return documents


def read(path: Path):
    return parse(path.read_text(encoding="utf-8"))
