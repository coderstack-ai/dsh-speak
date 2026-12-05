// dsh-speak — the standalone WebSocket listener.
//
// The DSH web server always serves one upgrade route at `<apiPath>/ws`, but a
// person may want the PCM endpoint on its own port, and may want it off. This
// listener owns that: one plain HTTP server whose only job is to upgrade
// WebSocket requests and hand them to the hub, startable and stoppable from the
// settings page and from `audio_ws`.
//
// The chosen port survives a restart in one JSON file under the plugin's state
// directory, the same convention dsh-android-adb uses for its policy file.

import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { isWebSocketRequest, refuseUpgrade } from './ws.mjs'

const FILE = 'ws.json'
/** This plugin's state directory; `dsh-audio` and then `dsh-speek` came before. */
const DIR = 'dsh-speak'
/** Earlier state directories, newest first, read as a one-time fallback. */
const LEGACY_DIRS = ['dsh-speek', 'dsh-audio']

function dshHome() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
}

/** `<DSH_HOME>/dsh-speak`, where the listener remembers its port. */
export function stateHome() {
  return path.join(dshHome(), DIR)
}

/**
 * One JSON file, or `null` when it is missing or unreadable.
 * @param file absolute path
 */
function readJsonFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Persisted listener preferences; an unreadable file means "nothing chosen yet".
 * The older directories are read as a one-time fallback so a rename does not
 * forget a port somebody chose; the next `writePrefs` stores it under the current name.
 */
export function readPrefs() {
  const current = readJsonFile(path.join(stateHome(), FILE))
  if (current) return current
  for (const legacy of LEGACY_DIRS) {
    const previous = readJsonFile(path.join(dshHome(), legacy, FILE))
    if (previous) return previous
  }
  return {}
}

/** Merge one patch into that file; a write failure costs only the memory. */
export function writePrefs(patch) {
  try {
    fs.mkdirSync(stateHome(), { recursive: true })
    const next = { ...readPrefs(), ...patch, updatedAt: new Date().toISOString() }
    fs.writeFileSync(path.join(stateHome(), FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * @param options `hub`, `host`, `logger`
 */
export function createWsServer(options) {
  const { hub, logger } = options
  const host = String(options.host || '127.0.0.1')

  let server = null
  const sockets = new Set()
  const state = {
    host,
    requestedPort: null,
    port: null,
    running: false,
    startedAt: 0,
    error: null,
  }

  function warn(message) {
    try {
      logger?.warn?.(`dsh-speak ws-server: ${message}`)
    } catch {
      // A throwing logger must not break the listener.
    }
  }

  /** ws:// URL of the running listener, or null while it is stopped. */
  function url() {
    if (!state.running || state.port === null) return null
    const shown = host.includes(':') ? `[${host}]` : host
    return `ws://${shown}:${state.port}/`
  }

  /** Snapshot for the settings page, the API and `audio_ws`. */
  function status() {
    return {
      running: state.running,
      host: state.host,
      port: state.port,
      requestedPort: state.requestedPort,
      url: url(),
      clients: hub.size,
      sinceMs: state.running ? Date.now() - state.startedAt : null,
      error: state.error,
    }
  }

  /** Stop the listener: refuse new connections and drop the open ones. */
  function stop() {
    if (server === null) return { ok: true, ...status() }
    const closing = server
    server = null
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // A socket that already died needs no second destroy.
      }
    }
    sockets.clear()
    try {
      closing.close()
    } catch {
      // Closing a closed server is not an error worth reporting.
    }
    state.running = false
    state.port = null
    state.error = null
    hub.stopAll()
    return { ok: true, ...status() }
  }

  /**
   * Start (or restart) the listener on one port.
   * @param port 1..65535, or 0 for an OS-assigned port
   */
  async function start(port) {
    const wanted = Number(port)
    if (!Number.isInteger(wanted) || wanted < 0 || wanted > 65535) {
      throw new Error(`端口必须是 0..65535 的整数，收到 "${String(port)}"`)
    }
    stop()
    const created = createServer((req, res) => {
      // Nothing else is served here: this listener exists for upgrades only.
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
      res.end('WebSocket endpoint only\n')
    })
    created.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    created.on('upgrade', (req, socket) => {
      if (!isWebSocketRequest(req)) {
        refuseUpgrade(socket)
        return
      }
      hub.open(req, socket)
    })
    created.on('error', (error) => {
      state.error = String((error && error.message) || error)
      state.running = false
      warn(`listen ${host}:${wanted} failed: ${state.error}`)
    })

    await new Promise((resolve, reject) => {
      let settled = false
      created.once('error', (error) => {
        if (settled) return
        settled = true
        reject(new Error(`无法监听 ${host}:${wanted}：${(error && error.message) || error}`))
      })
      created.listen({ host, port: wanted }, () => {
        if (settled) return
        settled = true
        resolve()
      })
    })

    server = created
    const address = created.address()
    state.running = true
    state.port = address && typeof address === 'object' ? address.port : wanted
    state.requestedPort = wanted
    state.startedAt = Date.now()
    state.error = null
    writePrefs({ port: wanted })
    return { ok: true, ...status() }
  }

  return { start, stop, status, url, get host() { return host } }
}
