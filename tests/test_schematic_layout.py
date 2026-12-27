# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

"""schematic_layout 单元测试（stdlib unittest，无第三方依赖）。"""
from __future__ import annotations

import math
from pathlib import Path
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import schematic_layout as sl  # noqa: E402
from schematic_layout import (  # noqa: E402
    AmbiguousPinError, ComponentDef, ConstraintCycleError, FixedPoint, Layout,
    LayoutError, PinNotFoundError, R, C, L, D, pin,
)


def LDO_DEF(width=24, height=16):
    return ComponentDef(width, height, (
        pin("VIN", "left", -5, number="1"),
        pin("GND", "left", 5, number="2"),
        pin("VOUT", "right", -5, number="3"),
        pin("EN", "right", 5, number="4"),
    ), "LDO")


class Base(unittest.TestCase):
    def assertPoint(self, actual, expected, places=6):
        self.assertAlmostEqual(actual[0], expected[0], places=places)
        self.assertAlmostEqual(actual[1], expected[1], places=places)


class GeometryTests(Base):
    def test_coordinate_system_rotation_clockwise(self):
        l = Layout()
        u = l.add("U1", LDO_DEF())
        l.place(u, (10, 20))
        self.assertPoint(u.pin_world("VIN"), (10 - 12, 20 - 5))
        self.assertPoint(u.pin_world("VOUT"), (10 + 12, 20 - 5))
        # 顺时针 90°：右侧 VOUT 应转到下方（Y 向下增大）
        l.place(u, (10, 20), rotation=90)
        self.assertPoint(u.pin_world("VOUT"), (10 - (-5), 20 + 12))  # local (12,-5) -> (5,12)
        # 再顺时针 90°（180°）：VIN 到右侧、偏上
        l.rotate(u, 90)
        self.assertEqual(u.rotation, 180)
        self.assertPoint(u.pin_world("VIN"), (10 + 12, 20 + 5))

    def test_anchors_and_offsets(self):
        l = Layout()
        c = l.add("C1", C, at=(10, 20))
        self.assertPoint(c.center.resolve(), (10, 20))
        self.assertPoint(c.left.resolve(), (8, 20))
        self.assertPoint(c.top.resolve(), (10, 15))
        self.assertPoint(c.pin("1").resolve(), (10, 15))
        self.assertPoint(c.pin("2").resolve(), (10, 25))
        self.assertPoint(c.pin("1").left(3).up(2).resolve(), (7, 13))
        self.assertPoint(c.bbox()[:2], (8, 15))

    def test_custom_def_and_pin_lookup(self):
        l = Layout()
        mcu = l.add("U1", width=20, height=16, pins=[
            ("VCC", "top", -4, "1"), ("GND", "bottom", -4, "2"),
            ("GND", "bottom", 4, "3"), ("PA0", "right", -2, "4"),
        ])
        self.assertPoint(mcu.pin("PA0").resolve(), (10, -2))
        self.assertPoint(mcu.pin("4").resolve(), (10, -2))
        self.assertPoint(mcu.pin("GND", index=2).resolve(), (4, 8))
        with self.assertRaises(AmbiguousPinError):
            mcu.pin("GND")
        with self.assertRaises(AmbiguousPinError):
            _ = mcu.GND
        with self.assertRaises(PinNotFoundError):
            mcu.pin("NOPE")
        with self.assertRaises(PinNotFoundError):
            mcu.pin("GND", index=3)
        with self.assertRaises(PinNotFoundError):
            mcu.pin("GND", index=0)

    def test_unique_pin_attribute_and_item_access(self):
        l = Layout()
        u = l.add("U1", LDO_DEF())
        self.assertPoint(u.VOUT.resolve(), (12, -5))
        self.assertPoint(u["EN"].resolve(), (12, 5))
        self.assertPoint(u[2].resolve(), (-12, 5))

    def test_rotate_orient_flip_face(self):
        l = Layout()
        r = l.add("R1", R)
        l.orient(r, "vertical")
        self.assertEqual(r.rotation, 90)
        self.assertPoint(r.pin("1").resolve(), (0, -6))
        self.assertPoint(r.pin("2").resolve(), (0, 6))
        l.orient(r, "horizontal")
        self.assertEqual(r.rotation, 0)

        d = l.add("D1", D)
        l.rotate(d, 180)
        before = d.pin_world("A")
        l.flip_horizontal(d)
        self.assertPoint(d.pin_world("A"), (-before[0], before[1]))
        l.flip_vertical(d)
        self.assertPoint(d.pin_world("A"), (before[0] * -1, before[1] * -1))
        l.mirror(d, "x")
        self.assertPoint(d.pin_world("A"), (-before[0], before[1]))

        u = l.add("U1", LDO_DEF())
        l.place(u, (0, 0), rotation=90)
        l.face(u.pin("VOUT"), "right")
        nx, ny = u.pin_normal("VOUT")
        self.assertAlmostEqual(nx, 1)
        self.assertAlmostEqual(ny, 0)
        # face_towards：引脚朝外方向应指向目标点在的大致方向
        u2 = l.add("U2", LDO_DEF())
        l.place(u2, (500, 0))
        target = FixedPoint(100, 0)
        l.move(u, -u.x, -u.y)
        l.face_towards(u.pin("VOUT"), target)
        nx, ny = u.pin_normal("VOUT")
        self.assertGreater(nx, 0.99)

    def test_rotate_locked_raises(self):
        l = Layout()
        r = l.add("R1", R)
        l.lock(r)
        with self.assertRaises(LayoutError):
            l.rotate(r, 90)
        l.unlock(r)
        l.rotate(r, 90)
        self.assertEqual(r.rotation, 90)


