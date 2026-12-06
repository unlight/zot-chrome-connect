#!/usr/bin/env node
// zot-chrome-connect slash command.
//
// /chrome ensures the zot-continuous-bridge is running, then submits a
// prompt that tells the model it can drive Chrome through the
// browser_action tool.

import { spawn } from "node:child_process"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { bridgeBuildId } from "./lib/build-id.js"

// Command installed on PATH by the project's install step, or an explicit
// override via ZOT_CHROME_BRIDGE.
const BRIDGE_CMD = process.env.ZOT_CHROME_BRIDGE || "zot-continuous-bridge"
const SOCKET =
  process.env.ZOT_CONTINUOUS_SOCKET ||
  path.join(os.homedir(), "continuous-store", "host.sock")
const PORT = Number(process.env.PORT ?? 9224)
const EXTENSION_DIR = import.meta.dirname
const BUILD_ID = bridgeBuildId(EXTENSION_DIR)

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n")
}

function log(message) {
  process.stderr.write(`[zot-chrome-connect] ${message}\n`)
}

function fetchHealth(timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${PORT}`, (res) => {
      let data = ""
      res.on("data", (chunk) => (data += chunk))
      res.on("end", () => {
        try {
          const payload = JSON.parse(data)
          resolve(payload.status === "ok" ? payload : null)
        } catch {
          resolve(null)
        }
      })
    })
    req.on("error", () => resolve(null))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(null)
    })
  })
}

function bridgeDepsInstalled() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(EXTENSION_DIR, "bridge", "package.json"), "utf8"),
    )
    return Object.keys(pkg.dependencies ?? {}).every((name) =>
      fs.existsSync(
        path.join(EXTENSION_DIR, "bridge", "node_modules", name, "package.json"),
      ),
    )
  } catch {
    return false
  }
}

function bridgeIsCurrent(health) {
  return health.buildId === BUILD_ID && bridgeDepsInstalled()
}

async function stopBridge(pid) {
  try {
    process.kill(pid, "SIGTERM")
  } catch {
    // Already gone.
  }
  for (let i = 0; i < 30; i++) {
    if (!(await fetchHealth(500))) return
    await sleep(100)
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
  for (let i = 0; i < 30; i++) {
    if (!(await fetchHealth(500))) return
    await sleep(100)
  }
  throw new Error(`bridge pid ${pid} did not stop`)
}

function startBridge() {
  const logDir = path.join(os.homedir(), ".zot-chrome-connect")
  fs.mkdirSync(logDir, { recursive: true })
  const logFd = fs.openSync(path.join(logDir, "bridge.log"), "a")
  const child = spawn(BRIDGE_CMD, [SOCKET], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, PORT: String(PORT) },
  })
  child.unref()
  fs.closeSync(logFd)
  return child.pid
}

send({
  type: "hello",
  name: "zot-chrome-connect",
  version: "0.1.0",
  capabilities: ["commands"],
})

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

let registered = false

rl.on("line", async (line) => {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }

  if (frame.type === "hello_ack" && !registered) {
    registered = true
    send({
      type: "register_command",
      name: "chrome",
      description:
        "Start the Chrome bridge and enable browser_action in this session. " +
        "Use /chrome stop to stop it.",
    })
    send({ type: "ready" })
    return
  }

  if (frame.type === "command_invoked") {
    try {
      const subcommand = (frame.args ?? "").trim().toLowerCase()
      if (subcommand === "stop") {
        const health = await fetchHealth()
        if (!health) {
          send({
            type: "command_response",
            id: frame.id,
            action: "display",
            display: "Chrome bridge is not running.",
          })
          return
        }
        if (!health.pid) {
          send({
            type: "command_response",
            id: frame.id,
            action: "display",
            display: "Chrome bridge has no pid; stop it manually.",
          })
          return
        }
        try {
          await stopBridge(health.pid)
        } catch (err) {
          send({
            type: "command_response",
            id: frame.id,
            action: "display",
            display: `Failed to stop the Chrome bridge: ${err.message}`,
          })
          return
        }
        send({
          type: "command_response",
          id: frame.id,
          action: "display",
          display: "Chrome bridge stopped.",
        })
        return
      }
      if (subcommand && subcommand !== "start") {
        send({
          type: "command_response",
          id: frame.id,
          action: "display",
          display: "Usage: /chrome [start|stop]",
        })
        return
      }

      let health = await fetchHealth()
      if (health && !bridgeIsCurrent(health)) {
        if (!health.pid) {
          throw new Error(
            "a bridge without build tracking is running; stop it once manually and retry",
          )
        }
        log(`restarting stale bridge pid ${health.pid} (build ${health.buildId ?? "unknown"})`)
        await stopBridge(health.pid)
        health = null
      }
      if (!health) {
        const pid = startBridge()
        log(`started bridge pid ${pid} (${BRIDGE_CMD} ${SOCKET})`)
        for (let i = 0; i < 40; i++) {
          await sleep(500)
          health = await fetchHealth()
          if (health?.buildId === BUILD_ID) break
        }
      }
      const status = health?.buildId === BUILD_ID ? "running" : "not responding yet"
      send({
        type: "command_response",
        id: frame.id,
        action: "prompt",
        prompt:
          `Chrome bridge is ${status} on ws://localhost:${PORT}. ` +
          "Use the browser_action tool for anything involving the browser: " +
          "list_tabs, get_tab_context, navigate, click, type, select, scroll, " +
          "extract, new_tab, switch_tab, close_tab, wait. If the Chrome side " +
          "panel is not connected, open the zot extension in Chrome first.",
      })
    } catch (err) {
      send({
        type: "command_response",
        id: frame.id,
        action: "prompt",
        prompt: `Failed to start the Chrome bridge: ${err.message}`,
      })
    }
    return
  }

  if (frame.type === "shutdown") {
    send({ type: "shutdown_ack" })
    rl.close()
  }
})
