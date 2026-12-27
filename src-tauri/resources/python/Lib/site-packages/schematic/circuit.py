"""Small in-memory scripting surface over the stable project identities."""

from .layout import above, below, column, left_of, move, place, right_of, rotate, row
from . import patterns


class Schematic:
    def __init__(self, page):
        self.page = page

    def add(self, lcsc, *, ref=None, at=(0, 0), rotation=0, mirror=False, properties=None, key=None):
        return self.page.add(lcsc, ref=ref, at=at, rotation=rotation, mirror=mirror, properties=properties, key=key)

    def layout(self, *, grid=10, origin=None):
        return self.page.layout(grid=grid, origin=origin)

    def grid(self, *, major=10, minor=5, snap=True):
        return self.page.project.grid(self.page, major=major, minor=minor, snap=snap)

    def reassign(self, **options):
        return self.page.reassign(**options)

    def wire(self, *pins, net=None):
        return wire(*pins, net=net, project=self.page.project)

    def trace(self, *points, net=None):
        return self.page.trace(*points, net=net)

    def trace_connected(self, *paths, net=None):
        return self.page.trace_connected(*paths, net=net)

    def bus(self, *junctions, net=None):
        return self.page.bus(*junctions, net=net)

    def netlist(self):
        return self.page.netlist()

    def verify_netlist(self, expected, *, unnamed=None):
        return self.page.verify_netlist(expected, unnamed=unnamed)

    def add_net_label(self, net, *, at, rotation=0, mirror=False):
        return self.page.add_net_label(net, at=at, rotation=rotation, mirror=mirror)

    def label(self, pin, net, *, rotation=0, mirror=False):
        return self.page.label(pin, net, rotation=rotation, mirror=mirror)

    def ground(self, pin, *, via=None):
        return self.page.ground(pin, via=via)

    def add_rectangle(self, *, at, width, height, rotation=0):
        return self.page.add_rectangle(at=at, width=width, height=height, rotation=rotation)

    def add_net_flag(self, net, *, at, kind="Ground", rotation=0):
        return self.page.add_net_flag(net, at=at, kind=kind, rotation=rotation)

    def pattern(self, name, **options):
        try:
            pattern = patterns.PATTERNS[name]
        except KeyError as exc:
            raise KeyError(f"未知 pattern {name!r}; 可用: {', '.join(sorted(patterns.PATTERNS))}") from exc
        return pattern(**options)

    def highlight_net(self, name):
        selected = {identity for identity, item in self.page.project.current.select("wire")
                    if item.data.get("net", "").casefold() == name.casefold()
                    and item.data.get("page") == self.page.id}
        return selected

    def module(self, name, members=()):
        return self.page.project.module(name, members, page=self.page)

    def validate(self):
        return self.page.project.validate(self.page)

    def validate_source(self):
        return self.page.validate_source()

    def render(self, *, path=None, region=None, format="svg", width=None):
        return self.page.render(path=path, region=region, format=format, width=width)


def wire(*pins, net=None, project=None):
    if len(pins) < 2:
        raise ValueError("wire requires at least two pin references")
    if project is None:
        project = pins[0].project
    if any(pin.project is not project for pin in pins):
        raise ValueError("wire endpoints must belong to one project")
    project.refresh()
    if len({pin.parent.page.scope for pin in pins}) != 1:
        raise ValueError("cross-page wires must use explicitly modelled page ports")
    points = [(pin.x, pin.y) for pin in pins]
    if len(set(points)) != len(points):
        raise ValueError("wire endpoints must have distinct coordinates")
    vertices = [pins[0]]
    for (x1, y1), (x2, y2), end in zip(points, points[1:], pins[1:]):
        if x1 != x2 and y1 != y2:
            vertices.append((x2, y1))
        vertices.append(end)
    return project._trace(vertices, page=pins[0].parent.page, net=net)
