// Build identity shared by the /chrome command and the running bridge.
// Any change to the bridge code, its lockfile, or the dependency bootstrap
// must make /chrome restart an already running bridge.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"

const BUILD_FILES = [
  "bridge/bridge.js",
  "bridge/package-lock.json",
  "lib/build-id.js",
  "lib/ensure-deps.js",
]

export function bridgeBuildId(extensionDir) {
  const hash = createHash("sha256")
  hash.update("v1")
  for (const file of BUILD_FILES) {
    try {
      hash.update(readFileSync(path.join(extensionDir, file)))
    } catch {
      hash.update("missing")
    }
  }
  return hash.digest("hex").slice(0, 16)
}
