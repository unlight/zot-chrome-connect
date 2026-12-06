#!/usr/bin/env node
// zot-continuous-bridge
//
// WebSocket/HTTP bridge between the zot-chrome-operator Chrome side panel
// and a zot continuous host. It replaces server/bridge.ts's "spawn zot rpc"
// backend with a client for the continuous host protocol, while keeping the
// side-panel-facing contract unchanged so the Chrome extension needs no
// modifications.
//
//   node bridge.js <host.sock> [--workspace main] [--port 9224]

import net from "node:net"
import http from "node:http"
import crypto from "node:crypto"
import readline from "node:readline"
import path from "node:path"
import { parseArgs as parseCliArgs } from "node:util"
import { ensureDependencies } from "../lib/ensure-deps.js"
import { bridgeBuildId } from "../lib/build-id.js"

// ---------------------------------------------------------------------------
// Lazy ws dependency (installs only when package-lock.json changes)
// ---------------------------------------------------------------------------

const BUILD_ID = bridgeBuildId(path.dirname(import.meta.dirname))

ensureDependencies({ moduleDir: import.meta.dirname, deps: ["ws"], label: "bridge" })
const { WebSocketServer, WebSocket } = await import("ws")

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const { values, positionals } = parseCliArgs({
    args: argv,
    allowPositionals: true,
    options: {
      socket: { type: "string" },
      workspace: { type: "string" },
      port: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })

  const port = values.port === undefined ? undefined : Number(values.port)
  if (port !== undefined && !Number.isInteger(port)) {
    throw new Error(`invalid --port value: ${values.port}`)
  }

  return {
    socket: values.socket ?? positionals[0],
    workspace: values.workspace,
    port,
    help: values.help,
  }
}

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (err) {
  console.error(`[bridge] ${err.message}`)
  process.exit(2)
}
if (args.help) {
  console.log(`zot-continuous-bridge

Usage:
  node bridge.js <host.sock> [--workspace main] [--port 9224]

Environment:
  ZOT_CONTINUOUS_SOCKET    default host socket path
  ZOT_CONTINUOUS_WORKSPACE default workspace name (default "main")
  ZOT_CONTINUOUS_TOKEN     optional host hello token
  PORT                     bridge port (default 9224)
`)
  process.exit(0)
}

const PORT = args.port ?? Number(process.env.PORT ?? 9224)
const HOST_SOCK = args.socket ?? process.env.ZOT_CONTINUOUS_SOCKET ?? "continuous-store/host.sock"
const WORKSPACE = args.workspace ?? process.env.ZOT_CONTINUOUS_WORKSPACE ?? "main"
const HOST_TOKEN = process.env.ZOT_CONTINUOUS_TOKEN ?? ""

function log(...parts) {
  console.error("[bridge]", ...parts)
}

// ---------------------------------------------------------------------------
// Continuous host client
// ---------------------------------------------------------------------------

let hostSocket = null
let hostRL = null
let hostReady = false
let hostCounter = 0
let reconnectTimer = null
let hostAttempts = 0
const pending = new Map() // id -> { resolve, reject, method }

let conversationId = null
let snapshot = null // latest ConversationSnapshot used for hydration/config

function hostSend(obj) {
  if (!hostSocket || hostSocket.destroyed || !hostSocket.writable) return false
  hostSocket.write(JSON.stringify(obj) + "\n")
  return true
}

function hostRequest(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = `h${++hostCounter}`
    pending.set(id, { resolve, reject, method })
    if (!hostSend({ id, method, params })) {
      pending.delete(id)
      reject(new Error("host socket not connected"))
    }
  })
}

function rejectAllPending(err) {
  for (const [id, p] of pending) {
    pending.delete(id)
    p.reject(err)
  }
}

function connectHost() {
  if (hostSocket && !hostSocket.destroyed) return
  hostAttempts++
  log(`connecting to continuous host ${HOST_SOCK} (attempt ${hostAttempts})`)
  const sock = net.createConnection(HOST_SOCK)
  hostSocket = sock
  hostReady = false

  sock.on("connect", async () => {
    log("host socket connected")
    try {
      await hostRequest("hello", { token: HOST_TOKEN })
      hostReady = true
      await ensureConversation()
      hostAttempts = 0
    } catch (err) {
      log("host handshake failed:", err.message)
      sock.destroy()
    }
  })

  hostRL = readline.createInterface({ input: sock, crlfDelay: Infinity })
  hostRL.on("line", onHostLine)
  hostRL.on("error", () => {})

  sock.on("error", (err) => {
    log("host socket error:", err.message)
  })
  sock.on("close", () => {
    if (hostSocket === sock) {
      hostSocket = null
      hostRL = null
      hostReady = false
      conversationId = null
      snapshot = null
      rejectAllPending(new Error("host socket closed"))
      scheduleHostReconnect()
    }
  })
}

