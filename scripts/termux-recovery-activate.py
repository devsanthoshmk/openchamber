"""Perform a requested one-time cutover when the existing server is idle."""

import fcntl
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.request import urlopen


app = Path(os.environ.get("OPENCHAMBER_TERMUX_HOME", Path.home() / "acode/apps/openchamber"))
releases = app / "releases"
request = releases / "activate-once"


def read(route):
    with urlopen(f"http://127.0.0.1:3010{route}", timeout=3) as response:
        return json.load(response)


def ready(version, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            health = read("/health")
            if health.get("openchamberVersion") == version and health.get("isOpenCodeReady") is True:
                return True
        except (OSError, ValueError):
            pass
        time.sleep(1)
    return False


def start():
    env = dict(os.environ, OPENCHAMBER_TERMUX_STOCK="0")
    subprocess.run(
        ["tmux", "new-session", "-d", "-s", "openchamber", "-c", str(app),
         "./start.sh 2>&1 | tee -a .data/logs/tmux.log"],
        env=env, check=True,
    )


def main():
    if not request.exists():
        return
    with (releases / "update.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        activate()


def activate():
    release = (releases / "current").resolve()
    if not (release / ".verified").is_file():
        return
    manifest = release / "node_modules/@openchamber/web/package.json"
    version = json.loads(manifest.read_text())["version"]
    try:
        health = read("/health")
        old_version = health["openchamberVersion"]
        if old_version == version and health.get("isOpenCodeReady") is True and request.stat().st_size == 0:
            request.unlink(missing_ok=True)
            return
        for route, expected in (
            ("/api/session/active", dict), ("/api/experimental/job?status=running", list), ("/api/pty", list),
        ):
            result = read(route)
            current = result.get("data", result) if isinstance(result, dict) else result
            if not isinstance(current, expected) or current:
                return
        if read("/api/session/active") != {"data": {}}:
            return
    except (OSError, ValueError, KeyError):
        return
    if subprocess.run(["tmux", "has-session", "-t", "=openchamber"], stderr=subprocess.DEVNULL).returncode:
        return

    # One attempt only. A failed cutover must not restart the server every minute.
    request.unlink()
    env = dict(os.environ, OPENCHAMBER_DATA_DIR=str(app / ".data"))
    old_cli = app / "node_modules/@openchamber/web/build/bin/cli.js"
    subprocess.run(["node", str(old_cli), "stop", "-p", "3010"], check=True, env=env)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if subprocess.run(["tmux", "has-session", "-t", "=openchamber"], stderr=subprocess.DEVNULL).returncode:
            start()
            if ready(version, 120):
                print(f"Activated OpenChamber {version} with durable recovery.", flush=True)
                return
            raise SystemExit("New server did not become ready. Inspect tmux.log and the pre-upgrade backup.")
        time.sleep(1)
    raise SystemExit("The original OpenChamber pane did not stop; no replacement was started.")


if __name__ == "__main__":
    main()
