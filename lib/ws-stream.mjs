// dsh-speak — the WebSocket PCM intake.
//
// An external producer (a script, a phone, another process) connects to the
// upgrade route and pushes signed 16-bit little-endian PCM; this hub slices each
// frame into short commands and hands them to the open page, which schedules them
// gaplessly through Web Audio. Backpressure follows the page's own queue depth, so
// a fast producer pauses instead of growing an unbounded buffer.

import { acceptWebSocket, isWebSocketRequest, refuseUpgrade } from './ws.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param options `bridge`, `config`, `logger`, `originOf`
 */
export function createWsHub(options) {
  const { bridge, config, logger } = options
  const sessions = new Set()
  /** Set once the upgrade route is registered: without one, the endpoint is dead. */
  let listening = false

  function warn(message) {
    try {
      logger?.warn?.(`dsh-speak ws: ${message}`)
    } catch {
      // A throwing logger must not break a stream.
    }
  }

  /** The absolute ws:// URL producers connect to, when the Host knows its origin. */
  function url() {
    let origin
    try {
      origin = options.originOf?.()
    } catch {
      origin = undefined
    }
    if (!origin) return null
    return `${origin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')}${config.wsPath}`
  }

  /** What `audio_ws` reports: endpoint, protocol, and who is streaming. */
  function info() {
    return {
      enabled: listening,
      url: url(),
      path: config.wsPath,
      clients: sessions.size,
      streaming: streamingSession() !== null,
      chunkMs: config.wsChunkMs,
      sampleFormat: 's16le',
      protocol: {
        'binary frame': 'PCM s16le bytes, appended to the open stream',
        '{"type":"start","sampleRate":24000,"channels":1}': 'optional; defaults apply when the first binary frame arrives',
        '{"type":"end"}': 'drain and close the page stream',
        '{"type":"status"}': 'ask for the current counters',
        'server → {"type":"started"|"ack"|"ended"|"error"|"ready"|"pong"}': 'JSON text frames',
      },
      clients_detail: [...sessions].map((session) => ({
        id: session.id,
        remote: session.remote,
        sampleRate: session.sampleRate,
        channels: session.channels,
        bytes: session.bytes,
        chunks: session.chunks,
        openMs: Date.now() - session.startedAt,
        hasConn: session.conn !== null,
        closed: session.conn === null ? true : session.conn.closed,
      })),
    }
  }

  function streamingSession() {
    for (const session of sessions) if (session.started) return session
    return null
  }

  /** Close every producer; used by `audio_ws stop` and on plugin unload. */
  function stopAll() {
    const closed = []
    for (const session of [...sessions]) {
      sessions.delete(session)
      stopTicker(session)
      session.started = false
      closed.push(session.id)
      try {
        session.send({ type: 'error', message: 'host closed the stream' })
      } catch {
        // A session already gone needs no notice.
      }
      try {
        session.conn?.close(1000, 'stopped')
      } catch {
        // A socket that already died needs no second close.
      }
    }
    return { stopped: closed.length, closed }
  }

  /**
   * Handle one accepted upgrade socket.
   * @param req the upgrade request
   * @param socket the raw duplex
   */
  function open(req, socket) {
    if (!isWebSocketRequest(req)) {
      refuseUpgrade(socket)
      return
    }
    if (sessions.size >= config.wsMaxClients) {
      refuseUpgrade(socket, '503 Service Unavailable')
      return
    }

    const session = {
      id: `ws${Math.random().toString(36).slice(2, 8)}`,
      remote: (socket.remoteAddress ?? '').replace(/^::ffff:/, ''),
      startedAt: Date.now(),
      sampleRate: 0,
      channels: 0,
      device: null,
      bytes: 0,
      frames: 0,
      chunks: 0,
      started: false,
      opening: null,
      chain: Promise.resolve(),
      paused: false,
      /** Local model of the page's play-out buffer: independent of who reports state. */
      queueMs: 0,
      ticker: null,
      lastAckAt: 0,
      conn: null,
    }

    const conn = acceptWebSocket(req, socket, {
      maxFrameBytes: config.wsMaxFrameBytes,
      onText: (text) => {
        session.chain = session.chain.then(() => handleText(session, text)).catch((error) => warn(`${session.id}: ${messageOf(error)}`))
      },
      onBinary: (bytes) => {
        session.chain = session.chain.then(() => handleBinary(session, bytes)).catch((error) => warn(`${session.id}: ${messageOf(error)}`))
      },
      onClose: () => {
        sessions.delete(session)
        stopTicker(session)
        if (session.started) {
          void bridge.call('stream-close', {}, { detached: true }).catch(() => undefined)
        }
      },
      onEnd: () => {
        // The producer stopped sending but may still be listening: drain the queued
        // audio, answer the tail, then end the connection ourselves.
        void session.chain
          .then(() => {
            if (session.started) {
              return bridge.call('stream-close', {}, { timeoutMs: 40_000 }).then((answer) => {
                session.started = false
                stopTicker(session)
                send(session, {
                  type: 'ended',
                  bytes: session.bytes,
                  chunks: session.chunks,
                  drainedMs: answer.drainedMs ?? null,
                  trigger: 'peer-end',
                })
              })
            }
            return undefined
          })
          .catch(() => undefined)
          .then(() => {
            try {
              session.conn?.close(1000, 'peer end')
            } catch {
              // Already gone.
            }
          })
      },
    })
    if (conn === null) return
    session.conn = conn
    sessions.add(session)
    send(session, {
      type: 'ready',
      id: session.id,
      chunkMs: config.wsChunkMs,
      note: 'send binary s16le PCM; {"type":"start"} is optional',
    })
    return session
  }

  function messageOf(error) {
    return String((error && error.message) || error || 'unknown error')
  }

  function send(session, payload) {
    try {
      session.conn?.sendText(JSON.stringify(payload))
    } catch {
      // A dead socket drops its own messages.
    }
  }

  /** Start draining the local buffer model: the page consumes one ms per ms. */
  function startTicker(session) {
    if (session.ticker !== null) return
    session.ticker = setInterval(() => {
      session.queueMs = Math.max(0, session.queueMs - 100)
    }, 100)
    session.ticker.unref?.()
  }

  function stopTicker(session) {
    if (session.ticker === null) return
    clearInterval(session.ticker)
    session.ticker = null
    session.queueMs = 0
  }

  /** Open the page-side stream once, on the first frame or an explicit start. */
  async function ensureOpen(session, payload = {}) {
    if (session.started) return true
    if (session.opening) return session.opening
    const sampleRate = Math.min(192_000, Math.max(8000, Math.round(Number(payload.sampleRate) || 24_000)))
    const channels = Number(payload.channels) === 2 ? 2 : 1
    session.opening = (async () => {
      const answer = await bridge.call('stream-open', {
        sampleRate,
        channels,
        device: payload.device === undefined ? undefined : String(payload.device),
      }, { timeoutMs: 12_000 })
      if (answer.ok === false) {
        send(session, { type: 'error', message: answer.error ?? 'the page did not open the stream' })
        session.conn?.close(1011, 'no page')
        return false
      }
      session.started = true
      session.sampleRate = sampleRate
      session.channels = channels
      session.queueMs = 80
      startTicker(session)
      send(session, { type: 'started', id: session.id, sampleRate, channels, device: answer.selectedLabel ?? null })
      return true
    })()
    try {
      return await session.opening
    } finally {
      session.opening = null
    }
  }

  async function handleBinary(session, bytes) {
    if (session.conn.closed) return
    if (bytes.length === 0) return
    if (!(await ensureOpen(session, {}))) return
    const frameBytes = 2 * session.channels
    const chunkBytes = Math.max(frameBytes, Math.round((session.sampleRate * config.wsChunkMs) / 1000) * frameBytes)
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      const piece = bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.length))
      if (piece.length < frameBytes) continue
      const even = piece.length - (piece.length % frameBytes)
      await bridge.call('stream-pcm', { data: piece.subarray(0, even).toString('base64') }, { detached: true })
      session.chunks += 1
      session.bytes += even
      session.queueMs += config.wsChunkMs
    }
    session.frames += 1
    await applyBackpressure(session)
    const now = Date.now()
    if (now - session.lastAckAt > 500) {
      session.lastAckAt = now
      const queuedMs = bridge.snapshot().state?.stream?.queuedMs ?? null
      send(session, { type: 'ack', bytes: session.bytes, chunks: session.chunks, queuedMs: queuedMs ?? session.queueMs })
    }
  }

  /** Pause the socket while the play-out buffer is deep, resume once it drains. */
  async function applyBackpressure(session) {
    if (session.queueMs > config.wsHighWaterMs && !session.paused) {
      session.paused = true
      session.conn.pause()
      void resumeWhenDrained(session)
    }
  }

  async function resumeWhenDrained(session) {
    const deadline = Date.now() + 60_000
    while (session.paused && !session.conn.closed && Date.now() < deadline) {
      await delay(100)
      if (session.queueMs < config.wsLowWaterMs) {
        session.paused = false
        session.conn.resume()
        return
      }
    }
    session.paused = false
    if (!session.conn.closed) session.conn.resume()
  }

  async function handleText(session, text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      send(session, { type: 'error', message: 'text frames must be JSON' })
      return
    }
    const type = String(message && message.type ? message.type : '')
    if (type === 'start') {
      if (session.started) {
        send(session, { type: 'error', message: 'stream already open; send {"type":"end"} first' })
        return
      }
      await ensureOpen(session, message)
      return
    }
    if (type === 'end') {
      if (!session.started) {
        send(session, { type: 'ended', drainedMs: 0, bytes: session.bytes })
        return
      }
      const answer = await bridge.call('stream-close', {}, { timeoutMs: 40_000 })
      session.started = false
      stopTicker(session)
      send(session, {
        type: 'ended',
        bytes: session.bytes,
        chunks: session.chunks,
        drainedMs: answer.drainedMs ?? null,
        error: answer.ok === false ? answer.error : undefined,
      })
      return
    }
    if (type === 'status') {
      send(session, {
        type: 'status',
        started: session.started,
        sampleRate: session.sampleRate,
        channels: session.channels,
        bytes: session.bytes,
        chunks: session.chunks,
        paused: session.paused,
        queuedMs: bridge.snapshot().state?.stream?.queuedMs ?? null,
        pageConnected: bridge.snapshot().connected,
      })
      return
    }
    if (type === 'ping') {
      send(session, { type: 'pong', at: Date.now() })
      return
    }
    send(session, { type: 'error', message: `unknown command "${type}"` })
  }

  return {
    open,
    info,
    url,
    stopAll,
    markListening: () => {
      listening = true
    },
    get size() {
      return sessions.size
    },
  }
}
