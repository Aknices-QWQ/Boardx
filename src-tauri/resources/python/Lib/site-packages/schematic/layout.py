"""Deterministic layout commands that keep every EDA write behind transactions."""

from copy import deepcopy
import math

from .geometry import Relation, validate
from .state import Entity


class LayoutItem:
    def __init__(self, layout, ref, lcsc, geometry, *, rotation=0, mirror=False):
        self.layout = layout
        self.ref = ref
        self.lcsc = str(lcsc)
        self.geometry = geometry
        self.rotation = float(rotation) % 360
        self.mirror = bool(mirror)
        self.x, self.y = layout.origin
        self.parent = None
        self.external_spacing = None
        self.visual_margin = (0, 0, 0, 0)

    def transform(self, point):
        x, y = map(float, point)
        if self.mirror:
            x = -x
        angle = math.radians(self.rotation)
        cosine, sine = round(math.cos(angle), 12), round(math.sin(angle), 12)
        return self.x + x * cosine - y * sine, self.y + x * sine + y * cosine

    def _bounds(self, source):
        box = self.geometry.get(source)
        if not box:
            box = self.geometry.get("bodyBBox")
        if not box:
            raise ValueError(f"component {self.ref} has no {source} geometry")
        points = [self.transform((x, y)) for x, y in
                  ((box["minX"], box["minY"]), (box["minX"], box["maxY"]),
                   (box["maxX"], box["minY"]), (box["maxX"], box["maxY"]))]
        left, bottom, right, top = (min(point[0] for point in points),
                                     min(point[1] for point in points),
                                     max(point[0] for point in points),
                                     max(point[1] for point in points))
        margin_left, margin_bottom, margin_right, margin_top = self.visual_margin
        if source == "fullBBox":
            left -= margin_left
            bottom -= margin_bottom
            right += margin_right
            top += margin_top
        return _box(left, bottom, right, top)

    @property
    def body_bbox(self):
        return self._bounds("bodyBBox")

    @property
    def visual_bbox(self):
        return self._bounds("fullBBox")

    @property
    def center(self):
        box = self.body_bbox
        return (box["minX"] + box["maxX"]) / 2, (box["minY"] + box["maxY"]) / 2

    @property
    def anchors(self):
        box = self.body_bbox
        center_x, center_y = self.center
        return {"center": (center_x, center_y), "left": (box["minX"], center_y),
                "right": (box["maxX"], center_y), "top": (center_x, box["maxY"]),
                "bottom": (center_x, box["minY"])}

    @property
    def components(self):
        return [self]

    def shift(self, dx=0, dy=0):
        self.x += float(dx)
        self.y += float(dy)

    def root(self):
        return self.parent.root() if self.parent is not None else self

    def pin(self, number_or_name):
        value = str(number_or_name)
        for pin in self.geometry.get("pins", []):
            if value in {str(pin.get("pinNumber", "")), str(pin.get("pinName", ""))}:
                return PinAnchor(self, pin)
        raise KeyError(f"component {self.ref} has no pin {number_or_name!r}")


class Composite:
    def __init__(self, layout, items, *, direction, gap, name=None, cross_anchors=None,
                 connections=(), wire_gap=0):
        self.layout = layout
        self.name = name
        self.children = list(items)
        self.direction = direction
        self.internal_spacing = float(gap)
        self.external_spacing = None
        self.parent = None
        self._arrange()
        if cross_anchors is not None:
            axis = 1 if self.direction == "horizontal" else 0
            for item, anchor in zip(self.children, cross_anchors, strict=True):
                coordinate = anchor.position[axis]
                item.shift(-coordinate if axis == 0 else 0, -coordinate if axis == 1 else 0)
        child_indexes = {id(item): index for index, item in enumerate(self.children)}
        for first_pin, second_pin in connections:
            first_index = child_indexes.get(id(first_pin.owner))
            second_index = child_indexes.get(id(second_pin.owner))
            if (first_index is None or second_index is None or second_index != first_index + 1 or
                    first_pin.item.layout is not layout or second_pin.item.layout is not layout):
                raise ValueError("group connections must link pins on adjacent group members")
            first_point, second_point = first_pin.position, second_pin.position
            if self.direction == "vertical":
                if abs(first_point[0] - second_point[0]) > 1e-9:
                    raise ValueError("vertical group connection pins must share an x coordinate")
                delta = first_point[1] - wire_gap - second_point[1]
                for child in self.children[second_index:]:
                    child.shift(dy=delta)
                first_box = self.children[first_index].body_bbox
                second_box = self.children[second_index].body_bbox
                actual_gap = first_box["minY"] - second_box["maxY"]
                if actual_gap < self.internal_spacing:
                    correction = actual_gap - self.internal_spacing
                    for child in self.children[second_index:]:
                        child.shift(dy=correction)
            else:
                if abs(first_point[1] - second_point[1]) > 1e-9:
                    raise ValueError("horizontal group connection pins must share a y coordinate")
                delta = first_point[0] + wire_gap - second_point[0]
                for child in self.children[second_index:]:
                    child.shift(dx=delta)
                first_box = self.children[first_index].body_bbox
                second_box = self.children[second_index].body_bbox
                actual_gap = second_box["minX"] - first_box["maxX"]
                if actual_gap < self.internal_spacing:
                    correction = self.internal_spacing - actual_gap
                    for child in self.children[second_index:]:
                        child.shift(dx=correction)

    def _arrange(self):
        axis = 0 if self.direction == "horizontal" else 1
        boxes = [item.body_bbox for item in self.children]
        dimensions = [box["maxX"] - box["minX"] if axis == 0 else
                      box["maxY"] - box["minY"] for box in boxes]
        total = sum(dimensions) + self.internal_spacing * (len(self.children) - 1)
        cursor = -total / 2 if axis == 0 else total / 2
        for item, box, dimension in zip(self.children, boxes, dimensions):
            center_x = (box["minX"] + box["maxX"]) / 2
            center_y = (box["minY"] + box["maxY"]) / 2
            if axis == 0:
                item.shift(cursor + dimension / 2 - center_x, -center_y)
                cursor += dimension + self.internal_spacing
            else:
                item.shift(-center_x, cursor - dimension / 2 - center_y)
                cursor -= dimension + self.internal_spacing

    @property
    def components(self):
        return [component for child in self.children for component in child.components]

    @property
    def body_bbox(self):
        return _union(item.body_bbox for item in self.children)

    @property
    def visual_bbox(self):
        return _union(item.visual_bbox for item in self.children)

    @property
    def center(self):
        box = self.body_bbox
        return (box["minX"] + box["maxX"]) / 2, (box["minY"] + box["maxY"]) / 2

    @property
    def anchors(self):
        box = self.body_bbox
        center_x, center_y = self.center
        return {"center": (center_x, center_y), "left": (box["minX"], center_y),
                "right": (box["maxX"], center_y), "top": (center_x, box["maxY"]),
                "bottom": (center_x, box["minY"])}

    def shift(self, dx=0, dy=0):
        for child in self.children:
            child.shift(dx, dy)

    def root(self):
        return self.parent.root() if self.parent is not None else self


