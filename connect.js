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

// Command installed on PATH by the project's install step, or an explicit
// override via ZOT_CHROME_BRIDGE.
const BRIDGE_CMD = process.env.ZOT_CHROME_BRIDGE || "zot-continuous-bridge"
const SOCKET =
  process.env.ZOT_CONTINUOUS_SOCKET ||
  path.join(os.homedir(), "continuous-store", "host.sock")
const PORT = Number(process.env.PORT ?? 9224)

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n")
}

function log(message) {
  process.stderr.write(`[zot-chrome-connect] ${message}\n`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${PORT}`, (res) => {
      let data = ""
      res.on("data", (chunk) => (data += chunk))
      res.on("end", () => {
        try {
          resolve(JSON.parse(data).status === "ok")
        } catch {
          resolve(false)
        }
      })
    })
    req.on("error", () => resolve(false))
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(false)
    })
  })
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
        "Start the Chrome bridge and enable browser_action in this session.",
    })
    send({ type: "ready" })
    return
  }

  if (frame.type === "command_invoked") {
    try {
      let healthy = await checkHealth()
      if (!healthy) {
        const pid = startBridge()
        log(`started bridge pid ${pid} (${BRIDGE_CMD} ${SOCKET})`)
        for (let i = 0; i < 20 && !healthy; i++) {
          await sleep(250)
          healthy = await checkHealth()
        }
      }
      const status = healthy ? "running" : "not responding yet"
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