function stopHost() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  const sock = hostSocket
  hostSocket = null
  hostRL = null
  hostReady = false
  hostAttempts = 0
  conversationId = null
  snapshot = null
  rejectAllPending(new Error("host socket closed"))
  if (sock && !sock.destroyed) sock.destroy()
}

function scheduleHostReconnect() {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return
  if (reconnectTimer) return
  const delay = Math.min(2000 * 2 ** hostAttempts, 30000)
  log(`host reconnect in ${delay}ms`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectHost()
  }, delay)
}

function forceHostConnect() {
  if (hostSocket && !hostSocket.destroyed) return
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  hostAttempts = 0
  connectHost()
}

function onHostLine(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.type === "response") {
    const p = pending.get(msg.id)
    if (p) {
      pending.delete(msg.id)
      if (msg.success) p.resolve(msg.data ?? {})
      else p.reject(new Error(msg.error || `host ${p.method} failed`))
    }
    return
  }

  if (msg.type === "agent_event" && msg.event) {
    handleAgentEvent(msg.event)
    return
  }

  // watch_end, view, commit, partial, and other frames are intentionally
  // ignored: we only subscribe in events mode.
}

async function ensureConversation() {
  if (conversationId) return conversationId
  const conv = await hostRequest("conversation.create", { workspace: WORKSPACE })
  conversationId = conv.id
  log(`workspace "${WORKSPACE}" -> conversation ${conversationId}`)

  // Events mode returns its own fresh snapshot (limit 1), so history comes
  // from a separate conversation.snapshot call below.
  hostRequest("conversation.watch", { id: conversationId, mode: "events" })
    .catch((err) => log("watch failed:", err.message))

  await refreshSnapshot()
  hydratePanel()
  return conversationId
}

async function refreshSnapshot() {
  if (!conversationId) return null
  snapshot = await hostRequest("conversation.snapshot", {
    id: conversationId,
    limit: 500,
  })
  return snapshot
}

// ---------------------------------------------------------------------------
// Side-panel facing helpers
// ---------------------------------------------------------------------------

let activeSocket = null
let lastPartialText = ""

function sendToPanel(obj) {
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify(obj))
  }
}

function sendFrame(obj) {
  sendToPanel({ kind: "frame", payload: obj })
}

function sendState() {
  if (!snapshot) return
  const conv = snapshot.conversation ?? {}
  const config = conv.config ?? {}
  sendFrame({
    type: "response",
    id: "state-1",
    command: "get_state",
    success: true,
    data: {
      provider: config.provider,
      model: config.model,
      cwd: process.cwd(),
      busy: Boolean(snapshot.chain),
      message_count: (snapshot.entries ?? []).length,
      usage: snapshot.usage?.usage ?? {},
    },
  })
}

function buildTranscript(snap) {
  const conv = snap.conversation ?? {}
  const config = conv.config ?? {}
  const meta = {
    id: conv.id,
    provider: config.provider,
    model: config.model,
    title: conv.title,
  }
  const messages = []

  for (const e of snap.entries ?? []) {
    // Assistant and tool_result entries carry their provider message as JSON.
    if (e.message) {
      try {
        messages.push(JSON.parse(e.message))
        continue
      } catch {
        // fall through to the synthetic path below
      }
    }
    // User/steer/continue entries store only content + images.
    if (e.type === "user" || e.type === "steer" || e.type === "continue") {
      const content = []
      if (e.content) content.push({ type: "text", text: e.content })
      for (const img of e.images ?? []) {
        content.push({
          type: "image",
          mime_type: img.mime_type,
          bytes: img.bytes ?? img.size ?? 0,
        })
      }
      messages.push({ role: "user", content, time: e.time })
    }
  }

  return { meta, messages }
}

function sendTranscript() {
  if (!snapshot) return
  sendToPanel({
    kind: "session_loaded",
    payload: { path: conversationId, transcript: buildTranscript(snapshot) },
  })
}

function hostModelsToSnapshot(data) {
  const models = (data.models ?? []).map((m) => ({
    Provider: m.provider ?? "",
    ID: m.id,
    DisplayName: m.display_name || m.id,
    ContextWindow: m.context_window || 0,
    MaxOutput: m.max_output || 0,
    Reasoning: Boolean(m.reasoning),
    Source: "host",
  }))
  return {
    authedProviders: [...new Set(models.map((m) => m.Provider))],
    models,
    sources: {},
  }
}

function emptyModels() {
  return { authedProviders: [], models: [], sources: {} }
}

