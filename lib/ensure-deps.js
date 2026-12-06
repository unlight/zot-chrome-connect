// Shared dependency bootstrap for zot extension modules.
//
// Each module owns its package.json, package-lock.json and node_modules.
// The lockfile hash is the only update signal: matching trees are used
// as-is, so startup never needs the network when dependencies are current.

import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

const DEFAULT_RETRY_MS = 6 * 60 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 120_000
const STATE_NAME = ".zot-deps-state.json"

function envNumber(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function hashFile(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex")
  } catch {
    return undefined
  }
}

function runtimeFingerprint() {
  const abi = process.versions.modules
  return [process.versions.node, process.platform, process.arch, abi].join("|")
}

function installedVersion(moduleDir, name) {
  try {
    return JSON.parse(
      readFileSync(path.join(moduleDir, "node_modules", name, "package.json"), "utf8"),
    ).version
  } catch {
    return undefined
  }
}

function lockedPackages(moduleDir) {
  try {
    return JSON.parse(readFileSync(path.join(moduleDir, "package-lock.json"), "utf8")).packages ?? {}
  } catch {
    return {}
  }
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return {}
  }
}

function writeState(file, state) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n")
    renameSync(tmp, file)
  } catch {
    // The state file is an optimization; a read-only tree must still work.
  }
}

function dependenciesSatisfied(moduleDir, deps, packages) {
  return deps.every((name) => {
    const locked = packages[`node_modules/${name}`]?.version
    return locked !== undefined && installedVersion(moduleDir, name) === locked
  })
}

/**
 * Install dependencies only when the lockfile or runtime changed.
 *
 * @param {object} options
 * @param {string} options.moduleDir module directory containing package-lock.json
 * @param {string[]} options.deps direct dependencies that must resolve
 * @param {string} [options.label] log prefix
 * @param {boolean} [options.allowScripts] run package lifecycle scripts (default false)
 * @param {(message: string) => void} [options.logger] logger, stderr by default
 */
export function ensureDependencies({
  moduleDir,
  deps,
  label = path.basename(moduleDir),
  allowScripts = false,
  logger = console.error,
}) {
  const lockHash = hashFile(path.join(moduleDir, "package-lock.json"))
  if (!lockHash) {
    throw new Error(`${label}: package-lock.json is missing or unreadable in ${moduleDir}`)
  }

  const packages = lockedPackages(moduleDir)
  const fingerprint = runtimeFingerprint()
  const nodeModules = path.join(moduleDir, "node_modules")
  const stateFile = path.join(nodeModules, STATE_NAME)
  const state = readState(stateFile)
  const fingerprintMatches = state.fingerprint === undefined || state.fingerprint === fingerprint

  // An existing tree that already matches the lock is valid offline, unless
  // the last install for this runtime failed.
  if (
    fingerprintMatches &&
    state.status !== "failed" &&
    dependenciesSatisfied(moduleDir, deps, packages)
  ) {
    if (state.lockHash !== lockHash || state.fingerprint !== fingerprint || state.status !== "ok") {
      writeState(stateFile, {
        lockHash,
        fingerprint,
        status: "ok",
        updatedAt: new Date().toISOString(),
      })
    }
    return
  }

  if (state.lockHash === lockHash && state.fingerprint === fingerprint && state.status === "failed") {
    const retryMs = envNumber("ZOT_DEPS_RETRY_MS", DEFAULT_RETRY_MS)
    const age = Date.now() - Date.parse(state.updatedAt)
    if (Number.isFinite(age) && age >= 0 && age < retryMs) {
      throw new Error(
        `${label}: dependencies are not installed and the last install failed: ` +
          `${state.error ?? "unknown error"}. Set ZOT_DEPS_RETRY_MS=0 to retry now.`,
      )
    }
  }

  logger(`[${label}] installing dependencies from package-lock.json...`)
  const args = [
    "ci",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
    "--prefer-offline",
    "--no-progress",
    "--omit=dev",
    "--loglevel", "error",
  ]
  if (!allowScripts) args.push("--ignore-scripts")

  // Keep the current tree aside so a failed install cannot break startup.
  const backup = `${nodeModules}.backup-${process.pid}`
  let backedUp = false
  try {
    if (existsSync(nodeModules)) {
      renameSync(nodeModules, backup)
      backedUp = true
    }
  } catch {
    // Leave the tree in place; npm ci can still repair it.
  }

  try {
    execFileSync("npm", args, {
      cwd: moduleDir,
      stdio: "inherit",
      timeout: envNumber("ZOT_DEPS_INSTALL_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    })
    if (!dependenciesSatisfied(moduleDir, deps, packages)) {
      throw new Error("npm ci did not install the locked dependency versions")
    }
  } catch (err) {
    const reason = err.code === "ETIMEDOUT" ? "npm ci timed out" : err.message
    if (backedUp) {
      rmSync(nodeModules, { recursive: true, force: true })
      try {
        renameSync(backup, nodeModules)
      } catch {
        // Keep the old tree at the backup path if restoring it fails.
      }
    }
    writeState(stateFile, {
      lockHash,
      fingerprint,
      status: "failed",
      updatedAt: new Date().toISOString(),
      error: reason,
    })
    throw new Error(`${label}: npm ci failed: ${reason}`)
  }

  if (backedUp) rmSync(backup, { recursive: true, force: true })
  writeState(stateFile, {
    lockHash,
    fingerprint,
    status: "ok",
    updatedAt: new Date().toISOString(),
  })
  logger(`[${label}] dependencies ready`)
}
