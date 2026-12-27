"""Deterministic, preflighted renumber plans; external changes are transactions."""

import re
from collections import Counter, defaultdict
from dataclasses import dataclass

from .state import Conflict


@dataclass(frozen=True)
class Numbering:
    start: int = 1
    step: int = 1
    order: str = "coordinate"
    locked: frozenset[str] = frozenset()
    prefix: str | None = None
    scope: str | None = None


def plan(state, options: Numbering):
    state.check()
    if options.start < 0 or options.step < 1:
        raise ValueError("起始号码必须非负，递增步长必须大于零")
    if options.order not in {"coordinate", "module", "page", "type", "custom"}:
        raise ValueError("排序方式必须是 coordinate、module、page、type 或 custom")
    components = [(identity, item) for identity, item in state.select("component")
                  if options.scope is None or item.data.get("page") == options.scope]
    locked = set(options.locked) | {identity for identity, item in components if item.metadata.get("ref_locked")}
    for identity in locked - state.objects.keys():
        raise ValueError(f"锁定对象不存在: {identity}")
    groups = defaultdict(list)
    for identity, item in components:
        ref = item.data.get("ref", "")
        match = re.fullmatch(r"([A-Za-z]+)(\d+)(?:[A-Za-z]*)", ref)
        if not match:
            raise Conflict([{"id": identity, "ref": ref, "error": "不能从当前位号推导编号前缀"}])
        prefix = (options.prefix or match.group(1)).upper()
        groups[(item.data.get("page", ""), prefix)].append((identity, item))
    changes = []
    for (page, prefix), members in groups.items():
        used = set()
        for identity, item in members:
            match = re.fullmatch(r"[A-Za-z]+(\d+)[A-Za-z]*", item.data["ref"])
            if identity in locked and match:
                used.add(int(match.group(1)))
        available = [number for number in range(options.start, options.start + options.step * (len(members) + len(used) + 20), options.step)
                     if number not in used]

        def order(item):
            x, y = item.geometry.get("x", 0), item.geometry.get("y", 0)
            if options.order == "coordinate":
                return (y, x)
            if options.order == "module":
                return (item.data.get("module", ""), y, x)
            if options.order == "page":
                return (item.data.get("page", ""), y, x)
            if options.order == "type":
                return (item.data.get("kind", prefix), y, x)
            return (item.metadata.get("numbering_key", ""), y, x)

        movable = sorted(((identity, item) for identity, item in members if identity not in locked),
                         key=lambda pair: (*order(pair[1]), pair[0]))
        if len(available) < len(movable):
            raise Conflict([{"page": page, "prefix": prefix, "error": "没有足够的可用位号"}])
        for (identity, item), number in zip(movable, available):
            target = f"{prefix}{number}"
            if target != item.data["ref"]:
                changes.append({"id": identity, "old": item.data["ref"], "new": target, "page": page})
    target_refs = [(change["page"], change["new"].upper()) for change in changes]
    if len(Counter(target_refs)) != len(target_refs):
        raise Conflict([{"error": "生成的目标位号有重复"}])
    for change in changes:
        if any(identity not in {other["id"] for other in changes} and item.data.get("page") == change["page"]
               and item.data.get("ref", "").upper() == change["new"].upper()
               for identity, item in components):
            raise Conflict([{"id": change["id"], "ref": change["new"], "error": "目标位号被未参与编号的器件占用"}])
    return changes
