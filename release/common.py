"""Shared helpers for the SongBuddy mobile release pipeline (stdlib only)."""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence


PIPELINE_VERSION = "1.0.0"
SCHEMA_VERSION = 1
UNPROVISIONED = "UNPROVISIONED"
IS_WINDOWS = os.name == "nt"


class PipelineError(RuntimeError):
    """A validation, signing, or gate failure that should exit cleanly (no traceback)."""


def utc_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def read_json(path: Path) -> Any:
    try:
        with Path(path).open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError as exc:
        raise PipelineError(f"JSON file not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise PipelineError(f"Invalid JSON in {path}: {exc}") from exc


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def dump_json_atomic(path: Path, obj: Any) -> None:
    atomic_write_bytes(path, (json.dumps(obj, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))


def run_cmd(
    args: Sequence[Any],
    *,
    cwd: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
    timeout: int = 900,
    check: bool = True,
) -> subprocess.CompletedProcess:
    """Run a command without echoing its environment (which may hold signing secrets)."""
    cmd = [str(a) for a in args]
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd) if cwd else None,
            env=dict(env) if env is not None else None,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except FileNotFoundError as exc:
        raise PipelineError(f"Required executable not found: {cmd[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise PipelineError(f"Command timed out after {timeout}s: {Path(cmd[0]).name}") from exc
    if check and proc.returncode != 0:
        output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        tail = "\n".join(output.strip().splitlines()[-25:])
        raise PipelineError(
            f"Command failed (exit {proc.returncode}): {Path(cmd[0]).name} {' '.join(cmd[1:3])}\n{tail}"
        )
    return proc


def tail_output(proc: subprocess.CompletedProcess, lines: int = 20) -> str:
    text = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    return "\n".join(text.splitlines()[-lines:])


def which_required(name: str) -> str:
    found = shutil.which(name)
    if not found:
        raise PipelineError(f"Required executable not on PATH: {name}")
    return found


def jdk_bin_dir() -> Path:
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        candidate = Path(java_home) / "bin"
        if candidate.is_dir():
            return candidate
    java = shutil.which("java")
    if java:
        return Path(java).resolve().parent
    raise PipelineError("JDK not found: set JAVA_HOME to a JDK 21 installation")


def jdk_tool(name: str) -> Path:
    exe = name + (".exe" if IS_WINDOWS else "")
    path = jdk_bin_dir() / exe
    if not path.is_file():
        alt = shutil.which(name)
        if alt:
            return Path(alt)
        raise PipelineError(f"JDK tool not found: {exe} (looked in {jdk_bin_dir()})")
    return path


def java_version_line() -> str:
    proc = run_cmd([jdk_tool("java"), "-version"])
    text = (proc.stderr or "") + "\n" + (proc.stdout or "")
    for line in text.splitlines():
        line = line.strip()
        if line:
            return line
    return ""


def java_major() -> int:
    line = java_version_line()
    match = re.search(r'version "([^"]+)"', line)
    if not match:
        raise PipelineError(f"Unable to parse Java version from: {line}")
    parts = re.split(r"[._+-]", match.group(1))
    if parts[0] == "1" and len(parts) > 1:
        return int(parts[1])
    return int(parts[0])


def node_version() -> str:
    node = shutil.which("node")
    if not node:
        raise PipelineError("node is not on PATH")
    return run_cmd([node, "--version"]).stdout.strip().lstrip("v")


def npm_version() -> str:
    npm = shutil.which("npm.cmd" if IS_WINDOWS else "npm") or shutil.which("npm")
    if not npm:
        raise PipelineError("npm is not on PATH")
    return run_cmd([npm, "--version"]).stdout.strip()


def npx_command() -> str:
    exe = shutil.which("npx.cmd" if IS_WINDOWS else "npx") or shutil.which("npx")
    if not exe:
        raise PipelineError("npx is not on PATH")
    return exe


def android_sdk_root() -> Path:
    for env_name in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        value = os.environ.get(env_name)
        if value and Path(value).is_dir():
            return Path(value)
    raise PipelineError("Android SDK not found: set ANDROID_HOME or ANDROID_SDK_ROOT")


def android_tool(name: str, build_tools_version: str) -> Path:
    base = android_sdk_root() / "build-tools" / build_tools_version
    candidates = [base / (name + suffix) for suffix in ((".exe", ".bat", "") if IS_WINDOWS else ("",))]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise PipelineError(
        f"Android build-tools {build_tools_version} tool not found: {name} under {base}"
    )


def host_description() -> dict:
    return {
        "os": platform.system(),
        "osRelease": platform.release(),
        "machine": platform.machine(),
        "python": platform.python_version(),
    }


def strip_signing_env(env: Mapping[str, str], secret_env_names: Sequence[str]) -> dict:
    """Copy env with every signing credential variable removed so build jobs never see them."""
    clean = dict(env)
    for key in list(clean):
        if key in secret_env_names:
            clean.pop(key, None)
        elif key.endswith(("_KEYSTORE_BASE64", "_STORE_PASSWORD", "_KEY_PASSWORD")):
            clean.pop(key, None)
    return clean


def prepare_android_env(extra: Optional[Mapping[str, str]] = None) -> dict:
    env = os.environ.copy()
    env["JAVA_HOME"] = str(jdk_bin_dir().parent)
    sdk = android_sdk_root()
    env["ANDROID_HOME"] = str(sdk)
    env["ANDROID_SDK_ROOT"] = str(sdk)
    if extra:
        env.update(extra)
    return env


def print_json(obj: Any) -> None:
    print(json.dumps(obj, indent=2, ensure_ascii=False))


def eprint(*args: Any) -> None:
    print(*args, file=sys.stderr)
