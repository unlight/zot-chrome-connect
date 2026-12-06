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
Unix socket. That part is optional: `browser_action` works without a
continuous host. If the socket is absent, the bridge logs
`host socket error: connect ENOENT` and keeps retrying; side-panel chat stays
unavailable.

Every module keeps its own `package.json`, `package-lock.json`, and
`node_modules`. `ensureDependencies()` in `lib/` compares the installed
versions with the lockfile and installs only when the lockfile hash or the
Node runtime (version, ABI, platform, arch) changed. Lifecycle scripts and dev
dependencies are disabled. A failed install restores the previous tree and is
not retried for six hours.

### Port 9224

The port is fixed and is part of the contract with `zot-chrome-operator`:

- the side panel connects to `ws://localhost:9224` (hardcoded in its bundle);
- the `browser_action` tool defaults to 9224;
- this bridge listens on 9224.

There is no automatic free-port selection. Picking another port requires
matching changes in `zot-chrome-operator`: the tool must read the new port and
the side panel must be rebuilt. Setting `PORT` changes only this bridge and
leaves the side panel and tool pointing at 9224, so it breaks
`browser_action` instead of fixing a conflict.

If another process holds 9224, the bridge cannot start and logs
`EADDRINUSE`. Check `curl -s http://localhost:9224`: if it does not return
this bridge's health JSON, find the listener with
`lsof -iTCP:9224 -sTCP:LISTEN` on macOS or
`ss -ltnp 'sport = :9224'` on Linux, then free the port. `/chrome stop`
stops only this bridge.

## Requirements

- Linux or macOS. Windows is untested.
- Node.js and npm.
- zot with extensions support.
- A copy of `zot-chrome-operator` installed as an unpacked Chrome extension,
  with its side panel open.
- `zot-continuous-bridge` on `PATH` (installed below).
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
| anything else | print `Usage: /chrome [start|stop]` |

## Security

The bridge listens on a fixed local port with **no authentication**,
allows `Access-Control-Allow-Origin: *`, and accepts
`POST /browser-action` from any local process or web page. The side panel
then performs actions with your browser permissions and logged-in sessions.

Run this only on a trusted machine and a trusted network namespace. Do not
expose port 9224. If that trade-off is not acceptable, do not install it.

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
| `PORT` | bridge port (default 9224). The side panel is hardcoded to 9224. |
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
