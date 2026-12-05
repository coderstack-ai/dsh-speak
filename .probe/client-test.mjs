// Loads the browser half in a sandbox and checks the parts the rename touched:
// the module id the loader keys on, and the localStorage fallback that keeps the
// sound card and volume a person chose while the plugin was still dsh-audio.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

const react = {
  createElement: () => ({}),
  Fragment: 'Fragment',
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  createContext: () => ({}),
  useContext: () => ({}),
}

/** Load one fresh instance of the module over a given localStorage. */
function load(storage) {
  let loaded = null
  const window = {
    localStorage: {
      getItem: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
      setItem: (key, value) => { storage[key] = String(value) },
      removeItem: (key) => { delete storage[key] },
    },
    __ModuleLoader__: { load: (module) => { loaded = module } },
  }
  const sandbox = { window, console, setTimeout, clearTimeout, setInterval, clearInterval, URL }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'module registered through __ModuleLoader__.load')
  const exports = loaded.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the client half must be self-contained, it required "${name}"`)
  })
  return { loaded, exports, window }
}

// 1. module id is the package name (the loader rejects anything else).
{
  const { loaded } = load({})
  assert.equal(loaded.id, 'dsh-speak', 'module id matches the package name')
}

// 2. the pre-rename keys still supply the card and the volume (dsh-speek wins
//    over dsh-audio, newest legacy name first).
{
  const { exports } = load({
    'dsh-audio.sink': '扬声器A', 'dsh-audio.volume': '0.42',
    'dsh-speek.sink': '扬声器C', 'dsh-speek.volume': '0.47',
  })
  const snap = exports.engine.snapshot()
  assert.equal(snap.selected, '扬声器C', 'dsh-speek sink is adopted and beats dsh-audio')
  assert.equal(snap.volume, 0.47, 'dsh-speek volume is adopted and beats dsh-audio')
}

// 2b. the oldest keys still work on their own.
{
  const { exports } = load({ 'dsh-audio.sink': '扬声器A', 'dsh-audio.volume': '0.42' })
  const snap = exports.engine.snapshot()
  assert.equal(snap.selected, '扬声器A', 'dsh-audio sink is adopted when nothing newer exists')
  assert.equal(snap.volume, 0.42, 'dsh-audio volume is adopted when nothing newer exists')
}

// 3. the new keys win when both exist.
{
  const { exports } = load({
    'dsh-audio.sink': '扬声器A', 'dsh-audio.volume': '0.42',
    'dsh-speak.sink': '扬声器B', 'dsh-speak.volume': '0.33',
  })
  const snap = exports.engine.snapshot()
  assert.equal(snap.selected, '扬声器B', 'new sink wins')
  assert.equal(snap.volume, 0.33, 'new volume wins')
}

// 4. nothing stored means the documented defaults.
{
  const { exports } = load({})
  const snap = exports.engine.snapshot()
  assert.equal(snap.selected, 'default', 'default sink')
  assert.equal(snap.volume, 0.8, 'default volume')
}

// 5. keys the rename did not touch are untouched.
{
  const { exports } = load({ 'unrelated.key': 'x' })
  assert.equal(exports.engine.snapshot().selected, 'default')
}

console.log('ok — dsh-speak client half verified (id + localStorage fallback)')
