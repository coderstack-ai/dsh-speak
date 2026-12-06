// Client-half test for the two-tab settings section and the migrated Breeze panel.
// Loads the module in a sandbox with a structural react stub, then walks the tree
// the panel returns: the stub never renders child components, so this asserts the
// structure (tabs, cards, labels) without a browser.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

const react = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (factory) => factory(),
  useRef: (value) => ({ current: value }),
  Fragment: 'Fragment',
  createContext: () => ({}),
  useContext: () => ({}),
}

function load(storage = {}) {
  let loaded = null
  const window = {
    localStorage: {
      getItem: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
      setItem: (key, value) => { storage[key] = String(value) },
      removeItem: (key) => { delete storage[key] },
    },
    __ModuleLoader__: { load: (module) => { loaded = module } },
  }
  const sandbox = { window, console, setTimeout, clearTimeout, setInterval, clearInterval, URL, fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'module registered through __ModuleLoader__.load')
  const exports = loaded.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the client half must be self-contained, it required "${name}"`)
  })
  return { loaded, exports }
}

/** Every string in the tree, plus the tag names of elements. */
function walk(node, out = { text: [], tags: [] }) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string' || typeof node === 'number') { out.text.push(String(node)); return out }
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (typeof node === 'object' && node.type !== undefined) {
    out.tags.push(typeof node.type === 'string' ? node.type : (node.type.name || 'component'))
    walk(node.children, out)
  }
  return out
}

const { exports } = load()

// --- the section: two tabs, device first ---------------------------------
const section = exports.AudioPanel()
const sectionView = walk(section)
assert.ok(sectionView.text.includes('声卡配置'), 'first tab is 声卡配置')
assert.ok(sectionView.text.includes('服务'), 'second tab is 服务')
assert.equal(sectionView.tags.filter((tag) => tag === 'button').length, 2, 'exactly two tab buttons')
assert.ok(sectionView.tags.includes('DevicePanel'), 'the device tab renders the existing panel')

// --- the service tab: provider picker + the Breeze panel ------------------
const service = exports.ServicePanel()
const serviceView = walk(service)
assert.ok(serviceView.text.includes('文本转语音服务'), 'provider card title')
assert.ok(serviceView.text.some((line) => line.includes('Breeze TTS 2')), 'breeze is the default option')
assert.ok(serviceView.tags.includes('select'), 'a provider dropdown')
assert.ok(serviceView.tags.includes('BreezePanel'), 'the breeze panel sits under the picker')

// --- the Breeze view renders the migrated cards --------------------------
const breezeView = exports.BreezePanelView({
  status: { reachable: true, baseUrl: 'http://127.0.0.1:8080', sampleRate: 24000, auth: 'none', playback: { enabled: true, connected: false } },
  config: { file: 'C:/tmp/config.json', config: { baseUrl: 'http://127.0.0.1:8080', format: 'wav', instruction: 'Speak clearly.', cfgScale: 1, seed: 42 } },
  voices: [{ id: 'female_001', saved: true, seconds: 3 }],
  busy: '',
  message: null,
  draft: {},
  probe: '你好',
  probeInstruction: '',
  probeAudio: '',
  workshop: { mode: 'design', name: '', instruction: 'x', text: 'y', refText: '', audioPath: '', audioUrl: '', fileName: '', fileBytes: 0, fileReady: false, busy: '', message: null },
  voicesBusy: false,
  playback: { enabled: true, connected: false, url: 'ws://127.0.0.1:8765/', intakeUrl: 'ws://127.0.0.1:42066/dsh-speak-api/tts/ws', bytes: 0, streams: 0, producers: 0 },
  playbackBusy: '',
  value: (key, fallback) => (key === 'baseUrl' ? 'http://127.0.0.1:8080' : fallback),
  set: () => {},
  onRefresh: () => {},
  onSave: () => {},
  onReset: () => {},
  onSpeak: () => {},
  setProbe: () => {},
  setProbeInstruction: () => {},
  onChooseVoice: () => {},
  onPlaybackTest: () => {},
  onWorkshop: () => {},
  onWorkshopPreview: () => {},
  onWorkshopSave: () => {},
  onWorkshopFile: () => {},
})
const breezeTree = walk(breezeView)
for (const label of ['服务可达', '连接设置', '音频播放', '音色工坊', '音色库', '试听']) {
  assert.ok(breezeTree.text.includes(label), `breeze panel shows「${label}」`)
}
assert.ok(breezeTree.text.some((line) => line.includes('dsh-speak-api/tts/ws')), 'the intake URL follows the new prefix')
assert.ok(!breezeTree.text.some((line) => line.includes('dsh-breeze-api')), 'no dsh-breeze-api URL survives in the panel')

// --- the speech card still renders ---------------------------------------
const card = walk(exports.SpeechCard({ block: { kind: 'tool-result', meta: { url: '/dsh-speak-api/tts/audio/a.wav', durationSec: 2, format: 'wav', bytes: 4096, voice: 'female_001', text: 'hi' } } }))
assert.ok(card.text.includes('Breeze 语音'))
assert.ok(card.tags.includes('audio'))

console.log('ok — two-tab section + migrated breeze panel verified')