class Branch(Composite):
    def __init__(self, layout, items, *, start, end, direction, gap, name=None, net=None,
                 functional_group=None, pin_lead=10, cross_anchors=None, connections=(), wire_gap=0):
        self.start = start
        self.end = end
        self.net = net
        self.functional_group = functional_group
        self.pin_lead_length = float(pin_lead)
        super().__init__(layout, items, direction=direction, gap=gap, name=name,
                         cross_anchors=cross_anchors, connections=connections, wire_gap=wire_gap)

    @property
    def minimum_width(self):
        width = _item_span(self, "x", "body")
        return width + (self.pin_lead_length * 2 if self.direction == "horizontal" else 0)

    @property
    def minimum_height(self):
        height = _item_span(self, "y", "body")
        return height + (self.pin_lead_length * 2 if self.direction == "vertical" else 0)

    @property
    def recommended_width(self):
        return max(self.minimum_width, _item_span(self, "x", "visual"))

    @property
    def recommended_height(self):
        return max(self.minimum_height, _item_span(self, "y", "visual"))

    @property
    def text_overhangs(self):
        body, visual = self.body_bbox, self.visual_bbox
        return body["minX"] - visual["minX"], visual["maxX"] - body["maxX"]


class PinAnchor:
    def __init__(self, item, pin):
        self.item = item
        self.pin = pin

    @property
    def position(self):
        return self.item.transform((self.pin["x"], self.pin["y"]))

    @property
    def side_vector(self):
        vectors = {"left": (-1, 0), "right": (1, 0), "bottom": (0, -1), "top": (0, 1)}
        vector = vectors.get(str(self.pin.get("side", "")).lower())
        if vector is None:
            return None
        x, y = vector
        if self.item.mirror:
            x = -x
        angle = math.radians(self.item.rotation)
        cosine, sine = round(math.cos(angle), 12), round(math.sin(angle), 12)
        return round(x * cosine - y * sine), round(x * sine + y * cosine)

    @property
    def owner(self):
        return self.item.root()


class Baseline:
    def __init__(self, name, axis, resolve):
        self.name = name
        self.axis = axis
        self._resolve = resolve

    @property
    def value(self):
        value = float(self._resolve())
        if not math.isfinite(value):
            raise ValueError(f"layout baseline {self.name!r} resolved to a non-finite coordinate")
        return value

    def at(self, along):
        """Return a point on the baseline, e.g. a node, annotation or net flag."""
        return (along, self.value) if self.axis == "y" else (self.value, along)


class LayoutAnchor:
    def __init__(self, layout, name, at, *, owner=None):
        self.layout = layout
        self.name = name
        self.x, self.y = map(float, at)
        self.parent = owner

    @property
    def position(self):
        return self.x, self.y

    @property
    def center(self):
        return self.position

    @property
    def owner(self):
        return self.parent.root() if self.parent is not None else self

    def shift(self, dx=0, dy=0):
        self.x += dx
        self.y += dy


class Lane:
    """Space reserved for a vertical drop, label or other feature outside a symbol."""

    def __init__(self, layout, name, width):
        self.layout = layout
        self.name = name
        self.width = width
        self.x, self.y = layout.origin
        self.parent = None

    @property
    def center(self):
        return self.x, self.y

    @property
    def visual_bbox(self):
        return _box(self.x - self.width / 2, self.y, self.x + self.width / 2, self.y)

    body_bbox = visual_bbox

    def shift(self, dx=0, dy=0):
        self.x += dx
        self.y += dy


