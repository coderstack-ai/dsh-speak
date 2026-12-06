// dsh-speak · tts — the text-to-speech half of this plugin.
//
// Migrated from `dsh-breeze`, which used to be its own bundle: the Breeze TTS 2
// settings, the voice workshop, the voice library and the playback relay all live
// here now, mounted under `<apiPath>/tts` and shown in the「服务」tab of the
// settings section. The tools kept their `breeze_*` names on purpose: they act on
// the Breeze provider, and renaming them would break prompts that already call
// them.
//
// One entry point, one composition rule: nothing here imports a DSH package, so a
// linked directory still loads it.

import { TOOLS, setAudioPrefix } from './tools.mjs'
import { createTtsHandler } from './routes.mjs'
import { audioDir, configPath, readConfig } from './config.mjs'
import { playback, playbackSettings, setIntakePath } from './playback.mjs'

/**
 * The TTS services the「服务」dropdown can offer. `breeze` is the only one that
 * ships; the list exists so the panel renders from the host's answer and a second
 * provider can be added without touching the client.
 */
export const PROVIDERS = Object.freeze([
  { id: 'breeze', label: 'Breeze TTS 2', description: '本机或远程的 Breeze TTS 2 服务：合成、语音设计、克隆、音色库。' },
])

/** `/x`, `x`, `/x/` all become a usable prefix without a trailing slash. */
function trimPrefix(value) {
  const raw = String(value ?? '').trim() || '/dsh-speak-api'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.replace(/\/+$/, '') || '/dsh-speak-api'
}

/**
 * @param options.apiPath the plugin's loopback prefix (`/dsh-speak-api`)
 * @param options.getOrigin returns the host origin for the intake URL, when known
 * @param options.logger the plugin logger
 */
export function createTts(options = {}) {
  const apiPath = trimPrefix(options.apiPath)
  const prefix = `${apiPath}/tts`
  const wsPath = `${prefix}/ws`

  // The relay reports its own intake as a URL, so it needs both the route the
  // plugin registered and the host's origin.
  setIntakePath(wsPath)
  setAudioPrefix(prefix)
  playback().setOrigin(options.getOrigin ?? (() => null))

  const handler = createTtsHandler({ prefix, providers: PROVIDERS })

  return {
    prefix,
    wsPath,
    handler,
    tools: TOOLS,
    /** Hand a WebSocket upgrade to the relay, which forwards PCM upstream. */
    acceptProducer(req, socket) {
      playback().acceptProducer(req, socket)
    },
    /** Report what the「服务」tab shows before any provider is queried. */
    status() {
      const config = readConfig()
      const relay = playbackSettings()
      return {
        providers: PROVIDERS,
        selected: PROVIDERS.some((provider) => provider.id === config.provider) ? config.provider : 'breeze',
        configFile: configPath(),
        configExists: config.exists === true,
        migratedFrom: config.migratedFrom ?? null,
        outputDir: audioDir(config),
        baseUrl: config.baseUrl,
        playback: playback().status(),
        relay: { url: relay.url, enabled: relay.enabled, onSpeak: relay.onSpeak },
      }
    },
    dispose() {
      playback().dispose()
    },
  }
}

export default { createTts, PROVIDERS }
