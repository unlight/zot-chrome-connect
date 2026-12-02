# zot-chrome-connect

This repository combines two things:

- a zot extension with the `/chrome` slash command;
- a local bridge between the Chrome side panel and `zot continuous`.

`/chrome` starts the bridge if it is not running yet and sends the model
an instruction to use `browser_action` to control Chrome.

## Structure

```text
zot-chrome-connect/
  extension.json       zot extension
  connect.js           /chrome slash command
  bridge/
    bridge.js          side panel <-> continuous host bridge
    package.json
    package-lock.json
    node_modules/      not in git
```

## Prerequisites

- The unpacked extension `zot-chrome-operator` is installed in Chrome and the
  side panel is open (click the icon). Without a connected side panel,
  `browser_action` returns "Chrome extension not connected". See
  [Install the Chrome extension](https://github.com/patriceckhart/zot-chrome-operator#install-the-chrome-extension).
- Node.js and npm must be installed; the `ws` dependency is installed
  automatically on the first bridge run.
- The `zot-continuous-bridge` command must be in `PATH` (a shim for the bridge).
- The `browser_action` tool must be available in the session:
  - in attached mode, the continuous host provides it via
    `--ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`;
  - in a regular TUI, run `zot --ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`.

## Installation

### 1. Shim for starting the bridge

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/zot-continuous-bridge <<'EOF'
#!/bin/sh
exec node path/to/zot-chrome-connect/bridge/bridge.js "$@"
EOF
chmod +x ~/.local/bin/zot-continuous-bridge
```

### 2. Extension

Option A: symlink to this repository (changes are picked up immediately):

```bash
ln -s path/to/zot-chrome-connect "$ZOT_HOME/extensions/zot-chrome-connect"
```

Option B: copy via zot:

```bash
zot ext install path/to/zot-chrome-connect
```

After installation, type `/reload-ext` in the TUI or restart the session.

## Environment variables

| Variable | Value |
|---|---|
| `ZOT_CHROME_BRIDGE` | bridge launch command (default `zot-continuous-bridge`) |
| `ZOT_CONTINUOUS_SOCKET` | path to `host.sock` (default `~/continuous-store/host.sock`) |
| `PORT` | bridge port (default 9224) |