class Layout:
    """Plan components and hierarchical groups against shared, geometry-derived baselines."""

    def __init__(self, project, *, grid=10, origin=(0, 0)):
        self.project = project
        self.grid = float(grid)
        x, y = map(float, origin)
        self.origin = (x, y)
        if not math.isfinite(self.grid) or self.grid <= 0 or not all(map(math.isfinite, self.origin)):
            raise ValueError("layout grid must be positive and origin coordinates finite")
        self.items = {}
        self.groups = []
        self.baselines = {}

    def component(self, ref, lcsc, *, rotation=0, mirror=False, visual_margin=(0, 0, 0, 0),
                  visual_text=None, text_size=7, text_gap=5):
        if not isinstance(ref, str) or not ref.strip() or ref in self.items:
            raise ValueError(f"layout component reference must be unique and non-empty: {ref!r}")
        rotation = float(rotation)
        if not math.isfinite(rotation):
            raise ValueError("layout component rotation must be finite")
        margin = tuple(map(float, visual_margin))
        if len(margin) != 4 or not all(math.isfinite(value) and value >= 0 for value in margin):
            raise ValueError("visual_margin must contain four non-negative finite values")
        device = self.project.resolve_device(lcsc)
        geometry = device.get("geometry") or {}
        if not geometry.get("bodyBBox"):
            raise ValueError(f"component {ref} has no real symbol body bounds")
        item = LayoutItem(self, ref, lcsc, geometry, rotation=rotation, mirror=mirror)
        if visual_text is not None and not isinstance(visual_text, dict):
            visual_text = {"right": [visual_text] if isinstance(visual_text, str) else list(visual_text)}
        item.visual_margin = tuple(left + extra for left, extra in zip(
            margin, estimate_text_margin(item.visual_bbox, visual_text, size=text_size, gap=text_gap)))
        self.items[ref] = item
        return item

    def __getitem__(self, ref):
        return self.items[ref]

    def pin(self, ref, number_or_name):
        return self.items[ref].pin(number_or_name)

    def snap(self, value, *, direction="nearest"):
        modes = {"nearest": round, "down": math.floor, "up": math.ceil}
        if direction not in modes:
            raise ValueError("snap direction must be nearest, down, or up")
        return modes[direction](value / self.grid) * self.grid

    def anchor(self, name, *, at, owner=None):
        x, y = map(float, at)
        if not all(map(math.isfinite, (x, y))):
            raise ValueError("layout anchors must use finite coordinates")
        if owner is not None and owner.layout is not self:
            raise ValueError("layout anchor owners must belong to this layout")
        return LayoutAnchor(self, name, (x, y), owner=owner)

    def place(self, item, *, at, anchor="body_center"):
        if item.layout is not self or item.parent is not None:
            raise ValueError("place a root layout item; composite members move with their group")
        if anchor not in {"body_center", "visual_center", "origin"}:
            raise ValueError("placement anchor must be body_center, visual_center, or origin")
        target_x, target_y = map(float, at)
        if not math.isfinite(target_x) or not math.isfinite(target_y):
            raise ValueError("placement coordinates must be finite")
        if anchor == "origin":
            current_x, current_y = item.x, item.y
        else:
            box = item.body_bbox if anchor == "body_center" else item.visual_bbox
            current_x, current_y = (box["minX"] + box["maxX"]) / 2, (box["minY"] + box["maxY"]) / 2
        item.shift(target_x - current_x, target_y - current_y)
        return item

    def group(self, items, *, direction, gap, name=None, cross_anchors=None, connections=(), wire_gap=0):
        return self._group(Composite, items, direction, gap, name, cross_anchors,
                           connections=connections, wire_gap=wire_gap)

    def branch(self, *, start, components, end, direction, gap=15, name=None, net=None,
               functional_group=None, pin_lead=10, cross_anchors=None, connections=(), wire_gap=0):
        if start is None or end is None:
            raise ValueError("branches require explicit start and end anchors")
        pin_lead = float(pin_lead)
        if not math.isfinite(pin_lead) or pin_lead < 0:
            raise ValueError("branch pin lead length must be non-negative and finite")
        return self._group(Branch, components, direction, gap, name, cross_anchors,
                           start=start, end=end, net=net, functional_group=functional_group,
                           pin_lead=pin_lead, connections=connections, wire_gap=wire_gap)

    def _group(self, kind, items, direction, gap, name, cross_anchors, connections=(), wire_gap=0, **options):
        children = list(items)
        if (not children or len(set(children)) != len(children) or
                any(item.layout is not self or item.parent is not None for item in children)):
            raise ValueError("groups require distinct ungrouped items from this layout")
        direction = {"x": "horizontal", "y": "vertical", "down": "vertical",
                     "right": "horizontal"}.get(direction, direction)
        if direction not in {"horizontal", "vertical"}:
            raise ValueError("group direction must be horizontal or vertical")
        gap, wire_gap = float(gap), float(wire_gap)
        if not all(math.isfinite(value) and value >= 0 for value in (gap, wire_gap)):
            raise ValueError("group gaps must be non-negative and finite")
        if cross_anchors is not None:
            cross_anchors = list(cross_anchors)
            if len(cross_anchors) != len(children) or any(
                    anchor.owner is not child for child, anchor in zip(children, cross_anchors)):
                raise ValueError("cross alignment requires one pin anchor per group child")
        leaves = [member for child in children for member in child.components]
        positions = [(member, member.x, member.y) for member in leaves]
        try:
            group = kind(self, children, direction=direction, gap=gap, name=name,
                         cross_anchors=cross_anchors, connections=connections, wire_gap=wire_gap, **options)
        except ValueError:
            for member, x, y in positions:
                member.x, member.y = x, y
            raise
        for child in children:
            child.parent = group
        self.groups.append(group)
        return group


    def baseline(self, name, *, axis, through=None, value=None, below=None, above=None,
                 before=None, after=None, from_items=(), align_items=(), gap=0, extent="body"):
        if name in self.baselines:
            raise ValueError(f"layout baseline {name!r} already exists")
        if axis not in {"x", "y"}:
            raise ValueError("baseline axis must be x or y")
        relatives = [item for item in (below, above, before, after) if item is not None]
        if sum(item is not None for item in (through, value)) + len(relatives) != 1:
            raise ValueError("baseline requires exactly one of through, value, or a relative baseline")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0 or extent not in {"body", "visual"}:
            raise ValueError("baseline gap must be a non-negative finite value")
        if through is not None:
            resolve = lambda: _coordinate(through, axis)
        elif value is not None:
            coordinate = float(value)
            resolve = lambda: coordinate
        else:
            direction = "below" if below is not None else "above" if above is not None else \
                        "before" if before is not None else "after"
            reference = {"below": below, "above": above, "before": before, "after": after}[direction]
            if not isinstance(reference, Baseline) or reference.axis != axis:
                raise ValueError("relative baselines must share the same axis")
            from_items, align_items = tuple(from_items), tuple(align_items)
            def resolve():
                boxes = [_item_box(item, extent) for item in from_items]
                lower = direction in {"below", "before"}
                limit = "max" if lower else "min"
                sign = -1 if lower else 1
                overhang = max((sign * (_coordinate(item, axis) - _item_box(item, extent)[limit + axis.upper()])
                                for item in align_items), default=0)
                edge = reference.value
                if boxes:
                    edge = min(box["min" + axis.upper()] for box in boxes) if lower \
                           else max(box["max" + axis.upper()] for box in boxes)
                return edge + sign * (gap + overhang)

        result = Baseline(name, axis, resolve)
        result.value
        self.baselines[name] = result
        return result

    def align(self, items, *, axis, anchor="body_center", baseline=None, value=None, recursive=False,
              on_grid=False):
        """Align now to a baseline; optionally keep component origins on the placement grid."""
        items = list(items)
        if not items or axis not in {"x", "y"}:
            raise ValueError("align requires items and an x or y axis")
        if anchor not in {"body_center", "point"}:
            raise ValueError("align anchor must be body_center or point")
        if baseline is not None and value is not None:
            raise ValueError("align accepts either a baseline or a value")
        if baseline is not None and (not isinstance(baseline, Baseline) or baseline.axis != axis):
            raise ValueError("alignment baseline must use the requested axis")
        target = baseline.value if baseline is not None else (
            _coordinate(items[0], axis) if value is None else float(value))
        if not math.isfinite(target):
            raise ValueError("alignment value must be finite")
        requests = {}
        for item in items:
            if recursive and isinstance(item, Composite):
                expanded = item.components
            else:
                expanded = [item]
            for selected in expanded:
                if isinstance(selected, LayoutAnchor):
                    if selected.layout is not self:
                        raise ValueError("layout anchors must belong to this layout")
                    root = selected.owner if not recursive else (selected.parent or selected)
                    coordinate = selected.position[0 if axis == "x" else 1]
                elif isinstance(selected, PinAnchor):
                    if anchor != "point" or selected.item.layout is not self:
                        raise ValueError("pin alignment requires anchor='point' and a pin from this layout")
                    root = selected.item if recursive else selected.owner
                    coordinate = selected.position[0 if axis == "x" else 1]
                else:
                    if anchor != "body_center" or selected.layout is not self:
                        raise ValueError("body-center alignment requires layout items")
                    root = selected if recursive else selected.root()
                    coordinate = selected.center[0 if axis == "x" else 1]
                offset = target - coordinate
                previous = requests.get(id(root))
                if previous is not None and abs(previous[1] - offset) > 1e-9:
                    raise ValueError("one composite cannot align different internal anchors independently")
                requests[id(root)] = (root, offset)
        if on_grid:
            requests = {key: (root, self._grid_offset(root, axis, delta))
                        for key, (root, delta) in requests.items()}
        for root, offset in requests.values():
            root.shift(offset if axis == "x" else 0, offset if axis == "y" else 0)
        return items

    def _grid_offset(self, item, axis, offset, *, direction="nearest"):
        leaves = item.components if isinstance(item, Composite) else [item]
        origin = getattr(leaves[0], axis)
        delta = self.snap(origin + offset, direction=direction) - origin
        for leaf in leaves:
            coordinate = getattr(leaf, axis) + delta
            if not math.isclose(self.snap(coordinate), coordinate, abs_tol=1e-8, rel_tol=0):
                raise ValueError("composite member origins cannot share the grid by translation")
        return delta

    def flank(self, items, *, around, side, gap, extent="visual", on_grid=False):
        """Place an ordered list of objects beside a core using actual edge clearances."""
        items = list(items)
        if (not items or side not in {"left", "right"} or around.layout is not self or
                any(item.layout is not self or item.parent is not None for item in [around, *items])):
            raise ValueError("flank requires root items from this layout and a left or right side")
        if around in items or len(set(items)) != len(items):
            raise ValueError("flank items must be distinct from the core")
        if extent not in {"body", "visual"}:
            raise ValueError("flank extent must be body or visual")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0:
            raise ValueError("flank gap must be non-negative and finite")
        boundary = _item_box(around, extent)
        cursor = boundary["minX"] if side == "left" else boundary["maxX"]
        for item in items:
            box = _item_box(item, extent)
            delta = cursor - gap - box["maxX"] if side == "left" else cursor + gap - box["minX"]
            if on_grid:
                delta = self._grid_offset(item, "x", delta)
            item.shift(dx=delta)
            box = _item_box(item, extent)
            cursor = box["minX"] if side == "left" else box["maxX"]
            item.external_spacing = gap
        return items

    def center_between(self, item, *, first, second, axis="x", gap=0, extent="visual", on_grid=False):
        """Center a rigid root item in the clear interval between two visual neighbors."""
        selected = (item, first, second)
        if (axis not in {"x", "y"} or extent not in {"body", "visual"} or
                len({id(entry) for entry in selected}) != 3 or
                any(entry.layout is not self or entry.parent is not None for entry in selected)):
            raise ValueError("center_between requires three distinct root items from this layout")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0:
            raise ValueError("center_between gap must be non-negative and finite")
        item_box, first_box, second_box = (_item_box(entry, extent) for entry in selected)
        axis_name = axis.upper()
        leading, trailing = first_box["max" + axis_name], second_box["min" + axis_name]
        if trailing < leading:
            raise ValueError("center_between neighbors must be ordered and non-overlapping")
        if trailing - leading < _item_span(item, axis, extent) + 2 * gap:
            raise ValueError("center_between interval cannot fit the item and requested clearances: "
                             f"available={trailing - leading:g}, item_span={_item_span(item, axis, extent):g}, "
                             f"gap={gap:g}")
        current = (item_box["min" + axis_name] + item_box["max" + axis_name]) / 2
        offset = (leading + trailing) / 2 - current
        if on_grid:
            offset = self._grid_offset(item, axis, offset)
        clearances = (item_box["min" + axis_name] + offset - leading,
                      trailing - item_box["max" + axis_name] - offset)
        if min(clearances) < gap - 1e-8:
            raise ValueError("center_between clearance is insufficient on the placement grid")
        item.shift(offset if axis == "x" else 0, offset if axis == "y" else 0)
        item.external_spacing = min(clearances)
        return clearances

    def align_x(self, *items, anchor="body_center", baseline=None, value=None, on_grid=False):
        return self.align(items, axis="x", anchor=anchor, baseline=baseline, value=value, on_grid=on_grid)

    def align_y(self, *items, anchor="body_center", baseline=None, value=None, on_grid=False):
        return self.align(items, axis="y", anchor=anchor, baseline=baseline, value=value, on_grid=on_grid)

    def symmetry(self, first, second, *, axis, around, gap=0, extent="body"):
        if (axis not in {"x", "y"} or extent not in {"body", "visual"} or
                first is second or first.layout is not self or second.layout is not self):
            raise ValueError("symmetry requires two distinct layout items and an x or y axis")
        if first.root() is second.root():
            raise ValueError("symmetry cannot separate members of one composite")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0:
            raise ValueError("symmetry gap must be non-negative and finite")
        if isinstance(around, Baseline):
            if around.axis != axis:
                raise ValueError("symmetry baseline must use the requested axis")
            center = around.value
        else:
            center = float(around)
        if not math.isfinite(center):
            raise ValueError("symmetry center must be finite")
        span_a, span_b = _item_span(first, axis, extent), _item_span(second, axis, extent)
        center_spacing = (span_a + span_b) / 2 + gap
        center_a, center_b = center - center_spacing / 2, center + center_spacing / 2
        current_a = first.center[0 if axis == "x" else 1]
        current_b = second.center[0 if axis == "x" else 1]
        first.root().shift(center_a - current_a if axis == "x" else 0,
                           center_a - current_a if axis == "y" else 0)
        second.root().shift(center_b - current_b if axis == "x" else 0,
                            center_b - current_b if axis == "y" else 0)
        first.external_spacing = second.external_spacing = gap
        return first, second

    def pair_around(self, first, second, *, around, axis="x", gap=30, extent="visual"):
        """Place a pair on opposite sides of one core with balanced body-center offsets."""
        if (first is second or axis not in {"x", "y"} or extent not in {"body", "visual"} or
                any(item.layout is not self or item.parent is not None for item in (first, second, around))):
            raise ValueError("pair_around requires distinct root items from this layout")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0:
            raise ValueError("pair spacing must be non-negative and finite")
        index = 0 if axis == "x" else 1
        core_center = around.center[index]
        core_box = _item_box(around, extent)
        core_radius = max(core_center - core_box["min" + axis.upper()],
                          core_box["max" + axis.upper()] - core_center)
        first_box, second_box = _item_box(first, extent), _item_box(second, extent)
        item_radius = max(first.center[index] - first_box["min" + axis.upper()],
                          first_box["max" + axis.upper()] - first.center[index],
                          second.center[index] - second_box["min" + axis.upper()],
                          second_box["max" + axis.upper()] - second.center[index])
        offset = core_radius + gap + item_radius
        first_target, second_target = core_center - offset, core_center + offset
        first_current, second_current = first.center[index], second.center[index]
        first.root().shift(first_target - first_current if axis == "x" else 0,
                           first_target - first_current if axis == "y" else 0)
        second.root().shift(second_target - second_current if axis == "x" else 0,
                            second_target - second_current if axis == "y" else 0)
        first.external_spacing = second.external_spacing = gap
        return first, second

    def ground_row(self, pins, *, baseline, lead_out=10, lanes=None):
        if not isinstance(baseline, Baseline) or baseline.axis != "y":
            raise ValueError("ground_row requires a shared horizontal y baseline")
        lead_out = float(lead_out)
        if not math.isfinite(lead_out) or lead_out <= 0:
            raise ValueError("ground row lead_out must be a positive finite value")
        routes, lanes = {}, {} if lanes is None else lanes
        for pin in pins:
            if not isinstance(pin, PinAnchor) or pin.item.layout is not self:
                raise ValueError("ground row pins must come from this layout")
            x, y = pin.position
            vector = pin.side_vector
            if vector is None:
                raise ValueError(f"pin {pin.item.ref}.{pin.pin.get('pinNumber')} has no side geometry")
            key = f"{pin.item.ref}.{pin.pin.get('pinNumber')}"
            if y <= baseline.value or vector == (0, 1):
                raise ValueError(f"ground row requires an outward route from {key} to the lower baseline")
            if vector[0]:
                lane = lanes.get(key)
                exit_x = x + vector[0] * lead_out if lane is None else _coordinate(lane, "x")
                if (exit_x - x) * vector[0] <= 0:
                    raise ValueError(f"ground lane for {key} must be beyond its pin")
                exit_point = (exit_x, y)
                target = (exit_point[0], baseline.value)
            else:
                exit_point = None
                target = (x, baseline.value)
            via = [target] if exit_point is None else [exit_point, target]
            routes[key] = {"anchor": list(target), "via": [list(point) for point in via]}
        return {"baseline": baseline.value, "routes": routes}

    def lane(self, name, *, width=0):
        width = float(width)
        if not math.isfinite(width) or width < 0:
            raise ValueError("lane width must be non-negative and finite")
        return Lane(self, name, width)

    def allocate_lanes(self, items, *, center, gap, symmetric_pairs=(), on_grid=False):
        """Space visual edges around a core and balance nested pairs, innermost first."""
        items = list(items)
        center_index = items.index(center)
        pairs = sorted((items.index(first), items.index(last)) for first, last in symmetric_pairs)
        inner_left, inner_right = -1, len(items)
        for left, right in pairs:
            if not inner_left < left < center_index < right < inner_right:
                raise ValueError("symmetric lane pairs must nest around the core without sharing members")
            inner_left, inner_right = left, right
        self.distribute(items, axis="x", center=center, gap=gap, on_grid=on_grid)
        for left, right in reversed(pairs):
            offset = 2 * center.center[0] - items[left].center[0] - items[right].center[0]
            affected = items[:left + 1] if offset < 0 else items[right:]
            if on_grid:
                offset = self.snap(offset, direction="down" if offset < 0 else "up")
            for item in affected:
                item.shift(dx=offset)
        return items

    def fit_frame(self, *, points=(), padding=30, extent="visual"):
        if extent not in {"body", "visual"}:
            raise ValueError("frame extent must be body or visual")
        padding = float(padding)
        if not math.isfinite(padding) or padding < 0:
            raise ValueError("frame padding must be non-negative and finite")
        roots = [item for item in self.items.values() if item.parent is None]
        roots.extend(group for group in self.groups if group.parent is None)
        boxes = [_item_box(item, extent) for item in dict.fromkeys(roots)]
        for point in points:
            x, y = point.position if isinstance(point, (PinAnchor, LayoutAnchor)) else map(float, point)
            boxes.append(_box(x, y, x, y))
        if not boxes:
            raise ValueError("cannot fit a frame around an empty layout")
        union = _union(boxes)
        return {"minX": union["minX"] - padding, "minY": union["minY"] - padding,
                "maxX": union["maxX"] + padding, "maxY": union["maxY"] + padding}

    def distribute(self, items, *, axis, gap, center=None, extent="visual", on_grid=False):
        items = list(items)
        if not items or axis not in {"x", "y"}:
            raise ValueError("distribute requires items and an x or y axis")
        if len(set(items)) != len(items) or any(item.layout is not self or getattr(item, "parent", None)
                                              for item in items):
            raise ValueError("distributed items must be unique and belong to this layout")
        if extent not in {"body", "visual"}:
            raise ValueError("distribution extent must be body or visual")
        gap = float(gap)
        if not math.isfinite(gap) or gap < 0:
            raise ValueError("distribution gap must be non-negative and finite")
        center_item = center if hasattr(center, "layout") else None
        if center_item is not None:
            if center_item not in items or center_item.layout is not self:
                raise ValueError("distribution center item must be part of the sequence")
            middle = items.index(center_item)
            if on_grid:
                for item in items:
                    self._grid_offset(item, axis, 0)  # Check every rigid item's grid phase before moving any.
            def move(item, delta, direction):
                if on_grid:
                    delta = self._grid_offset(item, axis, delta, direction=direction)
                item.shift(delta if axis == "x" else 0, delta if axis == "y" else 0)

            index = 0 if axis == "x" else 1
            move(center_item, self.origin[index] - center_item.center[index], "nearest")
            for index in range(middle - 1, -1, -1):
                current, following = items[index], items[index + 1]
                first_box, next_box = _item_box(current, extent), _item_box(following, extent)
                delta = (next_box["minX"] - gap - first_box["maxX"] if axis == "x" else
                         next_box["minY"] - gap - first_box["maxY"])
                move(current, delta, "down")
            for index in range(middle + 1, len(items)):
                previous, current = items[index - 1], items[index]
                prev_box, box = _item_box(previous, extent), _item_box(current, extent)
                delta = (prev_box["maxX"] + gap - box["minX"] if axis == "x" else
                         prev_box["maxY"] + gap - box["minY"])
                move(current, delta, "up")
            for item in items:
                item.external_spacing = gap
            return items

        if on_grid:
            raise ValueError("grid-aware distribution requires a center item")
        center_value = self.origin[0 if axis == "x" else 1] if center is None else float(center)
        spans = [_item_span(item, axis, extent) for item in items]
        total = sum(spans) + gap * (len(items) - 1)
        cursor = center_value - total / 2
        for item, span in zip(items, spans):
            box = _item_box(item, extent)
            leading = box["minX"] if axis == "x" else box["minY"]
            delta = cursor - leading
            item.shift(delta if axis == "x" else 0, delta if axis == "y" else 0)
            item.external_spacing = gap
            cursor += span + gap
        return items

    def solve(self):
        roots = [item for item in self.items.values() if item.parent is None]
        roots.extend(group for group in self.groups if group.parent is None)
        roots = list(dict.fromkeys(roots))
        boxes = {}
        for item in roots:
            name = getattr(item, "name", None) or item.components[0].ref
            if name in boxes:
                raise ValueError(f"layout root name {name!r} is not unique")
            boxes[name] = item.visual_bbox
        collisions = []
        entries = list(boxes.items())
        for index, (first_ref, first) in enumerate(entries):
            for second_ref, second in entries[index + 1:]:
                if _overlap(first, second):
                    collisions.append((first_ref, second_ref))
        if collisions:
            raise ValueError(f"visual layout items overlap: {collisions}")
        for group in self.groups:
            for index, first in enumerate(group.children):
                for second in group.children[index + 1:]:
                    if _overlap(first.visual_bbox, second.visual_bbox):
                        raise ValueError(f"visual overlap within group {group.name or group.components[0].ref}")
        positions = {item.ref: [item.x, item.y] for item in self.items.values()}
        return {"positions": positions,
                "body_bounds": {item.ref: item.body_bbox for item in self.items.values()},
                "visual_bounds": {item.ref: item.visual_bbox for item in self.items.values()},
                "baselines": {name: baseline.value for name, baseline in self.baselines.items()},
                "groups": [{"name": group.name,
                            "members": [item.ref for item in group.components],
                            "direction": group.direction,
                            "internal_spacing": group.internal_spacing,
                            "body_bbox": group.body_bbox,
                            "visual_bbox": group.visual_bbox,
                            "center": list(group.center),
                            "external_spacing": group.external_spacing} for group in self.groups],
                "collisions": collisions}