async function listModels() {
  if (!hostReady) {
    log("model.list skipped: host not connected")
    return emptyModels()
  }
  try {
    const data = await hostRequest("model.list", { available: true })
    return hostModelsToSnapshot(data)
  } catch (err) {
    log("model.list failed:", err.message)
    return emptyModels()
  }
}

async function hydratePanel() {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return
  sendTranscript()
  sendState()
  sendToPanel({ kind: "sessions", payload: { sessions: [] } })
  sendToPanel({ kind: "models", payload: await listModels() })
}

// ---------------------------------------------------------------------------
// Continuous agent events -> rpc frames
// ---------------------------------------------------------------------------

function toolResultBlock(entry) {
  if (!entry.message) return null
  try {
    const m = JSON.parse(entry.message)
    for (const b of m.content ?? []) {
      if (b.type === "tool_result") return b
    }
    return null
  } catch {
    return null
  }
}

function handleAgentEvent(ev) {
  switch (ev.type) {
    case "message_start": {
      const text = ev.partial?.text ?? ""
      lastPartialText = text
      sendFrame({ type: "assistant_start" })
      if (text) sendFrame({ type: "text_delta", delta: text })
      return
    }
    case "message_update": {
      const text = ev.partial?.text ?? ""
      const delta = text.slice(lastPartialText.length)
      lastPartialText = text
      if (delta) sendFrame({ type: "text_delta", delta })
      return
    }
    case "message_end": {
      const e = ev.entry
      if (!e) return
      if (e.type === "assistant") {
        if (!lastPartialText && e.content) {
          sendFrame({ type: "text_delta", delta: e.content })
        }
        sendFrame({ type: "assistant_message", content: e.content, time: e.time })
        lastPartialText = ""
      } else if (e.type === "tool_result") {
        const block = toolResultBlock(e)
        if (block) {
          sendFrame({
            type: "tool_result",
            id: block.call_id,
            content: block.content,
            is_error: Boolean(block.is_error),
          })
        }
      } else if (e.type === "compaction") {
        sendFrame({ type: "compact_done", summary: e.content ?? "" })
      } else if (e.type === "user" || e.type === "steer" || e.type === "continue") {
        sendFrame({ type: "user_message", content: e.content, time: e.time })
      }
      return
    }
    case "tool_execution_start": {
      let args = {}
      if (ev.args) {
        try {
          args = JSON.parse(ev.args)
        } catch {
          // keep {}
        }
      }
      sendFrame({ type: "tool_call", id: ev.call_id, name: ev.tool, args })
      return
    }
    case "tool_execution_update": {
      sendFrame({ type: "tool_progress", id: ev.call_id, text: ev.progress })
      return
    }
    case "tool_execution_end":
    case "compaction_start":
      return
    default:
      return
  }
}

// ---------------------------------------------------------------------------
// Side-panel commands
// ---------------------------------------------------------------------------

async function handlePrompt(payload) {
  sendFrame({ type: "turn_start" })
  try {
    const convId = await ensureConversation()
    const content = payload.message ?? ""
    const images = (payload.images ?? []).map((img) => ({
      mime_type: img.mime_type,
      data: img.data,
    }))

    const sub = await hostRequest("conversation.submit", {
      id: convId,
      content,
      images: images.length > 0 ? images : undefined,
      request_id: crypto.randomUUID(),
      policy: "queue",
      when_busy: "steer",
    })
    await hostRequest("submission.wait", { id: sub.id })
  } catch (err) {
    sendFrame({ type: "error", message: err.message })
  } finally {
    sendFrame({ type: "done" })
  }
}

async function handleNewSession() {
  if (!conversationId) return
  await hostRequest("conversation.reset", { id: conversationId })
  lastPartialText = ""
  await refreshSnapshot()
  sendToPanel({ kind: "status", payload: { state: "new-session" } })
}

async function handleSelectModel(payload) {
  const provider = payload?.provider
  const model = payload?.model
  if (!conversationId || !provider || !model) return
  const expectedRevision = snapshot?.conversation?.revision
  try {
    await hostRequest("conversation.configure", {
      id: conversationId,
      expected_revision: expectedRevision,
      config: { provider, model },
    })
    await refreshSnapshot()
    sendFrame({
      type: "response",
      id: "sm-1",
      command: "set_model",
      success: true,
      data: { model, provider },
    })
  } catch (err) {
    sendFrame({ type: "error", message: err.message })
  }
}

async function handleRpc(payload) {
  switch (payload.type) {
    case "prompt":
      await handlePrompt(payload)
      return
    case "abort":
      if (conversationId) await hostRequest("conversation.abort", { id: conversationId })
      return
    case "clear":
      await handleNewSession()
      return
    case "get_state":
      if (conversationId) {
        await refreshSnapshot()
        sendState()
      }
      return
    case "get_messages":
      if (conversationId) {
        await refreshSnapshot()
        sendFrame({
          type: "response",
          id: "gm-1",
          command: "get_messages",
          success: true,
          data: { messages: buildTranscript(snapshot).messages },
        })
      }
      return
    default:
      log("unhandled rpc type:", payload.type)
  }
}

