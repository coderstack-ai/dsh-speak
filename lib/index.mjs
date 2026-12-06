// dsh-speak — host entry.
//
// Registers the audio tools, the loopback HTTP surface the open page polls, and
// the WebSocket PCM intake external producers stream into. The Host cannot make a
// sound on its own: a sound card is selected per browser page, so every operation
// travels to the page through the bridge in `bridge.mjs`. No DSH package is
// imported, so a linked directory install works unchanged.

import { createBridge } from './bridge.mjs'
import { registerRoutes } from './api.mjs'
import { createTools } from './tools.mjs'
import { createWsHub } from './ws-stream.mjs'
import { createWsServer, readPrefs } from './ws-server.mjs'
import { createTts } from './tts/index.mjs'

/** Plugin identity, used by the loader for diagnostics. Keep in sync with package.json. */
export const name = 'dsh-speak'

/** `tools` is required; `webServer` is declared so the loopback routes land. */
export const inject = ['tools', 'webServer']

function positive(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function clamp(value, low, high, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(high, Math.max(low, parsed))
}

/** `/x`, `x`, `/x/` and `` all become a usable prefix; empty input returns ''. */
function normalizeApiPath(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const trimmed = raw.startsWith('/') ? raw.replace(/\/+$/, '') : `/${raw.replace(/\/+$/, '')}`
  return trimmed || '/'
}

/** Fill defaults and coerce the row's config: YAML may hand numbers over as strings. */
function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const apiPath = String(input.apiPath ?? '').trim() || '/dsh-speak-api'
  const normalized = apiPath.startsWith('/') ? apiPath.replace(/\/+$/, '') : `/${apiPath}`
  const wsPath = String(input.wsPath ?? '').trim() || `${normalized}/ws`
  // The prefix this plugin served under its earlier name `dsh-speek`: an alias,
  // so a page or a producer that has not been reloaded yet keeps working.
  const legacyApiPaths = input.legacyApiPaths === false
    ? []
    : (Array.isArray(input.legacyApiPaths) ? input.legacyApiPaths : ['/dsh-speek-api'])
      .map(normalizeApiPath)
      .filter(Boolean)
  return {
    apiPath: normalized,
    legacyApiPaths,
    maxFileBytes: positive(input.maxFileBytes, 512 * 1024 * 1024),
    defaultVolume: Math.min(1, Math.max(0, Number(input.defaultVolume) || 0.8)),
    pollWaitMs: Math.max(1000, positive(input.pollWaitMs, 20_000)),
    resultTimeoutMs: Math.max(1000, positive(input.resultTimeoutMs, 15_000)),
    wsPath: wsPath.startsWith('/') ? wsPath : `/${wsPath}`,
    wsChunkMs: clamp(input.wsChunkMs, 10, 500, 50),
    wsHighWaterMs: clamp(input.wsHighWaterMs, 250, 30_000, 3000),
    wsLowWaterMs: clamp(input.wsLowWaterMs, 100, 20_000, 1200),
    wsMaxClients: clamp(input.wsMaxClients, 1, 32, 4),
    wsMaxFrameBytes: clamp(input.wsMaxFrameBytes, 65_536, 8 * 1024 * 1024, 1024 * 1024),
    wsHost: String(input.wsHost ?? '').trim() || '127.0.0.1',
    wsPort: Math.round(clamp(input.wsPort, 0, 65_535, 8765)),
    wsAutoStart: input.wsAutoStart !== false,
    /** The「服务」tab: the TTS half (breeze_* tools + the TTS routes). */
    tts: input.tts !== false,
  }
}

