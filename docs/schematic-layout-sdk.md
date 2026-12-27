# 原理图相对布局 SDK（`schematic_layout.py`）

面向 LLM 生成原理图的相对布局与正交走线 SDK。Python 3.10+，纯标准库，可直接运行生成 SVG。

```bash
python schematic_layout.py          # 生成 docs/assets/schematic_layout_demo.svg
python tests/test_schematic_layout.py -v
```

![相对布局 SDK 生成的 LDO 示例](assets/schematic_layout_demo.svg)

内置运行时副本：`boardx.schematic_layout`（`import boardx.schematic_layout as sl`）。

## 坐标与几何约定

- X 轴向右、Y 轴向下；器件 `x, y` 是器件**中心**。
- 旋转角度为顺时针 90° 的整数倍；支持 `flip_horizontal` / `flip_vertical` / `mirror` / `orient` / `face` / `face_towards`。
- 所有坐标为整数网格单位（默认 `Layout(grid=10)`），EDA 导出时再换算单位。
- 引脚通过 `ComponentDef(width, height, pins)` 或 `layout.add(..., width=, height=, pins=)` 定义。
  同名/同编号引脚不会默认取第一个，必须用 `comp.pin_anchor(name, index=...)` 消歧，否则抛出 `AmbiguousPinError`；缺失时抛出 `PinNotFoundError`。

## 基础用法

```python
from schematic_layout import Layout, ComponentDef, pin, C, R

layout = Layout(grid=10, title="LDO")
u1 = layout.add("U1", ComponentDef(24, 16, (
    pin("VIN", "left", -5, number="1"),
    pin("GND", "left", 5, number="2"),
    pin("VOUT", "right", -5, number="3"),
), "LDO"), value="3V3")
c1 = layout.add("C1", C, value="10u")

layout.place(u1, (60, 40))
layout.attach(c1.pin("1"), u1.pin("VIN").left(18))   # 动态跟随 U1
layout.wire(u1.pin("VIN"), c1.pin("1"), "HV")        # 端点动态，移动后自动重算
layout.label(c1)
layout.svg("out.svg")
report = layout.check()
```

## 约束与优先级

- 每个约束带 `priority: int`，值越大优先级越高；**同优先级后添加者胜出**。
- 约束按 `(component_id, x|y)` 建依赖图，按拓扑序确定性重算；沿同一坐标轴存在循环时抛出
  `ConstraintCycleError.cycle`，并回滚导致失败的约束。
- 常见约束：
  - `place(obj, (x, y) | anchor, rotation=, priority=)`
  - `beside(target, ref, side, gap=, align="center"|"start"|"end", priority=)`：八方向（`left/right/above/below` 与四个角），默认垂直居中。
  - `attach(target, to, priority=)`：把目标锚点附到参照锚点上。
  - `align_left/right/top/bottom/x/y(*items, reference=None, priority=)`：第一个位置参数为参照；其余为被对齐目标。要把组对齐到参照，写 `align_top(g, reference=r)`。
  - `between(target, a, b, ratio=0.5)`、`row`、`column`、`distribute_x/y`、`grid`、`place_along_pins`。
- 动态锚点：`comp.left/right/top/bottom/center`、`comp.pin("VIN")`、`.left(d)` / `.right(d)` / `.up(d)` / `.down(d)` / `.offset(dx, dy)`。
- 改写/解锁：`move(obj, dx, dy)`、`detach(obj)`（保持在当前位置并去除自身外部约束）、`lock/unlock`、`freeze(obj, priority=1_000_000)`（更高 priority 的约束仍可覆盖）。

## 模块组（Group）

```python
with layout.module("power") as g:
    u1 = layout.add("U1", ...)
    c1 = layout.add("C1", C)
# 或 g = layout.group("power", ["U1", "C1"])
```

- 组不引入额外坐标层：组约束以轴向约束表示，通过平移成员实现整体移动并迭代收敛。
- 组已受约束定位时直接 `move(g)` 会被拉回；需整体平移先 `detach(g)`。
- 组内循环依赖（如同时 `left_of(g, r)` 与 `align_top(g, r)` 的误写）会报告循环/不收敛错误。

## 走线与标注

- `wire(a, b, mode="HV"|"VH"|"HVH"|"VHV", track_x=, track_y=, via=, at_ratio=)`：端点保存为动态锚点，支持折线通道。
- `label(target, text=)` 标注器件/组；`text(text, at)` / `note` 放置自由文本。

## 校验与输出

- `check(grid_multiple=False)` 返回 `{"ok", "issues", "counts"}`：
  - error：`component_overlap`（器件重叠）、`constraint_cycle`、`layout_error`。
  - warning：`off_grid`（非整数坐标，或开启 `grid_multiple` 时不在网格倍数）、`zero_length_wire`、`wire_through_component`、`wire_crossing`。
- `layout.svg(path=None, padding=20, show_grid=True, background="#ffffff")` 返回 SVG 字符串并可选写入文件。
- `demo()` 返回可直接渲染的 LDO 示例。

## 已知边界（后续阶段）

- 尚未提供 EDA 工程导出/单位换算层（当前输出 SVG）。
- 尚无自动避障、自动布线优化；`place_along_pins`、`wire` 仅按显式几何生成。
- 布线交叉、穿器件只做 `check()` 提示，不自动修复。