def _box(left, bottom, right, top):
    return {"minX": left, "minY": bottom, "maxX": right, "maxY": top}


def estimate_text_margin(box, visual_text, *, size=7, gap=5):
    """Reserve space for attribute strings; the final render can measure actual glyphs."""
    margins = {side: 0.0 for side in ("left", "bottom", "right", "top")}
    if visual_text is None:
        return tuple(margins.values())
    size, gap = float(size), float(gap)
    if not math.isfinite(size) or size <= 0 or not math.isfinite(gap) or gap < 0:
        raise ValueError("visual text size must be positive and spacing non-negative")
    width = box["maxX"] - box["minX"]
    height = box["maxY"] - box["minY"]
    for side, labels in visual_text.items():
        if side not in margins:
            raise ValueError("visual text side must be left, right, top, or bottom")
        labels = [str(label) for label in labels if str(label)]
        if not labels:
            continue
        line_width = max(len(label) * size * 0.62 for label in labels)
        stack_height = len(labels) * size * 1.35
        if side in {"left", "right"}:
            margins[side] += line_width + gap
            extra_height = max(0, (stack_height - height) / 2)
            margins["bottom"] += extra_height
            margins["top"] += extra_height
        else:
            extra_width = max(0, (line_width - width) / 2)
            margins["left"] += extra_width
            margins["right"] += extra_width
            margins[side] += stack_height + gap
    return margins["left"], margins["bottom"], margins["right"], margins["top"]


