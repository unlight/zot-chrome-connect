# zot-chrome-connect

This repository combines two things:

- a zot extension with the `/chrome` slash command;
- a local bridge between the Chrome side panel and `zot continuous`.

`/chrome` starts the bridge if it is not running yet and sends the model
an instruction to use `browser_action` to control Chrome. `/chrome stop`
stops the bridge; `/chrome start` is equivalent to bare `/chrome`.

## Structure

```text
zot-chrome-connect/
  extension.json       zot extension
  connect.js           /chrome slash command
  lib/
    ensure-deps.js     shared lockfile-driven dependency bootstrap
  bridge/
    bridge.js          side panel <-> continuous host bridge
    package.json
    package-lock.json
    node_modules/      not in git
```

Every module keeps its own `package.json`, `package-lock.json`, and
`node_modules`. `ensureDependencies()` in `lib/` compares the installed
versions with the lockfile and installs only when the lockfile hash or the
Node runtime (version, ABI, platform, arch) changed. Each module opts in with
its own directory and direct dependency list.

## Prerequisites

- The unpacked extension `zot-chrome-operator` is installed in Chrome and the
  side panel is open (click the icon). Without a connected side panel,
  `browser_action` returns "Chrome extension not connected". See
  [Install the Chrome extension](https://github.com/patriceckhart/zot-chrome-operator#install-the-chrome-extension).
- Node.js and npm must be installed. Dependencies are installed with
  `npm ci` from the lockfile only when the lock or the Node runtime changes.
  If the installed versions already match the lock, the bridge starts without
  touching the network. Lifecycle scripts and dev dependencies are disabled.
  A failed install restores the previous tree and is not retried for six
  hours.
- The `browser_action` tool must be available in the session:
  - in attached mode, the continuous host provides it via
    `--ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`;
  - in a regular TUI, run `zot --ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`.

## Installation

### 1. Extension

```bash
zot ext install https://github.com/unlight/zot-chrome-connect
```

### 2. Shim for starting the bridge

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/zot-continuous-bridge <<'EOF'
#!/bin/sh
if [ -n "$ZOT_HOME" ]; then
  ext_dir="$ZOT_HOME"
elif [ -n "$XDG_STATE_HOME" ]; then
  ext_dir="$XDG_STATE_HOME/zot"
elif [ "$(uname -s)" = "Darwin" ]; then
  ext_dir="$HOME/Library/Application Support/zot"
else
  ext_dir="$HOME/.local/state/zot"
fi
exec node "$ext_dir/extensions/zot-chrome-connect/bridge/bridge.js" "$@"
EOF
chmod +x ~/.local/bin/zot-continuous-bridge
```

After installation, type `/reload-ext` in the TUI or restart the session.

`/chrome` compares the running bridge with the installed extension: a changed
bridge build (code or lockfile) or missing `node_modules` restarts the old
process instead of reusing it. The bridge still runs detached and survives
zot sessions.

## Environment variables

| Variable | Value |
|---|---|
| `ZOT_CHROME_BRIDGE` | bridge launch command (default `zot-continuous-bridge`) |
| `ZOT_CONTINUOUS_SOCKET` | path to `host.sock` (default `~/continuous-store/host.sock`) |
| `PORT` | bridge port (default 9224) |
| `ZOT_DEPS_RETRY_MS` | failed-install backoff (default 21600000, six hours) |
| `ZOT_DEPS_INSTALL_TIMEOUT_MS` | `npm ci` timeout (default 120000) |

## Updating dependencies

Runtime never resolves `latest`. To update, refresh the lock in the module
and commit both files; the next start sees a new lock hash and runs
`npm ci`:

```bash
cd bridge && npm update ws
```
