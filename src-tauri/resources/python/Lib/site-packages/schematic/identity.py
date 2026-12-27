"""Stable IDs; external identifiers are evidence, never graph keys."""

from collections import defaultdict
from dataclasses import asdict, dataclass

from .state import Conflict, new_id


def _freeze(value):
    if isinstance(value, dict):
        return tuple(sorted((key, _freeze(item)) for key, item in value.items()))
    if isinstance(value, (tuple, list, set, frozenset)):
        return tuple(sorted((_freeze(item) for item in value), key=repr))
    return value


@dataclass(frozen=True)
class Observation:
    native: str
    scope: str
    kind: str
    part: str = ""
    unique: str = ""
    marker: str = ""
    topology: tuple = ()
    attributes: tuple = ()

    def evidence(self):
        # Position and designator are intentionally not identity evidence.
        return (self.kind, self.scope, self.part, _freeze(self.attributes), _freeze(self.topology))


class IdentityMap:
    def __init__(self, payload=None):
        payload = payload or {}
        self.records = payload.get("records", {})
        self.aliases = payload.get("aliases", {})
        self.seeds = payload.get("seeds", {})
        self.next_short = payload.get("next_short", 1)

    def encode(self):
        return {"records": self.records, "aliases": self.aliases,
                "seeds": self.seeds, "next_short": self.next_short}

    def register(self, identity=None):
        identity = identity or new_id()
        if identity not in self.records:
            self.records[identity] = {"short": f"#{self.next_short}", "seen": None, "active": False}
            self.next_short += 1
        return identity

    def bind(self, identity, observation):
        record = self.records[self.register(identity)]
        record.update(seen=asdict(observation), active=True)

    def alias(self, name, identity):
        if not name or name.startswith("#") or identity not in self.records:
            raise ValueError("invalid alias or unknown identity")
        if self.aliases.get(name, identity) != identity:
            raise Conflict([{"alias": name, "error": "already bound"}])
        self.aliases[name] = identity

    def stable(self, identifier):
        if identifier in self.records:
            return identifier
        if identifier in self.aliases:
            return self.aliases[identifier]
        if identifier.startswith("#"):
            return next((i for i, r in self.records.items() if r["short"] == identifier), None)
        return None

    def native(self, identity):
        record = self.records[identity]
        return record["seen"]["native"] if record["active"] else None

    def stable_from_native(self, native):
        for identity, record in self.records.items():
            if record.get("active") and record.get("seen", {}).get("native") == native:
                return identity
        return None

    def reconcile(self, incoming, *, overrides=None, kinds=None):
        """Return native -> stable. Reject possible but unprovable rebindings."""
        rows = {row.native: row for row in incoming}
        if len(rows) != len(incoming):
            raise Conflict([{"error": "duplicate native key"}])
        observed_kinds = set(kinds or (row.kind for row in incoming))
        previous = {i: Observation(**r["seen"]) for i, r in self.records.items()
                    if r["seen"] and r["active"] and r["seen"]["kind"] in observed_kinds}
        result = dict(overrides or {})
        if (set(result) - rows.keys() or set(result.values()) - self.records.keys()
                or len(set(result.values())) != len(result)):
            raise ValueError("invalid identity resolution")

        def match(key, *, check=None):
            old = defaultdict(list)
            new = defaultdict(list)
            for identity, row in previous.items():
                if identity not in used and (value := key(row)) is not None:
                    old[value].append(identity)
            for native, row in rows.items():
                if native not in result and (value := key(row)) is not None:
                    new[value].append(native)
            for value, native_ids in new.items():
                choices = old[value]
                if len(choices) == len(native_ids) == 1:
                    identity, native = choices[0], native_ids[0]
                    if check is None or check(previous[identity], rows[native]):
                        result[native] = identity
                        used.add(identity)

        markers = defaultdict(list)
        for native, row in rows.items():
            if row.marker:
                markers[row.marker].append(native)
        duplicates = [{"marker": marker, "candidates": natives} for marker, natives in markers.items() if len(natives) > 1]
        if duplicates:
            raise Conflict(duplicates)
        used = set(result.values())
        for marker, (native,) in markers.items():
            record = self.records.get(marker)
            if native not in result and record and marker not in used and (
                record["seen"] is None or record["seen"]["kind"] == rows[native].kind
            ):
                result[native] = marker
                used.add(marker)
        def compatible(a, b):
            return not ((a.unique and b.unique and a.unique != b.unique) or
                        (a.marker and b.marker and a.marker != b.marker))

        match(lambda row: (row.kind, row.scope, row.native), check=compatible)
        match(lambda row: (row.kind, row.scope, row.unique) if row.unique else None, check=compatible)
        match(lambda row: (row.kind, row.scope, row.part, _freeze(row.topology))
              if row.part and row.topology else None, check=compatible)
        match(lambda row: row.evidence() if row.part and row.attributes else None, check=compatible)
        conflicts = []
        for native, row in rows.items():
            if native in result:
                continue
            candidates = [i for i, old in previous.items() if i not in used and old.kind == row.kind
                          and (old.native == row.native or (old.scope == row.scope and old.part == row.part))]
            if candidates:
                conflicts.append({"native": native, "candidates": candidates, "error": "ambiguous object identity"})
        if conflicts:
            raise Conflict(conflicts)
        for identity in previous.keys() - used:
            self.records[identity]["active"] = False
        for native, row in rows.items():
            if native not in result:
                result[native] = self.register()
            self.bind(result[native], row)
        return result
