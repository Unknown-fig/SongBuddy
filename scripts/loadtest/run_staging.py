#!/usr/bin/env python3
"""Launch a production-mode SongBuddy server with mocked outbound APIs and a resource monitor.

Launch this script with the working directory set to a staged SongBuddy checkout
(containing server.py and public/). It installs scripts/loadtest/mock_apis.py
before importing server.py, starts a psutil monitor thread writing JSONL samples
to STAGING_MONITOR_PATH, then runs server.py exactly like ``python server.py``.

Required environment (set by run_loadtest.mjs):
  ENVIRONMENT=production, SECRET_KEY (>= 32 chars), HOST, PORT,
  STAGING_MONITOR_PATH
"""

from __future__ import annotations

import json
import os
import runpy
import sys
import threading
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent


def _env_float(name, default):
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _start_monitor(interval_seconds):
    monitor_path = os.environ.get("STAGING_MONITOR_PATH")
    if not monitor_path:
        return None

    import psutil

    proc = psutil.Process()
    stop_event = threading.Event()
    out_path = Path(monitor_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(out_path, "a", encoding="utf-8", buffering=1)

    import mock_apis

    def sample_loop():
        last_wall = time.monotonic()
        try:
            last_cpu = sum(proc.cpu_times()[:2])
        except Exception:
            last_cpu = 0.0
        while not stop_event.is_set():
            now = time.monotonic()
            try:
                cpu_now = sum(proc.cpu_times()[:2])
                wall_dt = max(now - last_wall, 1e-6)
                cores_used = max(0.0, (cpu_now - last_cpu) / wall_dt)
                last_wall = now
                last_cpu = cpu_now
                mem = proc.memory_info()
                sample = {
                    "ts": time.time(),
                    "pid": os.getpid(),
                    "cpu_cores": round(cores_used, 4),
                    "rss_mb": round(mem.rss / 1048576.0, 2),
                    "threads": proc.num_threads(),
                    "mocks": mock_apis.snapshot(),
                }
            except Exception as exc:
                sample = {"ts": time.time(), "monitor_error": str(exc)}
            try:
                handle.write(json.dumps(sample) + "\n")
            except Exception:
                pass
            stop_event.wait(interval_seconds)

    thread = threading.Thread(target=sample_loop, daemon=True, name="loadtest-resource-monitor")
    thread.start()
    return stop_event, handle


def main():
    staged_dir = Path.cwd().resolve()
    if not (staged_dir / "server.py").is_file() or not (staged_dir / "public").is_dir():
        sys.exit(
            "run_staging.py must be launched with cwd set to a staged SongBuddy directory "
            "containing server.py and public/ (got %s)" % staged_dir
        )
    if os.environ.get("ENVIRONMENT", "").lower() != "production":
        sys.exit("run_staging.py requires ENVIRONMENT=production")
    if len((os.environ.get("SECRET_KEY") or "").strip()) < 32:
        sys.exit("run_staging.py requires a SECRET_KEY of at least 32 characters")
    if not os.environ.get("PORT"):
        sys.exit("run_staging.py requires PORT to be set")

    sys.path.insert(0, str(SCRIPT_DIR))
    import mock_apis

    mock_apis.install()
    if not any(str(staged_dir) == p for p in sys.path):
        sys.path.insert(0, str(staged_dir))

    monitor = _start_monitor(_env_float("STAGING_MONITOR_INTERVAL_SECONDS", 0.25))
    try:
        runpy.run_path(str(staged_dir / "server.py"), run_name="__main__")
    finally:
        if monitor is not None:
            stop_event, handle = monitor
            stop_event.set()
            try:
                handle.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
