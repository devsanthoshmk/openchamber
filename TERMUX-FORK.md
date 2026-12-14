# OpenChamber on Termux

This fork keeps OpenChamber aligned with stable upstream releases while retaining
durable interrupted-turn recovery for an on-device managed OpenCode server.
Android can kill both processes together. Once OpenChamber is running again, the
server checks persisted OpenCode state before requesting a continuation in the
same session. It does not restore a killed shell process or restart Android apps.

The `termux/durable-recovery` branch carries the recovery change and the Termux
release tooling. Keep the fork's `main` available for tracking upstream. When
upstream ships equivalent full-restart recovery, drop the carried patch.

On the phone, `bash scripts/termux-recovery-update.sh` discovers the latest stable
published `@openchamber/web`, applies the recovery commit to its matching upstream
tag in a disposable worktree, and runs the recovery tests. It installs the
official package in an isolated directory, replaces just the compiled recovery
modules, and probes it on a separate local port with disposable OpenChamber and
OpenCode state. A merge conflict, failed test, or failed startup leaves the
previous selection in place.

Verified packages are staged under `~/acode/apps/openchamber/releases`. The
server launcher resolves `releases/current` once per start, so staging an update
does not interrupt a running server. To use the original local package on the
next launch, set `OPENCHAMBER_TERMUX_STOCK=1`. Keep a backup before switching
between versions that may migrate application data.
