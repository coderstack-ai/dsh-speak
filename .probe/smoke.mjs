// Smoke test for the renames (dsh-audio -> dsh-speek -> dsh-speak).
// Loads the host half against a mock plugin context and asserts that the names the
// harness, the page and the state file depend on all point at the new identity.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, name as hostName } from '../lib/index.mjs'
import { readPrefs, stateHome } from '../lib/ws-server.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const registered = []
const routes = []
const upgrades = []
const logs = []
const disposers = []

const webServer = {
  getOrigin: () => 'http://127.0.0.1:28817',
  register(route) {
    routes.push(route)
    return () => {}
  },
  registerUpgrade(option) {
    upgrades.push(option)
    return () => {}
  },
}

const ctx = {
  logger: {
    info: (message) => logs.push(['info', String(message)]),
    warn: (message) => logs.push(['warn', String(message)]),
    error: (message) => logs.push(['error', String(message)]),
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
  tools: { register(definition) { registered.push(definition); return () => {} } },
  get: (key) => (key === 'webServer' ? webServer : undefined),
}

apply(ctx, { wsAutoStart: false })

// --- identity -------------------------------------------------------------
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const client = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
assert.equal(pkg.name, 'dsh-speak', 'package.json name')
assert.equal(hostName, pkg.name, 'host name export matches package name')
assert.match(client, /^\s{2}id: 'dsh-speak',$/m, 'client module id matches package name')
assert.equal(client.match(/id: 'dsh-speak'/g).length, 1)

// --- surface --------------------------------------------------------------
const toolNames = registered.map((definition) => definition.name).sort()
assert.deepEqual(toolNames, [
  'audio_devices', 'audio_play', 'audio_select_device', 'audio_status',
  'audio_stop', 'audio_stream', 'audio_test', 'audio_ws',
], 'tool names unchanged by the rename')
assert.equal(routes.length, 2, 'one prefix route plus the dsh-speek alias')
assert.equal(routes[0].path, '/dsh-speak-api', 'loopback prefix')
assert.equal(routes[1].path, '/dsh-speek-api', 'alias to the pre-rename prefix')
assert.equal(upgrades.length, 2, 'one upgrade route plus the alias')
assert.equal(upgrades[0].path, '/dsh-speak-api/ws', 'ws route')
assert.equal(upgrades[1].path, '/dsh-speek-api/ws', 'alias ws route')
assert.ok(logs.some(([, line]) => line.startsWith('dsh-speak ready:')), 'ready log uses the new name')

// --- state ----------------------------------------------------------------
assert.ok(stateHome().endsWith(`${path.sep}dsh-speak`), `state home is dsh-speak, got ${stateHome()}`)
const prefs = readPrefs()
assert.equal(prefs.port, 8765, 'legacy <DSH_HOME>/dsh-audio/ws.json is adopted')

// --- a custom prefix still wins ------------------------------------------
const custom = { routes: [], upgrades: [] }
const ctx2 = {
  ...ctx,
  tools: { register: () => () => {} },
  get: (key) => (key === 'webServer' ? {
    getOrigin: () => 'http://x',
    register: (route) => { custom.routes.push(route); return () => {} },
    registerUpgrade: (option) => { custom.upgrades.push(option); return () => {} },
  } : undefined),
}
apply(ctx2, { wsAutoStart: false, apiPath: '/custom-prefix/' })
assert.equal(custom.routes[0].path, '/custom-prefix')
assert.equal(custom.routes[1].path, '/dsh-speek-api', 'the alias survives a custom prefix')
assert.equal(custom.upgrades[0].path, '/custom-prefix/ws')
assert.equal(custom.upgrades[1].path, '/dsh-speek-api/ws')

// --- the alias can be switched off ---------------------------------------
const plain = { routes: [], upgrades: [] }
apply({
  ...ctx2,
  get: (key) => (key === 'webServer' ? {
    getOrigin: () => 'http://x',
    register: (route) => { plain.routes.push(route); return () => {} },
    registerUpgrade: (option) => { plain.upgrades.push(option); return () => {} },
  } : undefined),
}, { wsAutoStart: false, legacyApiPaths: false })
assert.equal(plain.routes.length, 1, 'legacyApiPaths: false leaves one prefix route')
assert.equal(plain.upgrades.length, 1, 'legacyApiPaths: false leaves one upgrade route')

// --- no leftovers ---------------------------------------------------------
const stale = []
for (const file of ['lib/index.mjs', 'lib/bridge.mjs', 'lib/api.mjs', 'lib/tools.mjs',
  'lib/ws.mjs', 'lib/ws-stream.mjs', 'lib/ws-server.mjs', 'lib/client.js',
  'cordis.patch.yml', 'package.json']) {
  const text = fs.readFileSync(path.join(root, file), 'utf8')
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('dsh-speek') && !line.includes('dshSpeek')) continue
    // The deliberate fallbacks: the old state directory, the old storage keys,
    // the old shared-engine key and the alias prefix.
    if (/LEGACY|legacy|alias|rename|earlier|came before|原来叫|dsh-speek\.(sink|volume)|dsh-speek\/ws\.json/.test(line)) continue
    stale.push(`${file}: ${line.trim()}`)
  }
}
assert.deepEqual(stale, [], 'no stale dsh-speek identity strings')

for (const dispose of disposers.reverse()) {
  try {
    dispose()
  } catch {
    // Disposal of a mock registration is not under test.
  }
}

console.log('ok — dsh-speak rename verified')
console.log(`  state home: ${stateHome()} (legacy port ${prefs.port})`)
console.log(`  tools: ${toolNames.join(', ')}`)
