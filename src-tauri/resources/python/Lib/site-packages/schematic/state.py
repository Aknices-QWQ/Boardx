"""Versioned, EDA-independent object graph and three-way merge."""

from collections import defaultdict
from copy import deepcopy
from dataclasses import asdict, dataclass, field
from uuid import uuid4


class Conflict(ValueError):
    def __init__(self, details):
        self.details = details
        super().__init__("; ".join(str(item) for item in details))


def new_id():
    return uuid4().hex


@dataclass
class Entity:
    kind: str
    data: dict = field(default_factory=dict)
    geometry: dict = field(default_factory=dict)
    links: dict = field(default_factory=dict)
    style: dict = field(default_factory=dict)
    metadata: dict = field(default_factory=dict)


@dataclass
class State:
    objects: dict[str, Entity] = field(default_factory=dict)

    def add(self, kind, **fields):
        identity = new_id()
        self.objects[identity] = Entity(kind, **fields)
        return identity

    def select(self, kind):
        return ((identity, obj) for identity, obj in self.objects.items() if obj.kind == kind)

    def encode(self):
        return {identity: asdict(obj) for identity, obj in self.objects.items()}

    @classmethod
    def decode(cls, payload):
        return cls({identity: Entity(**obj) for identity, obj in payload.items()})

    def clone(self):
        return deepcopy(self)

    def check(self):
        errors = []
        for identity, obj in self.objects.items():
            for role, targets in obj.links.items():
                for target in targets:
                    if target not in self.objects:
                        errors.append({"id": identity, "field": role, "missing": target})
        names = defaultdict(list)
        for identity, obj in self.select("component"):
            ref = obj.data.get("ref", "")
            if ref and not ref.endswith("?"):
                names[(obj.data.get("page"), ref.upper())].append(identity)
        errors.extend({"page": page, "ref": ref, "duplicate": ids}
                      for (page, ref), ids in names.items() if len(ids) > 1)
        if errors:
            raise Conflict(errors)


@dataclass
class Patch:
    revision: str
    changes: list[dict]
    conflicts: list[dict] = field(default_factory=list)

    def encode(self):
        return asdict(self)


MISSING = object()


def _public(value):
    return {"exists": False} if value is MISSING else {"exists": True, "value": value}


def _merge(base, current, desired, path, conflicts, strategies):
    if current == desired or desired == base:
        return current
    if current == base:
        return desired
    if all(isinstance(item, dict) for item in (base, current, desired)):
        result = {}
        for key in sorted(base.keys() | current.keys() | desired.keys()):
            value = _merge(base.get(key, MISSING), current.get(key, MISSING),
                           desired.get(key, MISSING), (*path, key), conflicts, strategies)
            if value is not MISSING:
                result[key] = value
        return result
    policy = strategies.get(path, strategies.get(path[:1]))
    if policy == "current":
        return current
    if policy == "desired":
        return desired
    conflicts.append({"path": list(path), "base": _public(base),
                      "current": _public(current), "desired": _public(desired)})
    return current


def plan(base, current, desired, revision, *, strategies=None):
    conflicts = []
    old = current.encode()
    merged = _merge(base.encode(), old, desired.encode(), (), conflicts, strategies or {})
    if not conflicts:
        try:
            State.decode(merged).check()
        except Conflict as exc:
            conflicts.extend(exc.details)
    changes = []

    def compare(path, before, after):
        if before == after:
            return
        if isinstance(before, dict) and isinstance(after, dict):
            for key in sorted(before.keys() | after.keys()):
                compare([*path, key], before.get(key, MISSING), after.get(key, MISSING))
        else:
            changes.append({"path": path, "before": _public(before), "after": _public(after)})

    compare([], old, merged)
    return Patch(revision, changes, conflicts)


def apply_patch(state, patch):
    if patch.conflicts:
        raise Conflict(patch.conflicts)
    tree = state.encode()
    for change in patch.changes:
        identity, *fields = change["path"]
        parent = tree
        key = identity
        for next_key in fields:
            parent = parent[key]
            key = next_key
        if _public(parent.get(key, MISSING)) != change["before"]:
            raise Conflict([{"path": change["path"], "error": "stale patch"}])
        after = change["after"]
        if after["exists"]:
            parent[key] = deepcopy(after["value"])
        else:
            del parent[key]
    result = State.decode(tree)
    result.check()
    return result
