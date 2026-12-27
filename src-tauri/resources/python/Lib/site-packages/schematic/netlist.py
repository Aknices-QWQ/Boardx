"""Normalize JLCEDA's actual canvas netlist and compare it with a circuit contract."""

import json

from .state import Conflict


def parse(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError as exc:
            raise ValueError("嘉立创 EDA 返回了无效的 JLCEDA 网表 JSON") from exc
    if not isinstance(value, dict) or not isinstance(value.get("components"), dict):
        raise ValueError("JLCEDA 网表缺少 components 映射")
    nets = {}
    components = {}
    unique_ids = {}
    for unique_id, component in value["components"].items():
        properties = component.get("props", {})
        ref = properties.get("Designator")
        if not ref:
            continue
        if ref in components:
            raise Conflict([{"ref": ref, "ids": [unique_ids[ref], unique_id],
                             "error": "EDA netlist designator is not unique"}])
        pins = component.get("pinInfoMap", {})
        pin_nets = {str(number): pin.get("net") or None for number, pin in pins.items()}
        unique_ids[ref] = unique_id
        components[ref] = pin_nets
        for number, net in pin_nets.items():
            if net:
                nets.setdefault(net, set()).add((ref, number))
    return {"project_id": value.get("projectId"), "components": components, "nets": nets,
            "metadata": {"unique_ids": unique_ids}}


def compare(actual, expected, *, unnamed=None):
    """Compare exact pin sets. Unnamed contracts key pin sets by report-only aliases."""
    unnamed = {} if unnamed is None else unnamed
    if expected.keys() & unnamed.keys():
        raise ValueError("unnamed net aliases must be distinct from expected net names")
    expected_nets = {}
    claimed_pins = {}
    for net, pins in (expected | unnamed).items():
        if not isinstance(net, str) or not net.strip():
            raise ValueError("expected net names must be non-empty strings")
        memberships = expected_nets[net] = set()
        for endpoint in pins:
            if not isinstance(endpoint, (tuple, list)) or len(endpoint) != 2:
                raise ValueError(f"invalid pin reference: {endpoint!r}")
            pin = tuple(map(str, endpoint))
            if pin in claimed_pins and claimed_pins[pin] != net:
                raise Conflict([{"pin":pin, "nets":[claimed_pins[pin], net],
                                 "error":"one pin cannot belong to two nets"}])
            claimed_pins[pin] = net
            memberships.add(pin)
        if not memberships:
            raise ValueError(f"expected net {net!r} must contain at least one pin")
    actual_nets = {net: set(pins) for net, pins in actual["nets"].items()}
    matched_nets = {net: expected_nets[net] for net in expected}
    unnamed_names = {}
    missing = {}
    for alias in unnamed:
        pins = expected_nets[alias]
        candidates = [name for name, members in actual_nets.items()
                      if name not in matched_nets and members == pins]
        if len(candidates) == 1:
            name = candidates[0]
            unnamed_names[alias] = name
            matched_nets[name] = pins
        else:
            missing[alias] = sorted(pins)
    missing.update({net: sorted(pins - actual_nets.get(net, set()))
                    for net, pins in matched_nets.items() if pins - actual_nets.get(net, set())})
    unexpected = {net: sorted(pins - matched_nets.get(net, set()))
                  for net, pins in actual_nets.items() if pins - matched_nets.get(net, set())}
    missing_components = sorted({ref for pins in expected_nets.values() for ref, _ in pins
                                 if ref not in actual["components"]})
    result = {"passed":not (missing or unexpected or missing_components), "missing":missing,
              "unexpected":unexpected, "missing_components":missing_components,
              "actual_nets":{net:sorted(pins) for net, pins in sorted(actual_nets.items())},
              "expected_nets":{net:sorted(pins) for net, pins in sorted(expected_nets.items())}}
    if unnamed:
        result["unnamed_net_names"] = unnamed_names
    return result
