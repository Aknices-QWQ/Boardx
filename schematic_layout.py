# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

"""schematic_layout — 面向 LLM 的原理图相对布局与正交走线 SDK（Python 3.10+，无第三方依赖）。

坐标系：X 向右、Y 向下、默认锚点为器件中心、顺时针旋转、整数网格。
核心语义：约束按显式优先级（priority，越大越高；同优先级后添加者胜出）求值，
依赖图存在环时抛出 ConstraintCycleError，所有约束在依赖拓扑序中确定性重算。

运行 ``python schematic_layout.py`` 生成示例原理图 SVG。
"""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass, field
import html
import math
from pathlib import Path
from typing import Any, Iterable, Iterator, Sequence

__all__ = [
    "Layout", "Component", "Group", "Anchor", "PinDef", "ComponentDef", "Wire",
    "Label", "Annotation", "Constraint", "FixedPoint", "pin", "two_pin",
    "LayoutError", "PinNotFoundError", "AmbiguousPinError", "ConstraintCycleError",
    "R", "C", "L", "D", "BASIC_DEFS", "FREEZE_PRIORITY", "svg", "demo",
]

FREEZE_PRIORITY = 1_000_000
SIDES = ("left", "right", "above", "below", "top_left", "top_right", "bottom_left", "bottom_right")
SIDE_ALIASES = {"top": "above", "bottom": "below", "left_of": "left", "right_of": "right", "above_of": "above", "below_of": "below"}
BOSS = ("left", "right", "above", "below")
CORNERS = ("top_left", "top_right", "bottom_left", "bottom_right")
NORMALS = {"left": (-1.0, 0.0), "right": (1.0, 0.0), "top": (0.0, -1.0), "bottom": (0.0, 1.0),
           "above": (0.0, -1.0), "below": (0.0, 1.0)}
ANCHOR_KINDS = ("center", "left", "right", "top", "bottom", "top_left", "top_right", "bottom_left", "bottom_right")


class LayoutError(Exception):
    """布局操作或校验失败。"""


class PinNotFoundError(LayoutError):
    """器件上不存在指定引脚。"""


class AmbiguousPinError(LayoutError):
    """引脚名称不唯一，必须使用 pin(name, index=...) 消歧。"""


class ConstraintCycleError(LayoutError):
    """布局约束存在循环依赖。"""

    def __init__(self, cycle: Sequence[str]):
        self.cycle = list(cycle)
        super().__init__("布局约束存在循环依赖: " + " -> ".join(self.cycle))


# ---------------------------------------------------------------- definitions
@dataclass(frozen=True)
class PinDef:
    name: str
    side: str = "left"
    offset: float = 0.0
    number: str = ""
    length: float = 0.0

    def __post_init__(self):
        if self.side not in ("left", "right", "top", "bottom"):
            raise LayoutError(f"未知引脚所在边: {self.side}")
        if not self.number:
            object.__setattr__(self, "number", str(self.name))

    def local_point(self, width: float, height: float) -> tuple[float, float]:
        if self.side == "left":
            return (-width / 2 - self.length, self.offset)
        if self.side == "right":
            return (width / 2 + self.length, self.offset)
        if self.side == "top":
            return (self.offset, -height / 2 - self.length)
        return (self.offset, height / 2 + self.length)

    def local_normal(self) -> tuple[float, float]:
        return NORMALS[self.side]


def pin(name: str, side: str, offset: float = 0.0, *, number: str | int | None = None, length: float = 0.0) -> PinDef:
    """便捷构造 PinDef。number 缺省等于 name。"""
    return PinDef(str(name), side, offset, "" if number is None else str(number), length)


@dataclass(frozen=True)
class ComponentDef:
    width: float
    height: float
    pins: tuple[PinDef, ...] = ()
    name: str = ""

    def __post_init__(self):
        object.__setattr__(self, "pins", tuple(self.pins))
        keys = [(str(p.name), str(p.number)) for p in self.pins]
        numbers = [n for _, n in keys]
        if len(set(numbers)) != len(numbers):
            raise LayoutError(f"器件定义 {self.name or ''} 的引脚编号不唯一")


def two_pin(name: str, width: float, height: float, a: str, b: str) -> ComponentDef:
    horizontal = width >= height
    if horizontal:
        pins = (pin(a, "left", number=a), pin(b, "right", number=b))
    else:
        pins = (pin(a, "top", number=a), pin(b, "bottom", number=b))
    return ComponentDef(width, height, pins, name)


R = two_pin("R", 12, 4, "1", "2")
C = two_pin("C", 4, 10, "1", "2")
L = two_pin("L", 12, 4, "1", "2")
D = two_pin("D", 8, 6, "A", "K")
BASIC_DEFS: dict[str, ComponentDef] = {"R": R, "C": C, "L": L, "D": D}


# ---------------------------------------------------------------- transform
def _norm_angle(angle: float) -> int:
    if not isinstance(angle, (int, float)) or float(angle) % 90 != 0:
        raise LayoutError(f"旋转角度必须是 90 的整数倍: {angle}")
    return int(angle) % 360


