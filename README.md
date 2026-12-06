# zot-chrome-connect

Personal [zot](https://www.zot.sh) extension: start a local Chrome bridge from
a TUI session so the agent can call `browser_action` without switching to a
separate side-panel chat.

**Status: alpha, personal tool.** Best-effort support, no stability guarantees,
setup and internals may change without notice.

## What it does

- registers the `/chrome` slash command;
- starts `bridge/bridge.js` detached on `ws://localhost:9224`;
- restarts the bridge when its code or lockfile changed, or when
  `node_modules` is missing;
- reports whether the Chrome side panel is connected;
- adds `/chrome start` and `/chrome stop`.

`/chrome` also submits a prompt telling the model to use `browser_action`.
`/chrome stop` stops the bridge. `/chrome start` is equivalent to bare
`/chrome`.

## What it is not

- **Not a browser engine.** It only transports `browser_action` calls to the
  Chrome side panel provided by
  [zot-chrome-operator](https://github.com/patriceckhart/zot-chrome-operator).
  Without that unpacked extension and an open side panel there is nothing to
  control.
- **Not full automation.** The operator exposes a narrow action set: list,
  open, switch and close tabs, page context, navigate, click, type, select,
  scroll, extract, wait. There are no screenshots, `evaluate`, network or
  console inspection, cookies, uploads or PDFs.
- **Not a replacement for Playwright or Chrome DevTools MCP.** Use
  [zot-playwright](https://github.com/patriceckhart/zot-playwright) for an
  isolated Playwright session, or
  [chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)
  for debugging, performance, network and broader automation.
- **Not a context source.** The TUI session already has its context. This
  extension only lets the same agent act on the browser tabs.

## How it works

```text
zot agent
  -> browser_action tool (zot-chrome-operator server)
     -> HTTP POST http://localhost:9224/browser-action
        -> bridge/bridge.js
           -> WebSocket -> Chrome side panel -> tab
```

The bridge can also proxy side-panel chat to a `zot continuous` host over a
Unix socket. It opens that socket only when the side panel connects, and makes
no connection attempts while the panel is closed. That part is optional:
`browser_action` works without a continuous host. If the socket is absent,
the bridge logs `host socket error: connect ENOENT` and retries while the
panel is open with exponential backoff up to 30 seconds; side-panel chat stays
unavailable. When the panel becomes ready without a host, it receives an empty
model list instead of staying on loading, and the bridge attempts a connection
immediately.

### Side-panel chat

`browser_action` does not use the continuous host. The panel's own chat does:
it forwards prompts to `zot continuous` and streams the answer back. Start a
host with the store the bridge expects:

```bash
mkdir -p ~/continuous-store
zot continuous serve --store ~/continuous-store
```

Add `--tools ...` if the chat should use a specific tool set. Wait for
`~/continuous-store/host.sock`, then reopen the panel. Check the host status
with `curl -s http://localhost:9224`; it must report `"host":"connected"`.

The host and the TUI do not share a conversation. Prompts sent from the TUI do
not appear in the panel, and prompts sent from the panel do not appear in the
TUI. The bridge creates its own conversation in workspace `main`.

This bridge owns port 9224 while it runs, and it is detached. It can therefore
still be running after the TUI session that started it, even if `/chrome` was
not run in the current session. The panel then reaches this bridge instead of
the operator's own `zot rpc`, so its native chat is unavailable until the
bridge is stopped.

To use the operator's native chat without `zot continuous`, stop this
bridge with `/chrome stop` in the TUI, then start the operator's bridge:

```bash
zot-chrome start
```

Reload the panel afterwards. `zot-chrome status` checks the operator's
pidfile, so it reports `Bridge is not running` while this bridge owns the port.
To switch back, run `zot-chrome stop` and then `/chrome` in the TUI.

Every module keeps its own `package.json`, `package-lock.json`, and
`node_modules`. `ensureDependencies()` in `lib/` compares the installed
versions with the lockfile and installs only when the lockfile hash or the
Node runtime (version, ABI, platform, arch) changed. Lifecycle scripts and dev
dependencies are disabled. A failed install restores the previous tree and is
not retried for six hours.

### Port 9224

The port is fixed: the operator side panel hardcodes `ws://localhost:9224` and
`browser_action` defaults to it. There is no automatic free-port selection;
changing it requires matching changes in `zot-chrome-operator`, and `PORT`
alone breaks the side panel.

## Requirements

- Linux or macOS. Windows is untested.
- Node.js and npm.
- zot with extensions support.
- A copy of `zot-chrome-operator` installed as an unpacked Chrome extension,
  with its side panel open.
- `zot-continuous-bridge` on `PATH` (installed below).
- No other bridge on port 9224. If `zot-chrome-operator`'s own bridge is
  running (`zot-chrome start`), stop it with `zot-chrome stop`: both listen on
  9224.
- Free local TCP port 9224 (see [Port 9224](#port-9224)).

`zot continuous` is only needed for side-panel chat, not for
`browser_action`.

## Installation

### 1. Install this extension

```bash
zot ext install https://github.com/unlight/zot-chrome-connect
```

### 2. Install the Chrome side panel

Follow
[Install the Chrome extension](https://github.com/patriceckhart/zot-chrome-operator#install-the-chrome-extension).
Load the unpacked extension, open the side panel, and leave it open.

### 3. Install the bridge shim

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

Make sure `~/.local/bin` is on `PATH`. Type `/reload-ext` in the TUI or
restart the session.

### 4. Check

```bash
curl -s http://localhost:9224
```

Expected after `/chrome`:

```json
{"status":"ok","pid":12345,"buildId":"...","host":"disconnected","chrome":"connected"}
```

## Commands

| Command | Effect |
|---|---|
| `/chrome` | start the bridge if needed, then prompt the model to use `browser_action` |
| `/chrome start` | same as bare `/chrome` |
| `/chrome stop` | stop the running bridge |
| anything else | print `Usage: /chrome [start\|stop]` |

## Security

The bridge listens on a fixed local port with **no authentication**. It
rejects HTTP requests and WebSocket connections whose `Origin` is not
`chrome-extension://...`, so ordinary web pages cannot drive it. Requests
without an `Origin` header, such as `curl` and local processes, are still
accepted. This is not authentication.

The side panel performs actions with your browser permissions and logged-in
sessions. Run this only on a trusted machine and a trusted network namespace.
Do not expose port 9224. If that trade-off is not acceptable, do not install
it.

## Limitations

- The Chrome side panel must be open. Closing it makes `browser_action`
  return `Chrome extension not connected`.
- Restarting the bridge drops the side-panel WebSocket; reopen or refresh the
  panel if it does not reconnect.
- The action set is the operator's, not a general CDP surface.
- The bridge is detached and survives zot sessions by design. `/chrome stop`
  is the explicit way to stop it.
- No Windows support, no packaging, no auto-update.

## Troubleshooting

- **`Chrome side panel is disconnected`**: open the zot extension in Chrome.
- **`browser_action` says not connected**: the side panel is closed or
  connected to another bridge instance.
- **`host: disconnected`**: side-panel chat needs `zot continuous serve`
  (see [Side-panel chat](#side-panel-chat)). `browser_action` still works.
- **Panel chat asks for a host after `/chrome`**: this bridge owns port 9224
  for its whole lifetime. Start `zot continuous serve`, or switch to the
  operator's native chat as described in [Side-panel chat](#side-panel-chat).
- **`zot-chrome status` says not running but port 9224 is alive**: the
  detached bridge from this extension owns the port. Run `/chrome stop`.
- **Stale code after update**: run `/chrome`. It restarts the bridge when
  `buildId` or dependencies differ.
- **Broken install**: remove `bridge/node_modules`, then run `/chrome`.
- **Logs**: `tail -f ~/.zot-chrome-connect/bridge.log`.
- **Health**: `curl -s http://localhost:9224`.
- **Manual stop**: `/chrome stop`, or `kill <pid>` from the health output.

## Environment variables

| Variable | Value |
|---|---|
| `ZOT_CHROME_BRIDGE` | bridge launch command (default `zot-continuous-bridge`) |
| `ZOT_CONTINUOUS_SOCKET` | path to `host.sock` (default `~/continuous-store/host.sock`) |
| `PORT` | bridge port (default 9224; see [Port 9224](#port-9224)) |
| `ZOT_DEPS_RETRY_MS` | failed-install backoff (default 21600000, six hours) |
| `ZOT_DEPS_INSTALL_TIMEOUT_MS` | `npm ci` timeout (default 120000) |

## Updating dependencies

Runtime never resolves `latest`. To update, refresh the lock in the module
and commit both files; the next start sees a new lock hash and runs
`npm ci`:

```bash
cd bridge && npm update ws
```

## License

[MIT](https://opensource.org/licenses/MIT), Copyright (c) 2026
