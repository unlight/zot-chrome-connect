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

## Environment variables

| Variable | Value |
|---|---|
| `ZOT_CHROME_BRIDGE` | bridge launch command (default `zot-continuous-bridge`) |
| `ZOT_CONTINUOUS_SOCKET` | path to `host.sock` (default `~/continuous-store/host.sock`) |
| `PORT` | bridge port (default 9224) |
