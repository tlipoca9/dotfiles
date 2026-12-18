---
name: kiri
description: Use this Mac's Kiri container runtime for local container builds, runs, Compose, Docker-compatible SDKs, and Testcontainers; diagnose its daemon, connection, or disk-space failures. Read before creating or selecting a local container runtime. Excludes remote container hosts and cloud deployments.
---

# Local Kiri

## Runtime contract

This Mac uses **Kiri** (`/Applications/Kiri.app`, installed via Homebrew cask
`libracoder/kiri/kiri`) as its shared local container runtime. Its background
engine runs as a `launchd` LaunchAgent (`dev.kiri.daemon`, plist at
`~/Library/LaunchAgents/dev.kiri.daemon.plist`) and exposes a Docker-compatible
API socket at `$HOME/.kiri/run/docker.sock`.

Kiri runs a single lightweight Linux VM that auto-sleeps after 60 s idle and
wakes automatically (~150 ms) on API or CLI requests. Reuse this shared runtime
across repositories and agents. Isolate work with container names, networks,
volumes, and Compose project names. Resetting Kiri's data directory (`~/.kiri`)
or changing system-wide settings (`/var/run/docker.sock`, `/etc/resolver/`)
requires an explicit user request. Preserve concurrently running workloads.

## Connect and verify

1. Ensure `$HOME/.kiri/bin` is on `PATH` (configured in `~/.zshrc`). It
   provides `kiri` and the bundled `docker` CLI (including `docker compose` and
   `docker buildx`).
2. Run `kiri doctor` to inspect daemon health, socket, ports, and storage.
3. Verify the host Unix socket directly when diagnosing API failures:

   ```sh
   kiri_socket="$HOME/.kiri/run/docker.sock"
   test -S "$kiri_socket"
   curl --fail --silent --show-error --max-time 5 \
     --unix-socket "$kiri_socket" http://localhost/_ping
   ```

   The request must succeed with `OK`. A socket file alone does not prove the
   daemon is responsive.
4. Use `kiri <cmd>` (always targets Kiri) or `docker --context kiri <cmd>`.
   `kiri` is configured as the default Docker CLI context (`docker context ls`).

## Starting or restarting the daemon

`dev.kiri.daemon` is managed by `launchd` and survives short-lived agent shells.
If the daemon is stopped (for example after `brew reinstall` or
`brew upgrade --greedy`), start it with `kiri start` or:

```sh
launchctl kickstart -k "gui/$(id -u)/dev.kiri.daemon"
```

Restarting the daemon interrupts every agent's running containers, so inspect
active workloads (`kiri ps`) and confirm before restarting a running daemon.
Verify recovery by rerunning `kiri doctor` and the socket `_ping` probe.

## Docker-compatible clients and Testcontainers

For SDKs or tools that read `DOCKER_HOST` instead of Docker CLI contexts, set
it in the command's environment:

```sh
export DOCKER_HOST="unix://$HOME/.kiri/run/docker.sock"
```

Prefer command-scoped settings over editing global shell configuration. The
local workflow does not depend on `/var/run/docker.sock` or Docker Desktop.
Testcontainers discovers Kiri automatically via `~/.testcontainers.properties`
(`docker.host=unix:///Users/tlipoca9/.kiri/run/docker.sock`), written by
`kiri setup`.

## Builds, networking, and caveats

- **Builds**: `docker build` / `docker buildx build` use Kiri's `kiri-build`
  `docker-container` BuildKit builder (stops automatically when idle). Because
  it uses the `docker-container` driver:
  - `--add-host name:host-gateway` is rejected by buildx; pass the macOS bridge
    gateway IP (`198.19.248.254`) or set `DOCKER_BUILDKIT=0`.
  - Multi-arch `--platform linux/amd64,linux/arm64` cannot load directly into
    the local store in one call; build one platform per call or export an OCI
    archive (`-o type=oci,dest=image.tar`) and `docker load -i image.tar`.
- **Local domains**: `*.kiri.localhost` resolves without extra setup;
  `*.kiri.local` requires `kiri setup --domains` (sudo).
- **VPN / Tailscale / ICMP**: Under macOS VPNs or network extensions, container
  ICMP (`ping`) may fail while TCP and DNS work — use TCP or HTTP probes for
  reachability checks. Switching Tailscale on/off can drop host routes to the
  VM until the VM/daemon restarts.

## Disk full

The user authorizes ordinary Kiri pruning without another confirmation when
local container storage is full. Check usage first:

```sh
kiri system df
df -h "$HOME"
```

When the failure is caused by full container storage, run:

```sh
kiri system prune --force
```

This removes stopped containers and other unused objects under normal semantics.
The standing authorization covers this ordinary prune only; omit `--all`,
`--volumes`, and `--build` unless separately requested. Do not stop active
containers to make them eligible. Recheck free space, then retry the failed
operation once if safe to retry. Report an unresolved shortage instead of
repeatedly pruning or resetting `~/.kiri`.

## Connection failures

Check `kiri doctor`, `docker context ls`, `DOCKER_HOST`, and the `launchd`
service state (`launchctl print "gui/$(id -u)/dev.kiri.daemon"`), then repeat
the socket `_ping` probe. Clear stale `DOCKER_HOST` overrides (for example old
Podman paths) before restarting the daemon. Verify recovery by rerunning the
actual failed operation, not only `kiri doctor`.
