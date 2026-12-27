"""Stateful Python interface to a real JLCEDA Pro folder project."""

import hashlib
import json
import math
import os
import re
import time
import uuid
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import asdict
from pathlib import Path

from .format import read
from .geometry import Relation, position
from .identity import IdentityMap, Observation
from .layout import Layout, plan_compaction, symbol_bounds
from .native import EDAError, NativeAdapter
from .netlist import compare as compare_netlist, parse as parse_netlist
from .numbering import Numbering, plan as number_plan
from .state import Conflict, Entity, Patch, State, apply_patch, plan as merge_plan


def _segment_key(segments):
    return sorted(tuple(sorted(((x1, y1), (x2, y2)))) for x1, y1, x2, y2 in segments)


class Project:
    """Read and modify an existing, local `.eprj3` project through the editor API."""

    def __init__(self, path, *, executable=None, session=None, _adapter=None, _project_id=None):
        path = Path(path).expanduser().resolve()
        self.root = path.parent if path.is_file() and path.suffix.lower() == ".eprj3" else path
        self.manifest = path if path.is_file() else self.root / (self.root.name + ".eprj3")
        if not self.manifest.is_file():
            raise FileNotFoundError(f"找不到 eprj3 工程索引: {self.manifest}")
        self.project_id = _project_id or hashlib.sha256(str(self.root).encode("utf-8")).hexdigest()
        self.ledger = self.root / ".schematic-sdk.json"
        self.adapter = _adapter or (NativeAdapter(session, executable=executable) if session else
                                    NativeAdapter.open(self.manifest, executable=executable))
        self.closed = False
        self.redo_stack = []
        try:
            self.identity = IdentityMap()
            self.current = State()
            self.base = State()
            self.revision = ""
            self.history = []
            self.last_changes = []
            self.pages = {}
            self.schematics = {}
            self._ledger_bytes = self._read_ledger_bytes()
            if self._ledger_bytes is not None:
                saved = json.loads(self._ledger_bytes)
                if saved.get("format_version") != 1:
                    raise EDAError(f"不支持的 SDK 账本格式: {self.ledger}")
                if saved.get("project_id") != self.project_id:
                    raise Conflict([{"error": "sidecar belongs to another project", "path": str(self.ledger)}])
                self.identity = IdentityMap(saved.get("identity"))
                self.base = State.decode(saved.get("base", {}))
                self.history = saved.get("history", [])
                self.redo_stack = saved.get("redo_stack", [])
                self.current = self.base.clone()
                for stable, item in saved.get("local_objects", {}).items():
                    self.current.objects[stable] = Entity(**item)
            self.refresh()
            if self._ledger_bytes is None:
                self.base = self.current.clone()
            self.revision = self._revision()
            self.save()
        except Exception:
            try:
                self.close()
            except EDAError:
                pass
            raise

    @classmethod
    def open(cls, path, *, executable=None, session=None):
        return cls(path, executable=executable, session=session)

    @classmethod
    def create(cls, name, *, project_name=None, description="", executable=None):
        project_name = project_name or re.sub(r"[^A-Za-z0-9-]+", "-", name).strip("-")
        if not project_name:
            raise ValueError("project_name 必须至少包含一个英文字母或数字")
        adapter = NativeAdapter.open_blank(executable=executable)
        try:
            created = adapter.invoke({"action": "create_project", "name": name,
                                      "projectName": project_name, "description": description}, timeout=90)
            roots = [Path(root) for root in created["folders"]]
            names = dict.fromkeys((project_name, created["name"], created["friendlyName"]))
            manifests = []
            for project_folder in names:
                if project_folder and Path(project_folder).name == project_folder:
                    manifests.extend(root / project_folder / f"{project_folder}.eprj3" for root in roots)
                    manifests.extend(root / f"{project_folder}.eprj3" for root in roots)
            found = next((manifest for manifest in manifests if manifest.is_file()
                          and hashlib.sha256(str(manifest.parent.resolve()).encode("utf-8")).hexdigest()
                          == created["id"]), None)
            if found is None:
                raise EDAError(f"EDA 工程已创建，但未在官方工程目录回读到 {project_name}.eprj3")
            return cls(found, _adapter=adapter, _project_id=created["id"])
        except Exception:
            adapter.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()

    def close(self):
        if not self.closed:
            self.closed = True
            self.adapter.close()

    def _read_ledger_bytes(self):
        try:
            return self.ledger.read_bytes()
        except FileNotFoundError:
            return None

    @contextmanager
    def _file_lock(self):
        lock_path = self.root / ".schematic-sdk.lock"
        with lock_path.open("a+b") as stream:
            if os.name == "nt":
                import msvcrt
                if stream.seek(0, os.SEEK_END) == 0:
                    stream.write(b"0")
                    stream.flush()
                deadline = time.monotonic() + 15
                while True:
                    try:
                        stream.seek(0)
                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError(f"SDK sidecar is busy: {lock_path}")
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    stream.seek(0)
                    msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(stream, fcntl.LOCK_UN)

    def _revision(self):
        payload = {"state": self.current.encode(), "identity": self.identity.encode()}
        encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        return hashlib.sha256(encoded).hexdigest()

    def save(self):
        document = {"format_version": 1, "project_id": self.project_id,
                    "identity": self.identity.encode(), "base": self.base.encode(),
                    "revision": self.revision, "history": self.history[-500:],
                    "redo_stack": self.redo_stack[-100:],
                    "local_objects": {stable:asdict(item) for stable, item in self.current.objects.items()
                                      if item.kind in {"module", "constraint", "annotation"}}}
        encoded = (json.dumps(document, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        temporary = self.ledger.with_name(f"{self.ledger.name}.{uuid.uuid4().hex}.tmp")
        with self._file_lock():
            on_disk = self._read_ledger_bytes()
            if on_disk == encoded:
                self._ledger_bytes = on_disk
                return self.ledger
            if on_disk != self._ledger_bytes:
                raise Conflict([{"path":str(self.ledger), "error":"SDK 账本被另一实例修改，请重新打开工程"}])
            try:
                temporary.write_bytes(encoded)
                deadline = time.monotonic() + 2
                while True:
                    try:
                        os.replace(temporary, self.ledger)
                        break
                    except PermissionError:
                        if os.name != "nt" or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.05)
                self._ledger_bytes = encoded
            finally:
                temporary.unlink(missing_ok=True)
        return self.ledger

    def refresh(self):
        """Re-read every page after the official Source API's persistence barrier."""
        info = self.adapter.invoke({"action": "project", "projectId":self.project_id})
        project = info["project"]
        if project["uuid"] != self.project_id:
            raise Conflict([{"expected_project_id":self.project_id,
                             "actual_project_id":project["uuid"], "error":"工程路径与编辑器返回的 UUID 不匹配"}])
        self.name = project.get("name") or self.root.name
        self.schematics = {item["uuid"]: item for item in info.get("schematics", [])}
        source_pages = info.get("pages", [])
        page_data = {}
        observations = []
        component_records = {}
        page_records = {}
        for item in source_pages:
            parent = self.schematics.get(item.get("parentSchematicUuid"))
            if not parent:
                raise EDAError(f"无法确定图页 {item.get('name')} 的所属原理图")
            page_name, schematic_name = item["name"], parent["name"]
            path = self.root / "sch" / schematic_name / f"{page_name}.esch2"
            if not path.is_file():
                matches = list((self.root / "sch").rglob(f"{page_name}.esch2"))
                path = next((candidate for candidate in matches
                             if any(doc.identity == item["uuid"] for doc in read(candidate))), None)
            if path is None:
                raise FileNotFoundError(f"EDA 页面源码未落盘: {schematic_name}/{page_name}")
            documents = read(path)
            document = next((doc for doc in documents if doc.kind == "SCH_PAGE" and doc.identity == item["uuid"]), None)
            if document is None:
                raise Conflict([{"page": page_name, "error": "原理图图页 UUID 与 EDA 源码不匹配"}])
            scope = item["uuid"]
            page_stable = self.identity.seeds.setdefault(f"page:{scope}", uuid.uuid4().hex)
            self.identity.register(page_stable)
            page_data[scope] = {"id": page_stable, "scope": scope, "name": page_name,
                                "schematic": schematic_name, "schematic_uuid": parent["uuid"],
                                "path": path, "details": item}
            attrs = {}
            components = {}
            wires = {}
            line_segments = {}
            for record in document.records:
                if record.kind == "ATTR":
                    attrs.setdefault(record.data.get("parentId"), {})[record.data.get("key", "")] = record.data.get("value")
                elif record.kind == "COMPONENT":
                    components[record.identity] = record
                elif record.kind == "WIRE":
                    wires[record.identity] = record
                elif record.kind == "LINE":
                    line_segments.setdefault(record.data.get("lineGroup"), []).append(record.data)
            for primitive_id, record in components.items():
                properties = attrs.get(primitive_id, {})
                ref = properties.get("Designator")
                if not ref:
                    continue
                native_key = f"{scope}/{primitive_id}"
                part = properties.get("Supplier Part") or properties.get("Manufacturer Part") or properties.get("Device", "")
                pins = tuple(sorted((str(key), str(value)) for key, value in properties.items()
                                    if key not in {"Designator", "Name", "Unique ID", "Symbol", "Device",
                                                   "Footprint", "3D Model", "3D Model Transform"}))
                observations.append(Observation(native_key, scope, "component", part,
                                                properties.get("Unique ID", ""),
                                                properties.get("Schematic SDK ID", ""), topology=(), attributes=pins))
                component_records[native_key] = {"record": record, "properties": properties, "scope": scope,
                                                 "ref": ref, "page": page_data[scope]}
            for primitive_id, record in wires.items():
                native_key = f"{scope}/{primitive_id}"
                net_name = attrs.get(primitive_id, {}).get("NET", "")
                segments = []
                for line in line_segments.get(primitive_id, []):
                    direction = 1 if line.get("yAxisDirection") == "up" else -1
                    segments.append([line["startX"], direction * line["startY"],
                                     line["endX"], direction * line["endY"]])
                topology = tuple(sorted(tuple(segment) for segment in segments))
                observations.append(Observation(native_key, scope, "wire", topology=topology,
                                                attributes=(("net", net_name),)))
                page_records[native_key] = {"record": record, "properties": attrs.get(primitive_id, {}),
                                            "segments": segments, "scope": scope}

        previous = self.current
        pages = State()
        for item in page_data.values():
            pages.objects[item["id"]] = Entity("page", {"name": item["name"],
                "schematic": item["schematic"], "scope": item["scope"]},
                metadata={"page_uuid": item["scope"], "schematic_uuid": item["schematic_uuid"],
                          "path": str(item["path"])})
        native_components = []
        for native_key, details in component_records.items():
            native_components.append({"scope": details["scope"],
                "primitiveId": native_key.rsplit("/", 1)[-1], "ref": details["ref"]})
        source_data = {}
        for page in page_data.values():
            page["ids"] = [component["primitiveId"] for component in native_components if component["scope"] == page["scope"]]
        groups = [{"scope": page["scope"], "schematic": page["schematic"], "page": page["name"],
                   "ids": page["ids"]} for page in page_data.values() if page["ids"]]
        if groups:
            source_data = self.adapter.invoke({"action": "get_many", "projectId": self.project_id, "pages": groups})
            source_data = {f"{item['scope']}/{item['value']['primitiveId']}": item["value"] for item in source_data}

        for native_key, details in component_records.items():
            current = next(item for item in observations if item.native == native_key)
            pins = source_data.get(native_key, {}).get("pins", [])
            topology = []
            for pin in pins:
                x, y = pin.get("x"), pin.get("y")
                nets = []
                for wire_key, wire in page_records.items():
                    if wire["scope"] != details["scope"]:
                        continue
                    if any((x, y) in ((x1, y1), (x2, y2)) for x1, y1, x2, y2 in wire["segments"]):
                        net = wire["properties"].get("NET")
                        if net:
                            nets.append(net)
                topology.append((str(pin.get("pinNumber", "")), str(pin.get("pinName", "")),
                                 tuple(sorted(nets))))
            new_observation = Observation(current.native, current.scope, current.kind, current.part,
                source_data.get(native_key, {}).get("properties", {}).get("Unique ID", current.unique),
                current.marker, tuple(sorted(topology)), current.attributes)
            observations[observations.index(current)] = new_observation
        stable_by_native = self.identity.reconcile(observations, kinds={"component", "wire"})

        for native_key, details in component_records.items():
            stable = stable_by_native[native_key]
            record, properties, page = details["record"], details["properties"], details["page"]
            live = source_data.get(native_key, {})
            live_properties = live.get("properties", properties)
            ref = live.get("designator", details["ref"])
            instance = previous.objects.get(stable)
            data = {"ref": ref, "page": page["id"], "scope": details["scope"],
                    "part": live_properties.get("Supplier Part", properties.get("Supplier Part", "")),
                    "name": live_properties.get("Manufacturer Part", properties.get("Manufacturer Part", "")),
                    "value": live_properties.get("Value", properties.get("Value", "")),
                    "kind": re.match(r"[A-Za-z]+", ref).group(0).upper() if re.match(r"[A-Za-z]+", ref) else "",
                    "module": ""}
            geometry = {"x": live.get("x", record.data.get("x", 0)),
                        "y": live.get("y", record.data.get("y", 0)),
                        "rotation": live.get("rotation", record.data.get("rotation", 0)),
                        "mirror": live.get("mirror", record.data.get("isMirror", False))}
            pins = live.get("pins", [])
            pin_ids = []
            counts = {}
            for pin in pins:
                key = f"pin:{stable}:{pin.get('pinNumber', '')}:{pin.get('pinName', '')}"
                ordinal = counts.get(key, 0)
                counts[key] = ordinal + 1
                seed = f"{key}:{ordinal}"
                pin_id = self.identity.seeds.setdefault(seed, uuid.uuid4().hex)
                self.identity.register(pin_id)
                pin_ids.append(pin_id)
                pages.objects[pin_id] = Entity("pin", {"number": pin.get("pinNumber", ""),
                    "name": pin.get("pinName", ""), "parent": stable, "page": page["id"]},
                    {"x": pin.get("x", geometry["x"]), "y": pin.get("y", geometry["y"]),
                     "side": next((detail.get("side") for detail in live.get("pinGeometry", [])
                                   if detail.get("pinId") == pin.get("pinId")), "unknown"),
                     "length": next((detail.get("length") for detail in live.get("pinGeometry", [])
                                     if detail.get("pinId") == pin.get("pinId")), 0)},
                    {"component": [stable]}, metadata={"native_id": pin.get("pinId")})
            pages.objects[stable] = Entity("component", data, geometry,
                {"page": [page["id"]], "pins": pin_ids},
                 metadata={"native_id": record.identity, "native_key": native_key,
                           "unique_id": live_properties.get("Unique ID", properties.get("Unique ID", "")),
                           "device_uuid": live_properties.get("Device", properties.get("Device", "")),
                           "properties": deepcopy(live_properties),
                           "layout_locked": self.identity.records[stable].get("layout_locked", False),
                           "ref_locked": self.identity.records[stable].get("ref_locked",
                               instance.metadata.get("ref_locked", False) if instance else False)})

        pins_by_point = {}
        for pin_id, pin in pages.select("pin"):
            point = (pin.data["page"], pin.geometry["x"], pin.geometry["y"])
            pins_by_point.setdefault(point, []).append(pin_id)
        for native_key, details in page_records.items():
            stable = stable_by_native[native_key]
            page = page_data[details["scope"]]
            segments = details["segments"]
            pins = sorted({pin for x1, y1, x2, y2 in segments for x, y in ((x1, y1), (x2, y2))
                           for pin in pins_by_point.get((page["id"], x, y), [])})
            pages.objects[stable] = Entity("wire", {"page": page["id"], "scope": details["scope"],
                 "net": details["properties"].get("NET", "")},
                 {"segments": segments}, {"page": [page["id"]], "pins": pins},
                 metadata={"native_id": details["record"].identity,
                                                     "native_key": native_key})
            for pin in pins:
                pages.objects[pin].links.setdefault("wires", []).append(stable)
        for stable, entity in previous.objects.items():
            if entity.kind in {"module", "constraint", "annotation"} and stable not in pages.objects:
                pages.objects[stable] = deepcopy(entity)
                if entity.kind == "module":
                    for member in entity.links["members"]:
                        if member in pages.objects:
                            pages.objects[member].data["module"] = stable
        self.pages = page_data
        pages.check()
        self.current = pages
        self.revision = self._revision()
        return self.current

    @property
    def state(self):
        return self.current

    def get(self, identifier):
        return self.current.objects[self.resolve(identifier)]

    def resolve(self, identifier):
        key = str(identifier)
        stable = self.identity.stable(key)
        if stable is not None:
            if stable not in self.current.objects:
                raise KeyError(f"对象已不存在: {identifier}")
            return stable
        matches = [stable for stable, item in self.current.objects.items()
                   if key in (item.metadata.get("native_id"), item.metadata.get("native_key"),
                              item.metadata.get("page_uuid"))]
        if not matches:
            matches = [stable for stable, item in self.current.select("component")
                       if item.data["ref"].casefold() == key.casefold()]
        if len(matches) != 1:
            if matches:
                raise Conflict([{"identifier":key, "candidates":matches, "error":"标识不唯一，请使用稳定 ID"}])
            raise KeyError(f"找不到对象: {identifier}")
        return matches[0]

    def alias(self, name, identifier):
        stable = self.resolve(identifier)
        self.identity.alias(name, stable)
        self._record("alias", {"name": name, "id": stable})
        self.revision = self._revision()
        self.save()
        return stable

    lookup = get

    def _page(self, page):
        if page is None:
            if len(self.pages) != 1:
                raise ValueError("工程包含多个图页，请用 sch('图页名') 明确选择")
            return next(iter(self.pages.values()))
        if isinstance(page, Page):
            if page.project is not self:
                raise ValueError("图页属于另一工程")
            return self.pages[page.scope]
        if page in self.pages:
            return self.pages[page]
        stable = self.identity.stable(str(page))
        matches = [item for item in self.pages.values() if item["id"] == stable or item["name"] == page or
                   f"{item['schematic']}/{item['name']}" == page]
        if len(matches) != 1:
            raise KeyError(f"图页不存在或名称不唯一: {page}")
        return matches[0]

    def sch(self, page=None):
        return Page(self, self._page(page)["scope"])

    sheet = sch

    def module(self, name, members=(), *, page=None):
        scope = self._page(page)
        identities = list(dict.fromkeys(self.resolve(member.id if isinstance(member, Component) else member)
                                        for member in members))
        if not name or any(self.current.objects[identity].kind != "component" or
                           self.current.objects[identity].data.get("page") != scope["id"] for identity in identities):
            raise ValueError("模块必须有名称，且其器件必须属于同一图页")
        stable = self.identity.seeds.get(f"module:{scope['scope']}:{name}")
        if stable is None:
            stable = uuid.uuid4().hex
            self.identity.seeds[f"module:{scope['scope']}:{name}"] = stable
            self.identity.register(stable)
        for other, entity in self.current.select("module"):
            if other != stable and set(identities).intersection(entity.links["members"]):
                raise Conflict([{"module":other, "error":"器件已属于另一个模块"}])
        for identity, item in self.current.select("component"):
            if identity not in identities and item.data.get("module") == stable:
                item.data["module"] = ""
        self.current.objects[stable] = Entity("module", {"name": name, "page": scope["id"]},
                                               links={"members": identities},
                                               metadata={"page_scope": scope["scope"]})
        for identity in identities:
            self.current.objects[identity].data["module"] = stable
        self.revision = self._revision()
        self._record("module", {"id": stable, "name": name, "members": identities})
        self.save()
        return Module(self, stable)

    def transaction(self):
        return Transaction(self)

    def add(self, lcsc, *, page=None, ref=None, at=(0, 0), rotation=0, mirror=False, properties=None,
            key=None):
        page = self._page(page)
        self.refresh()
        page = self.pages[page["scope"]]
        seed = None
        if key is not None:
            if not isinstance(key, str) or not key.strip():
                raise ValueError("key 必须是非空字符串")
            seed = f"add:{page['id']}:{key}"
        known = self.identity.seeds.get(seed) if seed is not None else None
        if ref is not None and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", ref):
            raise ValueError(f"无效器件位号: {ref}")
        x, y = map(float, at)
        rotation = float(rotation) % 360
        if not all(map(math.isfinite, (x, y, rotation))):
            raise ValueError("器件位置与旋转必须为有限数值")
        request = {"lcsc":str(lcsc).upper(), "ref":ref, "at":[x,y], "rotation":rotation,
                   "mirror":bool(mirror), "properties":deepcopy(properties or {})}
        if known:
            item = self.current.objects.get(known)
            if item is None or item.kind != "component":
                raise Conflict([{"key":key, "id":known, "error":"幂等键所绑定的器件不存在，请核对先前的写入结果"}])
            if self.identity.records[known].get("add_request", request) != request:
                raise Conflict([{"key":key, "id":known, "error":"幂等键已绑定到不同的放置请求"}])
            return Component(self, known)
        if ref is None:
            resolved = self.resolve_device(lcsc)
            default = str(resolved.get("designator") or "U?").rstrip("?")
            prefix = re.match(r"[A-Za-z]+", default)
            if not prefix:
                raise ValueError(f"器件默认位号无效: {default}")
            used = {item.data["ref"].upper() for _, item in self.current.select("component")
                    if item.data.get("scope") == page["scope"] and item.data.get("ref")}
            number = 1
            while f"{prefix.group(0).upper()}{number}" in used:
                number += 1
            ref = f"{prefix.group(0).upper()}{number}"
        if any(item.data.get("scope") == page["scope"] and item.data.get("ref", "").casefold() == ref.casefold()
               for _, item in self.current.select("component")):
            raise Conflict([{"ref": ref, "error": "图页内位号已占用"}])
        grid = self.identity.seeds.get(f"grid:{page['scope']}", {"minor":1, "snap":False})
        if grid.get("snap"):
            pitch = grid["minor"]
            x, y = round(x / pitch) * pitch, round(y / pitch) * pitch
        stable = self.identity.register()
        if seed is not None:
            self.identity.seeds[seed] = stable
            self.identity.records[stable]["add_request"] = request
        self._record("add_pending", {"id":stable, "ref":ref, "lcsc":str(lcsc), "page":page["id"]})
        self.save()
        result = self.adapter.invoke({"action": "add", "projectId": self.project_id,
            "schematic": page["schematic"], "page": page["name"], "lcsc": str(lcsc),
            "x": x, "y": y, "rotation": rotation,
            "mirror": bool(mirror), "designator": ref, "properties": properties, "stableId":stable})
        self.refresh()
        native_key = f"{page['scope']}/{result['added']['primitiveId']}"
        identity = next((stable for stable, item in self.current.objects.items()
                         if item.kind == "component" and item.metadata.get("native_key") == native_key), None)
        if identity is None:
            raise Conflict([{"ref": ref, "error": "添加器件成功，但落盘回读没有找到该原生对象"}])
        if identity != stable:
            raise Conflict([{"expected":stable, "actual":identity, "error":"新增器件的稳定身份未恢复"}])
        self._record("add", {"id": identity, "ref": ref, "lcsc": str(lcsc), "page": page["id"]})
        self.revision = self._revision()
        self.save()
        return Component(self, identity)

    def resolve_device(self, lcsc):
        cache = getattr(self, "_device_cache", None)
        if cache is None:
            cache = self._device_cache = {}
        code = str(lcsc).upper()
        if code not in cache:
            cache[code] = self.adapter.invoke({"action":"resolve", "lcsc":code})
        return deepcopy(cache[code])

    def add_centered(self, lcsc, *, page=None, ref=None, center=(0, 0), rotation=0,
                     mirror=False, properties=None, key=None):
        device = self.resolve_device(lcsc)
        box = device.get("geometry", {}).get("bodyBBox") or device.get("geometry", {}).get("fullBBox")
        if not box:
            raise EDAError(f"器件 {lcsc} 没有可用的符号包围盒")
        angle = math.radians(float(rotation) % 360)
        corners = ((box["minX"], box["minY"]), (box["minX"], box["maxY"]),
                   (box["maxX"], box["minY"]), (box["maxX"], box["maxY"]))
        transformed = []
        for local_x, local_y in corners:
            if mirror:
                local_x = -local_x
            transformed.append((local_x * math.cos(angle) - local_y * math.sin(angle),
                                local_x * math.sin(angle) + local_y * math.cos(angle)))
        origin_x = float(center[0]) - (min(point[0] for point in transformed) +
                                      max(point[0] for point in transformed)) / 2
        origin_y = float(center[1]) - (min(point[1] for point in transformed) +
                                      max(point[1] for point in transformed)) / 2
        return self.add(lcsc, page=page, ref=ref, at=(origin_x, origin_y), rotation=rotation,
                        mirror=mirror, properties=properties, key=key)

    def trace(self, *points, page=None, net=None):
        """Draw an orthogonal polyline through pin endpoints or explicit coordinates."""
        if len(points) < 2:
            raise ValueError("trace requires at least two pin or coordinate endpoints")
        self.refresh()
        return self._trace(points, page=page, net=net)

    def trace_connected(self, *paths, page=None, net=None):
        """Write connected polylines as one wire group, optionally with one group name.

        Every junction must occur as an explicit vertex in each participating path.
        An interior crossing without a shared vertex is not an electrical junction.
        """
        if not paths:
            raise ValueError("trace_connected requires at least one path")
        self.refresh()
        selected = self._page(page) if page is not None else None
        polylines = []
        neighbors = {}
        for path in paths:
            selected, vertices = self._trace_vertices(path, selected)
            polylines.append(vertices)
            for start, end in zip(vertices, vertices[1:]):
                neighbors.setdefault(start, set()).add(end)
                neighbors.setdefault(end, set()).add(start)
        if selected is None:
            raise ValueError("a page is required when tracing between raw coordinates")

        pending = [polylines[0][0]]
        reached = {pending[0]}
        while pending:
            adjacent = neighbors[pending.pop()] - reached
            reached.update(adjacent)
            pending.extend(adjacent)
        if len(reached) != len(neighbors):
            raise ValueError("trace_connected paths must connect at explicit shared vertices")
        return self._write_wire(selected, polylines, net)

    def bus(self, *junctions, page=None, net=None):
        """Draw separately labeled orthogonal segments for one named schematic net."""
        if len(junctions) < 2:
            raise ValueError("bus requires at least two junctions")
        if not isinstance(net, str) or not net.strip():
            raise ValueError("bus requires an explicit net name")
        selected = Page(self, self._page(page)["scope"])
        return [self.trace(start, end, page=selected, net=net)
                for start, end in zip(junctions, junctions[1:])]

    def _trace(self, points, *, page, net):
        selected = self._page(page) if page is not None else None
        selected, vertices = self._trace_vertices(points, selected)
        if selected is None:
            raise ValueError("a page is required when tracing between raw coordinates")
        return self._write_wire(selected, [vertices], net)

    def _trace_vertices(self, points, selected):
        coordinates = []
        for point in points:
            if isinstance(point, Pin):
                if point.project is not self:
                    raise ValueError("trace pins must belong to one project")
                pin = self.current.objects.get(point.id)
                if pin is None or pin.kind != "pin":
                    raise Conflict([{"id":point.id, "error":"trace 引脚已不存在"}])
                pin_page = next(item for item in self.pages.values() if item["id"] == pin.data["page"])
                if selected and selected["scope"] != pin_page["scope"]:
                    raise ValueError("trace endpoints must belong to one schematic page")
                selected = pin_page
                coordinates.append((float(pin.geometry["x"]), float(pin.geometry["y"])))
            else:
                try:
                    x, y = map(float, point)
                except (TypeError, ValueError) as exc:
                    raise TypeError("trace points must be Pin objects or (x, y) pairs") from exc
                if not math.isfinite(x) or not math.isfinite(y):
                    raise ValueError("trace coordinates must be finite")
                coordinates.append((x, y))
        vertices = []
        for point in coordinates:
            if not vertices or vertices[-1] != point:
                vertices.append(point)
        if len(vertices) < 2:
            raise ValueError("trace must have non-zero length")
        if any(start[0] != end[0] and start[1] != end[1]
               for start, end in zip(vertices, vertices[1:])):
            raise ValueError("wire segments must be orthogonal; add explicit via points")
        return selected, vertices

    def _write_wire(self, selected, polylines, net):
        expected_segments = [[*start, *end] for vertices in polylines
                             for start, end in zip(vertices, vertices[1:])]
        lines = [[coordinate for vertex in vertices for coordinate in vertex] for vertices in polylines]
        result = self.adapter.invoke({"action":"wire", "projectId":self.project_id,
            "schematic":selected["schematic"], "page":selected["name"],
            "line":lines[0] if len(lines) == 1 else lines, "net":net})
        self.refresh()
        native_key = f"{selected['scope']}/{result['wire']['primitiveId']}"
        stable = self.identity.stable_from_native(native_key)
        entity = self.current.objects.get(stable)
        if (entity is None or _segment_key(entity.geometry["segments"]) != _segment_key(expected_segments)
                or entity.data["net"] != (result["wire"].get("net") or "")):
            raise EDAError(f"导线已写入，但源码回读的路径或网络不同: {native_key}")
        self._record("wire", {"id":stable, "page":selected["id"], "net":entity.data["net"]})
        self.save()
        return Wire(self, stable)

    def add_text(self, text, *, page=None, at, rotation=0):
        if not isinstance(text, str) or not text.strip():
            raise ValueError("schematic text must be a non-empty string")
        return self._add_graphic("text", page, at, rotation, text=text)

    def add_net_flag(self, net, *, page=None, at, kind="Ground", rotation=0):
        if not isinstance(net, str) or not net.strip():
            raise ValueError("net name must be a non-empty string")
        if kind not in {"Power", "Ground", "AnalogGround", "ProtectGround"}:
            raise ValueError(f"unsupported net flag type: {kind!r}")
        return self._add_graphic("net_flag", page, at, rotation, net=net, type=kind)

    def add_net_label(self, net, *, page=None, at, rotation=0, mirror=False):
        if not isinstance(net, str) or not net.strip():
            raise ValueError("net name must be a non-empty string")
        return self._add_graphic("net_label", page, at, rotation, net=net, mirror=bool(mirror))

    def label_pin(self, pin, net, *, rotation=0, mirror=False):
        page, anchor = self._pin_location(pin, "pin label")
        return self.add_net_label(net, page=page, at=anchor,
                                  rotation=rotation, mirror=mirror)

    def ground_pin(self, pin, *, via=None):
        page, (x, y) = self._pin_location(pin, "ground symbol")
        if via is None:
            if pin.side in {"left", "right"}:
                turn_x = x + (-20 if pin.side == "left" else 20)
                via = [(turn_x, y), (turn_x, y - 20)]
            elif pin.side == "bottom":
                via = [(x, y - 10)]
            elif pin.side == "top":
                via = [(x, y + 10)]
            else:
                raise ValueError("specify an orthogonal ground stub for this pin orientation with via=")
        via = list(via)
        if not via:
            raise ValueError("ground symbol requires a wire stub to the pin")
        anchor = tuple(via[-1])
        self.trace(pin, *via, page=page)
        result = self.add_net_flag("GND", page=page, at=anchor, kind="Ground", rotation=0)
        pins = result.get("pins", [])
        if len(pins) != 1 or (pins[0].get("x"), pins[0].get("y")) != anchor:
            raise EDAError(f"GND symbol did not land on pin {pin.parent.ref}.{pin.number}")
        return result

    def _pin_location(self, pin, action):
        if not isinstance(pin, Pin) or pin.project is not self:
            raise ValueError(f"{action} requires a pin from the same project")
        self.refresh()
        if pin.id not in self.current.objects or self.current.objects[pin.id].kind != "pin":
            raise Conflict([{"id":pin.id, "error":"pin no longer exists in the project"}])
        return pin.parent.page, (pin.x, pin.y)

    def add_rectangle(self, *, page=None, at, width, height, rotation=0):
        """Add a persisted, unfilled page rectangle by its lower-left anchor."""
        try:
            width, height = map(float, (width, height))
        except (TypeError, ValueError) as exc:
            raise ValueError("rectangle geometry must contain finite numeric values") from exc
        if not all(map(math.isfinite, (width, height))):
            raise ValueError("rectangle geometry must contain finite numeric values")
        if width <= 0 or height <= 0:
            raise ValueError("rectangle width and height must be positive")
        return self._add_graphic("rectangle", page, at, rotation, width=width, height=height)

    def set_no_connect(self, pin, enabled=True):
        """Mark a live Pin as intentionally unconnected, or clear that marker."""
        if not isinstance(pin, Pin) or pin.project is not self:
            raise ValueError("no-connect requires a pin from the same project")
        if not isinstance(enabled, bool):
            raise TypeError("enabled must be a bool")
        self.refresh()
        item = self.current.objects.get(pin.id)
        if item is None or item.kind != "pin":
            raise Conflict([{"id":pin.id, "error":"no-connect 引脚已不存在"}])
        parent = pin.parent
        page = parent.page.info
        result = self.adapter.invoke({"action":"pin_no_connect", "projectId":self.project_id,
            "schematic":page["schematic"], "page":page["name"], "primitiveId":parent.native_uuid,
            "pinId":item.metadata["native_id"], "noConnect":enabled})
        if result.get("noConnect") is not enabled:
            raise EDAError(f"EDA did not confirm the no-connect state for pin {pin.number}")
        return result

    def _add_graphic(self, action, page, at, rotation, **fields):
        selected = self._page(page)
        x, y = map(float, at)
        rotation = float(rotation) % 360
        if not all(map(math.isfinite, (x, y, rotation))):
            raise ValueError("position and rotation must be finite")
        return self.adapter.invoke({"action": action, "projectId": self.project_id,
            "schematic": selected["schematic"], "page": selected["name"],
            "x": x, "y": y, "rotation": rotation, **fields})

    def netlist(self, page=None):
        """Read the EDA canvas netlist for the schematic containing `page`."""
        selected = self._page(page)
        value = self.adapter.invoke({"action":"netlist", "projectId":self.project_id,
            "pageUuid":selected["scope"]}, timeout=120)
        result = parse_netlist(value)
        if result["project_id"] and result["project_id"] != self.project_id:
            raise EDAError("网表所属工程与选中图页的工程不同")
        return result

    def verify_netlist(self, expected, page=None, *, unnamed=None):
        return compare_netlist(self.netlist(page), expected, unnamed=unnamed)

    def _record(self, kind, payload):
        self.history.append({"id": uuid.uuid4().hex, "kind": kind, "time": time.time(),
                             "revision": self.revision, "details": payload})

    def diff(self):
        changes = []
        before, after = self.base.encode(), self.current.encode()

        def walk(path, old, new):
            if old == new:
                return
            if isinstance(old, dict) and isinstance(new, dict):
                for key in sorted(old.keys() | new.keys()):
                    walk([*path, key], old.get(key), new.get(key))
            else:
                changes.append({"path": path, "before": old, "after": new})

        walk([], before, after)
        self.last_changes = changes
        return changes

    def plan(self, desired=None, *, strategies=None):
        return merge_plan(self.base, self.current, desired or self.current, self.revision, strategies=strategies)

    def apply(self, patch):
        self.refresh()
        if patch.revision != self.revision:
            raise Conflict([{"error": "外部工程已变化，原子补丁已过期", "revision": self.revision}])
        candidate = apply_patch(self.current, patch)
        changed_components = set()
        for change in patch.changes:
            identity = change["path"][0]
            old, new = self.current.objects.get(identity), candidate.objects.get(identity)
            if not old or not new or old.kind != "component" or new.kind != old.kind:
                raise Conflict([{"path": change["path"], "error": "仅支持修改已有器件的位号或姿态"}])
            changed_components.add(identity)
        renames = []
        moves = []
        for identity in changed_components:
            old, new = self.current.objects[identity], candidate.objects[identity]
            if old.links != new.links or old.style != new.style or old.metadata != new.metadata:
                raise Conflict([{"id": identity, "error": "该对象补丁修改了不可直接写入的链接、样式或身份元数据"}])
            if "ref" not in new.data or {key:value for key,value in old.data.items() if key != "ref"} != {
                key:value for key,value in new.data.items() if key != "ref"}:
                raise Conflict([{"id": identity, "error": "只有位号可通过组件属性补丁直接落盘"}])
            if old.geometry.keys() != new.geometry.keys() or {key:value for key,value in old.geometry.items() if key not in {"x","y","rotation","mirror"}} != {
                key:value for key,value in new.geometry.items() if key not in {"x","y","rotation","mirror"}}:
                raise Conflict([{"id": identity, "error": "补丁修改了当前 EDA adapter 不支持的几何字段"}])
            if old.metadata.get("native_id") is None:
                raise Conflict([{"id": identity, "error": "缺少嘉立创 EDA 原生对象映射"}])
            if old.data.get("ref") != new.data.get("ref"):
                page = self.current.objects[old.data["page"]]
                renames.append({"identity": identity, "primitiveId": old.metadata["native_id"],
                    "scope": old.data["scope"], "schematic": page.data["schematic"], "page": page.data["name"],
                    "expected": old.data["ref"], "designator": new.data["ref"]})
            geometry = {key: new.geometry[key] for key in ("x", "y", "rotation", "mirror")
                        if key in new.geometry and new.geometry.get(key) != old.geometry.get(key)}
            if geometry:
                page = self.current.objects[old.data["page"]]
                moves.append({"identity":identity, "scope":old.data["scope"],
                    "schematic":page.data["schematic"], "page":page.data["name"],
                    "primitiveId":old.metadata["native_id"], "expectedRef":old.data["ref"],
                    "before":{key:old.geometry[key] for key in ("x", "y", "rotation", "mirror")},
                    **geometry})
        if renames or moves:
            self._apply_renames(renames, moves=moves)
        if changed_components:
            self.refresh()
            for identity in changed_components:
                requested = candidate.objects[identity]
                actual = self.current.objects.get(identity)
                if not actual or actual.data.get("ref") != requested.data.get("ref"):
                    raise Conflict([{"id": identity, "error": "应用后回读结果与补丁不一致"}])
        return self.diff()

    def snapshot(self):
        self.refresh()
        self.base = self.current.clone()
        self.revision = self._revision()
        self._record("snapshot", {"object_count": len(self.current.objects)})
        self.save()
        return self.revision

    def number_plan(self, **options):
        options = dict(options)
        options["locked"] = frozenset(self.resolve(item) for item in options.get("locked", ()))
        if options.get("scope") is not None:
            options["scope"] = self._page(options["scope"])["id"]
        return number_plan(self.current, Numbering(**options))

    def reassign(self, **options):
        changes = self.number_plan(**options)
        return self._apply_renames(self._rename_records(changes)) if changes else []

    def _rename_records(self, changes):
        result = []
        for change in changes:
            component = self.current.objects[change["id"]]
            page = self.current.objects[component.data["page"]]
            result.append({"identity": change["id"], "primitiveId": component.metadata["native_id"],
                "scope": component.data["scope"], "schematic": page.data["schematic"], "page": page.data["name"],
                "expected": change["old"], "designator": change["new"]})
        return result

    def _apply_renames(self, changes, *, moves=(), replay=None):
        if not changes and not moves:
            return []
        self.refresh()
        self.current.check()
        pose_fields = ("x", "y", "rotation", "mirror")
        desired = self.current.clone()
        changes, moves = deepcopy(changes), deepcopy(list(moves))
        for item in changes + moves:
            identity = item["identity"]
            entity = self.current.objects.get(identity)
            if entity is None or entity.kind != "component":
                raise Conflict([{"id":identity, "error":"事务器件已不存在"}])
            page = self.current.objects[entity.data["page"]]
            item.update(primitiveId=entity.metadata["native_id"], scope=entity.data["scope"],
                        schematic=page.data["schematic"], page=page.data["name"],
                        uniqueId=entity.metadata["unique_id"])
            target = desired.objects[identity]
            if "designator" in item:
                ref = item["designator"]
                if not isinstance(ref, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_?]*", ref):
                    raise ValueError(f"无效器件位号: {ref}")
                if item["expected"] != entity.data["ref"] or (
                    entity.metadata.get("ref_locked") and ref != item["expected"]
                ):
                    raise Conflict([{"id":identity, "error":"位号已锁定或被外部修改"}])
                target.data["ref"] = ref
            else:
                before = {key:entity.geometry[key] for key in pose_fields}
                if entity.metadata.get("layout_locked") or item.get("before", before) != before:
                    raise Conflict([{"id":identity, "error":"布局已锁定或被外部修改"}])
                item["before"] = before
                for key in pose_fields:
                    if key not in item:
                        continue
                    value = item[key]
                    valid = isinstance(value, bool) if key == "mirror" else (
                        type(value) in (float, int) and math.isfinite(value))
                    if not valid:
                        raise ValueError(f"无效几何值: {key}={value!r}")
                    target.geometry[key] = value
        desired.check()
        changes = [item for item in changes if item["expected"] != item["designator"]]
        moves = [item for item in moves if any(item[key] != item["before"][key] for key in pose_fields if key in item)]
        if not changes and not moves:
            return []
        current_refs = {}
        for identity, item in self.current.select("component"):
            if item.data.get("ref"):
                current_refs.setdefault(item.data["scope"], []).append(item.data["ref"])
        payload = {"action": "rename", "projectId": self.project_id,
                   "currentRefs": current_refs, "changes": changes, "moves": list(moves)}
        self._record("transaction_pending", {"changes": deepcopy(changes), "moves": list(moves)})
        self.save()
        pending = self.history[-1]["id"]
        try:
            self.adapter.invoke(payload, timeout=max(90, min(3600, (len(changes) + len(moves)) * 3)))
            self.refresh()
            for change in changes:
                entity = self.current.objects.get(change["identity"])
                if entity is None or entity.data.get("ref") != change["designator"]:
                    raise Conflict([{"id": change["identity"], "target": change["designator"],
                                     "error": "嘉立创 EDA 回读未确认新位号"}])
            for change in moves:
                entity = self.current.objects.get(change["identity"])
                if entity is None or any(entity.geometry.get(key) != change[key]
                                         for key in pose_fields if key in change):
                    raise Conflict([{"id":change["identity"], "error":"事务移动回读与目标不一致"}])
        except (EDAError, KeyError, ValueError) as exc:
            self._record("transaction_error", {"pending":pending, "error":str(exc)})
            self.save()
            raise
        self.revision = self._revision()
        details = {"changes":changes, "moves":moves, "verified":True, "pending":pending}
        if replay is None:
            self.redo_stack.clear()
            self._record("transaction_commit", details)
        else:
            direction, event = replay
            event["undone"] = direction == "undo"
            if event["undone"]:
                self.redo_stack.append(event["id"])
            else:
                self.redo_stack.pop()
            self._record(direction, {**details, "transaction":event["id"]})
        self.save()
        return changes

    def rename(self, identifier, designator):
        stable = self.resolve(identifier)
        entity = self.current.objects[stable]
        return self._apply_renames(self._rename_records([{"id": stable,
            "old": entity.data["ref"], "new": designator, "page": entity.data["page"]}]))

    def undo(self):
        event = next((item for item in reversed(self.history)
                      if item["kind"] == "transaction_commit" and not item.get("undone")), None)
        if event is None:
            raise Conflict([{"error":"没有可撤销的位号或布局事务"}])
        changes = [{**change, "expected":change["designator"], "designator":change["expected"]}
                   for change in event["details"]["changes"]]
        ref_after = {change["identity"]:change["expected"] for change in changes}
        moves = []
        for change in event["details"]["moves"]:
            before = change["before"]
            after = {key:change.get(key, value) for key, value in before.items()}
            moves.append({**change, **before, "before":after,
                          "expectedRef":ref_after.get(change["identity"], change["expectedRef"])})
        self._apply_renames(changes, moves=moves, replay=("undo", event))
        return {"undone":event["id"], "changes":len(changes), "moves":len(moves)}

    def redo(self):
        if not self.redo_stack:
            raise Conflict([{"error":"没有可重做的事务"}])
        event = next((item for item in reversed(self.history) if item["id"] == self.redo_stack[-1]), None)
        if event is None:
            raise Conflict([{"error":"重做事务不在保留的历史中"}])
        changes, moves = (event["details"][key] for key in ("changes", "moves"))
        self._apply_renames(changes, moves=moves, replay=("redo", event))
        return {"redone":event["id"], "changes":len(changes), "moves":len(moves)}

    def move(self, identifier, *, dx=0, dy=0, x=None, y=None, rotation=None):
        with self.transaction() as transaction:
            stable = transaction.move(identifier, dx=dx, dy=dy, x=x, y=y, rotation=rotation)
        return self.component(stable)

    def _constraint_moves(self, moves):
        if not moves:
            return moves
        constraints = [Relation(**item.data) for _, item in self.current.select("constraint")]
        affected = set(moves)
        while True:
            dependents = {rule.target for rule in constraints if rule.source in affected} - affected
            if not dependents:
                break
            affected.update(dependents)
        candidate = self.current.clone()
        for identity, fields in moves.items():
            candidate.objects[identity].geometry.update(fields)
        resolved = deepcopy(moves)
        for identity in sorted(affected):
            geometry = position(candidate, identity, constraints)
            resolved.setdefault(identity, {}).update(x=geometry["x"], y=geometry["y"])
        return resolved

    def grid(self, page=None, *, major=10, minor=5, snap=True):
        if major <= 0 or minor <= 0 or major % minor:
            raise ValueError("major、minor 必须是正数，且 major 必须是 minor 的整数倍")
        item = self._page(page)
        settings = {"major":major, "minor":minor, "snap":bool(snap)}
        self.identity.seeds[f"grid:{item['scope']}"] = settings
        self.revision = self._revision()
        self.save()
        return settings

    def lock_ref(self, identifier, locked=True):
        stable = self.resolve(identifier)
        if self.current.objects[stable].kind != "component":
            raise TypeError("only schematic components have designators")
        self.current.objects[stable].metadata["ref_locked"] = bool(locked)
        self.identity.records[stable]["ref_locked"] = bool(locked)
        self._record("ref_lock", {"id": stable, "locked": bool(locked)})
        self.revision = self._revision()
        self.save()
        return stable

    def component(self, identifier):
        stable = self.resolve(identifier)
        if self.current.objects[stable].kind != "component":
            raise TypeError("object is not a schematic component")
        return Component(self, stable)

    def validate(self, page=None):
        item = self._page(page)
        return self.adapter.invoke({"action": "validate", "pageUuid": item["scope"],
                                    "projectId": self.project_id}, timeout=120)

    def validate_source(self, page=None):
        """Run the official file-format check on the page already persisted to disk."""
        return self.adapter.validate_source(self._page(page)["path"])

    def highlight_nets(self, *nets, page=None, select=False):
        """Request a native schematic cross-probe for the named networks."""
        if not nets or any(not isinstance(net, str) or not net.strip() for net in nets):
            raise ValueError("highlight_nets requires one or more non-empty network names")
        item = self._page(page)
        return self.adapter.invoke({"action": "highlight_nets", "projectId": self.project_id,
                                    "schematic": item["schematic"], "page": item["name"],
                                    "pageUuid": item["scope"], "nets": list(dict.fromkeys(nets)),
                                    "select": bool(select)})

    def plan_layout(self, parts, *, center, scale_x=0.75, scale_y=0.7, grid=10):
        """Plan compact anchors without writing components. Map refs to add() options plus lcsc."""
        placements = {}
        for ref, options in parts.items():
            x, y = options["at"]
            pose = {"x": x, "y": y, "rotation": options.get("rotation", 0),
                    "mirror": options.get("mirror", False)}
            placements[ref] = (pose, symbol_bounds(self, options["lcsc"]))
        return plan_compaction(placements, center=center, scale_x=scale_x, scale_y=scale_y, grid=grid)

    def layout(self, page=None, *, grid=10, origin=None):
        """Create a geometry-aware layout plan centered on the selected sheet by default."""
        selected = self._page(page) if page is not None else self._page(next(iter(self.pages)))
        if origin is None:
            title_block = selected.get("details", {}).get("titleBlockData") or {}
            width = title_block.get("Width", {}).get("value", 1170)
            height = title_block.get("Height", {}).get("value", 825)
            origin = (float(width) / 2, float(height) / 2)
        return Layout(self, grid=grid, origin=origin)

    def _apply_moves(self, changes):
        if not changes:
            return []
        return self._apply_renames([], moves=changes)

    def render(self, page=None, *, path=None, region=None, format="svg", width=None):
        item = self._page(page)
        if format not in {"svg", "png"}:
            raise ValueError("渲染格式必须为 svg 或 png")
        if width is not None and (type(width) is not int or width <= 0):
            raise ValueError("render width must be a positive integer in pixels")
        destination = self.root / (path or f"preview.{format}")
        destination = destination.resolve()
        if self.root not in destination.parents:
            raise ValueError("render output must stay inside the project directory")
        if not region:
            title_block = item["details"].get("titleBlockData") or {}
            region = {"minX":0, "minY":0, "maxX":title_block.get("Width", {}).get("value") or 1170,
                      "maxY":title_block.get("Height", {}).get("value") or 825}
        elif {"x", "y", "width", "height"} <= region.keys():
            region = {"minX":region["x"], "minY":region["y"],
                      "maxX":region["x"] + region["width"],
                      "maxY":region["y"] + region["height"]}
        response = self.adapter.invoke({"action": "render", "pageUuid": item["scope"],
            "projectId": self.project_id, "schematic": item["schematic"], "page": item["name"],
            "region": region, "format": format, "width": width}, timeout=120)
        content = __import__("base64").b64decode(response["data"], validate=True)
        if not content:
            raise EDAError("EDA 未返回有效图像")
        destination.write_bytes(content)
        return destination


class Page:
    def __init__(self, project, scope):
        self.project = project
        self.scope = scope

    @property
    def info(self):
        return self.project.pages[self.scope]

    @property
    def name(self):
        return self.info["name"]

    @property
    def id(self):
        return self.info["id"]

    @property
    def components(self):
        return [Component(self.project, identity) for identity, item in self.project.current.select("component")
                if item.data.get("page") == self.id]

    def add(self, lcsc, *, ref=None, at=(0, 0), rotation=0, mirror=False, properties=None, key=None):
        return self.project.add(lcsc, page=self, ref=ref, at=at, rotation=rotation,
                                mirror=mirror, properties=properties, key=key)

    def add_centered(self, lcsc, **options):
        return self.project.add_centered(lcsc, page=self, **options)

    def layout(self, *, grid=10, origin=None):
        return self.project.layout(self, grid=grid, origin=origin)

    def trace(self, *points, net=None):
        return self.project.trace(*points, page=self, net=net)

    def trace_connected(self, *paths, net=None):
        return self.project.trace_connected(*paths, page=self, net=net)

    def bus(self, *junctions, net=None):
        return self.project.bus(*junctions, page=self, net=net)

    def add_text(self, text, *, at, rotation=0):
        return self.project.add_text(text, page=self, at=at, rotation=rotation)

    def add_net_flag(self, net, *, at, kind="Ground", rotation=0):
        return self.project.add_net_flag(net, page=self, at=at, kind=kind, rotation=rotation)

    def add_net_label(self, net, *, at, rotation=0, mirror=False):
        return self.project.add_net_label(net, page=self, at=at, rotation=rotation, mirror=mirror)

    def label(self, pin, net, *, rotation=0, mirror=False):
        if not isinstance(pin, Pin) or pin.project is not self.project:
            raise ValueError("pin label requires a pin from the same project")
        if pin.parent.page.scope != self.scope:
            raise ValueError("pin label must use a pin on this schematic page")
        return self.project.label_pin(pin, net, rotation=rotation, mirror=mirror)

    def ground(self, pin, *, via=None):
        if not isinstance(pin, Pin) or pin.project is not self.project:
            raise ValueError("ground symbol requires a pin from the same project")
        if pin.parent.page.scope != self.scope:
            raise ValueError("ground symbol must use a pin on this schematic page")
        return self.project.ground_pin(pin, via=via)

    def add_rectangle(self, *, at, width, height, rotation=0):
        return self.project.add_rectangle(page=self, at=at, width=width, height=height,
                                          rotation=rotation)

    def netlist(self):
        return self.project.netlist(self)

    def verify_netlist(self, expected, *, unnamed=None):
        return self.project.verify_netlist(expected, self, unnamed=unnamed)

    def highlight_nets(self, *nets, select=False):
        return self.project.highlight_nets(*nets, page=self, select=select)

    def validate_source(self):
        return self.project.validate_source(self)

    def reassign(self, **options):
        return self.project.reassign(scope=self.id, **options)

    def transaction(self):
        return self.project.transaction()

    def render(self, *, path=None, region=None, format="svg", width=None):
        return self.project.render(self, path=path, region=region, format=format, width=width)


class Component:
    def __init__(self, project, identity):
        self.project = project
        self.id = identity

    @property
    def entity(self):
        return self.project.current.objects[self.id]

    @property
    def ref(self):
        return self.entity.data["ref"]

    @property
    def short_id(self):
        return self.project.identity.records[self.id]["short"]

    @property
    def native_uuid(self):
        return self.entity.metadata["native_id"]

    @property
    def unique_id(self):
        return self.entity.metadata.get("unique_id", "")

    @property
    def part(self):
        return self.entity.data.get("part", "")

    @property
    def value(self):
        return self.entity.data.get("value", "")

    @property
    def x(self):
        return self.entity.geometry["x"]

    @property
    def y(self):
        return self.entity.geometry["y"]

    @property
    def page(self):
        return Page(self.project, self.entity.data["scope"])

    @property
    def properties(self):
        return deepcopy(self.entity.metadata.get("properties", {}))

    def move(self, *, dx=0, dy=0, x=None, y=None, rotation=None):
        return self.project.move(self.id, dx=dx, dy=dy, x=x, y=y, rotation=rotation)

    def rename(self, designator):
        self.project.rename(self.id, designator)
        return self

    def lock_ref(self, locked=True):
        self.project.lock_ref(self.id, locked)
        return self

    def pin(self, identifier):
        matches = [pin_id for pin_id in self.entity.links.get("pins", [])
                   if str(self.project.current.objects[pin_id].data.get("number")) == str(identifier) or
                   self.project.current.objects[pin_id].data.get("name", "").casefold() == str(identifier).casefold()]
        if len(matches) != 1:
            raise KeyError(f"引脚 {identifier!r} 不存在或不唯一: {self.ref}")
        return Pin(self.project, matches[0])

    __getitem__ = pin

    def __repr__(self):
        return f"Component(ref={self.ref!r}, id={self.short_id!r}, part={self.part!r})"


class Pin:
    def __init__(self, project, identity):
        self.project = project
        self.id = identity

    @property
    def name(self):
        return self.project.current.objects[self.id].data["name"]

    @property
    def number(self):
        return self.project.current.objects[self.id].data["number"]

    @property
    def x(self):
        return self.project.current.objects[self.id].geometry["x"]

    @property
    def y(self):
        return self.project.current.objects[self.id].geometry["y"]

    @property
    def parent(self):
        return Component(self.project, self.project.current.objects[self.id].data["parent"])

    @property
    def side(self):
        return self.project.current.objects[self.id].geometry["side"]

    @property
    def length(self):
        return self.project.current.objects[self.id].geometry["length"]

    @property
    def short_id(self):
        return self.project.identity.records[self.id]["short"]

    def set_no_connect(self, enabled=True):
        return self.project.set_no_connect(self, enabled)


class Module:
    def __init__(self, project, identity):
        self.project = project
        self.id = identity

    @property
    def name(self):
        return self.project.current.objects[self.id].data["name"]

    @property
    def components(self):
        return [Component(self.project, identity)
                for identity in self.project.current.objects[self.id].links.get("members", [])]

    def move(self, *, dx=0, dy=0):
        with self.project.transaction() as edit:
            for component in self.components:
                edit.move(component.id, dx=dx, dy=dy)
        return self

    def lock(self):
        for component in self.components:
            component.entity.metadata["layout_locked"] = True
            self.project.identity.records[component.id]["layout_locked"] = True
        self.project.revision = self.project._revision()
        self.project.save()
        return self


class Wire:
    def __init__(self, project, identity):
        self.project = project
        self.id = identity

    @property
    def net(self):
        return self.project.current.objects[self.id].data["net"]

    @property
    def segments(self):
        return deepcopy(self.project.current.objects[self.id].geometry["segments"])

    @property
    def pins(self):
        return [Pin(self.project, identity) for identity in self.project.current.objects[self.id].links["pins"]]

    @property
    def short_id(self):
        return self.project.identity.records[self.id]["short"]


class Transaction:
    """Atomic batch renumber / move with editor-side preconditions and rollback."""

    def __init__(self, project):
        self.project = project
        self.revision = project.revision
        self.renames = {}
        self.moves = {}

    def __enter__(self):
        return self

    def rename(self, identifier, designator):
        identity = self.project.resolve(identifier)
        if self.project.current.objects[identity].kind != "component":
            raise TypeError("only schematic components have designators")
        self.renames[identity] = designator
        return identity

    def move(self, identifier, *, dx=0, dy=0, x=None, y=None, rotation=None):
        identity = self.project.resolve(identifier)
        item = self.project.current.objects[identity]
        if item.kind != "component":
            raise TypeError("only schematic components can be moved")
        values = self.moves.setdefault(identity, {})
        values.update(x=values.get("x", item.geometry["x"]) + dx if x is None else x,
                      y=values.get("y", item.geometry["y"]) + dy if y is None else y)
        if rotation is not None:
            values["rotation"] = rotation % 360
        return identity

    def __exit__(self, exc_type, exc, traceback):
        if exc_type is not None:
            return False
        if self.project.revision != self.revision:
            self.project.refresh()
            raise Conflict([{"error": "工程在准备事务期间被修改"}])
        candidate = self.project.current.clone()
        for identity, designator in self.renames.items():
            candidate.objects[identity].data["ref"] = designator
        used = {}
        for identity, item in candidate.select("component"):
            if not item.data.get("ref"):
                continue
            key = (item.data.get("scope"), item.data["ref"].casefold())
            if key in used:
                raise Conflict([{"ref":item.data["ref"], "ids":[identity, used[key]], "error":"位号冲突"}])
            used[key] = identity
        candidate.check()
        renames = self.project._rename_records([{"id":identity,
            "old":self.project.current.objects[identity].data["ref"], "new":designator}
            for identity, designator in self.renames.items()
            if designator != self.project.current.objects[identity].data["ref"]])
        moves = []
        for identity, geometry in self.project._constraint_moves(self.moves).items():
            item = self.project.current.objects[identity]
            page = self.project.current.objects[item.data["page"]]
            if any(item.geometry.get(key) != value for key, value in geometry.items()):
                moves.append({"identity":identity, "primitiveId":item.metadata["native_id"],
                    "expectedRef":item.data["ref"],
                    "schematic":page.data["schematic"], "page":page.data["name"],
                    "before":{key:item.geometry.get(key, default) for key, default in
                              (("x", 0), ("y", 0), ("rotation", 0), ("mirror", False))}, **geometry})
        if renames or moves:
            self.project._apply_renames(renames, moves=moves)


def _identity_name(component):
    return component.entity.data.get("ref") or component.short_id