class RelativeConstraintTests(Base):
    def test_beside_four_sides_and_gap(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(50, 50))
        for side, expected in {
            "left": (50 - 12 - 5 - 6, 50),
            "right": (50 + 12 + 5 + 6, 50),
            "above": (50, 50 - 8 - 3 - 2),
            "below": (50, 50 + 8 + 3 + 2),
        }.items():
            c = l.add(f"R_{side}", R)
            l.beside(c, u, side, gap=5 if side in ("left", "right") else 3)
            self.assertPoint((c.x, c.y), expected)

    def test_beside_align_and_corners(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(50, 50))
        r1 = l.add("R1", R)
        l.left_of(r1, u, gap=5, align="start")
        self.assertAlmostEqual(r1.bbox()[1], u.bbox()[1])  # 顶边对齐
        r2 = l.add("R2", R)
        l.right_of(r2, u, gap=5, align="end")
        self.assertAlmostEqual(r2.bbox()[3], u.bbox()[3])  # 底边对齐
        r3 = l.add("R3", R)
        l.above(r3, u, gap=4, align="left")
        self.assertAlmostEqual(r3.bbox()[0], u.bbox()[0])
        r4 = l.add("R4", R)
        l.beside(r4, u, "bottom_right", gap=4)
        self.assertPoint(r4.bbox()[:2], (u.bbox()[2] + 4, u.bbox()[3] + 4))

    def test_attach_pin_and_move_root_follows(self):
        l = Layout()
        u = l.add("U1", LDO_DEF())
        l.place(u, (60, 40))
        c = l.add("C1", C)
        l.attach(c.pin("1"), u.pin("VOUT").right(10))
        self.assertPoint(c.pin_world("1"), (60 + 12 + 10, 40 - 5))
        self.assertPoint((c.x, c.y), (82, 40))  # C pin1 为 top local (0,-5)
        l.move(u, 20, 15)
        self.assertPoint((u.x, u.y), (80, 55))
        self.assertPoint(c.pin_world("1"), (80 + 12 + 10, 55 - 5))
        self.assertAlmostEqual(c.x, 102)
        self.assertAlmostEqual(c.y, 55)

    def test_attach_multi_level_chain_recomputed_in_topology(self):
        l = Layout()
        r1 = l.add("R1", R)
        r2 = l.add("R2", R)
        r3 = l.add("R3", R)
        # 故意逆序添加约束：求解器仍应按依赖拓扑序计算
        l.attach(r3.pin("1"), r2.pin("2").right(2))
        l.attach(r2.pin("1"), r1.pin("2").right(4))
        l.place(r1, (10, 10))
        self.assertPoint(r2.pin_world("1"), (10 + 6 + 4, 10))
        self.assertPoint(r3.pin_world("1"), (r2.pin_world("2")[0] + 2, 10))
        l.move(r1, 5, 0)
        self.assertPoint(r3.pin_world("1"), (r2.pin_world("2")[0] + 2, 10))

    def test_explicit_priority_higher_wins_and_tie_later_wins(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(40, 40))
        c = l.add("C1", C)
        l.left_of(c, u, gap=4, priority=1)
        moved_x = c.x
        # 低优先级后添加不能覆盖高优先级
        l.place(c, (200, 300), priority=0)
        self.assertAlmostEqual(c.x, moved_x)
        self.assertAlmostEqual(c.y, 40)
        # 高优先级后添加覆盖
        l.place(c, (200, 300), priority=2)
        self.assertPoint((c.x, c.y), (200, 300))
        # 更高优先级相对约束再次生效
        l.right_of(c, u, gap=6, priority=5)
        self.assertAlmostEqual(c.x, 40 + 12 + 6 + 2)
        self.assertAlmostEqual(c.y, 40)
        # 同优先级：后添加者胜出（整体 place 同时覆盖 x/y）
        l.place(c, (70, 80), priority=5)
        self.assertPoint((c.x, c.y), (70, 80))
        # 同优先级再次 align_y 单轴：只覆盖 y，x 保持 place
        l.align_y(c.pin("1"), u.pin("VIN"), priority=5)
        self.assertEqual(c.x, 70)
        self.assertAlmostEqual(c.pin_world("1")[1], u.pin_world("VIN")[1])

    def test_priority_does_not_break_dependency_chain(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(0, 0))
        c = l.add("C1", C)
        l.attach(c.pin("1"), u.pin("VIN").left(8), priority=10)
        self.assertPoint(c.pin_world("1"), (-12 - 8, -5))
        l.move(u, 30, 10)
        self.assertPoint(c.pin_world("1"), (30 - 20, 10 - 5))

    def test_align_x_y_with_reference_and_pins(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(50, 50))
        c1 = l.add("C1", C)
        c2 = l.add("C2", C)
        l.align_x(c1, c2, reference=u)
        self.assertAlmostEqual(c1.x, 50)
        self.assertAlmostEqual(c2.x, 50)
        l.place(c1, (0, 20))
        l.place(c2, (30, 40))
        l.align_x(c1.pin("1"), c2.pin("2"), reference=u.pin("VIN"))
        self.assertAlmostEqual(c1.pin_world("1")[0], u.pin_world("VIN")[0])
        self.assertAlmostEqual(c2.pin_world("2")[0], u.pin_world("VIN")[0])
        l.place(c1, (0, 20))
        l.place(c2, (30, 40))
        l.align_y(c1.pin("1"), c2.pin("2"), reference=u.pin("EN"))
        self.assertAlmostEqual(c1.pin_world("1")[1], u.pin_world("EN")[1])
        self.assertAlmostEqual(c2.pin_world("2")[1], u.pin_world("EN")[1])
        # 默认第一个为参照，其余对齐
        c3 = l.add("C3", C, at=(100, 100))
        l.align_left(c1, c3)
        self.assertAlmostEqual(c3.bbox()[0], c1.bbox()[0])
        self.assertAlmostEqual(c1.x, 0)
        l.align_top(c2, c3)
        self.assertAlmostEqual(c3.bbox()[1], c2.bbox()[1])
        l.align_right(c1, c3)
        self.assertAlmostEqual(c3.bbox()[2], c1.bbox()[2])
        l.align_bottom(c1, c3)
        self.assertAlmostEqual(c3.bbox()[3], c1.bbox()[3])
        self.assertAlmostEqual(c1.pin_world("1")[1], u.pin_world("EN")[1])  # c1 仍受 align_y 约束

    def test_between_and_rows(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(100, 40))
        m = l.add("R3", R)
        l.between(m, a, b, ratio=0.25)
        self.assertPoint((m.x, m.y), (25, 10))
        l.between(m, a.pin("2"), b.pin("1"), ratio=0.5)
        self.assertPoint(m.center.resolve(), (
            (a.pin_world("2")[0] + b.pin_world("1")[0]) / 2,
            (a.pin_world("2")[1] + b.pin_world("1")[1]) / 2))
        with self.assertRaises(LayoutError):
            l.between(m, a, b, ratio=1.2)

        items = [l.add(f"X{i}", R) for i in range(3)]
        l.row(items, start=(0, 50), gap=4)
        self.assertAlmostEqual(items[0].x, 0)
        self.assertAlmostEqual(items[0].y, 50)
        self.assertAlmostEqual(items[1].bbox()[0] - items[0].bbox()[2], 4)
        self.assertAlmostEqual(items[2].bbox()[0] - items[1].bbox()[2], 4)
        self.assertAlmostEqual(items[2].y, 50)

        cols = [l.add(f"Y{i}", C) for i in range(3)]
        l.column(cols, start=(200, 0), gap=3)
        self.assertAlmostEqual(cols[0].x, 200)
        self.assertAlmostEqual(cols[1].bbox()[1] - cols[0].bbox()[3], 3)
        self.assertAlmostEqual(cols[2].x, 200)

    def test_distribute_x_y_with_start_end_and_gap(self):
        l = Layout()
        items = [l.add(f"R{i}", R) for i in range(3)]
        l.distribute_x(items, start=(0, 20), end=(100, 20))
        self.assertAlmostEqual(items[0].x, 0)
        self.assertAlmostEqual(items[1].x, 50)
        self.assertAlmostEqual(items[2].x, 100)
        self.assertAlmostEqual(items[1].y, 20)

        col = [l.add(f"C{i}", C) for i in range(3)]
        l.distribute_y(col, start=(10, 0), end=(10, 90))
        self.assertAlmostEqual(col[0].y, 0)
        self.assertAlmostEqual(col[1].y, 45)
        self.assertAlmostEqual(col[2].y, 90)

        row_items = [l.add(f"A{i}", R) for i in range(3)]
        l.distribute_x(row_items, gap=5, start=(0, 200))
        self.assertAlmostEqual(row_items[1].bbox()[0] - row_items[0].bbox()[2], 5)
        self.assertAlmostEqual(row_items[2].bbox()[0] - row_items[1].bbox()[2], 5)

    def test_grid_and_place_along_pins(self):
        l = Layout()
        cells = [l.add(f"R{i}", R) for i in range(5)]
        l.grid(cells, columns=3, gap_x=4, gap_y=6, start=(0, 0))
        self.assertAlmostEqual(cells[0].x, 0)
        self.assertAlmostEqual(cells[0].y, 0)
        self.assertAlmostEqual(cells[1].bbox()[0] - cells[0].bbox()[2], 4)
        self.assertAlmostEqual(cells[3].bbox()[1] - cells[0].bbox()[3], 6)
        self.assertAlmostEqual(cells[4].bbox()[0] - cells[3].bbox()[2], 4)

        u = l.add("U1", LDO_DEF(), at=(200, 0))
        gpio = [l.add(f"G{i}", LDO_DEF(12, 10)) for i in range(2)]
        l.place(gpio[0], (300, 0))
        l.place(gpio[1], (300, 30))
        comps = [l.add("P1", R), l.add("P2", R)]
        l.place_along_pins(comps, [gpio[0].pin("VOUT"), gpio[1].pin("VOUT")], side="right", gap=5)
        self.assertAlmostEqual(comps[0].bbox()[0], gpio[0].pin_world("VOUT")[0] + 5)
        self.assertAlmostEqual(comps[0].y, gpio[0].pin_world("VOUT")[1])
        self.assertAlmostEqual(comps[1].bbox()[0], gpio[1].pin_world("VOUT")[0] + 5)