def _rotate_vec(x: float, y: float, angle: int) -> tuple[float, float]:
    turns = (angle // 90) % 4
    for _ in range(turns):
        # 顺时针（Y 向下）：(x, y) -> (-y, x)
        x, y = -y, x
    return x, y


def _dist(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _fmt(v: float) -> str:
    if abs(v - round(v)) < 1e-9:
        return str(int(round(v)))
    return f"{v:.3f}".rstrip("0").rstrip(".")


class Anchor:
    """动态锚点：始终引用 owner 的当前位置；附加偏移为全局坐标。"""

    __slots__ = ("owner", "kind", "pin", "dx", "dy")

    def __init__(self, owner: Component | Group, kind: str = "center", pin_def: PinDef | None = None, dx: float = 0.0, dy: float = 0.0):
        self.owner = owner
        self.kind = kind
        self.pin = pin_def
        self.dx = dx
        self.dy = dy

    def _shift(self, dx: float, dy: float) -> Anchor:
        return Anchor(self.owner, self.kind, self.pin, self.dx + dx, self.dy + dy)

    def up(self, d: float) -> Anchor:
        return self._shift(0, -d)

    def down(self, d: float) -> Anchor:
        return self._shift(0, d)

    def left(self, d: float) -> Anchor:
        return self._shift(-d, 0)

    def right(self, d: float) -> Anchor:
        return self._shift(d, 0)

    def offset(self, dx: float, dy: float) -> Anchor:
        return self._shift(dx, dy)

    def local_offset(self) -> tuple[float, float]:
        """锚点相对 owner 中心的局部偏移（不含附加偏移），用于平移无关的约束求解。"""
        bx, by = self.owner._anchor_local(self.kind, self.pin)
        return bx + self.dx, by + self.dy

    def base_offset(self) -> tuple[float, float]:
        return self.owner._anchor_local(self.kind, self.pin)

    def resolve(self) -> tuple[float, float]:
        cx, cy = self.owner._center()
        bx, by = self.owner._anchor_local(self.kind, self.pin)
        return cx + bx + self.dx, cy + by + self.dy

    @property
    def x(self) -> float:
        return self.resolve()[0]

    @property
    def y(self) -> float:
        return self.resolve()[1]

    def __repr__(self) -> str:
        what = f"pin:{self.pin.name}" if self.pin else self.kind
        return f"<Anchor {self.owner.label}.{what} @ {_fmt(self.x)},{_fmt(self.y)}>"


class Component:
    """原理图器件。位置 (x, y) 为器件中心。"""

    def __init__(self, layout: Layout, cid: str, cdef: ComponentDef, x: float = 0.0, y: float = 0.0, rotation: int = 0):
        self.layout = layout
        self.id = cid
        self.defn = cdef
        self.x = float(x)
        self.y = float(y)
        self.base_x = float(x)
        self.base_y = float(y)
        self.rotation = _norm_angle(rotation)
        self.flip_h = False   # 左右镜像（local x -> -x）
        self.flip_v = False   # 上下镜像（local y -> -y）
        self.locked = False
        self.value = ""
        self.props: dict[str, Any] = {}

    @property
    def label(self) -> str:
        return self.id

    # --- anchors
    def anchor(self, kind: str = "center") -> Anchor:
        if kind not in ANCHOR_KINDS:
            raise LayoutError(f"未知锚点: {kind}")
        return Anchor(self, kind)

    @property
    def center(self) -> Anchor:
        return Anchor(self, "center")

    @property
    def left(self) -> Anchor:
        return Anchor(self, "left")

    @property
    def right(self) -> Anchor:
        return Anchor(self, "right")

    @property
    def top(self) -> Anchor:
        return Anchor(self, "top")

    @property
    def bottom(self) -> Anchor:
        return Anchor(self, "bottom")

    def pin_anchor(self, name: str | int, index: int | None = None) -> Anchor:
        p = self.defn_pin(name, index)
        return Anchor(self, "pin", p)

    def defn_pin(self, name: str | int, index: int | None = None) -> PinDef:
        key = str(name)
        matches = [p for p in self.defn.pins if str(p.name) == key or str(p.number) == key]
        if not matches:
            raise PinNotFoundError(f"器件 {self.id} 上没有引脚 {name!r}")
        if index is None:
            if len(matches) > 1:
                names = ", ".join(f"{p.name}(#{p.number})" for p in matches)
                raise AmbiguousPinError(
                    f"器件 {self.id} 的引脚 {name!r} 不唯一: {names}；请用 pin({name!r}, index=1..{len(matches)}) 消歧")
            return matches[0]
        if not isinstance(index, int) or index < 1 or index > len(matches):
            raise PinNotFoundError(f"器件 {self.id} 的引脚 {name!r} 第 {index} 个匹配不存在（共 {len(matches)} 个）")
        return matches[index - 1]

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        defn = self.__dict__.get("defn")
        if defn is not None:
            key = name
            matches = [p for p in defn.pins if str(p.name) == key or str(p.number) == key]
            if matches:
                if len(matches) > 1:
                    raise AmbiguousPinError(
                        f"器件 {self.id} 的引脚 {name!r} 不唯一；请改用 pin({name!r}, index=...)")
                return Anchor(self, "pin", matches[0])
        raise AttributeError(f"{type(self).__name__!r} object has no attribute {name!r}")

    def __getitem__(self, key: str | int) -> Anchor:
        return self.pin_anchor(key)

    def pin(self, name: str | int, index: int | None = None) -> Anchor:
        return self.pin_anchor(name, index)

    # --- geometry
    def _half_extents(self) -> tuple[float, float]:
        w, h = self.defn.width, self.defn.height
        if (self.rotation // 90) % 2:
            return h / 2, w / 2
        return w / 2, h / 2

    def bbox(self) -> tuple[float, float, float, float]:
        hw, hh = self._half_extents()
        return self.x - hw, self.y - hh, self.x + hw, self.y + hh

    def _center(self) -> tuple[float, float]:
        return self.x, self.y

    def _transform_local(self, lx: float, ly: float) -> tuple[float, float]:
        if self.flip_h:
            lx = -lx
        if self.flip_v:
            ly = -ly
        return _rotate_vec(lx, ly, self.rotation)

    def _anchor_local(self, kind: str, pin_def: PinDef | None = None) -> tuple[float, float]:
        if pin_def is not None:
            lx, ly = pin_def.local_point(self.defn.width, self.defn.height)
            return self._transform_local(lx, ly)
        hw, hh = self._half_extents()
        table = {
            "center": (0.0, 0.0), "left": (-hw, 0.0), "right": (hw, 0.0),
            "top": (0.0, -hh), "bottom": (0.0, hh),
            "top_left": (-hw, -hh), "top_right": (hw, -hh),
            "bottom_left": (-hw, hh), "bottom_right": (hw, hh),
        }
        return table[kind]

    def pin_world(self, name: str | int, index: int | None = None) -> tuple[float, float]:
        return self.pin_anchor(name, index).resolve()

    def pin_normal(self, name: str | int, index: int | None = None) -> tuple[float, float]:
        p = self.defn_pin(name, index)
        nx, ny = p.local_normal()
        if self.flip_h:
            nx = -nx
        if self.flip_v:
            ny = -ny
        return _rotate_vec(nx, ny, self.rotation)

    def __repr__(self) -> str:
        return f"<Component {self.id} @ ({_fmt(self.x)}, {_fmt(self.y)}) rot={self.rotation}>"


class Group:
    """一组器件（可嵌套）。Group 不引入额外坐标层，其位置由成员约束整体平移驱动。"""

    def __init__(self, layout: Layout, name: str, members: Sequence[Component | Group]):
        self.layout = layout
        self.id = name
        self.members = list(members)
        self.locked = False

    @property
    def label(self) -> str:
        return self.id

    def components(self) -> list[Component]:
        out: list[Component] = []
        for m in self.members:
            if isinstance(m, Group):
                out.extend(m.components())
            else:
                out.append(m)
        return out

    def anchor(self, kind: str = "center") -> Anchor:
        if kind not in ANCHOR_KINDS:
            raise LayoutError(f"未知锚点: {kind}")
        return Anchor(self, kind)

    @property
    def center(self) -> Anchor:
        return Anchor(self, "center")

    @property
    def left(self) -> Anchor:
        return Anchor(self, "left")

    @property
    def right(self) -> Anchor:
        return Anchor(self, "right")

    @property
    def top(self) -> Anchor:
        return Anchor(self, "top")

    @property
    def bottom(self) -> Anchor:
        return Anchor(self, "bottom")

    def bbox(self) -> tuple[float, float, float, float]:
        comps = self.components()
        if not comps:
            raise LayoutError(f"Group {self.id} 没有成员器件")
        boxes = [c.bbox() for c in comps]
        return min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)

    def _center(self) -> tuple[float, float]:
        x0, y0, x1, y1 = self.bbox()
        return (x0 + x1) / 2, (y0 + y1) / 2

    def _anchor_local(self, kind: str, pin_def: PinDef | None = None) -> tuple[float, float]:
        if pin_def is not None:
            raise LayoutError("Group 不支持引脚锚点")
        x0, y0, x1, y1 = self.bbox()
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        table = {
            "center": (cx, cy), "left": (x0, cy), "right": (x1, cy),
            "top": (cx, y0), "bottom": (cx, y1),
            "top_left": (x0, y0), "top_right": (x1, y0),
            "bottom_left": (x0, y1), "bottom_right": (x1, y1),
        }
        bx, by = table[kind]
        # Anchor.resolve 会加 owner._center()，此处返回相对中心的偏移
        return bx - cx, by - cy

    def __repr__(self) -> str:
        return f"<Group {self.id} members={[m.id for m in self.members]}>"


class FixedPoint:
    """绝对坐标点，可用作约束参照。"""

    __slots__ = ("pt",)

    def __init__(self, x: float, y: float):
        self.pt = (float(x), float(y))

    def resolve(self) -> tuple[float, float]:
        return self.pt

    @property
    def x(self) -> float:
        return self.pt[0]

    @property
    def y(self) -> float:
        return self.pt[1]

    def up(self, d: float) -> FixedPoint:
        return FixedPoint(self.pt[0], self.pt[1] - d)

    def down(self, d: float) -> FixedPoint:
        return FixedPoint(self.pt[0], self.pt[1] + d)

    def left(self, d: float) -> FixedPoint:
        return FixedPoint(self.pt[0] - d, self.pt[1])

    def right(self, d: float) -> FixedPoint:
        return FixedPoint(self.pt[0] + d, self.pt[1])

    def offset(self, dx: float, dy: float) -> FixedPoint:
        return FixedPoint(self.pt[0] + dx, self.pt[1] + dy)

    def local_offset(self) -> tuple[float, float]:
        return 0.0, 0.0

    def __repr__(self) -> str:
        return f"<FixedPoint ({_fmt(self.x)}, {_fmt(self.y)})>"


@dataclass
class Constraint:
    kind: str
    target: Any
    priority: int
    seq: int
    params: dict[str, Any] = field(default_factory=dict)

    def props(self) -> tuple[str, ...]:
        if self.kind == "place":
            return ("x", "y")
        if self.kind == "beside":
            return ("x", "y")
        if self.kind in ("attach", "between"):
            return ("x", "y")
        if self.kind == "align_point":
            return (self.params["axis"],)
        if self.kind == "g_align":
            return (self.params["axis"],)
        if self.kind == "g_between":
            return (self.params["axis"],)
        raise LayoutError(f"未知约束类型: {self.kind}")

    def refs(self) -> list[Any]:
        k = self.kind
        if k == "place":
            return []
        if k == "beside":
            return [self.params["ref"]]
        if k == "attach":
            return [self.params["ref"]]
        if k == "align_point":
            return [self.params["ref"]]
        if k == "between":
            return [self.params["a"], self.params["b"]]
        if k == "g_align":
            return [self.params["ref"]]
        if k == "g_between":
            return [self.params["a"], self.params["b"]]
        return []


def _owner_components(obj: Any) -> list[Component]:
    if isinstance(obj, FixedPoint):
        return []
    if isinstance(obj, Anchor):
        obj = obj.owner
    if isinstance(obj, Component):
        return [obj]
    if isinstance(obj, Group):
        return obj.components()
    raise LayoutError(f"不能作为约束参照的对象: {obj!r}")


def _anchor_of(obj: Any, kind: str) -> Any:
    if isinstance(obj, Anchor):
        return obj
    if isinstance(obj, (Component, Group)):
        return obj.anchor(kind)
    if isinstance(obj, FixedPoint):
        return obj
    raise LayoutError(f"不能转换为锚点: {obj!r}")


class Layout:
    """原理图布局根对象。"""

    def __init__(self, grid: int = 10, title: str = "Schematic"):
        self.grid_size = grid
        self.title = title
        self.components: OrderedDict[str, Component] = OrderedDict()
        self.groups: OrderedDict[str, Group] = OrderedDict()
        self.constraints: list[Constraint] = []
        self.wires: list[Wire] = []
        self.labels: list[Label] = []
        self.annotations: list[Annotation] = []
        self._seq = 0
        self._layout_error: str | None = None

    # ------------------------------------------------------------ lookup
    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def comp(self, value: str | Component) -> Component:
        if isinstance(value, Component):
            return value
        if isinstance(value, str) and value in self.components:
            return self.components[value]
        raise LayoutError(f"未知器件: {value!r}")

    def _group(self, value: str | Group) -> Group:
        if isinstance(value, Group):
            return value
        if isinstance(value, str) and value in self.groups:
            return self.groups[value]
        raise LayoutError(f"未知模块组: {value!r}")

    def _as_comp(self, value: str | Component) -> Component:
        return self.comp(value)

    def _as_anchor(self, value: Any) -> Any:
        if isinstance(value, (Anchor, FixedPoint)):
            return value
        if isinstance(value, (Component, Group)):
            return value.anchor("center")
        if isinstance(value, (tuple, list)) and len(value) == 2:
            return FixedPoint(value[0], value[1])
        raise LayoutError(f"不能作为锚点/坐标: {value!r}")

    def _as_ref(self, value: Any) -> Any:
        return self._as_anchor(value)

    # ------------------------------------------------------------ components
    def add(
        self,
        cid: str,
        def_: str | ComponentDef | None = None,
        *,
        width: float | None = None,
        height: float | None = None,
        pins: Iterable[PinDef | Sequence[Any]] | None = None,
        x: float = 0.0,
        y: float = 0.0,
        rotation: int = 0,
        value: str = "",
        at: Any = None,
    ) -> Component:
        if cid in self.components:
            raise LayoutError(f"器件编号重复: {cid}")
        if isinstance(def_, str):
            if def_ not in BASIC_DEFS:
                raise LayoutError(f"未知内置器件类型: {def_}")
            cdef = BASIC_DEFS[def_]
        elif isinstance(def_, ComponentDef):
            cdef = def_
        elif def_ is None:
            if width is None or height is None:
                raise LayoutError("自定义器件需要 width 和 height（或传入 ComponentDef）")
            plist: list[PinDef] = []
            for p in pins or ():
                if isinstance(p, PinDef):
                    plist.append(p)
                elif len(p) == 4:
                    plist.append(pin(p[0], p[1], p[2], number=p[3]))
                elif len(p) == 5:
                    plist.append(pin(p[0], p[1], p[2], number=p[3], length=p[4]))
                else:
                    plist.append(pin(*p))
            cdef = ComponentDef(width, height, tuple(plist), "custom")
        else:
            raise LayoutError(f"无法识别的器件定义: {def_!r}")
        if at is not None:
            ax, ay = self._as_anchor(at).resolve()
            x, y = ax, ay
        comp = Component(self, cid, cdef, x, y, rotation)
        comp.value = value
        self.components[cid] = comp
        return comp

    def bbox(self, obj: Any = None) -> tuple[float, float, float, float]:
        if obj is None:
            comps = list(self.components.values())
            if not comps:
                raise LayoutError("布局为空")
            boxes = [c.bbox() for c in comps]
            return min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)
        if isinstance(obj, str) and obj in self.groups:
            return self.groups[obj].bbox()
        if isinstance(obj, Group):
            return obj.bbox()
        return self.comp(obj).bbox()

    def center(self) -> tuple[float, float]:
        x0, y0, x1, y1 = self.bbox()
        return (x0 + x1) / 2, (y0 + y1) / 2

    # ------------------------------------------------------------ constraint store / solver
    def _ensure_unlocked(self, obj: Any) -> None:
        if isinstance(obj, Anchor):
            obj = obj.owner
        if isinstance(obj, FixedPoint):
            return
        if isinstance(obj, Component):
            if obj.locked:
                raise LayoutError(f"器件 {obj.id} 已锁定，不能修改布局")
            return
        if isinstance(obj, Group):
            if obj.locked or any(c.locked for c in obj.components()):
                raise LayoutError(f"模块组 {obj.id} 已锁定，不能修改布局")
            return

    def _add_constraint(self, c: Constraint) -> None:
        self.constraints.append(c)
        try:
            self._recompute()
        except Exception:
            self.constraints.remove(c)
            try:
                self._recompute()
            except Exception:
                pass
            raise

    def _recompute(self) -> None:
        for _ in range(40):
            changed_c = self._solve_component_constraints()
            changed_g = self._solve_group_constraints()
            if not changed_c and not changed_g:
                return
        raise LayoutError("布局约束无法收敛（可能存在组循环依赖）")

    def _target_key(self, target: Any) -> Any:
        if isinstance(target, Anchor):
            target = target.owner
        if isinstance(target, Component):
            return target.id
        if isinstance(target, Group):
            return ("group", target.id)
        return ("obj", id(target))

    def _winners(self, items: Iterable[Constraint]) -> dict[tuple[Any, str], Constraint]:
        win: dict[tuple[Any, str], Constraint] = {}
        for c in items:
            for prop in c.props():
                key = (self._target_key(c.target), prop)
                cur = win.get(key)
                if cur is None or (c.priority, c.seq) > (cur.priority, cur.seq):
                    win[key] = c
        return win

    def _solve_component_constraints(self) -> bool:
        comp_constraints = [c for c in self.constraints if isinstance(c.target, (Component, Anchor))]
        win = self._winners(comp_constraints)

        # 节点为 (component_id, prop)，依赖只沿同一坐标轴传播
        nodes: list[tuple[str, str]] = []
        for cid in self.components:
            nodes.append((cid, "x"))
            nodes.append((cid, "y"))
        deps: dict[tuple[str, str], set[tuple[str, str]]] = {n: set() for n in nodes}
        active: set[tuple[str, str]] = set()
        for (tid, prop), c in win.items():
            node = (tid, prop)
            active.add(node)
            for ref in c.refs():
                for rc in _owner_components(ref):
                    if (rc.id, prop) in deps:
                        deps[node].add((rc.id, prop))
                        active.add((rc.id, prop))

        order: list[tuple[str, str]] = []
        color: dict[tuple[str, str], int] = {}
        stack: list[tuple[str, str]] = []

        def visit(n: tuple[str, str]) -> None:
            color[n] = 1
            stack.append(n)
            for d in sorted(deps.get(n, ())):
                if color.get(d, 0) == 0:
                    visit(d)
                elif color[d] == 1:
                    idx = stack.index(d)
                    cycle = [f"{cid}.{prop}" for cid, prop in stack[idx:] + [d]]
                    raise ConstraintCycleError(cycle)
            stack.pop()
            color[n] = 2
            order.append(n)

        for n in nodes:
            if n in active and color.get(n, 0) == 0:
                visit(n)

        changed = False
        for cid, prop in order:
            if (cid, prop) not in win:
                continue
            c = win[(cid, prop)]
            val = self._eval_component_constraint(c, prop)
            comp = self.components[cid]
            cur = comp.x if prop == "x" else comp.y
            if abs(val - cur) > 1e-9:
                if prop == "x":
                    comp.x = val
                else:
                    comp.y = val
                changed = True
        return changed

    def _eval_component_constraint(self, c: Constraint, prop: str) -> float:
        axis = 0 if prop == "x" else 1
        if c.kind == "place":
            return float(c.params[prop])
        if c.kind == "beside":
            target = c.target
            ref = c.params["ref"]
            tx, ty = self._beside_xy(c.params["ref"], target, c.params["side"], c.params["gap"], c.params["align"])
            return tx if prop == "x" else ty
        if c.kind == "attach":
            target: Anchor = c.target
            ref = c.params["ref"].resolve()
            off = target.local_offset()
            return ref[axis] - off[axis]
        if c.kind == "align_point":
            target: Anchor = c.target
            ref = c.params["ref"].resolve()
            off = target.local_offset()
            return ref[axis] - off[axis]
        if c.kind == "between":
            target: Anchor = c.target
            a = c.params["a"].resolve()
            b = c.params["b"].resolve()
            ratio = c.params["ratio"]
            desired = a[axis] + (b[axis] - a[axis]) * ratio
            off = target.local_offset()
            return desired - off[axis]
        raise LayoutError(f"未知约束: {c.kind}")

    def _beside_xy(self, ref: Any, target: Any, side: str, gap: float, align: str) -> tuple[float, float]:
        rbbox = self._object_bbox(ref)
        tbbox = self._object_bbox(target, relative=True)
        # tbbox 为以目标当前中心为原点时的包围盒
        thw = (tbbox[2] - tbbox[0]) / 2
        thh = (tbbox[3] - tbbox[1]) / 2
        align = {"left": "start", "top": "start", "right": "end", "bottom": "end"}.get(align, align)
        if align not in ("center", "start", "end"):
            raise LayoutError(f"align 必须是 center/start/end 之一: {align!r}")
        rx0, ry0, rx1, ry1 = rbbox
        rcx, rcy = (rx0 + rx1) / 2, (ry0 + ry1) / 2
        x = 0.0
        y = 0.0
        if side == "left":
            x = rx0 - gap - thw
            y = rcy if align == "center" else (ry0 + thh if align == "start" else ry1 - thh)
        elif side == "right":
            x = rx1 + gap + thw
            y = rcy if align == "center" else (ry0 + thh if align == "start" else ry1 - thh)
        elif side == "above":
            y = ry0 - gap - thh
            x = rcx if align == "center" else (rx0 + thw if align == "start" else rx1 - thw)
        elif side == "below":
            y = ry1 + gap + thh
            x = rcx if align == "center" else (rx0 + thw if align == "start" else rx1 - thw)
        elif side == "top_left":
            x = rx0 - gap - thw
            y = ry0 - gap - thh
        elif side == "top_right":
            x = rx1 + gap + thw
            y = ry0 - gap - thh
        elif side == "bottom_left":
            x = rx0 - gap - thw
            y = ry1 + gap + thh
        elif side == "bottom_right":
            x = rx1 + gap + thw
            y = ry1 + gap + thh
        else:
            raise LayoutError(f"未知方向: {side!r}")
        return x, y

    def _object_bbox(self, obj: Any, relative: bool = False) -> tuple[float, float, float, float]:
        if isinstance(obj, FixedPoint):
            x, y = obj.resolve()
            return x, y, x, y
        if isinstance(obj, Anchor):
            if obj.kind == "center" and not obj.pin and obj.dx == 0 and obj.dy == 0 and not relative:
                return self._object_bbox(obj.owner)
            x, y = obj.resolve()
            if isinstance(obj.owner, Component) and not obj.pin and obj.dx == 0 and obj.dy == 0:
                return obj.owner.bbox()
            return x, y, x, y
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        if isinstance(obj, Group):
            if relative:
                cx, cy = obj._center()
                x0, y0, x1, y1 = obj.bbox()
                return x0 - cx, y0 - cy, x1 - cx, y1 - cy
            return obj.bbox()
        if isinstance(obj, Component):
            if relative:
                hw, hh = obj._half_extents()
                return -hw, -hh, hw, hh
            return obj.bbox()
        raise LayoutError(f"无法计算包围盒: {obj!r}")

    def _solve_group_constraints(self) -> bool:
        gcs = [c for c in self.constraints if c.kind in ("g_align", "g_between")]
        win = self._winners(gcs)
        changed = False
        for (gid, axis_i), c in sorted(win.items(), key=lambda kv: (kv[1].priority, kv[1].seq, kv[0])):
            axis = "x" if axis_i == "x" else "y"
            idx = 0 if axis == "x" else 1
            ta: Anchor = c.params["target_anchor"]
            cur = ta.resolve()[idx]
            if c.kind == "g_align":
                desired = c.params["ref"].resolve()[idx] + c.params["offset"]
            else:
                a = c.params["a"].resolve()[idx]
                b = c.params["b"].resolve()[idx]
                ratio = c.params["ratio"]
                desired = a + (b - a) * ratio
            delta = desired - cur
            if abs(delta) > 1e-9:
                self._translate_group_axis(c.target, axis, delta)
                changed = True
        return changed

    def _translate_component(self, comp: Component, dx: float, dy: float) -> None:
        comp.base_x += dx
        comp.base_y += dy
        comp.x += dx
        comp.y += dy
        for c in self.constraints:
            if c.kind == "place" and c.target is comp:
                c.params["x"] += dx
                c.params["y"] += dy

    def _translate_group_axis(self, group: Group, axis: str, delta: float) -> None:
        for comp in group.components():
            if axis == "x":
                self._translate_component(comp, delta, 0)
            else:
                self._translate_component(comp, 0, delta)

    # ------------------------------------------------------------ constraints: placement
    def _norm_side(self, side: str) -> str:
        s = SIDE_ALIASES.get(side, side)
        if s not in SIDES:
            raise LayoutError(f"未知方向: {side!r}")
        return s

    def place(self, obj: str | Component | Group, at: Any = None, *, x: float | None = None, y: float | None = None,
              rotation: int | None = None, priority: int = 0) -> None:
        """绝对定位（可含旋转）。at 可为 (x, y) 或 Anchor；优先级低于它的相对约束会被覆盖。"""
        if isinstance(obj, Group):
            self._ensure_unlocked(obj)
            if at is None:
                if x is None or y is None:
                    raise LayoutError("place(group) 需要 at=(x,y) 或 x,y")
                at = (x, y)
            ax, ay = self._as_anchor(at).resolve()
            curx, cury = obj._center()
            self._translate_group_axis(obj, "x", ax - curx)
            self._translate_group_axis(obj, "y", ay - cury)
            self._recompute()
            return
        c = self.comp(obj)
        self._ensure_unlocked(c)
        if at is None:
            if x is None or y is None:
                raise LayoutError("place 需要 at=(x,y) 或同时提供 x 和 y")
            px, py = float(x), float(y)
        else:
            px, py = self._as_anchor(at).resolve()
        if rotation is not None:
            c.rotation = _norm_angle(rotation)
        c.base_x, c.base_y = px, py
        cons = Constraint("place", c, priority, self._next_seq(), {"x": float(px), "y": float(py)})
        self._add_constraint(cons)

    def move(self, obj: str | Component | Group, dx: float = 0, dy: float = 0) -> None:
        """平移自由器件/绝对定位根，依赖它们的约束会自动跟随。受相对约束的轴会被重新计算覆盖。"""
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        self._ensure_unlocked(obj)
        comps = obj.components() if isinstance(obj, Group) else [obj]
        for c in comps:
            self._translate_component(c, dx, dy)
        self._recompute()

    def _beside_group_constraints(self, group: Group, ref: Any, side: str, gap: float, align: str, priority: int) -> list[Constraint]:
        align = {"left": "start", "top": "start", "right": "end", "bottom": "end"}.get(align, align)
        if align not in ("center", "start", "end"):
            raise LayoutError(f"align 必须是 center/start/end 之一: {align!r}")
        ref_parts = set(id(c) for c in _owner_components(ref))
        own = set(id(c) for c in group.components())
        if isinstance(ref, Group) and ref is group or (ref_parts & own):
            raise ConstraintCycleError([group.id, group.id])
        out: list[Constraint] = []
        def ra(kind: str) -> Any:
            if isinstance(ref, FixedPoint):
                return ref
            if isinstance(ref, (Component, Group)):
                return ref.anchor(kind)
            raise LayoutError("模块组相对定位的参照必须是器件或模块组")
        def add(axis: str, tk: str, rk: str, offset: float = 0.0) -> None:
            out.append(Constraint("g_align", group, priority, self._next_seq(), {
                "target_anchor": group.anchor(tk), "ref": ra(rk), "offset": offset, "axis": axis}))
        # X 轴
        if side in ("left", "top_left", "bottom_left"):
            add("x", "right", "left", -gap)
        elif side in ("right", "top_right", "bottom_right"):
            add("x", "left", "right", gap)
        else:  # above / below -> 按 align 对齐 X
            if align == "center":
                add("x", "center", "center")
            elif align == "start":
                add("x", "left", "left")
            else:
                add("x", "right", "right")
        # Y 轴
        if side in ("above", "top_left", "top_right"):
            add("y", "bottom", "top", -gap)
        elif side in ("below", "bottom_left", "bottom_right"):
            add("y", "top", "bottom", gap)
        else:  # left / right -> 按 align 对齐 Y
            if align == "center":
                add("y", "center", "center")
            elif align == "start":
                add("y", "top", "top")
            else:
                add("y", "bottom", "bottom")
        return out

    def beside(self, target: str | Component | Group, ref: Any, side: str, *, gap: float = 4,
               align: str = "center", priority: int = 0) -> None:
        side = self._norm_side(side)
        if isinstance(target, str):
            target = self.groups[target] if target in self.groups else self.comp(target)
        self._ensure_unlocked(target)
        if isinstance(target, Group):
            new = self._beside_group_constraints(target, ref, side, gap, align, priority)
            for c in new:
                self._add_constraint(c)
            return
        comp = target
        cons = Constraint("beside", comp, priority, self._next_seq(), {
            "ref": ref, "side": side, "gap": float(gap), "align": align})
        self._add_constraint(cons)

    def left_of(self, target: str | Component | Group, ref: Any, gap: float = 4, *, align: str = "center", priority: int = 0) -> None:
        self.beside(target, ref, "left", gap=gap, align=align, priority=priority)

    def right_of(self, target: str | Component | Group, ref: Any, gap: float = 4, *, align: str = "center", priority: int = 0) -> None:
        self.beside(target, ref, "right", gap=gap, align=align, priority=priority)

    def above(self, target: str | Component | Group, ref: Any, gap: float = 4, *, align: str = "center", priority: int = 0) -> None:
        self.beside(target, ref, "above", gap=gap, align=align, priority=priority)

    def below(self, target: str | Component | Group, ref: Any, gap: float = 4, *, align: str = "center", priority: int = 0) -> None:
        self.beside(target, ref, "below", gap=gap, align=align, priority=priority)

    # 兼容别名
    above_of = above
    below_of = below
    left = left_of
    right = right_of

    def attach(self, target: Any, to: Any, *, priority: int = 0) -> None:
        """把目标的锚点（通常是引脚）附着到参照锚点；只约束位置，不改变旋转。"""
        ta = self._as_anchor(target)
        if isinstance(ta, FixedPoint):
            raise LayoutError("attach 的目标不能是绝对坐标点")
        if not isinstance(ta.owner, Component):
            raise LayoutError("attach 只能作用于器件锚点（模块组请使用 group 相对约束）")
        self._ensure_unlocked(ta.owner)
        ref = self._as_ref(to)
        cons = Constraint("attach", ta, priority, self._next_seq(), {"ref": ref})
        self._add_constraint(cons)

    def _flatten_items(self, items: Sequence[Any]) -> list[Any]:
        if len(items) == 1 and isinstance(items[0], (list, tuple)) and not (
                len(items[0]) == 2 and all(isinstance(v, (int, float)) for v in items[0])):
            return list(items[0])
        return list(items)

    def _align_one(self, target: Any, ref_anchor: Any, axis: str, kind: str, priority: int) -> None:
        if isinstance(target, str):
            target = self.groups[target] if target in self.groups else self.comp(target)
        if isinstance(target, Anchor):
            ta = target
        elif isinstance(target, (Component, Group)):
            ta = target.anchor(kind)
        else:
            raise LayoutError(f"align 目标不支持: {target!r}")
        target_obj = ta.owner
        self._ensure_unlocked(target_obj)
        if isinstance(target_obj, Group):
            self._check_group_ref(target_obj, [ref_anchor])
            cons = Constraint("g_align", target_obj, priority, self._next_seq(), {
                "target_anchor": ta, "ref": ref_anchor, "offset": 0.0, "axis": axis})
        else:
            cons = Constraint("align_point", ta, priority, self._next_seq(), {"ref": ref_anchor, "axis": axis})
        self._add_constraint(cons)

    def _align(self, items: Sequence[Any], reference: Any, axis: str, kind: str, priority: int) -> None:
        its = self._flatten_items(items)
        if reference is None:
            if len(its) < 2:
                raise LayoutError("align 至少需要两个对象，或显式提供 reference=")
            reference = its[0]
            targets = its[1:]
        else:
            targets = its
        if isinstance(reference, Anchor):
            ref_anchor = reference
        elif isinstance(reference, FixedPoint):
            ref_anchor = reference
        elif isinstance(reference, (Component, Group)):
            ref_anchor = reference.anchor(kind)
        else:
            raise LayoutError(f"align 参照不支持: {reference!r}")
        if len(targets) == 0:
            raise LayoutError("align 没有需要移动的目标对象")
        for t in targets:
            self._align_one(t, ref_anchor, axis, kind, priority)

    def align_x(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "x", "center", priority)

    def align_y(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "y", "center", priority)

    def align_left(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "x", "left", priority)

    def align_right(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "x", "right", priority)

    def align_top(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "y", "top", priority)

    def align_bottom(self, *items: Any, reference: Any = None, priority: int = 0) -> None:
        self._align(items, reference, "y", "bottom", priority)

    def _check_group_ref(self, group: Group, refs: Sequence[Any]) -> None:
        own = set(id(c) for c in group.components())
        for r in refs:
            if r is group:
                raise ConstraintCycleError([group.id, group.id])
            for c in _owner_components(r):
                if id(c) in own:
                    raise ConstraintCycleError([group.id, c.id, group.id])

    def between(self, target: Any, a: Any, b: Any, ratio: float = 0.5, *, priority: int = 0) -> None:
        """将目标中心（或指定锚点）放在 a 与 b 的连线上，ratio=0 在 a，1 在 b。"""
        if not (0.0 <= float(ratio) <= 1.0):
            raise LayoutError("ratio 必须在 0 到 1 之间")
        if isinstance(target, str):
            target = self.groups[target] if target in self.groups else self.comp(target)
        if isinstance(target, FixedPoint):
            raise LayoutError("between 的目标不能是绝对坐标点")
        ta = target if isinstance(target, Anchor) else target.center if isinstance(target, (Component, Group)) else self._as_anchor(target)
        a_ref, b_ref = self._as_ref(a), self._as_ref(b)
        owner = ta.owner
        self._ensure_unlocked(owner)
        if isinstance(owner, Group):
            self._check_group_ref(owner, [a_ref, b_ref])
            for axis in ("x", "y"):
                self._add_constraint(Constraint("g_between", owner, priority, self._next_seq(), {
                    "target_anchor": ta, "a": a_ref, "b": b_ref, "ratio": float(ratio), "axis": axis}))
        else:
            self._add_constraint(Constraint("between", ta, priority, self._next_seq(), {
                "a": a_ref, "b": b_ref, "ratio": float(ratio)}))

    # ------------------------------------------------------------ constraints: layout patterns
    def _attach_center(self, item: Any, at: Any, priority: int) -> None:
        if isinstance(item, str):
            item = self.groups[item] if item in self.groups else self.comp(item)
        if isinstance(item, Group):
            self._ensure_unlocked(item)
            ref = self._as_ref(at)
            self._check_group_ref(item, [ref])
            for axis in ("x", "y"):
                self._add_constraint(Constraint("g_align", item, priority, self._next_seq(), {
                    "target_anchor": item.center, "ref": ref, "offset": 0.0, "axis": axis}))
        else:
            self.attach(item.center if isinstance(item, Component) else item, at, priority=priority)

    def row(self, items: Sequence[Any], *, start: Any = None, gap: float = 3, priority: int = 0) -> None:
        its = self._flatten_items((items,))
        if not its:
            raise LayoutError("row 需要至少一个对象")
        if start is not None:
            self._attach_center(its[0], start, priority)
        for prev, cur in zip(its, its[1:]):
            self.beside(cur, prev, "right", gap=gap, align="center", priority=priority)

    def column(self, items: Sequence[Any], *, start: Any = None, gap: float = 3, priority: int = 0) -> None:
        its = self._flatten_items((items,))
        if not its:
            raise LayoutError("column 需要至少一个对象")
        if start is not None:
            self._attach_center(its[0], start, priority)
        for prev, cur in zip(its, its[1:]):
            self.beside(cur, prev, "below", gap=gap, align="center", priority=priority)

    def distribute_x(self, items: Sequence[Any], *, gap: float = 4, start: Any = None, end: Any = None, priority: int = 0) -> None:
        its = self._flatten_items((items,))
        if len(its) < 2:
            raise LayoutError("distribute_x 需要至少两个对象")
        if start is not None and end is not None:
            sa, ea = self._as_ref(start), self._as_ref(end)
            n = len(its)
            self._attach_center(its[0], sa, priority)
            self._attach_center(its[-1], ea, priority)
            for i, item in enumerate(its[1:-1], start=1):
                self.between(item, sa, ea, ratio=i / (n - 1), priority=priority)
        elif start is not None:
            self._attach_center(its[0], start, priority)
            for prev, cur in zip(its, its[1:]):
                self.beside(cur, prev, "right", gap=gap, align="center", priority=priority)
        elif end is not None:
            self._attach_center(its[-1], end, priority)
            for cur, nxt in zip(reversed(its[:-1]), reversed(its[1:])):
                self.beside(cur, nxt, "left", gap=gap, align="center", priority=priority)
        else:
            for prev, cur in zip(its, its[1:]):
                self.beside(cur, prev, "right", gap=gap, align="center", priority=priority)

    def distribute_y(self, items: Sequence[Any], *, gap: float = 4, start: Any = None, end: Any = None, priority: int = 0) -> None:
        its = self._flatten_items((items,))
        if len(its) < 2:
            raise LayoutError("distribute_y 需要至少两个对象")
        if start is not None and end is not None:
            sa, ea = self._as_ref(start), self._as_ref(end)
            n = len(its)
            self._attach_center(its[0], sa, priority)
            self._attach_center(its[-1], ea, priority)
            for i, item in enumerate(its[1:-1], start=1):
                self.between(item, sa, ea, ratio=i / (n - 1), priority=priority)
        elif start is not None:
            self._attach_center(its[0], start, priority)
            for prev, cur in zip(its, its[1:]):
                self.beside(cur, prev, "below", gap=gap, align="center", priority=priority)
        elif end is not None:
            self._attach_center(its[-1], end, priority)
            for cur, nxt in zip(reversed(its[:-1]), reversed(its[1:])):
                self.beside(cur, nxt, "above", gap=gap, align="center", priority=priority)
        else:
            for prev, cur in zip(its, its[1:]):
                self.beside(cur, prev, "below", gap=gap, align="center", priority=priority)

    def grid(self, items: Sequence[Any], columns: int, *, gap_x: float = 5, gap_y: float = 5,
             start: Any = None, priority: int = 0) -> None:
        its = self._flatten_items((items,))
        if columns < 1:
            raise LayoutError("columns 必须 >= 1")
        if not its:
            raise LayoutError("grid 需要至少一个对象")
        if start is not None:
            self._attach_center(its[0], start, priority)
        for idx, item in enumerate(its):
            col, row = idx % columns, idx // columns
            if col > 0:
                self.beside(item, its[idx - 1], "right", gap=gap_x, align="center", priority=priority)
            elif row > 0:
                self.beside(item, its[idx - columns], "below", gap=gap_y, align="center", priority=priority)

    def place_along_pins(self, components: Sequence[Any], pins: Sequence[Any], *, side: str = "right",
                         gap: float = 5, priority: int = 0) -> None:
        """按顺序把器件放到引脚旁边；side 表示器件位于引脚的方向。"""
        comps = list(components)
        plist = list(pins)
        if len(comps) != len(plist):
            raise LayoutError("components 与 pins 数量必须一致")
        side = self._norm_side(side)
        if side not in BOSS:
            raise LayoutError("place_along_pins 的 side 必须是 left/right/above/below")
        side_map = {
            "right": ("left", lambda a: a.right(gap)),
            "left": ("right", lambda a: a.left(gap)),
            "below": ("top", lambda a: a.down(gap)),
            "above": ("bottom", lambda a: a.up(gap)),
        }
        target_kind, make_ref = side_map[side]
        for comp, p in zip(comps, plist):
            comp = self.comp(comp) if isinstance(comp, str) else comp
            if not isinstance(comp, Component):
                raise LayoutError("place_along_pins 仅支持器件")
            pa = self._as_anchor(p)
            self.attach(comp.anchor(target_kind), make_ref(pa), priority=priority)

    # ------------------------------------------------------------ transform / lock / detach / freeze
    def rotate(self, obj: str | Component | Group, angle: float) -> None:
        angle = _norm_angle(angle)
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        self._ensure_unlocked(obj)
        if isinstance(obj, Group):
            cx, cy = obj._center()
            for c in obj.components():
                nx, ny = _rotate_vec(c.x - cx, c.y - cy, angle)
                dx, dy = nx - (c.x - cx), ny - (c.y - cy)
                self._translate_component(c, dx, dy)
                c.rotation = (c.rotation + angle) % 360
            self._recompute()
        else:
            obj.rotation = (obj.rotation + angle) % 360
            self._recompute()

    def flip_horizontal(self, obj: str | Component | Group) -> None:
        self._flip(obj, "h")

    def flip_vertical(self, obj: str | Component | Group) -> None:
        self._flip(obj, "v")

    def mirror(self, obj: str | Component | Group, axis: str = "x") -> None:
        """axis='x' 沿 X 轴镜像（上下翻转）；axis='y' 沿 Y 轴镜像（左右翻转）。"""
        if axis == "x":
            self._flip(obj, "v")
        elif axis == "y":
            self._flip(obj, "h")
        else:
            raise LayoutError("mirror 的 axis 只能是 'x' 或 'y'")

    def _flip(self, obj: str | Component | Group, mode: str) -> None:
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        self._ensure_unlocked(obj)
        if isinstance(obj, Group):
            cx, cy = obj._center()
            for c in obj.components():
                if mode == "h":
                    self._translate_component(c, 2 * cx - 2 * c.x, 0)
                    c.flip_h = not c.flip_h
                else:
                    self._translate_component(c, 0, 2 * cy - 2 * c.y)
                    c.flip_v = not c.flip_v
                c.rotation = (-c.rotation) % 360
            self._recompute()
        else:
            if mode == "h":
                obj.flip_h = not obj.flip_h
            else:
                obj.flip_v = not obj.flip_v
            self._recompute()

    def orient(self, obj: str | Component, orientation: str = "horizontal", *, pin_pair: tuple[Any, Any] | None = None) -> None:
        """把两引脚器件旋到水平/垂直（选择角度变化最小的 90° 倍数）。"""
        c = self.comp(obj)
        if orientation not in ("horizontal", "vertical"):
            raise LayoutError("orientation 必须是 'horizontal' 或 'vertical'")
        self._ensure_unlocked(c)
        pins = c.defn.pins
        if pin_pair is not None:
            p1, p2 = c.defn_pin(pin_pair[0]), c.defn_pin(pin_pair[1])
        elif len(pins) >= 2:
            p1, p2 = pins[0], pins[1]
        else:
            # 无引脚：按包围盒长边方向判断
            c.defn.width if orientation == "horizontal" else c.defn.height
            target_swapped = (c.defn.height > c.defn.width) if orientation == "horizontal" else (c.defn.width > c.defn.height)
            best = min((0, 90, 180, 270), key=lambda r: (abs(((r - c.rotation + 180) % 360) - 180) if (((c.rotation + r) // 90) % 2 == int(target_swapped)) else 999, r))
            c.rotation = (c.rotation + best) % 360
            self._recompute()
            return
        w, h = c.defn.width, c.defn.height
        x1, y1 = p1.local_point(w, h)
        x2, y2 = p2.local_point(w, h)
        dx0, dy0 = x2 - x1, y2 - y1
        candidates = []
        for r in (0, 90, 180, 270):
            lx, ly = dx0, dy0
            if c.flip_h:
                lx = -lx
            if c.flip_v:
                ly = -ly
            wx, wy = _rotate_vec(lx, ly, r)
            ok = abs(wy) < 1e-9 if orientation == "horizontal" else abs(wx) < 1e-9
            if ok:
                delta = abs(((r - c.rotation + 180) % 360) - 180)
                candidates.append((delta, r))
        if not candidates:
            raise LayoutError(f"器件 {c.id} 的指定引脚对无法对齐到 {orientation}")
        _, best = min(candidates)
        c.rotation = best
        self._recompute()

    def face(self, pin_anchor: Any, direction: str) -> None:
        """旋转引脚所属器件，使该引脚朝外方向指向 direction（left/right/above/below）。"""
        ta = self._as_anchor(pin_anchor)
        if not isinstance(ta, Anchor) or not ta.pin or not isinstance(ta.owner, Component):
            raise LayoutError("face 需要器件引脚锚点，例如 U1.pin('VCC')")
        d = SIDE_ALIASES.get(direction, direction)
        if d not in BOSS:
            raise LayoutError("direction 必须是 left/right/above/below")
        c = ta.owner
        self._ensure_unlocked(c)
        target = NORMALS[d]
        nx, ny = ta.pin.local_normal()
        if c.flip_h:
            nx = -nx
        if c.flip_v:
            ny = -ny
        candidates = []
        for r in (0, 90, 180, 270):
            wx, wy = _rotate_vec(nx, ny, r)
            if abs(wx - target[0]) < 1e-9 and abs(wy - target[1]) < 1e-9:
                delta = abs(((r - c.rotation + 180) % 360) - 180)
                candidates.append((delta, r))
        if not candidates:
            raise LayoutError("找不到满足该朝向的旋转角度")
        _, best = min(candidates)
        c.rotation = best
        self._recompute()

    def face_towards(self, pin_anchor: Any, target: Any) -> None:
        """旋转引脚所属器件，使该引脚朝外方向尽量指向 target 所在位置（就近选择 90° 倍数）。"""
        ta = self._as_anchor(pin_anchor)
        if not isinstance(ta, Anchor) or not ta.pin or not isinstance(ta.owner, Component):
            raise LayoutError("face_towards 需要器件引脚锚点")
        c = ta.owner
        self._ensure_unlocked(c)
        target_pt = self._as_anchor(target).resolve()
        nx, ny = ta.pin.local_normal()
        if c.flip_h:
            nx = -nx
        if c.flip_v:
            ny = -ny
        lx, ly = ta.pin.local_point(c.defn.width, c.defn.height)
        if c.flip_h:
            lx = -lx
        if c.flip_v:
            ly = -ly
        # 选使引脚朝外法线与「引脚->目标」方向点积最大的旋转（不依赖目标锚点归属）
        best_r, best_score, best_delta = c.rotation, -1e18, 1e9
        for r in (0, 90, 180, 270):
            wx, wy = _rotate_vec(nx, ny, r)
            px, py = _rotate_vec(lx, ly, r)
            vx, vy = target_pt[0] - (c.x + px), target_pt[1] - (c.y + py)
            score = wx * vx + wy * vy
            delta = abs(((r - c.rotation + 180) % 360) - 180)
            if score > best_score + 1e-9 or (abs(score - best_score) <= 1e-9 and delta < best_delta):
                best_r, best_score, best_delta = r, score, delta
        c.rotation = best_r
        self._recompute()

    def lock(self, obj: str | Component | Group) -> None:
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        if isinstance(obj, Group):
            obj.locked = True
            for c in obj.components():
                c.locked = True
        else:
            obj.locked = True

    def unlock(self, obj: str | Component | Group) -> None:
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        if isinstance(obj, Group):
            obj.locked = False
            for c in obj.components():
                c.locked = False
        else:
            obj.locked = False

    def detach(self, obj: str | Component | Group) -> None:
        """解除对象自身的位置约束并保持在当前位置；模块组保留内部相对约束、解除外部依赖。"""
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        self._ensure_unlocked(obj)
        if isinstance(obj, Component):
            obj.base_x, obj.base_y = obj.x, obj.y
            self.constraints = [c for c in self.constraints if self._target_component(c) is not obj]
        else:
            members = set(id(c) for c in obj.components())
            for c in obj.components():
                c.base_x, c.base_y = c.x, c.y
            kept: list[Constraint] = []
            for c in self.constraints:
                if isinstance(c.target, Group) and c.target is obj:
                    continue
                tc = self._target_component(c)
                if tc is not None and id(tc) in members:
                    refs = c.refs()
                    internal = c.kind != "place" and bool(refs) and all(
                        all(id(x) in members for x in _owner_components(r)) and not isinstance(r, FixedPoint)
                        for r in refs)
                    if not internal:
                        continue
                kept.append(c)
            self.constraints = kept
        self._recompute()

    def _target_component(self, c: Constraint) -> Component | None:
        t = c.target
        if isinstance(t, Anchor) and isinstance(t.owner, Component):
            return t.owner
        if isinstance(t, Component):
            return t
        return None

    def freeze(self, obj: str | Component | Group, *, priority: int = FREEZE_PRIORITY) -> None:
        """把对象当前布局固化为高优先级绝对位置约束，之后它不再跟随外部约束移动（仍可整体 move）。"""
        if isinstance(obj, str):
            obj = self.groups[obj] if obj in self.groups else self.comp(obj)
        self._ensure_unlocked(obj)
        comps = obj.components() if isinstance(obj, Group) else [obj]
        for c in comps:
            c.base_x, c.base_y = c.x, c.y
            self.constraints.append(Constraint("place", c, priority, self._next_seq(), {"x": c.x, "y": c.y}))
        self._recompute()

    # ------------------------------------------------------------ groups
    def _register_group(self, name: str, members: list[Any]) -> Group:
        if name in self.groups:
            raise LayoutError(f"模块组名称重复: {name}")
        for m in members:
            if not isinstance(m, (Component, Group)):
                raise LayoutError(f"模块组成员必须是器件或模块组: {m!r}")
        g = Group(self, name, members)
        # 防止同一对象直接属于多个模块组（嵌套是允许的）
        for m in members:
            key = id(m)
            parent = getattr(self, "_parent", None)
            if parent is None:
                self._parent = {}
                parent = self._parent
            if key in parent:
                raise LayoutError(f"对象 {getattr(m, 'id', m)} 已属于模块组 {parent[key].id}")
            parent[key] = g
        self.groups[name] = g
        return g

    def group(self, name: str, members: Sequence[Any]) -> Group:
        resolved: list[Any] = []
        for m in members:
            if isinstance(m, str):
                m = self.groups[m] if m in self.groups else self.comp(m)
            resolved.append(m)
        return self._register_group(name, resolved)

    @contextmanager
    def module(self, name: str) -> Iterator[Group]:
        before = set(self.components)
        g = Group(self, name, [])
        yield g
        new = [c for cid, c in self.components.items() if cid not in before]
        if not new:
            raise LayoutError(f"模块组 {name} 内没有新增器件")
        if name in self.groups:
            raise LayoutError(f"模块组名称重复: {name}")
        g.members = new
        self.groups[name] = g
        for m in new:
            if not hasattr(self, "_parent"):
                self._parent = {}
            if id(m) in self._parent:
                raise LayoutError(f"器件 {m.id} 已属于模块组 {self._parent[id(m)].id}")
            self._parent[id(m)] = g

    # ------------------------------------------------------------ wires / annotations
    def wire(self, a: Any, b: Any, mode: str = "HV", *, track_x: float | None = None,
             track_y: float | None = None, via: Any = None, at_ratio: float = 0.5,
             width: float = 1.2, color: str | None = None) -> "Wire":
        """连接两个锚点（引脚、器件/组锚点或坐标），动态跟随端点；mode 为 HV/VH/HVH/VHV。"""
        aa, bb = self._as_anchor(a), self._as_anchor(b)
        w = Wire(self, aa, bb, mode, track_x=track_x, track_y=track_y, via=via, at_ratio=at_ratio,
                 width=width, color=color)
        self.wires.append(w)
        return w

    def label(self, target: Any, text: str | None = None, *, dx: float = 0.0, dy: float = -2.5,
              size: float = 2.6, color: str | None = None) -> "Label":
        if isinstance(target, Component):
            anchor = target.top
            if text is None:
                text = f"{target.id} {target.value}".strip()
        elif isinstance(target, Group):
            anchor = target.top
            if text is None:
                text = target.id
        elif isinstance(target, str):
            if target in self.components:
                c = self.components[target]
                anchor = c.top
                if text is None:
                    text = f"{c.id} {c.value}".strip()
            elif target in self.groups:
                g = self.groups[target]
                anchor = g.top
                if text is None:
                    text = g.id
            else:
                raise LayoutError(f"label 目标不存在: {target}")
        else:
            anchor = self._as_anchor(target)
            if text is None:
                text = ""
        lab = Label(anchor, str(text), dx, dy, size, color)
        self.labels.append(lab)
        return lab

    def text(self, text: str, at: Any, *, dx: float = 0.0, dy: float = 0.0,
             size: float = 3.2, color: str | None = None) -> "Annotation":
        ann = Annotation(str(text), self._as_anchor(at), dx, dy, size, color)
        self.annotations.append(ann)
        return ann

    note = text

    # ------------------------------------------------------------ inspection
    def check(self, grid_multiple: bool = False) -> dict[str, Any]:
        """几何与约束检查。返回 {'ok', 'issues', 'counts'}；error 使 ok=False，warning 不阻止 ok。"""
        issues: list[dict[str, Any]] = []
        def add(code: str, severity: str, message: str, objects: Sequence[str] = ()) -> None:
            issues.append({"code": code, "severity": severity, "message": message, "objects": list(objects)})
        try:
            self._recompute()
        except ConstraintCycleError as exc:
            add("constraint_cycle", "error", str(exc), [])
        except LayoutError as exc:
            add("layout_error", "error", str(exc), [])

        comps = list(self.components.values())
        eps = 1e-6
        for i, a in enumerate(comps):
            if abs(a.x - round(a.x)) > eps or abs(a.y - round(a.y)) > eps:
                add("off_grid", "warning", f"器件 {a.id} 坐标不是整数: ({a.x}, {a.y})", [a.id])
            elif grid_multiple and self.grid_size > 0 and (round(a.x) % self.grid_size or round(a.y) % self.grid_size):
                add("off_grid", "warning", f"器件 {a.id} 坐标不在 {self.grid_size} 的网格倍数上", [a.id])
            for b in comps[i + 1:]:
                ax0, ay0, ax1, ay1 = a.bbox()
                bx0, by0, bx1, by1 = b.bbox()
                ox = min(ax1, bx1) - max(ax0, bx0)
                oy = min(ay1, by1) - max(ay0, by0)
                if ox > eps and oy > eps:
                    add("component_overlap", "error", f"器件 {a.id} 与 {b.id} 重叠", [a.id, b.id])

        wire_pts: list[tuple[Wire, list[tuple[float, float]]]] = []
        for wi, w in enumerate(self.wires):
            pts = w.points()
            wire_pts.append((w, pts))
            if w.length() <= eps:
                add("zero_length_wire", "warning", f"导线 #{wi + 1} 长度为零", [])
            for seg_i, (p, q) in enumerate(zip(pts, pts[1:])):
                for c in comps:
                    if self._segment_hits_bbox(p, q, c.bbox(), eps):
                        add("wire_through_component", "warning",
                            f"导线 #{wi + 1} 第 {seg_i + 1} 段穿过器件 {c.id}", [c.id])
                        break
        for i in range(len(wire_pts)):
            w1, p1 = wire_pts[i]
            for j in range(i + 1, len(wire_pts)):
                w2, p2 = wire_pts[j]
                for s1 in zip(p1, p1[1:]):
                    for s2 in zip(p2, p2[1:]):
                        if self._orthogonal_cross(s1[0], s1[1], s2[0], s2[1], eps):
                            add("wire_crossing", "warning", f"导线 #{i + 1} 与 #{j + 1} 交叉", [])
                            break
                    else:
                        continue
                    break

        errs = sum(1 for x in issues if x["severity"] == "error")
        warns = sum(1 for x in issues if x["severity"] == "warning")
        return {
            "ok": errs == 0,
            "issues": issues,
            "counts": {"components": len(comps), "wires": len(self.wires), "errors": errs, "warnings": warns},
        }

    @staticmethod
    def _segment_hits_bbox(p: tuple[float, float], q: tuple[float, float],
                           bbox: tuple[float, float, float, float], eps: float) -> bool:
        x0, y0, x1, y1 = bbox
        if abs(p[1] - q[1]) <= eps:  # 水平
            y = p[1]
            if not (y0 + eps < y < y1 - eps):
                return False
            lo, hi = sorted((p[0], q[0]))
            return min(hi, x1) - max(lo, x0) > eps
        if abs(p[0] - q[0]) <= eps:  # 垂直
            x = p[0]
            if not (x0 + eps < x < x1 - eps):
                return False
            lo, hi = sorted((p[1], q[1]))
            return min(hi, y1) - max(lo, y0) > eps
        # 非正交线段：取采样点兜底
        for t in (0.25, 0.5, 0.75):
            x = p[0] + (q[0] - p[0]) * t
            y = p[1] + (q[1] - p[1]) * t
            if x0 + eps < x < x1 - eps and y0 + eps < y < y1 - eps:
                return True
        return False

    @staticmethod
    def _orthogonal_cross(a1: tuple[float, float], a2: tuple[float, float],
                          b1: tuple[float, float], b2: tuple[float, float], eps: float) -> bool:
        def horizontal(p: tuple[float, float], q: tuple[float, float]) -> bool:
            return abs(p[1] - q[1]) <= eps and abs(p[0] - q[0]) > eps
        def vertical(p: tuple[float, float], q: tuple[float, float]) -> bool:
            return abs(p[0] - q[0]) <= eps and abs(p[1] - q[1]) > eps
        pairs = []
        if horizontal(a1, a2) and vertical(b1, b2):
            pairs = [(a1, a2, b1, b2)]
        elif vertical(a1, a2) and horizontal(b1, b2):
            pairs = [(b1, b2, a1, a2)]
        for h1, h2, v1, v2 in pairs:
            x, y = v1[0], h1[1]
            hlo, hhi = sorted((h1[0], h2[0]))
            vlo, vhi = sorted((v1[1], v2[1]))
            if hlo + eps < x < hhi - eps and vlo + eps < y < vhi - eps:
                return True
        return False


def _simplify(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for p in points:
        if not pts or abs(p[0] - pts[-1][0]) > 1e-9 or abs(p[1] - pts[-1][1]) > 1e-9:
            pts.append(p)
    changed = True
    while changed and len(pts) >= 3:
        changed = False
        out = [pts[0]]
        for i in range(1, len(pts) - 1):
            a, b, c = out[-1], pts[i], pts[i + 1]
            collinear_h = abs(a[1] - b[1]) <= 1e-9 and abs(b[1] - c[1]) <= 1e-9
            collinear_v = abs(a[0] - b[0]) <= 1e-9 and abs(b[0] - c[0]) <= 1e-9
            if collinear_h or collinear_v:
                changed = True
                continue
            out.append(b)
        out.append(pts[-1])
        pts = out
    return pts


class Wire:
    """正交导线。端点保存为动态锚点，每次读取时重新计算路径。"""

    def __init__(self, layout: Layout, a: Any, b: Any, mode: str = "HV", *, track_x: float | None = None,
                 track_y: float | None = None, via: Any = None, at_ratio: float = 0.5,
                 width: float = 1.2, color: str | None = None):
        if mode not in ("HV", "VH", "HVH", "VHV"):
            raise LayoutError(f"不支持的走线模式: {mode}")
        if not (0.0 <= float(at_ratio) <= 1.0):
            raise LayoutError("at_ratio 必须在 0 到 1 之间")
        self.layout = layout
        self.a = a
        self.b = b
        self.mode = mode
        self.track_x = track_x
        self.track_y = track_y
        self.via = via
        self.at_ratio = float(at_ratio)
        self.width = width
        self.color = color

    def _via_coord(self, axis: str) -> float | None:
        if self.via is None:
            return None
        v = self.via
        if isinstance(v, (int, float)):
            return float(v)
        if isinstance(v, (tuple, list)) and len(v) == 2:
            return float(v[0] if axis == "x" else v[1])
        if isinstance(v, Anchor):
            x, y = v.resolve()
            return x if axis == "x" else y
        if isinstance(v, FixedPoint) or isinstance(v, str):
            x, y = self.layout._as_anchor(v).resolve()
            return x if axis == "x" else y
        raise LayoutError(f"无法识别的 via: {v!r}")

    def points(self) -> list[tuple[float, float]]:
        (x0, y0), (x1, y1) = self.a.resolve(), self.b.resolve()
        if self.mode == "HV":
            raw = [(x0, y0), (x1, y0), (x1, y1)]
        elif self.mode == "VH":
            raw = [(x0, y0), (x0, y1), (x1, y1)]
        elif self.mode == "HVH":
            vx = self.track_x if self.track_x is not None else self._via_coord("x")
            if vx is None:
                vx = x0 + (x1 - x0) * self.at_ratio
            raw = [(x0, y0), (vx, y0), (vx, y1), (x1, y1)]
        else:  # VHV
            hy = self.track_y if self.track_y is not None else self._via_coord("y")
            if hy is None:
                hy = y0 + (y1 - y0) * self.at_ratio
            raw = [(x0, y0), (x0, hy), (x1, hy), (x1, y1)]
        return _simplify(raw)

    def segments(self) -> list[tuple[tuple[float, float], tuple[float, float]]]:
        pts = self.points()
        return list(zip(pts, pts[1:]))

    def length(self) -> float:
        return sum(_dist(p, q) for p, q in self.segments())

    def __repr__(self) -> str:
        return f"<Wire {self.a!r} -> {self.b!r} mode={self.mode}>"


@dataclass
class Label:
    anchor: Any
    text: str
    dx: float = 0.0
    dy: float = -2.5
    size: float = 2.6
    color: str | None = None

    def position(self) -> tuple[float, float]:
        x, y = self.anchor.resolve()
        return x + self.dx, y + self.dy


@dataclass
class Annotation:
    text: str
    at: Any
    dx: float = 0.0
    dy: float = 0.0
    size: float = 3.2
    color: str | None = None

    def position(self) -> tuple[float, float]:
        x, y = self.at.resolve()
        return x + self.dx, y + self.dy


# ---------------------------------------------------------------- SVG rendering
def _esc(text: Any) -> str:
    return html.escape(str(text), quote=True)


def _layout_svg(layout: Layout, *, padding: float = 20.0, show_grid: bool = True,
                background: str = "#ffffff") -> str:
    xs: list[float] = []
    ys: list[float] = []
    for c in layout.components.values():
        x0, y0, x1, y1 = c.bbox()
        xs += [x0, x1]
        ys += [y0, y1]
    wire_paths = []
    for w in layout.wires:
        pts = w.points()
        wire_paths.append((w, pts))
        for x, y in pts:
            xs.append(x)
            ys.append(y)
    labels = []
    for lab in layout.labels:
        x, y = lab.position()
        labels.append((lab, x, y))
        xs += [x - 6, x + 6]
        ys += [y - 3, y + 3]
    anns = []
    for ann in layout.annotations:
        x, y = ann.position()
        anns.append((ann, x, y))
        xs += [x, x + max(2, len(ann.text) * ann.size * 0.62)]
        ys += [y - ann.size, y + ann.size]
    if not xs:
        xs = [0.0, 100.0]
        ys = [0.0, 60.0]
    x0, y0 = min(xs) - padding, min(ys) - padding
    x1, y1 = max(xs) + padding, max(ys) + padding
    width, height = x1 - x0, y1 - y0
    out: list[str] = []
    out.append(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{_fmt(x0)} {_fmt(y0)} {_fmt(width)} {_fmt(height)}" '
               f'width="{_fmt(width * 6)}" height="{_fmt(height * 6)}" role="img" aria-label="{_esc(layout.title)}">')
    out.append("<style>"
               ".body{fill:#f8fafc;stroke:#1e293b;stroke-width:.7}"
               ".pin{stroke:#334155;stroke-width:.5;fill:none}"
               ".pindot{fill:#334155}"
               ".id{font:600 2.5px ui-sans-serif,system-ui,sans-serif;fill:#0f172a;text-anchor:middle}"
               ".val{font:400 2.0px ui-sans-serif,system-ui,sans-serif;fill:#475569;text-anchor:middle}"
               ".label{font:500 2.6px ui-sans-serif,system-ui,sans-serif;fill:#0f172a;text-anchor:middle}"
               ".ann{font:400 3.2px ui-sans-serif,system-ui,sans-serif;fill:#334155}"
               ".wire{fill:none;stroke:#0f766e;stroke-linecap:round;stroke-linejoin:round}"
               "</style>")
    if background:
        out.append(f'<rect x="{_fmt(x0)}" y="{_fmt(y0)}" width="{_fmt(width)}" height="{_fmt(height)}" fill="{background}"/>')
    if show_grid and layout.grid_size > 0:
        g = layout.grid_size
        out.append(f'<g stroke="#e2e8f0" stroke-width=".15">')
        gx = math.floor(x0 / g) * g
        while gx <= x1:
            out.append(f'<line x1="{_fmt(gx)}" y1="{_fmt(y0)}" x2="{_fmt(gx)}" y2="{_fmt(y1)}"/>')
            gx += g
        gy = math.floor(y0 / g) * g
        while gy <= y1:
            out.append(f'<line x1="{_fmt(x0)}" y1="{_fmt(gy)}" x2="{_fmt(x1)}" y2="{_fmt(gy)}"/>')
            gy += g
        out.append("</g>")
    # component bodies
    out.append('<g id="components">')
    for c in layout.components.values():
        sx = -1 if c.flip_h else 1
        sy = -1 if c.flip_v else 1
        tf = f"translate({_fmt(c.x)} {_fmt(c.y)}) rotate({c.rotation})"
        if sx != 1 or sy != 1:
            tf += f" scale({sx} {sy})"
        out.append(f'<g transform="{tf}" data-id="{_esc(c.id)}">')
        out.append(f'<rect class="body" x="{_fmt(-c.defn.width / 2)}" y="{_fmt(-c.defn.height / 2)}" '
                   f'width="{_fmt(c.defn.width)}" height="{_fmt(c.defn.height)}" rx=".7"/>')
        out.append("</g>")
        # pins (world coordinates, matching dynamic anchors)
        for p in c.defn.pins:
            pa = Anchor(c, "pin", p)
            px, py = pa.resolve()
            nx, ny = c._transform_local(*p.local_normal())
            edge = (px - nx * p.length, py - ny * p.length)
            out.append(f'<line class="pin" x1="{_fmt(edge[0])}" y1="{_fmt(edge[1])}" x2="{_fmt(px)}" y2="{_fmt(py)}"/>')
            out.append(f'<circle class="pindot" cx="{_fmt(px)}" cy="{_fmt(py)}" r=".45"><title>{_esc(c.id)}.{_esc(p.name)}</title></circle>')
        out.append(f'<text class="id" x="{_fmt(c.x)}" y="{_fmt(c.y + (-0.9 if c.value else 0.8))}">{_esc(c.id)}</text>')
        if c.value:
            out.append(f'<text class="val" x="{_fmt(c.x)}" y="{_fmt(c.y + 2.0)}">{_esc(c.value)}</text>')
    out.append("</g>")
    # wires
    out.append('<g id="wires">')
    for w, pts in wire_paths:
        d = " ".join(f"{_fmt(x)},{_fmt(y)}" for x, y in pts)
        color = f' stroke="{_esc(w.color)}"' if w.color else ""
        out.append(f'<polyline class="wire" points="{d}" stroke-width="{_fmt(w.width)}"{color}/>')
    out.append("</g>")
    # labels and annotations
    out.append('<g id="annotations">')
    for lab, x, y in labels:
        color = f' style="fill:{_esc(lab.color)}"' if lab.color else ""
        out.append(f'<text class="label" x="{_fmt(x)}" y="{_fmt(y)}" font-size="{_fmt(lab.size)}"{color}>{_esc(lab.text)}</text>')
    for ann, x, y in anns:
        color = f' style="fill:{_esc(ann.color)}"' if ann.color else ""
        out.append(f'<text class="ann" x="{_fmt(x)}" y="{_fmt(y)}" font-size="{_fmt(ann.size)}"{color}>{_esc(ann.text)}</text>')
    out.append("</g>")
    out.append("</svg>")
    return "\n".join(out)


def svg(self: Layout, path: str | Path | None = None, *, padding: float = 20.0,
        show_grid: bool = True, background: str = "#ffffff") -> str:
    text = _layout_svg(self, padding=padding, show_grid=show_grid, background=background)
    if path is not None:
        Path(path).write_text(text, encoding="utf-8")
    return text


Layout.svg = svg  # type: ignore[attr-defined]


def demo() -> Layout:
    """最小 LDO 示例：相对布局、引脚对齐、动态走线、标签与检查。"""
    layout = Layout(title="Boardx LDO demo")
    u1 = layout.add("U1", ComponentDef(24, 16, (
        pin("VIN", "left", -5, number="1"),
        pin("GND", "left", 5, number="2"),
        pin("VOUT", "right", -5, number="3"),
        pin("EN", "right", 5, number="4"),
    ), "LDO"), value="3V3")
    cin = layout.add("C1", C, value="10u")
    cout = layout.add("C2", C, value="22u")
    r_en = layout.add("R1", R, value="100k")
    layout.place(u1, (60, 40), rotation=0)
    layout.attach(cin.pin("1"), u1.pin("VIN").left(18))
    layout.attach(r_en.pin("1"), u1.pin("EN").right(16))
    layout.attach(cout.pin("1"), u1.pin("VOUT").right(14))
    # 走线端点全部使用动态锚点：移动 U1 后导线自动重算
    layout.wire(u1.pin("VIN"), cin.pin("1"), "HV")
    layout.wire(u1.pin("VOUT"), cout.pin("1"), "HV")
    layout.wire(u1.pin("EN"), r_en.pin("1"), "HV")
    rail_u = u1.pin("GND").down(18)
    rail_c1 = cin.pin("2").down(18)
    rail_c2 = cout.pin("2").down(18)
    rail_r1 = r_en.pin("2").down(18)
    layout.wire(u1.pin("GND"), rail_u, "VH")
    layout.wire(cin.pin("2"), rail_c1, "VH")
    layout.wire(cout.pin("2"), rail_c2, "VH")
    layout.wire(r_en.pin("2"), rail_r1, "VH")
    layout.wire(rail_u, rail_c1, "HV")
    layout.wire(rail_u, rail_c2, "HV")
    layout.wire(rail_c2, rail_r1, "HV")
    layout.label(cin)
    layout.label(cout)
    layout.label(r_en)
    layout.text("VIN", u1.pin("VIN").left(6).up(2.5))
    layout.text("VOUT", u1.pin("VOUT").right(6).up(2.5))
    layout.text("GND", rail_c1.down(3.5))
    return layout


if __name__ == "__main__":
    demo_layout = demo()
    out_path = Path(__file__).resolve().parent / "docs" / "assets" / "schematic_layout_demo.svg"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    demo_layout.svg(out_path)
    report = demo_layout.check()
    print(f"wrote {out_path} ({len(demo_layout.components)} components, {len(demo_layout.wires)} wires)")
    print(f"check ok={report['ok']} errors={report['counts']['errors']} warnings={report['counts']['warnings']}")