// ---------------------------------------------------------------------------
// Browser action relay (Chrome side panel <-> zot extension tool)
// ---------------------------------------------------------------------------

const pendingActions = new Map() // requestId -> { resolve, timer }
let actionCounter = 0

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => resolve(body))
    req.on("error", reject)
  })
}

async function handleBrowserAction(req, res) {
  try {
    const action = JSON.parse(await readBody(req))
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      res.writeHead(503, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: "Chrome extension not connected" }))
      return
    }

    const requestId = `ba-${++actionCounter}`
    const resultPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingActions.delete(requestId)
        resolve({ ok: false, error: "Chrome extension did not respond within 30s" })
      }, 30000)
      pendingActions.set(requestId, { resolve, timer })
    })

    activeSocket.send(JSON.stringify({ type: "BROWSER_ACTION_REQUEST", requestId, action }))
    const result = await resultPromise
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(result))
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: String(err) }))
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------

function isExtensionOrigin(origin) {
  return !origin || origin.startsWith("chrome-extension://")
}

const httpServer = http.createServer((req, res) => {
  if (!isExtensionOrigin(req.headers.origin)) {
    log(`blocked HTTP origin ${req.headers.origin}`)
    res.writeHead(403, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "forbidden origin" }))
    return
  }
  if (req.method === "POST" && req.url === "/browser-action") {
    void handleBrowserAction(req, res)
    return
  }
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(
    JSON.stringify({
      status: "ok",
      pid: process.pid,
      buildId: BUILD_ID,
      host: hostReady ? "connected" : "disconnected",
      chrome: activeSocket?.readyState === WebSocket.OPEN ? "connected" : "disconnected",
    }),
  )
})

const wss = new WebSocketServer({
  server: httpServer,
  verifyClient: ({ origin }, done) => {
    if (isExtensionOrigin(origin)) return done(true)
    log(`blocked WebSocket origin ${origin}`)
    done(false, 403, "Forbidden origin")
  },
})

wss.on("connection", (ws) => {
  log("Chrome extension connected")
  activeSocket = ws

  ws.on("message", (raw) => {
    void (async () => {
      try {
        const msg = JSON.parse(raw.toString())

        if (msg.type === "BROWSER_ACTION_RESULT") {
          const pendingAction = pendingActions.get(msg.requestId)
          if (pendingAction) {
            clearTimeout(pendingAction.timer)
            pendingActions.delete(msg.requestId)
            pendingAction.resolve(msg.result)
          }
          return
        }

        switch (msg.kind) {
          case "ready":
            if (hostReady) {
              await ensureConversation()
              await hydratePanel()
            } else {
              forceHostConnect()
              sendToPanel({ kind: "models", payload: await listModels() })
              sendToPanel({ kind: "sessions", payload: { sessions: [] } })
            }
            break
          case "rpc":
            await handleRpc(msg.payload ?? {})
            break
          case "new_session":
            await handleNewSession()
            break
          case "restart":
            sendToPanel({ kind: "status", payload: { state: "restarted" } })
            break
          case "select_model":
            await handleSelectModel(msg.payload)
            break
          case "list_models":
            sendToPanel({ kind: "models", payload: await listModels() })
            break
          case "list_sessions":
            sendToPanel({ kind: "sessions", payload: { sessions: [] } })
            break
          case "load_session":
          case "delete_session":
          case "attach_paths":
          case "pick_attachments":
            // Not implemented; matches the previous bridge's behaviour.
            break
          default:
            log("unhandled panel message:", msg.kind)
        }
      } catch (err) {
        sendFrame({ type: "error", message: err.message })
      }
    })()
  })

  ws.on("close", () => {
    log("Chrome extension disconnected")
    if (activeSocket !== ws) return
    activeSocket = null
    if (!hostReady) stopHost()
    for (const [id, pendingAction] of pendingActions) {
      clearTimeout(pendingAction.timer)
      pendingAction.resolve({ ok: false, error: "Chrome extension disconnected" })
      pendingActions.delete(id)
    }
  })
})

httpServer.listen(PORT, () => {
  log(`bridge listening on ws://localhost:${PORT}`)
  log(`continuous host socket: ${HOST_SOCK}`)
  log(`workspace: ${WORKSPACE}`)
})

process.on("SIGINT", () => {
  process.exit(0)
})
process.on("SIGTERM", () => {
  process.exit(0)
})