class CycleAndStateTests(Base):
    def test_cycle_detection_and_rollback(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(40, 0))
        l.attach(b.pin("1"), a.pin("2").right(4))
        before = len(l.constraints)
        with self.assertRaises(ConstraintCycleError) as ctx:
            l.attach(a.pin("1"), b.pin("2").right(4))
        joined = " ".join(ctx.exception.cycle)
        self.assertIn("R1", joined)
        self.assertIn("R2", joined)
        self.assertEqual(ctx.exception.cycle[0], ctx.exception.cycle[-1])
        self.assertEqual(len(l.constraints), before)
        # 回滚后布局仍可求值
        self.assertAlmostEqual(b.pin_world("1")[0], a.pin_world("2")[0] + 4)
        self.assertTrue(l.check()["ok"])

    def test_self_cycle(self):
        l = Layout()
        r = l.add("R1", R)
        with self.assertRaises(ConstraintCycleError):
            l.attach(r.pin("1"), r.pin("2"))

    def test_lock_unlock_blocks_operations(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(40, 40))
        c = l.add("C1", C)
        l.attach(c.pin("1"), u.pin("VIN").left(5))
        l.lock(c)
        for fn in (lambda: l.move(c, 5, 0), lambda: l.rotate(c, 90),
                   lambda: l.place(c, (0, 0)), lambda: l.detach(c),
                   lambda: l.left_of(c, u, gap=2), lambda: l.attach(c.pin("1"), u.pin("VOUT"))):
            with self.assertRaises(LayoutError):
                fn()
        l.unlock(c)
        l.move(u, 10, 0)
        self.assertAlmostEqual(c.pin_world("1")[0], u.pin_world("VIN")[0] - 5)

    def test_detach_preserves_position_and_releases_constraint(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(40, 40))
        c = l.add("C1", C)
        l.attach(c.pin("1"), u.pin("VIN").left(5))
        x, y = c.x, c.y
        l.detach(c)
        self.assertPoint((c.x, c.y), (x, y))
        l.move(u, 50, 50)
        self.assertPoint((c.x, c.y), (x, y))  # 已解除约束
        l.move(c, 3, 4)
        self.assertPoint((c.x, c.y), (x + 3, y + 4))

    def test_freeze_stops_following_but_keeps_dependents_linked(self):
        l = Layout()
        u = l.add("U1", LDO_DEF(), at=(40, 40))
        c1 = l.add("C1", C)
        c2 = l.add("C2", C)
        l.attach(c1.pin("1"), u.pin("VIN").left(5))
        l.attach(c2.pin("1"), c1.pin("2").down(6))
        x1, y1 = c1.x, c1.y
        l.freeze(c1)
        l.move(u, 30, 0)
        self.assertPoint((c1.x, c1.y), (x1, y1))  # frozen 不再跟随 U1
        self.assertAlmostEqual(c2.pin_world("1")[0], c1.pin_world("2")[0])
        self.assertAlmostEqual(c2.pin_world("1")[1], c1.pin_world("2")[1] + 6)
        # 冻结对象仍可整体拖动，其下游继续跟随
        l.move(c1, 8, 0)
        self.assertAlmostEqual(c1.x, x1 + 8)
        self.assertAlmostEqual(c2.pin_world("1")[0], c1.pin_world("2")[0])

    def test_higher_priority_can_override_freeze(self):
        l = Layout()
        r = l.add("R1", R, at=(0, 0))
        l.freeze(r)
        l.place(r, (30, 40), priority=sl.FREEZE_PRIORITY + 1)
        self.assertPoint((r.x, r.y), (30, 40))


