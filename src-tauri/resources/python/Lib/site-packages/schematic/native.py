"""Small adapter over the installed, runtime-discovered JLCEDA Pro CLI."""

import hashlib
import json
import locale
import os
import shutil
import subprocess
from pathlib import Path


class EDAError(RuntimeError):
    pass


def _decode(data):
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode(locale.getencoding(), errors="replace")


def _command(command, *, timeout, source=None):
    try:
        process = subprocess.run(command, input=source.encode("utf-8") if source is not None else None,
                                 capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise EDAError(f"嘉立创 EDA CLI 调用失败 ({command[1]}): {exc}") from exc
    if process.returncode:
        raise EDAError(_decode(process.stderr).strip() or _decode(process.stdout).strip()
                       or f"嘉立创 EDA CLI 退出码: {process.returncode}")
    return envelope(_decode(process.stdout), command[1])


def find_cli():
    candidate = os.environ.get("LCEDA_PRO") or shutil.which("lceda-pro")
    if candidate:
        return candidate
    path = Path("C:/Program Files/lceda-pro/lceda-pro.exe")
    if path.is_file():
        return str(path)
    raise EDAError("找不到嘉立创 EDA 专业版。请设置 LCEDA_PRO，或安装桌面专业版 v4.1.70 及以上。")


def envelope(text, command):
    try:
        result = json.loads(text)
    except json.JSONDecodeError as exc:
        raise EDAError(f"CLI 返回了非 JSON 响应 ({command}): {text[-1000:]}") from exc
    if not result.get("ok"):
        raise EDAError(f"嘉立创 EDA 命令失败 ({command}): {json.dumps(result.get('error'), ensure_ascii=False)}")
    return result.get("value")


class NativeAdapter:
    def __init__(self, session, *, executable=None, timeout=90, owned=False):
        self.executable = executable or find_cli()
        self.session = session
        self.timeout = timeout
        self.owned = owned

    @classmethod
    def open(cls, project, *, executable=None):
        executable = executable or find_cli()
        path = Path(project).resolve()
        root = path.parent if path.is_file() else path
        project_id = hashlib.sha256(str(root).encode("utf-8")).hexdigest()
        sessions = _command([executable, "session", "list"], timeout=30)
        for session in sessions:
            if session.get("status") != "alive":
                continue
            try:
                result = _command([executable, "invoke", "--session", session["sessionId"],
                    "--code-file", "-", "--timeout", "5000"], timeout=15,
                    source="return await eda.dmt_Project.getCurrentProjectInfo();")
            except EDAError:
                continue
            if result and result.get("uuid") == project_id:
                return cls(session["sessionId"], executable=executable, owned=False)
        command = [executable, "open", "--path", path.as_posix(), "--headless", "true"]
        result = _command(command, timeout=120)
        if not result or not result.get("sessionId"):
            raise EDAError(f"打开工程没有返回会话: {result}")
        return cls(result["sessionId"], executable=executable, owned=True)

    @classmethod
    def open_blank(cls, *, executable=None):
        executable = executable or find_cli()
        try:
            before = _command([executable, "session", "list"], timeout=30)
        except EDAError:
            before = []
        previous = {session.get("sessionId") for session in before}
        command = [executable, "open", "--headless", "true"]
        try:
            result = _command(command, timeout=120)
        except EDAError as open_error:
            try:
                after = _command([executable, "session", "list"], timeout=30)
            except EDAError:
                raise open_error
            candidates = [session for session in after
                if session.get("sessionId") not in previous and session.get("status") == "alive"
                and session.get("origin") == "cli" and session.get("headless") is True
                and session.get("path") is None]
            if len(candidates) != 1:
                raise open_error
            result = {"sessionId": candidates[0]["sessionId"]}
        if not result or not result.get("sessionId"):
            raise EDAError(f"打开编辑器没有返回会话: {result}")
        return cls(result["sessionId"], executable=executable, owned=True)

    def invoke(self, arguments, *, timeout=None):
        package = Path(__file__).with_name("native.js")
        source = package.read_text(encoding="utf-8").replace(
            "const a = __CLI__.args;",
            "const a = " + json.dumps(arguments, ensure_ascii=False) + ";",
            1)
        timeout = timeout or self.timeout
        command = [self.executable, "invoke", "--session", str(self.session),
                   "--code-file", "-", "--timeout", str(int(timeout * 1000))]
        return _command(command, timeout=timeout + 10, source=source)

    def validate_source(self, path):
        return _command([self.executable, "format", "validate", "--file", str(path)], timeout=120)

    def close(self):
        if not self.owned:
            return
        command = [self.executable, "session", "close", "--session", str(self.session), "--destroy", "true"]
        result = _command(command, timeout=30)
        self.owned = False
        return result
