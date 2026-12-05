// dsh-speak — client half: the audio engine and the settings section.
//
// Hand-written in the harness module-loader format: `require` answers the frozen
// platform table (react), everything else is inlined. Two loader rules:
//   1. `id` MUST equal the npm package name, or the host reports
//      `loaded without registering "<pkg>"`.
//   2. Only `exports.inject` / `exports.apply` matter to the harness.
//
// The browser is the only place a sound card can be chosen (`setSinkId`), so this
// half owns the whole audio graph: it polls the host's loopback API for commands,
// runs them, and reports state back. The settings section is one view onto the
// same engine the agent drives.

window.__ModuleLoader__.load({
  id: 'dsh-speak',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const API = '/dsh-speak-api'
    const CLIENT = `p${Math.random().toString(36).slice(2, 10)}`
    /** This module instance loaded at: the newest instance owns the command queue. */
    const BOOT = Date.now()
    const LS_SINK = 'dsh-speak.sink'
    const LS_VOLUME = 'dsh-speak.volume'
    /**
     * Keys this plugin wrote under earlier names: `dsh-audio`, then `dsh-speek`.
     * Read newest first as a fallback after the rename; the next write lands under
     * the current name.
     */
    const LEGACY_LS = new Map([
      [LS_SINK, ['dsh-speek.sink', 'dsh-audio.sink']],
      [LS_VOLUME, ['dsh-speek.volume', 'dsh-audio.volume']],
    ])
    const TONE_RATE = 24000

    // ------------------------------------------------------------ helpers

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function messageOf(error) {
      return String((error && error.message) || error || '未知错误')
    }

    function readLocal(key, fallback) {
      try {
        const value = window.localStorage.getItem(key)
        if (value !== null) return value
        // One-time fallback to the pre-rename keys, so the chosen card and the
        // volume survive; the next write lands under the new name.
        for (const previous of LEGACY_LS.get(key) ?? []) {
          const stored = window.localStorage.getItem(previous)
          if (stored !== null) return stored
        }
        return fallback
      } catch {
        return fallback
      }
    }

    function writeLocal(key, value) {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        // A blocked storage partition only costs the remembered choice.
      }
    }

    function clamp(value, low, high) {
      return Math.min(high, Math.max(low, value))
    }

    function ascii(view, offset, text) {
      for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
    }

    /** Wrap interleaved s16 samples in a 44-byte WAV header. */
    function wavBytes(samples, sampleRate, channels) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      ascii(view, 0, 'RIFF')
      view.setUint32(4, 36 + samples.length * 2, true)
      ascii(view, 8, 'WAVE')
      ascii(view, 12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, channels, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * channels * 2, true)
      view.setUint16(32, channels * 2, true)
      view.setUint16(34, 16, true)
      ascii(view, 36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i], true)
      return bytes
    }

    /** Short fades keep a synthesized tone from clicking on both ends. */
    function fadeAt(index, frames, sampleRate) {
      const edge = Math.max(1, Math.round(sampleRate * 0.012))
      const inGain = Math.min(1, index / edge)
      const outGain = Math.min(1, (frames - 1 - index) / edge)
      return Math.min(inGain, outGain)
    }

    /**
     * Synthesize a tone, optionally sweeping to `sweepTo` Hz.
     * @returns Uint8Array WAV bytes
     */
    function toneWav(options) {
      const sampleRate = TONE_RATE
      const seconds = clamp(Number(options.seconds) || 1, 0.02, 600)
      const frames = Math.max(1, Math.round(sampleRate * seconds))
      const from = clamp(Number(options.frequency) || 440, 20, 20000)
      const to = options.sweepTo ? clamp(Number(options.sweepTo), 20, 20000) : from
      const waveform = String(options.waveform || 'sine')
      const samples = new Int16Array(frames)
      let phase = 0
      for (let i = 0; i < frames; i += 1) {
        const progress = frames === 1 ? 0 : i / (frames - 1)
        const frequency = from + (to - from) * progress
        phase += frequency / sampleRate
        const cycle = phase % 1
        let value
        if (waveform === 'square') value = cycle < 0.5 ? 1 : -1
        else if (waveform === 'triangle') value = 4 * Math.abs(cycle - 0.5) - 1
        else if (waveform === 'sawtooth') value = 2 * cycle - 1
        else value = Math.sin(2 * Math.PI * cycle)
        samples[i] = Math.round(clamp(value * fadeAt(i, frames, sampleRate), -1, 1) * 32767)
      }
      return wavBytes(samples, sampleRate, 1)
    }

    // ------------------------------------------------------------ engine

    /** The one audio graph this page owns; the agent and the settings view share it. */
    function createEngine() {
      const listeners = new Set()
      const state = {
        devices: [],
        selected: readLocal(LS_SINK, 'default'),
        selectedLabel: '',
        volume: clamp(Number(readLocal(LS_VOLUME, '0.8')) || 0.8, 0, 1),
        sink: { mode: 'unknown', supported: false, note: '' },
        playing: { active: false, name: '', kind: '', startedAt: 0, error: '' },
        unlocked: false,
        stream: null,
        lastError: '',
      }

      let element = null
      let context = null
      let gain = null
      let streamDestination = null
      let nextStart = 0
      let objectUrl = null

      function snapshot() {
        return {
          devices: state.devices.map((device) => ({ ...device })),
          selected: state.selected,
          selectedLabel: state.selectedLabel,
          volume: state.volume,
          sink: { ...state.sink },
          playing: { ...state.playing },
          unlocked: state.unlocked,
          stream: state.stream ? { ...state.stream } : null,
          lastError: state.lastError,
        }
      }

      function emit() {
        const snap = snapshot()
        for (const listener of [...listeners]) {
          try {
            listener(snap)
          } catch {
            // One broken subscriber must not stop the others.
          }
        }
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function releaseObjectUrl() {
        if (objectUrl === null) return
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {
          // A revoked URL needs no second release.
        }
        objectUrl = null
      }

      function labelFor(device, index) {
        if (device.deviceId === 'default') return '系统默认输出'
        if (device.label) return device.label
        return `输出设备 ${index + 1}`
      }

      function ensureElement() {
        if (element) return element
        element = new Audio()
        element.preload = 'auto'
        element.volume = state.volume
        element.addEventListener('playing', () => {
          if (!state.playing.name) return
          state.playing = { ...state.playing, active: true }
          emit()
        })
        element.addEventListener('ended', () => {
          const name = state.playing.name
          state.playing = { active: false, name: '', kind: '', startedAt: 0, error: '', ended: true }
          releaseObjectUrl()
          emit()
          void report({ kind: 'event', event: 'ended', detail: name })
        })
        element.addEventListener('error', () => {
          const code = element.error ? element.error.code : 0
          const text = code === 4 ? '这个格式浏览器放不了' : `解码失败（code ${code}）`
          state.playing = { ...state.playing, active: false, error: text }
          state.lastError = text
          emit()
          void report({ kind: 'event', event: 'error', detail: text })
        })
        return element
      }

      function playHint(error) {
        const name = error && error.name ? error.name : ''
        if (name === 'NotAllowedError') {
          return '浏览器拦截了自动播放：请先在这个页面点一下（或点一次「测试声卡」），再让我播放。'
        }
        if (name === 'NotSupportedError') return '浏览器不支持这个音频源。'
        return `播放失败：${messageOf(error)}`
      }

      async function refreshDevices(options = {}) {
        const media = window.navigator && window.navigator.mediaDevices
        if (!media || typeof media.enumerateDevices !== 'function') {
          throw new Error('这个页面不提供媒体设备接口，无法列出声卡')
        }
        const all = await media.enumerateDevices()
        const outputs = all.filter((device) => device.kind === 'audiooutput' && device.deviceId !== 'communications')
        const extra = options.keep || []
        state.devices = outputs.map((device) => ({ deviceId: device.deviceId, label: device.label || '' }))
        for (const device of extra) {
          if (!state.devices.some((entry) => entry.deviceId === device.deviceId)) {
            state.devices.push({ deviceId: device.deviceId, label: device.label || '' })
          }
        }
        let selected = state.devices.find((device) => device.deviceId === state.selected)
        if (!selected && state.selected !== 'default' && state.devices.length > 0) {
          // The remembered device is gone (card unplugged, or the browser rotated
          // its device ids): fall back to the system default instead of holding a
          // sink that cannot be set, and say so on the page.
          const previous = state.selectedLabel || state.selected
          state.selected = state.devices.some((device) => device.deviceId === 'default')
            ? 'default'
            : (state.devices[0].deviceId || 'default')
          selected = state.devices.find((device) => device.deviceId === state.selected)
          state.lastError = `之前选择的声卡（${previous}）已经不在了，已回到${labelFor(selected || { deviceId: state.selected }, 0)}。`
        }
        state.selectedLabel = selected ? labelFor(selected, state.devices.indexOf(selected)) : ''
        emit()
        return state.devices
      }

      async function ensureDevices() {
        if (state.devices.length === 0) await refreshDevices()
        return state.devices
      }

      async function applySink() {
        const sinkId = state.selected === 'default' ? '' : state.selected
        const media = ensureElement()
        if (typeof media.setSinkId !== 'function') {
          state.sink = {
            mode: 'none',
            supported: false,
            note: '这个页面不支持选择输出声卡（setSinkId 不可用），声音只能走系统默认设备。',
          }
          emit()
          return state.sink
        }
        try {
          await media.setSinkId(sinkId)
          state.sink = { mode: 'element', supported: true, note: '' }
        } catch (error) {
          state.sink = { mode: 'element', supported: false, note: `切换输出声卡失败：${messageOf(error)}` }
        }
        if (context && typeof context.setSinkId === 'function') {
          try {
            await context.setSinkId(sinkId)
          } catch (error) {
            state.sink = { ...state.sink, note: `${state.sink.note ? `${state.sink.note} · ` : ''}实时音频切声卡失败：${messageOf(error)}` }
          }
        }
        emit()
        return state.sink
      }

      async function selectDevice(query) {
        const text = String(query === undefined || query === null ? '' : query).trim()
        await ensureDevices()
        let device
        if (!text || text === 'default' || text === '系统默认') {
          device = state.devices.find((entry) => entry.deviceId === 'default') || { deviceId: 'default', label: '系统默认输出' }
        } else {
          device = state.devices.find((entry) => entry.deviceId === text)
            || state.devices.find((entry) => entry.deviceId !== 'default' && (entry.label || '').toLowerCase().includes(text.toLowerCase()))
        }
        if (!device) {
          throw new Error(`没有匹配的声卡：「${text}」。可先用 audio_devices 看列表，或点一次「刷新设备」。`)
        }
        state.selected = device.deviceId || 'default'
        state.selectedLabel = labelFor(device, state.devices.indexOf(device))
        writeLocal(LS_SINK, state.selected)
        const sink = await applySink()
        emit()
        return { selected: state.selected, selectedLabel: state.selectedLabel, sink }
      }

      function setVolume(value) {
        const volume = clamp(Number(value), 0, 1)
        state.volume = volume
        if (element) element.volume = volume
        if (gain) gain.gain.value = volume
        writeLocal(LS_VOLUME, String(volume))
        emit()
        return { volume }
      }

      async function ensureContext() {
        if (context) {
          if (context.state === 'suspended') await context.resume().catch(() => undefined)
          return context
        }
        const Ctor = window.AudioContext || window.webkitAudioContext
        if (!Ctor) throw new Error('这个页面不支持 Web Audio，实时音频不可用')
        context = new Ctor({ latencyHint: 'interactive' })
        gain = context.createGain()
        gain.gain.value = state.volume
        const canSinkContext = typeof context.setSinkId === 'function'
        if (canSinkContext) {
          const sinkId = state.selected === 'default' ? '' : state.selected
          if (sinkId) {
            try {
              await context.setSinkId(sinkId)
            } catch (error) {
              state.sink = { ...state.sink, note: `实时音频切声卡失败：${messageOf(error)}` }
            }
          }
          gain.connect(context.destination)
        } else if (typeof context.createMediaStreamDestination === 'function'
          && typeof ensureElement().setSinkId === 'function') {
          // Older engines: carry the graph through the media element, whose
          // setSinkId is the only sink control available.
          streamDestination = context.createMediaStreamDestination()
          gain.connect(streamDestination)
          state.sink = { ...state.sink, mode: 'element-stream' }
        } else {
          gain.connect(context.destination)
        }
        if (context.state === 'suspended') await context.resume().catch(() => undefined)
        emit()
        return context
      }

      /** Play one source through the media element, which carries the sink choice. */
      async function playSource(payload) {
        if (payload.device !== undefined && payload.device !== null && payload.device !== '') {
          await selectDevice(payload.device)
        }
        if (payload.volume !== undefined && payload.volume !== null) setVolume(payload.volume)
        const media = ensureElement()
        await stop({ quiet: true, keepUrl: true })
        media.loop = payload.loop === true
        media.volume = state.volume
        media.srcObject = null
        media.src = payload.url
        state.playing = {
          active: false,
          name: payload.name || '音频',
          kind: payload.kind || '',
          startedAt: Date.now(),
          error: '',
        }
        state.stream = null
        emit()
        try {
          await media.play()
        } catch (error) {
          const hint = playHint(error)
          state.playing = { ...state.playing, active: false, error: hint }
          state.lastError = hint
          emit()
          throw new Error(hint)
        }
        return {
          started: true,
          name: state.playing.name,
          kind: state.playing.kind,
          duration: Number.isFinite(media.duration) ? media.duration : null,
          device: state.selectedLabel,
        }
      }

      async function playTone(options = {}) {
        const bytes = toneWav(options)
        // Stop first, then mint the URL: an earlier stop() revokes the previous one.
        await stop({ quiet: true })
        releaseObjectUrl()
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
        const seconds = clamp(Number(options.seconds) || 1, 0.02, 600)
        return playSource({
          url: objectUrl,
          name: options.name || `${Math.round(Number(options.frequency) || 440)} Hz`,
          kind: 'tone',
          volume: options.volume,
          device: options.device,
          loop: false,
          seconds,
        })
      }

      /** A sweep is audibly "a test", not "some UI blip", and it exercises both ends. */
      async function testTone(options = {}) {
        const seconds = clamp(Number(options.seconds) || 1.2, 0.1, 10)
        const started = Date.now()
        await playTone({
          frequency: 440,
          sweepTo: 880,
          seconds,
          waveform: 'sine',
          volume: options.volume,
          device: options.device,
          name: '测试音 · 440→880 Hz',
        })
        await delay(Math.round(seconds * 1000))
        return { played: true, durationMs: Date.now() - started, device: state.selectedLabel }
      }

      async function stop(options = {}) {
        if (element) {
          try {
            element.pause()
          } catch {
            // Pausing a source-less element is a no-op.
          }
          try {
            element.srcObject = null
          } catch {
            // Some engines refuse srcObject on a detached element.
          }
          element.removeAttribute('src')
          try {
            element.load()
          } catch {
            // Loading an empty source throws on older engines only.
          }
        }
        if (state.playing.active || state.playing.name) {
          state.playing = { active: false, name: '', kind: '', startedAt: 0, error: '', ended: true }
        }
        await closeStream({ quiet: true })
        if (options.keepUrl !== true) releaseObjectUrl()
        if (!options.quiet) emit()
        return { stopped: true }
      }

      async function openStream(payload) {
        await ensureContext()
        const sampleRate = clamp(Math.round(Number(payload.sampleRate) || 24000), 8000, 192000)
        const channels = Number(payload.channels) === 2 ? 2 : 1
        if (payload.device !== undefined && payload.device !== null && payload.device !== '') {
          await selectDevice(payload.device)
        }
        if (streamDestination && typeof ensureElement().setSinkId === 'function') {
          const media = ensureElement()
          if (!media.srcObject) {
            media.srcObject = streamDestination.stream
            media.volume = state.volume
            try {
              await media.play()
            } catch (error) {
              state.lastError = `实时音频被拦截：${messageOf(error)}`
            }
          }
        }
        nextStart = context.currentTime + 0.08
        state.stream = { sampleRate, channels, active: true, queuedMs: 80, chunks: 0 }
        emit()
        return { streamId: 'wire-1', sampleRate, channels }
      }

      async function writePcm(base64) {
        if (!context || !gain) throw new Error('音频流还没打开')
        if (!state.stream) throw new Error('音频流还没打开')
        const binary = window.atob(String(base64 || ''))
        const frameBytes = 2 * state.stream.channels
        const frames = Math.floor(binary.length / frameBytes)
        if (frames === 0) return { chunks: state.stream.chunks, queuedMs: state.stream.queuedMs }
        const buffer = context.createBuffer(state.stream.channels, frames, state.stream.sampleRate)
        for (let channel = 0; channel < state.stream.channels; channel += 1) {
          const data = buffer.getChannelData(channel)
          for (let frame = 0; frame < frames; frame += 1) {
            const offset = frame * frameBytes + channel * 2
            const low = binary.charCodeAt(offset)
            const high = binary.charCodeAt(offset + 1)
            let value = (high << 8) | low
            if (value >= 0x8000) value -= 0x10000
            data[frame] = value / 32768
          }
        }
        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(gain)
        const startAt = Math.max(context.currentTime + 0.02, nextStart)
        source.start(startAt)
        nextStart = startAt + buffer.duration
        state.stream = {
          ...state.stream,
          chunks: state.stream.chunks + 1,
          queuedMs: Math.round((nextStart - context.currentTime) * 1000),
        }
        state.playing = { active: true, name: '实时音频流', kind: 'stream', startedAt: state.playing.startedAt || Date.now(), error: '' }
        emit()
        return { chunks: state.stream.chunks, queuedMs: state.stream.queuedMs }
      }

      async function closeStream(options = {}) {
        if (!context || !state.stream) {
          state.stream = null
          if (!options.quiet) emit()
          return { drainedMs: 0 }
        }
        const waitStarted = Date.now()
        while (context.currentTime < nextStart - 0.03 && Date.now() - waitStarted < 30000) {
          await delay(50)
        }
        const drainedMs = Date.now() - waitStarted
        state.stream = null
        nextStart = context.currentTime
        if (streamDestination && element && element.srcObject) {
          try {
            element.pause()
            element.srcObject = null
          } catch {
            // Leaving a paused stream attached is harmless.
          }
        }
        state.playing = { active: false, name: '', kind: '', startedAt: 0, error: '', ended: true }
        if (!options.quiet) emit()
        return { drainedMs }
      }

      async function unlock() {
        if (state.unlocked) return { unlocked: true }
        state.unlocked = true
        if (context && context.state === 'suspended') await context.resume().catch(() => undefined)
        if (element && !element.paused) await element.play().catch(() => undefined)
        emit()
        return { unlocked: true }
      }

      return {
        state, snapshot, subscribe, emit,
        refreshDevices, ensureDevices, selectDevice, applySink,
        setVolume, playSource, playTone, testTone, stop, ensureContext,
        openStream, writePcm, closeStream, unlock, labelFor,
      }
    }

    // One engine and one poll loop per page, shared by every instance of this
    // module: a live plugin toggle can evaluate the module twice, and two engines
    // would fight over the same sound card (and two pumps would split the queue).
    const SHARED_KEY = '__dshSpeakShared__'
    /** A page that loaded the module under an earlier name already built an engine. */
    const LEGACY_SHARED_KEYS = ['__dshSpeekShared__']
    const shared = (() => {
      const existing = [SHARED_KEY, ...LEGACY_SHARED_KEYS]
        .map((key) => window[key])
        .find((entry) => entry && entry.engine)
      if (existing) return existing
      const created = {
        engine: createEngine(),
        started: false,
        pumping: false,
        lastTick: 0,
        heartbeat: null,
        pollFailures: 0,
        current: null,
        lastOp: null,
      }
      window[SHARED_KEY] = created
      return created
    })()

    const engine = shared.engine

    // ------------------------------------------------------------ bridge

    function statePayload() {
      const snap = engine.snapshot()
      snap.client = CLIENT
      snap.boot = BOOT
      const current = shared.current
      if (current) snap.busy = { op: current.op, since: current.since, ms: Date.now() - current.since }
      if (shared.lastOp) snap.lastOp = { ...shared.lastOp }
      return snap
    }

    async function postReport(body) {
      try {
        await fetch(`${API}/report`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client: CLIENT, state: statePayload(), ...body }),
          cache: 'no-store',
          credentials: 'same-origin',
        })
      } catch {
        // The pump notices the broken bridge on its next poll.
      }
    }

    async function report(body) {
      await postReport(body)
    }

    /** Per-operation budget: a media engine that never settles must not eat the queue. */
    function budgetFor(op, payload) {
      if (op === 'test') return Math.round((Number(payload.seconds) || 1.2) * 1000) + 6000
      if (op === 'stream-close') return 40_000
      return 12_000
    }

    function withBudget(work, ms, op) {
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          reject(new Error(`页面执行 ${op} 超时（${Math.round(ms / 1000)} 秒）：播放引擎没有返回`))
        }, ms)
        Promise.resolve(work).then(
          (value) => {
            window.clearTimeout(timer)
            resolve(value)
          },
          (error) => {
            window.clearTimeout(timer)
            reject(error)
          },
        )
      })
    }

    /** Run one host command and answer it. */
    async function runCommand(command) {
      const op = String(command.op || '')
      const payload = command.payload && typeof command.payload === 'object' ? command.payload : {}
      const startedAt = Date.now()
      shared.current = { op, since: startedAt }
      try {
        const work = (async () => {
          if (op === 'refresh') {
            await engine.refreshDevices()
            return { devices: engine.state.devices.length, selected: engine.state.selected }
          }
          if (op === 'select') return engine.selectDevice(payload.device)
          if (op === 'test') return engine.testTone(payload)
          if (op === 'play') {
            return payload.kind === 'tone'
              ? engine.playTone({
                frequency: payload.frequency,
                seconds: payload.seconds,
                waveform: payload.waveform,
                name: payload.name,
                volume: payload.volume,
                device: payload.device,
              })
              : engine.playSource(payload)
          }
          if (op === 'stop') return engine.stop()
          if (op === 'volume') return engine.setVolume(payload.value)
          if (op === 'stream-open') return engine.openStream(payload)
          if (op === 'stream-pcm') return engine.writePcm(payload.data)
          if (op === 'stream-close') return engine.closeStream()
          throw new Error(`unknown op "${op}"`)
        })()
        const data = await withBudget(work, budgetFor(op, payload), op)
        await postReport({ kind: 'result', cmdId: command.id, ok: true, data })
        shared.lastOp = { op, ms: Date.now() - startedAt, ok: true }
      } catch (error) {
        shared.lastOp = { op, ms: Date.now() - startedAt, ok: false, error: messageOf(error) }
        await postReport({ kind: 'result', cmdId: command.id, ok: false, error: messageOf(error) })
      } finally {
        shared.current = null
      }
    }

    async function pump() {
      for (;;) {
        shared.lastTick = Date.now()
        let answer
        try {
          const response = await fetch(`${API}/next?wait=20000&client=${CLIENT}&boot=${BOOT}`, {
            cache: 'no-store',
            credentials: 'same-origin',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          answer = await response.json()
          shared.pollFailures = 0
        } catch {
          shared.pollFailures += 1
          await delay(Math.min(10000, 500 * 2 ** Math.min(shared.pollFailures, 4)))
          continue
        }
        if (answer && answer.inactive === true) {
          // Another (newer) page instance owns the queue: stay quiet and cheap.
          await delay(3000)
          continue
        }
        const commands = Array.isArray(answer && answer.cmds) ? answer.cmds : []
        if (commands.length === 0) continue
        for (const command of commands) await runCommand(command)
      }
    }

    /** Run one pump per page; a second module instance reuses the running one. */
    function startPump() {
      if (shared.pumping && Date.now() - shared.lastTick < 45000) return
      shared.pumping = true
      shared.lastTick = Date.now()
      void pump().catch(() => {
        shared.pumping = false
      })
    }

    /** Watchdog: a pump that stalled (route gone during a live toggle) is replaced. */
    function ensureHeartbeat() {
      if (shared.heartbeat !== null) return
      shared.heartbeat = window.setInterval(() => {
        if (!shared.pumping || Date.now() - shared.lastTick > 45000) startPump()
      }, 15000)
    }

    /** Make sure the page is reachable, whatever mount point woke this module. */
    function ensureBridge() {
      ensureHeartbeat()
      if (!shared.started) {
        shared.started = true
        void (async () => {
          try {
            await engine.refreshDevices()
            await engine.applySink()
          } catch {
            // A page without media devices still answers commands and says so.
          }
          await report({ kind: 'state' })
        })()
      }
      startPump()
    }

    /** Bind the one user gesture that lifts Chromium's autoplay gate. */
    function installUnlock(disposers) {
      const unlock = () => {
        engine.unlock().catch(() => undefined)
      }
      for (const type of ['pointerdown', 'keydown', 'touchstart']) {
        document.addEventListener(type, unlock, { capture: true, passive: true })
        disposers.push(() => document.removeEventListener(type, unlock, { capture: true }))
      }
      const unlockState = () => {
        if (document.visibilityState === 'visible') engine.unlock().catch(() => undefined)
      }
      document.addEventListener('visibilitychange', unlockState)
      disposers.push(() => document.removeEventListener('visibilitychange', unlockState))
    }

    // ------------------------------------------------------------ styling

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 2px 24px', fontSize: 13, lineHeight: 1.55 },
      card: { border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))', borderRadius: 10, padding: '12px 14px' },
      head: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 },
      title: { fontWeight: 600, fontSize: 13 },
      sub: { opacity: 0.65, fontSize: 12 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, wordBreak: 'break-all', opacity: 0.75 },
      dot: (tone) => ({
        width: 8,
        height: 8,
        borderRadius: 8,
        flex: '0 0 auto',
        background: tone === 'ok' ? '#22b573' : tone === 'bad' ? '#b9382f' : '#9aa0a6',
      }),
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 },
      label: { fontSize: 12, opacity: 0.7 },
      select: {
        flex: '1 1 220px',
        minWidth: 0,
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      btn: { padding: '5px 11px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      btnPrimary: { padding: '5px 11px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-accent, #4c6ef5)', color: '#fff', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      btnDisabled: { opacity: 0.5, cursor: 'default' },
      msg: (kind) => ({
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 12,
        marginTop: 4,
        background: kind === 'error' ? 'rgba(185,56,47,.12)' : kind === 'ok' ? 'rgba(34,181,115,.12)' : 'rgba(128,128,128,.12)',
      }),
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px 16px' },
      field: { display: 'flex', flexDirection: 'column', gap: 2 },
      value: { fontSize: 13, wordBreak: 'break-all' },
      note: { fontSize: 12, opacity: 0.7, marginTop: 6 },
      range: { flex: '1 1 160px', accentColor: 'var(--dsw-alias-accent, #4c6ef5)' },
    }

    function field(label, value) {
      return h('div', { style: S.field },
        h('span', { style: S.label }, label),
        h('span', { style: S.value }, value === undefined || value === null || value === '' ? '—' : String(value)))
    }

    // ------------------------------------------------------------ view

    function useEngineState() {
      const [snap, setSnap] = React.useState(() => engine.snapshot())
      React.useEffect(() => engine.subscribe(setSnap), [])
      return snap
    }

    function useBridgeState() {
      const [bridge, setBridge] = React.useState({ connected: false, pageSeenMsAgo: null, checked: false })
      React.useEffect(() => {
        let alive = true
        async function read() {
          try {
            const response = await fetch(`${API}/state`, { cache: 'no-store', credentials: 'same-origin' })
            const body = await response.json()
            if (!alive) return
            setBridge({ connected: body.connected === true, pageSeenMsAgo: body.pageSeenMsAgo ?? null, checked: true })
          } catch {
            if (alive) setBridge({ connected: false, pageSeenMsAgo: null, checked: true })
          }
        }
        read()
        const timer = window.setInterval(read, 4000)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [])
      return bridge
    }

    function AudioPanel() {
      const snap = useEngineState()
      const bridge = useBridgeState()
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState(null)
      const [ws, setWs] = React.useState(null)
      const [wsPort, setWsPort] = React.useState('8765')
      const [wsBusy, setWsBusy] = React.useState('')
      const wsPortTouched = React.useRef(false)

      const selectedLabel = (() => {
        if (snap.selected === 'default') return '系统默认输出'
        const index = snap.devices.findIndex((device) => device.deviceId === snap.selected)
        if (index === -1) return snap.selectedLabel || snap.selected || '系统默认输出'
        return engine.labelFor(snap.devices[index], index)
      })()

      async function readWs(adoptPort) {
        try {
          const response = await fetch(`${API}/ws`, { cache: 'no-store', credentials: 'same-origin' })
          const body = await response.json()
          setWs(body)
          if (adoptPort && !wsPortTouched.current) {
            const port = body.requestedPort ?? body.port
            if (port !== undefined && port !== null) setWsPort(String(port))
          }
        } catch {
          setWs({ running: false, error: '读取 WebSocket 状态失败' })
        }
      }

      async function wsAction(kind) {
        setWsBusy(kind)
        setMessage(null)
        try {
          const port = Number(wsPort)
          if (kind === 'start' && (!Number.isInteger(port) || port < 0 || port > 65535)) {
            throw new Error('端口必须是 0..65535 的整数（0 = 让系统分配）')
          }
          const path = kind === 'start' ? '/ws/start' : kind === 'stop' ? '/ws/stop' : '/ws/kick'
          const init = kind === 'start'
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port }) }
            : { method: 'POST' }
          const response = await fetch(`${API}${path}`, { ...init, cache: 'no-store', credentials: 'same-origin' })
          const body = await response.json()
          if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
          setWs(body)
          if (body.running === false && kind !== 'kick') {
            setMessage({ kind: 'ok', text: 'WebSocket 服务已停止' })
          } else if (kind === 'start') {
            setMessage({ kind: 'ok', text: `WebSocket 服务已启动：${body.url ?? `端口 ${body.port}`}` })
          } else if (kind === 'kick') {
            setMessage({ kind: 'ok', text: `已断开 ${body.kicked ?? 0} 个生产者` })
          }
        } catch (error) {
          setMessage({ kind: 'error', text: messageOf(error) })
          void readWs(false)
        } finally {
          setWsBusy('')
        }
      }

      async function guard(name, work) {
        setBusy(name)
        setMessage(null)
        try {
          await work()
        } catch (error) {
          setMessage({ kind: 'error', text: messageOf(error) })
        } finally {
          setBusy('')
        }
      }

      React.useEffect(() => {
        ensureBridge()
        void readWs(true)
        const timer = window.setInterval(() => {
          void readWs(false)
        }, 5000)
        guard('refresh', async () => {
          await engine.refreshDevices()
          await engine.applySink()
        })
        // The first read only: later refreshes are explicit.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        return () => window.clearInterval(timer)
      }, [])

      const playing = snap.playing && snap.playing.active
      const playingText = playing
        ? `${snap.playing.kind === 'stream' ? '实时音频流' : snap.playing.name || '音频'} · ${selectedLabel}`
        : '空闲'

      return h('div', { style: S.root, 'data-dsh-speak': 'section' },

        // ---- status
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.dot(bridge.connected ? 'ok' : bridge.checked ? 'bad' : null) }),
            h('span', { style: S.title }, '音频输出'),
            h('span', { style: S.sub }, bridge.connected ? '网页端已连接' : bridge.checked ? '网页端未连接' : '正在连接…'),
            h('span', { style: S.sub }, snap.sink.mode === 'unknown' ? '检测声卡…' : snap.sink.supported ? '可切换声卡' : '声卡切换不可用')),
          h('div', { style: S.grid },
            field('当前声卡', selectedLabel),
            field('正在播放', playingText),
            field('音量', `${Math.round(snap.volume * 100)}%`),
            field('自动播放', snap.unlocked ? '已解锁' : '等一次点击')),
          snap.sink.note ? h('div', { style: S.note }, snap.sink.note) : null),

        // ---- device
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '选择输出声卡')),
          h('div', { style: S.row },
            h('select', {
              style: S.select,
              value: snap.selected || 'default',
              'aria-label': '输出声卡',
              onChange: (event) => {
                const value = event.target.value
                guard('select', async () => {
                  const result = await engine.selectDevice(value)
                  setMessage({ kind: 'ok', text: `已切换到 ${result.selectedLabel}` })
                })
              },
            },
            snap.devices.length === 0
              ? h('option', { value: snap.selected || 'default' }, selectedLabel)
              : snap.devices.map((device, index) => h('option', { key: `${device.deviceId}-${index}`, value: device.deviceId || 'default' }, engine.labelFor(device, index)))),
            h('button', {
              type: 'button',
              style: { ...S.btn, ...(busy === 'refresh' ? S.btnDisabled : {}) },
              disabled: busy === 'refresh',
              onClick: () => guard('refresh', async () => {
                await engine.refreshDevices()
                await engine.applySink()
                setMessage({ kind: 'ok', text: `已刷新，${engine.state.devices.length} 个输出设备` })
              }),
            }, busy === 'refresh' ? '刷新中…' : '刷新设备')),
          h('div', { style: S.note },
            '列表由浏览器提供；若只看到「输出设备 N」，说明浏览器还没给出设备名称，刷新设备通常就能拿到。')),

        // ---- test + volume
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '测试与音量')),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              style: { ...S.btnPrimary, ...(busy === 'test' ? S.btnDisabled : {}) },
              disabled: busy === 'test',
              onClick: () => guard('test', async () => {
                await engine.testTone({ seconds: 1.2 })
                setMessage({ kind: 'ok', text: `测试音已在「${selectedLabel}」播放` })
              }),
            }, busy === 'test' ? '播放中…' : '测试声卡'),
            h('button', {
              type: 'button',
              style: { ...S.btn, ...(busy === 'stop' ? S.btnDisabled : {}) },
              disabled: busy === 'stop' || !playing,
              onClick: () => guard('stop', async () => {
                await engine.stop()
                setMessage({ kind: 'ok', text: '已停止' })
              }),
            }, '停止'),
            h('span', { style: S.label }, '音量'),
            h('input', {
              type: 'range',
              min: 0,
              max: 100,
              step: 1,
              value: Math.round(snap.volume * 100),
              style: S.range,
              'aria-label': '音量',
              onChange: (event) => engine.setVolume(Number(event.target.value) / 100),
            }),
            h('span', { style: S.sub }, `${Math.round(snap.volume * 100)}%`)),
          message ? h('div', { style: S.msg(message.kind) }, message.text) : null,
          snap.lastError && (!message || message.kind !== 'error')
            ? h('div', { style: S.msg('error') }, snap.lastError)
            : null),

        // ---- WebSocket service
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.dot(ws && ws.running ? 'ok' : ws && ws.error ? 'bad' : null) }),
            h('span', { style: S.title }, 'WebSocket 服务'),
            h('span', { style: S.sub }, ws === null
              ? '读取中…'
              : ws.running
                ? `运行中 · ${ws.clients ?? 0} 个生产者`
                : ws.error || '已停止')),
          h('div', { style: S.row },
            h('span', { style: S.label }, '端口'),
            h('input', {
              type: 'number',
              min: 0,
              max: 65535,
              step: 1,
              value: wsPort,
              style: { ...S.select, flex: '0 0 110px' },
              'aria-label': 'WebSocket 端口',
              onChange: (event) => {
                wsPortTouched.current = true
                setWsPort(event.target.value)
              },
            }),
            h('button', {
              type: 'button',
              style: { ...S.btnPrimary, ...(wsBusy === 'start' ? S.btnDisabled : {}) },
              disabled: wsBusy === 'start',
              onClick: () => wsAction('start'),
            }, wsBusy === 'start' ? '启动中…' : ws && ws.running ? '按此端口重启' : '启动'),
            h('button', {
              type: 'button',
              style: { ...S.btn, ...(wsBusy === 'stop' ? S.btnDisabled : {}) },
              disabled: wsBusy === 'stop' || !(ws && ws.running),
              onClick: () => wsAction('stop'),
            }, wsBusy === 'stop' ? '停止中…' : '停止'),
            h('button', {
              type: 'button',
              style: { ...S.btn, ...(wsBusy === 'kick' ? S.btnDisabled : {}) },
              disabled: wsBusy === 'kick' || !(ws && ws.running && ws.clients > 0),
              onClick: () => wsAction('kick'),
            }, '断开生产者')),
          ws && ws.running && ws.url
            ? h('div', { style: S.row }, h('span', { style: S.mono }, ws.url))
            : h('div', { style: S.row }, h('span', { style: S.mono }, `同端口入口 ws://127.0.0.1:<DSH 端口>${ws?.sameportPath ?? '/dsh-speak-api/ws'}`)),
          h('div', { style: S.note },
            '生产者连上后把 s16le PCM 用二进制帧推过来即播；另有一个跟随 DSH 端口的固定入口，不受这里的启停影响。')),

        // ---- how the agent uses it
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '给 agent 用')),
          h('div', { style: S.note },
            'agent 通过 audio_devices / audio_select_device / audio_test / audio_play / audio_stream / audio_stop / '
            + 'audio_status / audio_ws 八个工具驱动这一页发声：文件、在线流、合成音都走当前声卡，',
            '实时 PCM 走 Web Audio。播放需要这个页面一直开着；页面从未被点过时，浏览器可能拒绝出声，点一下页面即可。'),
          h('div', { style: S.row }, h('span', { style: S.mono }, `bridge ${API} · client ${CLIENT}`))),
      )
    }

    // ------------------------------------------------------------ wiring

    function apply(ctx) {
      const disposers = []
      installUnlock(disposers)

      // The agent may call a tool before Settings is ever opened, and a live
      // plugin toggle re-evaluates this module: both paths converge here.
      ensureBridge()

      const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
      if (slots && typeof slots.inject === 'function') {
        slots.inject('settings.section', () => slots.register({
          name: 'settings.section',
          id: 'speak',
          order: 28,
          label: () => '音频输出',
        }, AudioPanel))
      }

      const cleanup = () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // A listener the page already dropped needs no cleanup.
          }
        }
      }
      if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
    }

    exports.inject = ['slots']
    exports.apply = apply
    exports.AudioPanel = AudioPanel
    exports.engine = engine
    return module.exports
  },
})
