"""Windows command-line entry points; every EDA action uses the installed CLI."""

import argparse
import json
import runpy
import subprocess
import sys
from pathlib import Path

from .native import EDAError, find_cli
from .project import Project
from .state import Conflict, Patch, State


def _json(value):
    payload = json.dumps(value, ensure_ascii=False, indent=2, default=str)
    if getattr(sys.stdout, "buffer", None) is None:
        print(payload)
    else:
        sys.stdout.buffer.write((payload + "\n").encode("utf-8"))


def _project(args, callback):
    with Project.open(args.project, session=args.session) as project:
        return callback(project)


def _inspect(project):
    components = []
    for identity, item in project.current.select("component"):
        components.append({"id": identity, "short_id": project.identity.records[identity]["short"],
            "ref": item.data["ref"], "part": item.data.get("part", ""),
            "page": project.current.objects[item.data["page"]].data["schematic"] + "/" +
                    project.current.objects[item.data["page"]].data["name"],
            "position": item.geometry, "locked": item.metadata.get("ref_locked", False)})
    return {"project": project.name, "project_id": project.project_id,
            "revision": project.revision,
            "pages": [{"id": page["id"], "name": page["schematic"] + "/" + page["name"]}
                      for page in project.pages.values()], "components": components,
            "object_count": len(project.current.objects), "sidecar": str(project.ledger)}


def _run(args):
    if not args.trusted:
        raise EDAError("脚本执行需要明确指定 --trusted。当前 CLI 未配置 Windows AppContainer 隔离。")
    script = Path(args.script).resolve()
    if not script.is_file():
        raise FileNotFoundError(f"找不到 Python 脚本: {script}")
    namespace = {"__name__":"__main__", "__file__":str(script), "__package__":None,
                 "Project":Project, "__builtins__":__builtins__}
    project = None
    try:
        if args.project:
            project = Project.open(args.project, session=args.session)
            namespace["project"] = project
            namespace["sch"] = project.sch(args.page)
            namespace["PROJECT"] = project
        runpy.run_path(str(script), init_globals=namespace, run_name="__main__")
        if project:
            return {"ok":True, "project_id":project.project_id,
                    "revision":project.revision, "sidecar":str(project.ledger)}
        return {"ok":True, "script":str(script)}
    finally:
        if project:
            project.close()


def _serve_stdio():
    command = [find_cli(), "--mcp", "stdio"]
    completed = subprocess.run(command, stdin=sys.stdin.buffer, stdout=sys.stdout.buffer,
                               stderr=sys.stderr.buffer, check=False)
    return completed.returncode


def build_parser():
    parser = argparse.ArgumentParser(prog="schematic", description="Agent-friendly 嘉立创 EDA 原理图 SDK")
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser("run", help="在 EDA 工程上下文中执行受信任的 Python 脚本")
    run.add_argument("script")
    run.add_argument("--project")
    run.add_argument("--page")
    run.add_argument("--trusted", action="store_true")

    inspect = commands.add_parser("inspect", help="读取对象、位号和稳定身份")
    inspect.add_argument("project")
    inspect.add_argument("--ir", action="store_true", help="输出完整 Circuit IR JSON")

    validate = commands.add_parser("validate", help="执行嘉立创 EDA 原理图 DRC")
    validate.add_argument("project")
    validate.add_argument("--page")

    diff = commands.add_parser("diff", help="显示最近一次 Python 快照以来的工程差异")
    diff.add_argument("project")
    diff.add_argument("--desired", help="Circuit IR JSON；生成可应用补丁")

    apply = commands.add_parser("apply", help="应用位号和几何补丁")
    apply.add_argument("project")
    apply.add_argument("patch")

    renumber = commands.add_parser("renumber", help="预览或应用原子重新编号")
    renumber.add_argument("project")
    renumber.add_argument("--page")
    renumber.add_argument("--prefix")
    renumber.add_argument("--start", type=int, default=1)
    renumber.add_argument("--step", type=int, default=1)
    renumber.add_argument("--order", choices=("coordinate","module","page","type"), default="coordinate")
    renumber.add_argument("--apply", action="store_true")

    render = commands.add_parser("render", help="导出嘉立创 EDA SVG / PNG 到工程目录")
    render.add_argument("project")
    render.add_argument("--page")
    render.add_argument("--output")
    render.add_argument("--format", choices=("svg","png"), default="svg")

    snapshot = commands.add_parser("snapshot", help="更新 Base 快照并持久化稳定身份")
    snapshot.add_argument("project")

    undo = commands.add_parser("undo", help="撤销最近一次重编号或移动事务")
    undo.add_argument("project")

    redo = commands.add_parser("redo", help="重做最近一次撤销的重编号或移动")
    redo.add_argument("project")

    serve = commands.add_parser("serve", help="转发嘉立创 EDA 官方 MCP 服务")
    serve.add_argument("transport", choices=("stdio",))
    for command in (run, inspect, validate, diff, apply, renumber, render, snapshot, undo, redo):
        command.add_argument("--session", help="绑定已经打开目标工程的 EDA 会话 ID")
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "serve":
            return _serve_stdio()
        if args.command == "run":
            result = _run(args)
        elif args.command == "inspect":
            result = _project(args, (lambda project: project.state.encode()) if args.ir else _inspect)
        elif args.command == "diff":
            if args.desired:
                desired = State.decode(json.loads(Path(args.desired).read_text(encoding="utf-8-sig")))
                result = _project(args, lambda project: project.plan(desired).encode())
            else:
                result = _project(args, lambda project: project.diff())
        elif args.command == "apply":
            patch = Patch(**json.loads(Path(args.patch).read_text(encoding="utf-8-sig")))
            result = _project(args, lambda project: project.apply(patch))
        elif args.command == "snapshot":
            result = _project(args, lambda project: {"revision":project.snapshot(),
                                                              "sidecar":str(project.ledger)})
        elif args.command == "validate":
            result = _project(args, lambda project: project.validate(args.page))
        elif args.command == "renumber":
            def renumber(project):
                options = {"prefix":args.prefix, "start":args.start, "step":args.step,
                           "order":args.order}
                if args.page:
                    options["scope"] = project._page(args.page)["id"]
                changes = project.number_plan(**options)
                if args.apply and changes:
                    project.reassign(**options)
                return {"changes":changes, "applied":args.apply, "revision":project.revision}
            result = _project(args, renumber)
        elif args.command == "render":
            result = _project(args, lambda project: str(project.render(
                args.page, path=args.output, format=args.format)))
        elif args.command == "undo":
            result = _project(args, lambda project: project.undo())
        elif args.command == "redo":
            result = _project(args, lambda project: project.redo())
        _json(result)
        return 0
    except Conflict as error:
        _json({"ok":False, "error":{"type":"Conflict", "message":str(error), "details":error.details}})
        return 2
    except (EDAError, ValueError, KeyError, OSError) as error:
        _json({"ok":False, "error":{"type":type(error).__name__, "message":str(error)}})
        return 2
    except Exception as error:
        _json({"ok":False, "error":{"type":type(error).__name__, "message":str(error)}})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