def _union(boxes):
    boxes = list(boxes)
    return _box(min(box["minX"] for box in boxes), min(box["minY"] for box in boxes),
                max(box["maxX"] for box in boxes), max(box["maxY"] for box in boxes))


def _item_box(item, extent):
    if isinstance(item, PinAnchor):
        x, y = item.position
        return _box(x, y, x, y)
    return item.body_bbox if extent == "body" else item.visual_bbox


def _item_span(item, axis, extent):
    if isinstance(item, PinAnchor):
        return 0
    box = _item_box(item, extent)
    return box["maxX"] - box["minX"] if axis == "x" else box["maxY"] - box["minY"]


def _coordinate(item, axis):
    if isinstance(item, (int, float)):
        return float(item)
    if isinstance(item, PinAnchor):
        item = item.position
    elif hasattr(item, "center"):
        item = item.center
    return item[0 if axis == "x" else 1]


def _overlap(first, second):
    return (first["minX"] < second["maxX"] and second["minX"] < first["maxX"] and
            first["minY"] < second["maxY"] and second["minY"] < first["maxY"])


def left_of(component, reference, *, gap=40):
    return _relative(component, reference, gap, "left")


def right_of(component, reference, *, gap=40):
    return _relative(component, reference, gap, "right")


def above(component, reference, *, gap=30):
    return _relative(component, reference, gap, "above")


