"""Deterministic semantic relations over stable object identities."""

from dataclasses import dataclass

from .state import Conflict


@dataclass(frozen=True)
class Relation:
    source: str
    target: str
    axis: str
    gap: float


def _point(item, name):
    box = item.geometry.get("bbox")
    if not box:
        x, y = item.geometry.get("x", 0), item.geometry.get("y", 0)
        if item.kind == "pin":
            return (x, y)
        raise ValueError("对象没有可用的完整包围盒；需要从编辑器符号几何导入后才能使用边界锚点")
    left, top, right, bottom = box
    points = {"center": ((left + right) / 2, (top + bottom) / 2),
              "left": (left, (top + bottom) / 2), "right": (right, (top + bottom) / 2),
              "top": ((left + right) / 2, top), "bottom": ((left + right) / 2, bottom),
              "top_left": (left, top), "top_right": (right, top),
              "bottom_left": (left, bottom), "bottom_right": (right, bottom)}
    try:
        return points[name]
    except KeyError as exc:
        raise ValueError(f"未知锚点: {name}") from exc


def position(state, identity, relations, seen=None):
    seen = set(seen or ())
    if identity in seen:
        raise Conflict([{"id": identity, "error": "布局约束形成循环"}])
    seen.add(identity)
    item = state.objects[identity]
    result = dict(item.geometry)
    for constraint in relations:
        if constraint.target != identity:
            continue
        source_geometry = position(state, constraint.source, relations, seen)
        if constraint.axis in {"left", "left_of"}:
            result.update(x=source_geometry["x"] - constraint.gap)
        elif constraint.axis in {"right", "right_of"}:
            result.update(x=source_geometry["x"] + constraint.gap)
        elif constraint.axis == "above":
            result.update(y=source_geometry["y"] + constraint.gap)
        elif constraint.axis in {"below", "down"}:
            result.update(y=source_geometry["y"] - constraint.gap)
        elif constraint.axis in {"align_x", "align_y"}:
            result.update(**({"y": source_geometry["y"]} if constraint.axis == "align_y"
                             else {"x": source_geometry["x"]}))
        else:
            raise ValueError(f"未知布局关系: {constraint.axis}")
    result.setdefault("x", item.geometry.get("x", 0))
    result.setdefault("y", item.geometry.get("y", 0))
    return result


def validate(relations, state):
    for item in relations:
        if item.source == item.target or item.source not in state.objects or item.target not in state.objects:
            raise Conflict([{"source": item.source, "target": item.target, "error": "约束引用缺失或自引用"}])
    for item in relations:
        position(state, item.target, relations)
