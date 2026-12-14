"""Boot a staged web package against empty, disposable runtime state."""

import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import time
from urllib.request import urlopen


def stop_detached_children(state_home):
    """Termux may spawn managed OpenCode outside the web server's group."""
    marker = f"XDG_DATA_HOME={state_home}".encode()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdecimal():
            continue
        try:
            if marker in (proc / "environ").read_bytes().split(b"\0"):
                os.kill(int(proc.name), signal.SIGKILL)
        except OSError:
            pass


package, binary, scratch = map(Path, sys.argv[1:])
scratch.mkdir()
env = {
    key: value for key, value in os.environ.items()
    if not key.startswith(("OPENCODE_", "OPENCHAMBER_", "XDG_", "GIT_"))
}
for name in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
    folder = scratch / name.lower()
    folder.mkdir()
    env[name] = str(folder)
env.update(
    OPENCHAMBER_DATA_DIR=str(scratch / "openchamber"),
    OPENCHAMBER_RELAY_HOST="off",
    OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR=str(package / "build/opencode-server"),
    OPENCODE_BINARY=str(binary),
)
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]

with (scratch / "server.log").open("w+") as log:
    server = subprocess.Popen(
        ["node", str(package / "build/bin/cli.js"), "serve", "--host", "127.0.0.1",
         "--port", str(port), "--foreground"],
        cwd=scratch, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 90
        while server.poll() is None and time.monotonic() < deadline:
            try:
                with urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as response:
                    health = json.load(response)
                with urlopen(f"http://127.0.0.1:{port}/api/info", timeout=2) as response:
                    info = json.load(response)
                if health.get("status") == "ok" and info.get("version"):
                    print(f"OpenChamber {health['openchamberVersion']} and OpenCode {info['version']} are ready.")
                    break
            except (OSError, ValueError):
                pass
            time.sleep(1)
        else:
            log.seek(0)
            print(log.read()[-12000:], file=sys.stderr)
            raise SystemExit("Staged OpenChamber failed the isolated startup check.")
    finally:
        try:
            os.killpg(server.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(server.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            server.wait()
        stop_detached_children(env["XDG_DATA_HOME"])
