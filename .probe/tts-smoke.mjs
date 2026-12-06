// Smoke test for the「服务」half: the Breeze TTS host code migrated from
// dsh-breeze into dsh-speak, mounted under `<apiPath>/tts`.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, name as hostName } from '../lib/index.mjs'
import { PROVIDERS } from '../lib/tts/index.mjs'
import { configPath, legacyConfigPath } from '../lib/tts/config.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
void root

const registered = []
const routes = []
const upgrades = []
const logs = []

const webServer = {
  getOrigin: () => 'http://127.0.0.1:0',
  register(route) { routes.push(route); return () => {} },
  registerUpgrade(option) { upgrades.push(option); return () => {} },
}

const ctx = {
  logger: {
    info: (message) => logs.push(['info', String(message)]),
    warn: (message) => logs.push(['warn', String(message)]),
    error: (message) => logs.push(['error', String(message)]),
  },
  effect(fn) { const dispose = fn(); void dispose },
  tools: { register(definition) { registered.push(definition); return () => {} } },
  get: (key) => (key === 'webServer' ? webServer : undefined),
}

apply(ctx, { wsAutoStart: false })

// --- identity + tools -----------------------------------------------------
assert.equal(hostName, 'dsh-speak')
const toolNames = registered.map((definition) => definition.name).sort()
assert.deepEqual(toolNames, [
  'audio_devices', 'audio_play', 'audio_select_device', 'audio_status',
  'audio_stop', 'audio_stream', 'audio_test', 'audio_ws',
  'breeze_config', 'breeze_convert', 'breeze_speak', 'breeze_status',
  'breeze_voice_delete', 'breeze_voice_save', 'breeze_voices',
], '8 audio tools + the 7 migrated breeze tools')

// --- routes and upgrades --------------------------------------------------
assert.deepEqual(routes.map((r) => r.path).sort(), ['/dsh-speak-api', '/dsh-speek-api'])
assert.deepEqual(upgrades.map((u) => u.path).sort(), [
  '/dsh-speak-api/tts/ws',
  '/dsh-speak-api/ws',
  '/dsh-speek-api/ws',
])

// --- providers ------------------------------------------------------------
assert.equal(PROVIDERS.length, 1)
assert.equal(PROVIDERS[0].id, 'breeze', 'breeze is the only provider that ships')

// --- the migrated config paths -------------------------------------------
assert.ok(configPath().endsWith(path.join('dsh-speak', 'tts', 'config.json')), `config path: ${configPath()}`)
assert.ok(legacyConfigPath().endsWith(path.join('dsh-breeze', 'config.json')), `legacy path: ${legacyConfigPath()}`)

// --- a real socket answers the TTS api -----------------------------------
const server = http.createServer((req, res) => {
  const route = routes.find((r) => req.url === r.path || req.url.startsWith(`${r.path}/`) || req.url.startsWith(`${r.path}?`))
  if (!route) { res.writeHead(404); res.end('no route'); return }
  route.handler(req, res).catch((error) => { if (!res.headersSent) { res.writeHead(500); res.end(String(error)) } })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const get = async (url, init) => {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, init)
  return { status: response.status, body: await response.json() }
}

const config = await get('/dsh-speak-api/tts/config')
assert.equal(config.status, 200, 'tts config route')
assert.equal(config.body.config.provider, 'breeze', 'provider defaults to breeze')
assert.ok(config.body.file.endsWith(path.join('dsh-speak', 'tts', 'config.json')))

const aliased = await get('/dsh-speek-api/tts/config')
assert.equal(aliased.status, 200, 'the tts api follows the legacy prefix too')

const status = await get('/dsh-speak-api/tts') 
assert.equal(status.status, 200, 'tts root reports status')
assert.equal(typeof status.body.reachable, 'boolean', 'status reports reachability')

const providers = await get('/dsh-speak-api/tts/providers')
assert.equal(providers.status, 200, 'provider list route')
assert.equal(providers.body.selected, 'breeze', 'breeze is selected by default')
assert.equal(providers.body.providers[0].id, 'breeze')

const health = await get('/dsh-speak-api/health')
assert.equal(health.status, 200)

server.close()
console.log('ok — tts half verified (tools, routes, providers, config migration)')
console.log(`  config: ${configPath()}`)
console.log(`  legacy: ${legacyConfigPath()}`)
