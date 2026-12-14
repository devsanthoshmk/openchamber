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
published `@openchamber/web`, applies the recovery commits carried on top of its
matching upstream tag in a disposable worktree, and runs the recovery tests. It installs the
official package in an isolated directory, replaces just the compiled recovery
modules, and probes it on a separate local port with disposable OpenChamber and
OpenCode state. A merge conflict, failed test, or failed startup leaves the
previous selection in place.

Verified packages are staged under `~/acode/apps/openchamber/releases`. The
server launcher resolves `releases/current` once per start, so staging an update
does not interrupt a running server. Before the first launch of each build, the
phone saves its OpenChamber state under `backups/`, excluding model downloads,
binaries, logs, and temporary runtime files. The updater keeps the OpenCode
binary and its separate data location unchanged. To use the original local
package on the next launch, set `OPENCHAMBER_TERMUX_STOCK=1`. If a newer version
changed the data format, stop the server and restore the matching backup before
starting the older version.

The phone checks periodically through Termux's crontab while `crond` is running.
It logs candidate builds to `.data/logs/updater.log`. After Android stops
Termux, the next normal launcher start brings `crond` up again.

For the initial installation only, `releases/activate-once` requests a cutover
through the local scheduled activation script. It waits for the existing tmux
server to have no active turns, background jobs, or reported terminals before
requesting an orderly stop. Future releases activate on normal server starts.