/**
 * @param ctx plugin context
 * @param config the row's `config` object from cordis.patch.yml
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const bridge = createBridge({
    pollWaitMs: resolved.pollWaitMs,
    resultTimeoutMs: resolved.resultTimeoutMs,
    logger: ctx.logger,
  })
  ctx.effect(() => () => bridge.dispose())

  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined

  // The「服务」tab's host half: Breeze TTS migrated in from the old dsh-breeze
  // bundle, mounted under `<apiPath>/tts` and sharing this plugin's identity.
  const tts = resolved.tts
    ? createTts({
      apiPath: resolved.apiPath,
      logger: ctx.logger,
      getOrigin: () => (webServer && typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : null),
    })
    : null
  if (tts) ctx.effect(() => () => tts.dispose())

  const hub = createWsHub({
    bridge,
    config: resolved,
    logger: ctx.logger,
    originOf: () => (webServer && typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : undefined),
  })
  ctx.effect(() => () => hub.stopAll())

  const wsServer = createWsServer({ hub, host: resolved.wsHost, logger: ctx.logger })
  ctx.effect(() => () => wsServer.stop())

  const definitions = [...createTools(resolved, bridge, { hub, wsServer }), ...(tts ? tts.tools : [])]
  ctx.effect(() => {
    const disposers = []
    for (const definition of definitions) {
      try {
        const dispose = ctx.tools.register(definition)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        // A tool left registered by an earlier instance of this module (a live
        // reload, or the dsh-breeze bundle before it was migrated in) must not
        // cost the rest of the plugin: report it and keep going.
        ctx.logger?.warn?.(`dsh-speak: tool ${definition.name} is already registered: ${error && error.message ? error.message : error}`)
      }
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // A registration the registry already dropped needs no cleanup.
        }
      }
    }
  })

  let routeRegistered = false
  let wsRegistered = false
  if (webServer && typeof webServer.register === 'function') {
    try {
      ctx.effect(() => registerRoutes(ctx, webServer, bridge, { ...resolved, wsServer, hub, tts }))
      routeRegistered = true
    } catch (error) {
      // A route clash must not cost the tools: report it and keep going.
      ctx.logger?.warn?.(`dsh-speak: could not register ${resolved.apiPath}: ${error && error.message ? error.message : error}`)
    }
  }
  if (webServer && typeof webServer.registerUpgrade === 'function') {
    try {
      ctx.effect(() => webServer.registerUpgrade({
        path: resolved.wsPath,
        handler: (req, socket) => {
          hub.open(req, socket)
        },
      }))
      hub.markListening()
      wsRegistered = true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-speak: could not register ws ${resolved.wsPath}: ${error && error.message ? error.message : error}`)
    }
  }

  // The TTS intake: producers push s16le PCM here and the relay forwards it to
  // the playback service (this plugin's own standalone listener, by default).
  let ttsWsRegistered = false
  if (tts && webServer && typeof webServer.registerUpgrade === 'function') {
    try {
      ctx.effect(() => webServer.registerUpgrade({
        path: tts.wsPath,
        handler: (req, socket) => {
          tts.acceptProducer(req, socket)
        },
      }))
      ttsWsRegistered = true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-speak: could not register tts ws ${tts.wsPath}: ${error && error.message ? error.message : error}`)
    }
  }

  // The prefix and route this plugin answered on as `dsh-speek`: aliases, so a
  // page or an external producer that has not been reloaded yet keeps working
  // through one more load. Drop them by setting `legacyApiPaths: false`.
  const legacyPaths = resolved.legacyApiPaths.filter((path) => path !== resolved.apiPath)
  if (webServer && typeof webServer.register === 'function') {
    for (const path of legacyPaths) {
      try {
        ctx.effect(() => registerRoutes(ctx, webServer, bridge, {
          ...resolved,
          apiPath: path,
          sameportPath: `${resolved.apiPath}/ws`,
          wsServer,
          hub,
          tts,
        }))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-speak: could not register legacy ${path}: ${error && error.message ? error.message : error}`)
      }
    }
  }
  if (wsRegistered && resolved.wsPath === `${resolved.apiPath}/ws`) {
    for (const path of legacyPaths) {
      try {
        ctx.effect(() => webServer.registerUpgrade({
          path: `${path}/ws`,
          handler: (req, socket) => {
            hub.open(req, socket)
          },
        }))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-speak: could not register legacy ws ${path}/ws: ${error && error.message ? error.message : error}`)
      }
    }
  }

  // The standalone listener: a chosen port, stopped and started from the page.
  // It is the endpoint the settings section owns; the upgrade route above rides
  // along on the DSH port for convenience.
  if (resolved.wsAutoStart) {
    const prefs = readPrefs()
    const port = Number.isFinite(Number(prefs.port)) ? Number(prefs.port) : resolved.wsPort
    wsServer.start(port).then(
      (status) => ctx.logger?.info?.(`dsh-speak ws listener on ${status.url ?? `${status.host}:${status.port}`}`),
      (error) => ctx.logger?.warn?.(`dsh-speak ws listener: ${error && error.message ? error.message : error}`),
    )
  }

  ctx.logger?.info?.(
    `dsh-speak ready: ${definitions.length} tools (${definitions.map((definition) => definition.name).join(', ')}), `
    + `${routeRegistered ? `http ${resolved.apiPath}` : '没有 webServer：网页端桥不可用，工具会报告未连接'}`
    + `${wsRegistered ? `, ws ${resolved.wsPath} (${hub.url() ?? 'origin unknown'})` : ', ws 未注册'}`
    + (tts
      ? `, tts ${tts.prefix}${ttsWsRegistered ? ` (ws ${tts.wsPath})` : ' (ws 未注册)'}`
      : ', tts 关闭'),
  )
}

export default { name, inject, apply }