def below(component, reference, *, gap=30):
    return _relative(component, reference, gap, "below")


def place(component, *, at):
    return component.move(x=at[0], y=at[1])


def move(component, *, dx=0, dy=0):
    return component.move(dx=dx, dy=dy)


def rotate(component, degrees):
    return component.move(rotation=degrees % 360)


def row(components, *, pitch=65, start=None):
    parts = list(components)
    if not parts:
        return []
    origin = start or (parts[0].x, parts[0].y)
    with parts[0].project.transaction() as transaction:
        for index, component in enumerate(parts):
            transaction.move(component.id, x=origin[0] + index * pitch, y=origin[1])
    return parts


def column(components, *, pitch=40, start=None):
    parts = list(components)
    if not parts:
        return []
    origin = start or (parts[0].x, parts[0].y)
    with parts[0].project.transaction() as transaction:
        for index, component in enumerate(parts):
            transaction.move(component.id, x=origin[0], y=origin[1] - index * pitch)
    return parts


def symbol_bounds(project, lcsc):
    geometry = project.resolve_device(lcsc).get("geometry") or {}
    box = geometry.get("bodyBBox") or geometry.get("fullBBox")
    if not box:
        raise ValueError(f"component {lcsc} has no real symbol body bounds")
    return box


def plan_compaction(placements, *, center, scale_x=0.75, scale_y=0.7, grid=10):
    """Plan new anchors from {reference: (pose, local symbol bounds)} without editing EDA."""
    try:
        center_x, center_y = map(float, center)
        scale_x, scale_y = map(float, (scale_x, scale_y))
        grid = float(grid)
    except (TypeError, ValueError) as exc:
        raise ValueError("compact layout center, scales and grid must be numeric") from exc
    if (not all(map(math.isfinite, (center_x, center_y, scale_x, scale_y, grid))) or
            not 0 < scale_x <= 1 or not 0 < scale_y <= 1 or grid <= 0):
        raise ValueError("compact layout scales must be in (0, 1] and grid must be positive")

    if not placements:
        return {"components": [], "requested_scale": {"x": scale_x, "y": scale_y},
                "applied_scale": {"x": scale_x, "y": scale_y}, "positions": {}}

    def transformed_box(ref, x, y):
        pose, box = placements[ref]
        rotation = math.radians(pose.get("rotation", 0) % 360)
        cosine, sine = round(math.cos(rotation), 12), round(math.sin(rotation), 12)
        points = []
        for local_x, local_y in ((box["minX"], box["minY"]), (box["minX"], box["maxY"]),
                                 (box["maxX"], box["minY"]), (box["maxX"], box["maxY"])):
            if pose.get("mirror", False):
                local_x = -local_x
            points.append((x + local_x * cosine - local_y * sine,
                           y + local_x * sine + local_y * cosine))
        return (min(point[0] for point in points), min(point[1] for point in points),
                max(point[0] for point in points), max(point[1] for point in points))

    def layout_at(factor_x, factor_y):
        positions = {}
        boxes = {}
        for ref, (pose, _) in placements.items():
            x = round((center_x + (pose["x"] - center_x) * factor_x) / grid) * grid
            y = round((center_y + (pose["y"] - center_y) * factor_y) / grid) * grid
            positions[ref] = (x, y)
            boxes[ref] = transformed_box(ref, x, y)
        body_boxes = list(boxes.values())
        for index, (left_a, bottom_a, right_a, top_a) in enumerate(body_boxes):
            for left_b, bottom_b, right_b, top_b in body_boxes[index + 1:]:
                if left_a < right_b and left_b < right_a and bottom_a < top_b and bottom_b < top_a:
                    return None
        return positions

    def extent(positions):
        boxes = [transformed_box(ref, *point) for ref, point in positions.items()]
        return {"minX": min(box[0] for box in boxes), "minY": min(box[1] for box in boxes),
                "maxX": max(box[2] for box in boxes), "maxY": max(box[3] for box in boxes)}

    before_positions = {ref: (pose["x"], pose["y"]) for ref, (pose, _) in placements.items()}
    applied_x, applied_y, positions = scale_x, scale_y, None
    for step in range(21):
        applied_x = min(1, scale_x + step * 0.05)
        applied_y = min(1, scale_y + step * 0.05)
        positions = layout_at(applied_x, applied_y)
        if positions is not None:
            break
    if positions is None:
        raise ValueError("component bodies overlap even at their original spacing")

    return {"components": list(placements),
            "requested_scale": {"x": scale_x, "y": scale_y},
            "applied_scale": {"x": applied_x, "y": applied_y},
            "bounds_before": extent(before_positions), "bounds_after": extent(positions),
            "positions": {ref: list(pose) for ref, pose in positions.items()}}


