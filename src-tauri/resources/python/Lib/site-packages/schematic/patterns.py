"""Small, deterministic layout patterns; all parts must already be selected."""

import math

from .layout import LayoutItem, column, row


def decoupling_bank(caps, *, below=None, at=None, pitch=65):
    """Space capacitor origins at a uniform pitch, centered at (x, y) or below a reference.

    Layout items are moved in the plan; placed components move in one transaction.
    The legacy ``below`` option preserves the bank's horizontal center and drops it by one pitch.
    """
    if (below is None) == (at is None):
        raise ValueError("decoupling_bank requires exactly one of below or at")
    caps = list(caps)
    if not caps:
        return []
    if below is not None:
        center_x = (min(item.x for item in caps) + max(item.x for item in caps)) / 2
        center_y = below.y - pitch
    else:
        center_x, center_y = map(float, at)
    first_x = center_x - (len(caps) - 1) * pitch / 2
    if isinstance(caps[0], LayoutItem):
        layout = caps[0].layout
        if not math.isfinite(pitch) or pitch <= 0 or not all(map(math.isfinite, (first_x, center_y))):
            raise ValueError("decoupling_bank requires finite coordinates and a positive pitch")
        if any(not isinstance(item, LayoutItem) or item.layout is not layout or item.parent is not None
               for item in caps):
            raise ValueError("decoupling_bank requires ungrouped items from the same layout")
        for index, item in enumerate(caps):
            layout.place(item, at=(first_x + index * pitch, center_y), anchor="origin")
        return caps
    return row(caps, pitch=pitch, start=(first_x, center_y))


def pullup(resistor, *, below, gap=40):
    resistor.move(x=below.x, y=below.y - gap)
    return resistor


def pullup_bank(resistors, *, below, pitch=40):
    return column(resistors, pitch=pitch, start=(below.x, below.y - pitch))


def parallel_bank(parts, *, pitch=65):
    return row(parts, pitch=pitch)


def series_path(parts, *, start=None, pitch=65):
    return row(parts, pitch=pitch, start=start)


PATTERNS = {pattern.__name__: pattern for pattern in
            (decoupling_bank, pullup, pullup_bank, parallel_bank, series_path)}
