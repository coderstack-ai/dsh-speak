// dsh-speak — the loopback HTTP surface the open page talks to.
//
// One prefix route, dispatched internally: the harness route table is keyed by
// path, so a second registration on the same path would throw. Everything here
// is same-origin, loopback-only and unauthenticated by design: route handlers run
// before the harness session auth, so the guard below is ours.

import { createReadStream, statSync } from 'node:fs'
import { extname } from 'node:path'

const MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi',
}

/** Media type for a file path, by extension. */
export function mimeFor(path) {
  return MIME[extname(String(path)).toLowerCase()] ?? 'application/octet-stream'
}

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  const body = `${JSON.stringify(value)}\n`
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function isLoopback(req) {
  const address = (req.socket && (req.socket.remoteAddress
    || (req.socket._socket && req.socket._socket.remoteAddress))) || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

async function readJsonBody(req, limit = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON body must be an object')
  return parsed
}

// --------------------------------------------------------------- media

/** Answer one file read, honouring a single `Range` so the element can seek. */
function streamMedia(req, res, entry) {
  let size = entry.size
  try {
    size = statSync(entry.path).size
  } catch {
    sendJson(res, 404, { error: '文件已经不在了' })
    return
  }
  const base = {
    'Content-Type': entry.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  }
  const header = typeof req.headers.range === 'string' ? req.headers.range : ''
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) {
    res.writeHead(200, { ...base, 'Content-Length': size })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(entry.path)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
    return
  }
  let start
  let end
  if (match[1] === '') {
    // `bytes=-N`: the last N bytes.
    const tail = Math.min(Number(match[2]) || 0, size)
    start = size - tail
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` })
    res.end()
    return
  }
  res.writeHead(206, {
    ...base,
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Content-Length': end - start + 1,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(entry.path, { start, end })
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

// --------------------------------------------------------------- routes

/**
 * Register the loopback API.
 * @param ctx plugin context
 * @param webServer the `webServer` service
 * @param bridge the audio bridge
 * @param options `apiPath` prefix
 * @returns the route disposer
 */
export function registerRoutes(ctx, webServer, bridge, options) {
  const { apiPath } = options
  const wsServer = options.wsServer ?? null
  return webServer.register({
    kind: 'prefix',
    path: apiPath,
    handler: async (req, res) => {
      if (!isLoopback(req)) {
        sendJson(res, 403, { error: 'loopback only' })
        return
      }
      let route = ''
      let url
      try {
        url = new URL(req.url ?? '/', 'http://audio.invalid')
        route = url.pathname.slice(apiPath.length) || '/'
      } catch {
        sendJson(res, 400, { error: 'bad url' })
        return
      }
      const method = req.method ?? 'GET'
      // The TTS half (migrated from dsh-breeze) answers under this prefix's /tts.
      if (options.tts && (route === '/tts' || route.startsWith('/tts/'))) {
        return options.tts.handler(req, res, url, route.slice('/tts'.length) || '/')
      }
      const clientId = url.searchParams.get('client') || null
      const bootAt = Number(url.searchParams.get('boot')) || 0

      try {
        if (route === '/health') {
          sendJson(res, 200, { ok: true, ...bridge.snapshot() })
          return
        }

        if (route === '/state' && (method === 'GET' || method === 'HEAD')) {
          sendJson(res, 200, { ok: true, ...bridge.snapshot() })
          return
        }

        if (route === '/next' && method === 'GET') {
          const wait = Number(url.searchParams.get('wait')) || undefined
          const answer = await bridge.poll(wait, clientId, bootAt)
          sendJson(res, 200, { ok: true, ...answer, ...bridge.snapshot() })
          return
        }

        if (route === '/report' && method === 'POST') {
          const body = await readJsonBody(req)
          const kind = String(body.kind ?? '')
          const pageId = String(body.client ?? clientId ?? '')
          if (kind === 'state') {
            bridge.noteState(body.state, pageId)
            sendJson(res, 200, { ok: true })
            return
          }
          if (kind === 'result') {
            if (body.state && typeof body.state === 'object') bridge.noteState(body.state, pageId)
            const settled = bridge.settle({
              cmdId: body.cmdId,
              ok: body.ok,
              data: body.data,
              error: body.error,
            })
            sendJson(res, 200, settled)
            return
          }
          if (kind === 'event') {
            // Playback events (started, ended, error) refresh the state a tool reads.
            if (body.state && typeof body.state === 'object') bridge.noteState(body.state, pageId)
            bridge.warn(`页面事件: ${String(body.event ?? '')} ${String(body.detail ?? '')}`.trim())
            sendJson(res, 200, { ok: true })
            return
          }
          sendJson(res, 400, { error: `unknown report kind "${kind}"` })
          return
        }

        if (route === '/ws' && (method === 'GET' || method === 'HEAD')) {
          const status = wsServer === null ? { running: false, error: 'no ws server' } : wsServer.status()
          sendJson(res, 200, { ok: true, ...status, sameportPath: options.sameportPath ?? `${apiPath}/ws` })
          return
        }

        if (route === '/ws/start' && method === 'POST') {
          if (wsServer === null) throw new Error('WebSocket 服务不可用')
          const body = await readJsonBody(req)
          const port = Number(body.port)
          const started = await wsServer.start(port)
          sendJson(res, 200, { ok: true, ...started })
          return
        }

        if (route === '/ws/stop' && method === 'POST') {
          if (wsServer === null) throw new Error('WebSocket 服务不可用')
          sendJson(res, 200, { ok: true, ...wsServer.stop() })
          return
        }

        if (route === '/ws/kick' && method === 'POST') {
          const closed = options.hub ? options.hub.stopAll() : { stopped: 0 }
          sendJson(res, 200, {
            ok: true,
            kicked: closed.stopped ?? 0,
            ...(wsServer === null ? { running: false } : wsServer.status()),
          })
          return
        }

        if (route.startsWith('/media/')) {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: 'GET only' })
            return
          }
          const entry = bridge.mediaOf(route.slice('/media/'.length))
          if (!entry) {
            sendJson(res, 404, { error: 'unknown media id' })
            return
          }
          streamMedia(req, res, entry)
          return
        }

        sendJson(res, 404, { error: `unknown route ${route}` })
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        bridge.warn(`api ${route}: ${message}`)
        sendJson(res, 500, { error: message })
      }
    },
  })
}