class GroupAndWireTests(Base):
    def test_group_bbox_anchors_and_relative_group_constraints(self):
        l = Layout()
        with l.module("power") as g:
            u = l.add("U1", LDO_DEF(), at=(0, 0))
            c = l.add("C1", C)
            l.attach(c.pin("1"), u.pin("VIN").left(6))
        self.assertIs(l.groups["power"], g)
        self.assertAlmostEqual(g.bbox()[0], u.bbox()[0] - 6 - 2)
        r = l.add("R1", R)
        l.place(r, (100, 0))
        l.left_of(g, r, gap=10)
        self.assertAlmostEqual(g.bbox()[2], r.bbox()[0] - 10)
        l.align_top(g, reference=r)
        self.assertAlmostEqual(g.bbox()[1], r.bbox()[1])
        # 解除外部组约束后，整体平移模块组会带着所有成员一起移动
        l.detach(g)
        before = [c.x for c in g.components()]
        l.move(g, 7, 3)
        self.assertAlmostEqual(g.components()[0].x, before[0] + 7)
        self.assertAlmostEqual(g.components()[1].x, before[1] + 7)

    def test_group_locked_blocks_member_and_group_ops(self):
        l = Layout()
        with l.module("m") as g:
            a = l.add("R1", R, at=(0, 0))
            b = l.add("R2", R, at=(30, 0))
        l.lock(g)
        for fn in (lambda: l.move(g, 5, 0), lambda: l.move(a, 5, 0),
                   lambda: l.rotate(a, 90), lambda: l.left_of(b, a, gap=2)):
            with self.assertRaises(LayoutError):
                fn()
        l.unlock(g)
        l.move(a, 5, 0)

    def test_group_detach_keeps_internal_relations(self):
        l = Layout()
        with l.module("m") as g:
            a = l.add("R1", R, at=(0, 0))
            b = l.add("R2", R)
            l.right_of(b, a, gap=4)
        u = l.add("U1", LDO_DEF(), at=(100, 100))
        l.attach(a.pin("1"), u.pin("VIN"))
        xa, xb = a.x, b.x
        l.detach(g)
        self.assertAlmostEqual(a.x, xa)
        self.assertAlmostEqual(b.x, xb)
        l.move(u, 30, 30)
        self.assertAlmostEqual(a.x, xa)  # 外部连接已解除
        self.assertAlmostEqual(b.bbox()[0] - a.bbox()[2], 4)  # 内部相对约束保留

    def test_wire_modes_and_dynamic_update(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(30, 20))
        w_hv = l.wire(a.pin("2"), b.pin("1"), "HV")
        w_vh = l.wire(a.pin("2"), b.pin("1"), "VH")
        w_hvh = l.wire(a.pin("2"), b.pin("1"), "HVH", at_ratio=0.25)
        w_vhv = l.wire(a.pin("2"), b.pin("1"), "VHV", at_ratio=0.75)
        w_track = l.wire(a.pin("2"), b.pin("1"), "HVH", track_x=42)
        w_via = l.wire(a.pin("2"), b.pin("1"), "VHV", via=11)
        p = a.pin_world("2")
        q = b.pin_world("1")
        self.assertEqual(w_hv.points(), [p, (q[0], p[1]), q])
        self.assertEqual(w_vh.points(), [p, (p[0], q[1]), q])
        self.assertEqual(w_hvh.points(), [p, (p[0] + (q[0] - p[0]) * 0.25, p[1]),
                                          (p[0] + (q[0] - p[0]) * 0.25, q[1]), q])
        self.assertEqual(w_vhv.points(), [p, (p[0], p[1] + (q[1] - p[1]) * 0.75),
                                          (q[0], p[1] + (q[1] - p[1]) * 0.75), q])
        self.assertIn((42, p[1]), w_track.points())
        self.assertIn((42, q[1]), w_track.points())
        self.assertIn((p[0], 11), w_via.points())
        # 端点移动后路径自动重算
        l.move(b, 10, 5)
        q2 = b.pin_world("1")
        self.assertEqual(w_hv.points(), [p, (q2[0], p[1]), q2])
        self.assertEqual(w_hvh.points()[-1], q2)
        self.assertAlmostEqual(w_hvh.length(), sum(math.dist(x, y) for x, y in w_hvh.segments()))

    def test_wire_simplification_and_invalid_args(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(30, 0))
        w = l.wire(a.pin("2"), b.pin("1"), "HVH")
        self.assertEqual(w.points(), [a.pin_world("2"), b.pin_world("1")])
        with self.assertRaises(LayoutError):
            l.wire(a.pin("2"), b.pin("1"), "ZIGZAG")
        with self.assertRaises(LayoutError):
            l.wire(a.pin("2"), b.pin("1"), "HVH", at_ratio=1.5)

    def test_check_reports_overlap_wire_issues_and_off_grid(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(4, 0))
        rep = l.check()
        self.assertFalse(rep["ok"])
        codes = [i["code"] for i in rep["issues"]]
        self.assertIn("component_overlap", codes)
        self.assertEqual(rep["counts"]["errors"], 1)

        l.move(b, 40, 0)
        self.assertTrue(l.check()["ok"])
        # 导线穿过器件包围盒内部
        c = l.add("C1", C, at=(20, 0))
        l.wire(a.pin("2"), FixedPoint(40, 0), "HV")
        rep = l.check()
        codes = [i["code"] for i in rep["issues"]]
        self.assertIn("wire_through_component", codes)
        self.assertTrue(rep["ok"])  # 警告不阻止 ok

        l2 = Layout()
        r = l2.add("R1", R, at=(0.5, 0))
        self.assertIn("off_grid", [i["code"] for i in l2.check()["issues"]])

    def test_check_detects_wire_crossing(self):
        l = Layout()
        a = l.add("R1", R, at=(0, 0))
        b = l.add("R2", R, at=(40, 40))
        l.wire(FixedPoint(0, 0), FixedPoint(40, 0), "HV")
        l.wire(FixedPoint(20, -20), FixedPoint(20, 20), "VH")
        codes = [i["code"] for i in l.check()["issues"]]
        self.assertIn("wire_crossing", codes)


class OutputTests(Base):
    def test_labels_annotations_and_svg(self):
        l = Layout(title="T & <test>")
        r = l.add("R1", R, at=(0, 0), value="10k")
        l.label(r)
        l.text("hello", r.pin("2").right(4))
        l.wire(r.pin("1"), r.pin("1").left(10))
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "out.svg"
            text = l.svg(path)
            self.assertEqual(path.read_text(encoding="utf-8"), text)
            root = ET.fromstring(text)
            self.assertTrue(root.tag.endswith("svg"))
            self.assertIn("T &amp; &lt;test&gt;", text)
            self.assertIn("R1 10k", text)
            self.assertIn("hello", text)
            self.assertIn("polyline", text)

    def test_demo_generates_valid_svg_and_passes_check(self):
        l = sl.demo()
        rep = l.check()
        self.assertTrue(rep["ok"], rep)
        self.assertEqual(rep["counts"]["warnings"], 0, rep)
        root = ET.fromstring(l.svg())
        self.assertTrue(root.tag.endswith("svg"))


if __name__ == "__main__":
    unittest.main()