def _relative(component, reference, gap, relation):
    if component.project is not reference.project or component.page.id != reference.page.id:
        raise ValueError("动态相对约束必须属于同一工程的同一图页")
    project = component.project
    gap = float(gap)
    if not math.isfinite(gap):
        raise ValueError("约束间距必须为有限数值")
    key = f"constraint:{relation}:{reference.id}:{component.id}"
    constraint_id = project.identity.seeds.get(key)
    rule = Relation(reference.id, component.id, relation, gap)
    rules = [Relation(**item.data) for stable, item in project.current.select("constraint")
             if stable != constraint_id]
    validate([*rules, rule], project.current)
    identity_before = deepcopy(project.identity)
    if constraint_id is None:
        constraint_id = project.identity.register()
        project.identity.seeds[key] = constraint_id
    before = project.current.objects.get(constraint_id)
    project.current.objects[constraint_id] = Entity("constraint",
        {"source":reference.id, "target":component.id, "axis":relation, "gap":gap},
        links={"source":[reference.id], "target":[component.id]}, metadata={"hard":True})
    try:
        result = component.move()
    except Exception:
        if before is None:
            project.current.objects.pop(constraint_id, None)
        else:
            project.current.objects[constraint_id] = before
        project.identity = identity_before
        project.revision = project._revision()
        project.save()
        raise
    project.revision = project._revision()
    project.save()
    return result
