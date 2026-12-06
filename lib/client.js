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
      /** A column of cards, without the section padding: used inside a tab. */
      stack: { display: 'flex', flexDirection: 'column', gap: 14 },
      tabs: {
        display: 'flex',
        gap: 4,
        padding: 3,
        marginBottom: 4,
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
        background: 'rgba(128,128,128,.06)',
      },
      tab: {
        flex: '1 1 0',
        padding: '6px 12px',
        borderRadius: 7,
        border: '1px solid transparent',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        opacity: 0.72,
      },
      tabActive: {
        opacity: 1,
        fontWeight: 600,
        background: 'var(--dsw-alias-bg-elevated, rgba(128,128,128,.16))',
        borderColor: 'var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
      },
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

    function DevicePanel() {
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

      return h('div', { style: S.stack, 'data-dsh-speak': 'device' },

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

    // ============================================================ TTS half
    // Migrated from `dsh-breeze`: the「服务」tab owns the provider picker and,
    // under it, the Breeze TTS 2 panel (status, connection, playback relay, voice
    // workshop, voice library, preview). The styles are kept separate from the
    // audio half's so a change here cannot shift the sound-card cards.

    const TTS_API = `${API}/tts`

    const BS = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: '0 0 8px', fontSize: 13, lineHeight: 1.55 },
      card: { border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))', borderRadius: 10, padding: '12px 14px' },
      head: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 },
      title: { fontWeight: 600, fontSize: 13 },
      sub: { opacity: 0.65, fontSize: 12 },
      dot: (tone) => ({
        width: 8,
        height: 8,
        borderRadius: 8,
        flex: '0 0 auto',
        background: tone === 'ok' ? '#22b573' : tone === 'bad' ? '#b9382f' : '#9aa0a6',
      }),
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '10px 16px' },
      field: { display: 'flex', flexDirection: 'column', gap: 4 },
      fieldSpaced: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 10 },
      label: { fontSize: 12, opacity: 0.75 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 },
      btn: { padding: '6px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      btnPrimary: { padding: '6px 12px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-accent, #4c6ef5)', color: '#fff', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      ghost: { padding: '4px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, wordBreak: 'break-all', opacity: 0.7 },
      audioWrap: { marginTop: 10 },
      msg: (kind) => ({
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 12,
        marginTop: 6,
        background: kind === 'error' ? 'rgba(185,56,47,.12)' : kind === 'ok' ? 'rgba(34,181,115,.12)' : 'rgba(128,128,128,.12)',
      }),
    }

    async function ttsCall(path, init) {
      const response = await fetch(TTS_API + path, { cache: 'no-store', credentials: 'same-origin', ...init })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) throw new Error(payload && payload.error ? payload.error : `HTTP ${response.status}`)
      return payload || {}
    }

    function bField(label, control) {
      return h('label', { style: BS.field }, h('span', { style: BS.label }, label), control)
    }

    function bInput(props) {
      return h('input', { style: BS.input, spellCheck: false, ...props })
    }

    function bSelect(props, options) {
      return h('select', { style: BS.input, ...props },
        options.map((option) => h('option', {
          key: option.value,
          value: option.value,
          disabled: option.disabled === true,
        }, option.label)))
    }

    function bTextarea(props) {
      return h('textarea', {
        style: { ...BS.input, minHeight: 56, resize: 'vertical', fontFamily: 'inherit' },
        ...props,
      })
    }

    function bCheckbox(props, label) {
      return h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, cursor: 'pointer' } },
        h('input', { type: 'checkbox', style: { margin: 0 }, ...props }),
        h('span', null, label))
    }

    const FORMAT_OPTIONS = [
      { value: 'wav', label: 'wav（24 kHz 单声道，推荐）' },
      { value: 'mp3', label: 'mp3（80 kbps）' },
      { value: 'pcm', label: 'pcm（无头 s16le）' },
    ]

    const WORKSHOP_INSTRUCTION = "A soft, bright young girl's voice, high and slightly nasal with a childish lilt, unhurried short sentences with small pauses, intimate and close-mic, with a light playful sweetness."
    const WORKSHOP_TEXT = '爸爸，你回来啦。拖鞋我摆好了，桌上有一杯温水。你坐下歇一会儿，我给你捶捶背。今天累不累呀？'

    /** Pure view for the Breeze provider; the smoke test renders it without a browser. */
    function BreezePanelView(props) {
      const status = props.status
      const config = props.config
      const voices = props.voices || []
      const busy = props.busy || ''
      const message = props.message || null
      const draft = props.draft || {}
      const probe = props.probe || ''
      const probeInstruction = props.probeInstruction || ''
      const probeAudio = props.probeAudio || ''
      const workshop = props.workshop || {
        mode: 'design',
        name: '',
        instruction: WORKSHOP_INSTRUCTION,
        text: WORKSHOP_TEXT,
        refText: '', audioPath: '', audioUrl: '', fileName: '', fileBytes: 0, fileReady: false, busy: '', message: null,
      }

      if (!config) {
        return h('div', { style: BS.root }, h('div', { style: BS.sub }, '正在读取 Breeze 设置…'))
      }

      const reachable = status && status.reachable === true
      const endpointNote = status && (status.error || status.note) ? (status.error || status.note) : ''
      const currentVoice = String(props.value('voice', '') || '')
      const voiceOptions = voices.map((row) => ({
        value: row.id,
        label: `${row.id}${row.saved ? '' : '（缓存）'}${row.seconds ? ` · ${row.seconds}s` : ''}`,
      }))
      if (!currentVoice) {
        voiceOptions.unshift({ value: '', label: '（未选择音色）', disabled: true })
      } else if (!voices.some((row) => row.id === currentVoice)) {
        voiceOptions.unshift({ value: currentVoice, label: `${currentVoice}（服务端当前没有）`, disabled: true })
      }
      const selectedVoice = voices.filter((row) => row.id === currentVoice)[0] || null
      const dirty = Object.keys(draft).length
      const relay = props.playback || (status && status.playback) || null
      const relayEnabled = relay ? relay.enabled === true : Boolean(props.value('playbackEnabled', true))
      const relayHeadline = relay
        ? (relayEnabled ? (relay.connected ? '已连接播放服务' : '待连接（收到音频时才连）') : '已关闭')
        : '未知'
      const relayFacts = []
      if (relay && relay.bytes) relayFacts.push(`已转发 ${Math.round(relay.bytes / 1024)} KB`)
      if (relay && relay.streams) relayFacts.push(`${relay.streams} 段`)
      if (relay && relay.producers) relayFacts.push(`生产者 ${relay.producers}`)
      if (relay && relay.dropped) relayFacts.push(`丢弃 ${Math.round(relay.dropped / 1024)} KB`)
      const relayBusy = props.playbackBusy || ''

      return h('div', { style: BS.root, 'data-dsh-speak': 'breeze' },

        // ---- status
        h('div', { style: BS.card, 'data-breeze': 'status' },
          h('div', { style: BS.head },
            h('span', { style: BS.dot(reachable) }),
            h('span', { style: BS.title }, reachable ? '服务可达' : '服务不可达'),
            h('span', { style: BS.sub }, (status && status.baseUrl) || ''),
            reachable
              ? h('span', { style: BS.sub }, `· ${status.sampleRate || '?'} Hz · 鉴权 ${status.auth === 'bearer' ? 'Bearer' : '无'}`)
              : null,
            h('button', { type: 'button', style: BS.ghost, onClick: props.onRefresh, disabled: busy === 'refresh' }, busy === 'refresh' ? '刷新中…' : '刷新')),
          endpointNote ? h('div', { style: BS.msg('error') }, endpointNote) : null,
          h('div', { style: BS.mono }, `配置文件 ${config.file || '(未创建)'}`)),

        // ---- connection
        h('div', { style: BS.card, 'data-breeze': 'settings' },
          h('div', { style: BS.head }, h('span', { style: BS.title }, '连接设置')),
          h('div', { style: BS.grid },
            bField('服务地址', bInput({ value: String(props.value('baseUrl', '') || ''), onChange: (event) => props.set('baseUrl', event.target.value), placeholder: 'http://127.0.0.1:8080' })),
            bField('Bearer Token', bInput({ value: String(draft.token || ''), onChange: (event) => props.set('token', event.target.value) })),
            bField('输出格式', bSelect({ value: String(props.value('format', 'wav')), onChange: (event) => props.set('format', event.target.value) }, FORMAT_OPTIONS)),
            bField('引导强度 cfgScale（2~3 才让语气事件生效）', bInput({ type: 'number', min: 1, max: 10, step: 0.5, value: String(props.value('cfgScale', 1)), onChange: (event) => props.set('cfgScale', Number(event.target.value)) })),
            bField('随机种子 seed', bInput({ type: 'number', min: 0, step: 1, value: String(props.value('seed', 42)), onChange: (event) => props.set('seed', Number(event.target.value)) }))),
          h('div', { style: BS.fieldSpaced },
            h('span', { style: BS.label }, '表演描述（全局）'),
            bTextarea({
              value: String(props.value('instruction', '') || ''),
              onChange: (event) => props.set('instruction', event.target.value),
              placeholder: 'Speak clearly and naturally.',
            }),
            h('span', { style: BS.mono }, 'agent 不指定描述时用它；语言要和朗读文本一致。点下面的「保存」写回配置文件。')),
          h('div', { style: BS.row },
            h('button', { type: 'button', style: BS.btnPrimary, onClick: props.onSave, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
            h('button', { type: 'button', style: BS.btn, onClick: props.onReset }, '放弃改动'),
            dirty ? h('span', { style: BS.sub }, `${dirty} 处未保存`) : null)),

        // ---- audio playback relay
        h('div', { style: BS.card, 'data-breeze': 'playback' },
          h('div', { style: BS.head },
            h('span', { style: BS.dot(relay ? (relayEnabled ? (relay.connected ? 'ok' : null) : 'bad') : null) }),
            h('span', { style: BS.title }, '音频播放'),
            h('span', { style: BS.sub }, relayHeadline),
            relayFacts.length ? h('span', { style: BS.sub }, `· ${relayFacts.join(' · ')}`) : null),
          h('div', { style: BS.grid },
            bField('播放地址（WebSocket）', bInput({
              value: String(props.value('playbackUrl', '') || ''),
              onChange: (event) => props.set('playbackUrl', event.target.value),
              placeholder: 'ws://127.0.0.1:8765/',
            })),
            bField('采样率（发送方没说时用它）', bInput({
              type: 'number', min: 8000, max: 192000, step: 1000,
              value: String(props.value('playbackSampleRate', 24000)),
              onChange: (event) => props.set('playbackSampleRate', Number(event.target.value)),
            })),
            bField('播放增益（1 = 原样；顶到满量程自动封顶）', bInput({
              type: 'number', min: 0.1, max: 8, step: 0.1,
              value: String(props.value('playbackGain', 2)),
              onChange: (event) => props.set('playbackGain', Number(event.target.value)),
            }))),
          h('div', { style: BS.row },
            bCheckbox({ checked: Boolean(props.value('playbackEnabled', true)), onChange: (event) => props.set('playbackEnabled', event.target.checked) }, '启用中继'),
            bCheckbox({ checked: Boolean(props.value('playbackLoudness', true)), onChange: (event) => props.set('playbackLoudness', event.target.checked) }, '响度拉平（峰值软限幅）'),
            bCheckbox({ checked: Boolean(props.value('playbackOnSpeak', false)), onChange: (event) => props.set('playbackOnSpeak', event.target.checked) }, '合成后自动送播放')),
          h('div', { style: BS.row },
            h('button', { type: 'button', style: BS.btnPrimary, onClick: props.onSave, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
            h('button', {
              type: 'button',
              style: BS.btn,
              onClick: props.onPlaybackTest,
              disabled: relayBusy === 'test' || !relayEnabled,
            }, relayBusy === 'test' ? '发送中…' : '发送测试音'),
            h('button', { type: 'button', style: BS.ghost, onClick: props.onRefresh, disabled: busy === 'refresh' }, '刷新状态')),
          h('div', { style: BS.mono },
            `实时音频入口 ${String((relay && relay.intakeUrl) || `${TTS_API}/ws`)}`
            + ' · 二进制帧 = s16le PCM，可选 {"type":"start","sampleRate":24000,"channels":1} 与 {"type":"end"}'),
          relay && relay.lastError ? h('div', { style: BS.msg('error') }, String(relay.lastError)) : null),

        // ---- workshop
        h('div', { style: BS.card, 'data-breeze': 'workshop' },
          h('div', { style: BS.head },
            h('span', { style: BS.title }, '音色工坊'),
            h('span', { style: BS.sub }, workshop.mode === 'clone'
              ? '用一段参考录音克隆一个声音'
              : '描述一个声音，试听满意后存成音色')),
          h('div', { style: BS.grid },
            bField('要做什么', bSelect({
              value: workshop.mode,
              onChange: (event) => props.onWorkshop({ mode: event.target.value }),
            }, [
              { value: 'design', label: '设计新音色（用描述生成）' },
              { value: 'clone', label: '克隆参考音频（上传 WAV）' },
            ])),
            bField('音色名称（字母数字、- 和 _）', bInput({
              value: workshop.name,
              onChange: (event) => props.onWorkshop({ name: event.target.value }),
              placeholder: '例如 narrator2',
            }))),

          workshop.mode === 'design' ? h('div', null,
            h('div', { style: BS.fieldSpaced },
              h('span', { style: BS.label }, '音色描述（会存成这个音色的说明）'),
              bTextarea({
                value: workshop.instruction,
                onChange: (event) => props.onWorkshop({ instruction: event.target.value }),
                placeholder: '一个稚嫩清亮的萝莉音，音调偏高、带一点奶气和鼻音，语速偏慢，短句、句间有小停顿，声音贴近麦克风，亲密又带一点撒娇的甜。',
              }),
              h('span', { style: BS.mono }, '上面这段可以直接改；描述语言与朗读文本保持一致（英文文本配英文描述，中文文本配中文描述）。')),
            h('div', { style: BS.fieldSpaced },
              h('span', { style: BS.label }, '朗读文本（这段音频同时作为参考转录）'),
              bTextarea({
                value: workshop.text,
                onChange: (event) => props.onWorkshop({ text: event.target.value }),
                placeholder: '用一句话试试这个声音，比如：晚风起来了，我们回去吧。',
              })),
            h('div', { style: BS.row },
              h('button', { type: 'button', style: BS.btn, onClick: props.onWorkshopPreview, disabled: workshop.busy === 'preview' || !reachable }, workshop.busy === 'preview' ? '生成中…' : '试听这段'),
              h('button', { type: 'button', style: BS.btnPrimary, onClick: props.onWorkshopSave, disabled: workshop.busy === 'save' || !workshop.audioPath }, workshop.busy === 'save' ? '保存中…' : '保存为音色'),
              !workshop.audioPath ? h('span', { style: BS.sub }, '先试听一段，满意再保存') : null),
            workshop.audioUrl ? h('div', { style: BS.audioWrap }, h('audio', { src: workshop.audioUrl, controls: true, style: { width: '100%' } })) : null)
            : h('div', null,
              h('div', { style: BS.fieldSpaced },
                h('span', { style: BS.label }, '参考音频（24 kHz 单声道 WAV 编码效果最好）'),
                h('input', {
                  type: 'file',
                  accept: 'audio/wav,audio/x-wav,audio/mpeg,audio/mp3,.wav,.mp3',
                  style: { ...BS.input, padding: '5px 6px' },
                  onChange: (event) => {
                    const file = event.target.files && event.target.files[0]
                    if (file) props.onWorkshopFile(file)
                  },
                }),
                workshop.fileName ? h('span', { style: BS.mono }, `已选择 ${workshop.fileName}${workshop.fileBytes ? ` · ${Math.round(workshop.fileBytes / 1024)} KB` : ''}`) : null),
              h('div', { style: BS.fieldSpaced },
                h('span', { style: BS.label }, '转录文本（必须与录音逐字一致）'),
                bTextarea({
                  value: workshop.refText,
                  onChange: (event) => props.onWorkshop({ refText: event.target.value }),
                  placeholder: '参考音频里说的每一句，一字不差',
                })),
              h('div', { style: BS.row },
                h('button', { type: 'button', style: BS.btnPrimary, onClick: props.onWorkshopSave, disabled: workshop.busy === 'save' || !workshop.fileReady }, workshop.busy === 'save' ? '保存中…' : '保存音色'))),

          workshop.message ? h('div', { style: BS.msg(workshop.message.kind) }, workshop.message.text) : null),

        // ---- voice library
        h('div', { style: BS.card, 'data-breeze': 'voices' },
          h('div', { style: BS.head },
            h('span', { style: BS.title }, '音色库'),
            h('span', { style: BS.sub }, voices.length ? `${voices.length} 个` : '服务端没有音色')),
          voices.length === 0
            ? h('div', { style: BS.sub }, '还没有音色。可以在上面的音色工坊里造一个，或让 agent 用 breeze_voice_save 保存参考音频。')
            : h('div', { style: BS.grid },
              bField('音色', bSelect({
                value: currentVoice,
                onChange: (event) => props.onChooseVoice(event.target.value),
                disabled: props.voicesBusy === true,
              }, voiceOptions))),
          selectedVoice
            ? h('div', { style: BS.fieldSpaced },
              h('span', { style: BS.mono }, `${selectedVoice.saved ? 'saved' : 'cached'}${selectedVoice.seconds ? ` · ${selectedVoice.seconds}s` : ''}${selectedVoice.description ? ` · ${selectedVoice.description}` : ''}`))
            : null,
          props.voicesBusy === true ? h('div', { style: BS.sub }, '切换中…') : null),

        // ---- preview
        h('div', { style: BS.card, 'data-breeze': 'preview' },
          h('div', { style: BS.head }, h('span', { style: BS.title }, '试听')),
          bTextarea({
            value: probe,
            onChange: (event) => props.setProbe(event.target.value),
            placeholder: '写一句要念的话，比如：(sigh) 插件装好了，现在我能直接开口说话。',
          }),
          h('div', { style: BS.fieldSpaced },
            h('span', { style: BS.label }, '表演描述（本次试听用）'),
            bTextarea({
              value: probeInstruction,
              onChange: (event) => props.setProbeInstruction(event.target.value),
              placeholder: '留空就用配置文件里的描述；这里填什么只影响这一次试听，不会保存',
            })),
          h('div', { style: BS.row },
            h('button', { type: 'button', style: BS.btnPrimary, onClick: props.onSpeak, disabled: busy === 'speak' || !reachable }, busy === 'speak' ? '合成中…' : '合成并试听'),
            !reachable ? h('span', { style: BS.sub }, '服务不可达时不能合成') : null),
          h('div', { style: BS.mono }, '试听直接通过 WebSocket 送到「音频播放」里的播放地址；那边没接时才改用页面播放器。'),
          probeAudio ? h('div', { style: BS.audioWrap }, h('audio', { src: probeAudio, controls: true, style: { width: '100%' } })) : null),

        message ? h('div', { style: BS.msg(message.kind) }, message.text) : null)
    }

    /** The Breeze provider's interactive panel. */
    function BreezePanel() {
      const [status, setStatus] = React.useState(null)
      const [config, setConfig] = React.useState(null)
      const [voices, setVoices] = React.useState([])
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState(null)
      const [draft, setDraft] = React.useState({})
      const [probe, setProbe] = React.useState('你好，这是我现在的声音。听起来怎么样？')
      const [probeInstruction, setProbeInstruction] = React.useState('')
      const [probeAudio, setProbeAudio] = React.useState('')
      const [voicesBusy, setVoicesBusy] = React.useState(false)
      const [relay, setRelay] = React.useState(null)
      const [relayBusy, setRelayBusy] = React.useState('')
      const [workshop, setWorkshop] = React.useState({
        mode: 'design',
        name: '',
        instruction: WORKSHOP_INSTRUCTION,
        text: WORKSHOP_TEXT,
        refText: '',
        audioPath: '', audioUrl: '', fileName: '', fileBytes: 0, fileReady: false,
        busy: '', message: null,
      })
      const workshopUpload = React.useRef(null)
      const probeInstructionSeeded = React.useRef(false)
      const generation = React.useRef(0)

      const refresh = React.useCallback(async (options) => {
        const silent = options && options.silent
        const token = ++generation.current
        if (!silent) setBusy('refresh')
        try {
          const results = await Promise.all([
            ttsCall('/status').catch((error) => ({ reachable: false, baseUrl: '', note: messageOf(error) })),
            ttsCall('/config').catch(() => ({ file: '', config: {} })),
            ttsCall('/voices').then((value) => value.voices || []).catch(() => []),
            ttsCall('/playback').catch(() => null),
          ])
          if (token !== generation.current) return
          setStatus(results[0])
          setConfig(results[1])
          setVoices(results[2])
          setRelay(results[3])
          if (!silent) setMessage(null)
        } finally {
          if (!silent) setBusy('')
        }
      }, [])

      React.useEffect(() => { refresh() }, [refresh])

      // Seed the per-preview direction from the configured one, once.
      React.useEffect(() => {
        if (probeInstructionSeeded.current) return
        const stored = config && config.config && typeof config.config.instruction === 'string' ? config.config.instruction : ''
        if (!stored) return
        probeInstructionSeeded.current = true
        setProbeInstruction(stored)
      }, [config])

      const value = React.useCallback((key, fallback) => {
        if (Object.prototype.hasOwnProperty.call(draft, key)) return draft[key]
        const cfg = config && config.config ? config.config : {}
        if (key === 'token') return ''
        if (Object.prototype.hasOwnProperty.call(cfg, key)) return cfg[key]
        return fallback
      }, [draft, config])

      function set(key, next) {
        setDraft((current) => ({ ...current, [key]: next }))
      }

      async function save() {
        setBusy('save')
        setMessage(null)
        try {
          const payload = {}
          for (const key of Object.keys(draft)) {
            if (key === 'token') {
              payload.token = String(draft.token || '').trim()
              continue
            }
            payload[key] = draft[key]
          }
          if (Object.keys(payload).length === 0) {
            setMessage({ kind: 'info', text: '没有改动。' })
            return
          }
          const saved = await ttsCall('/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const applied = saved.applied || {}
          setDraft({})
          setMessage({ kind: 'ok', text: `已保存：${Object.keys(applied).join('、') || '（无变化）'}` })
          await refresh({ silent: true })
        } catch (error) {
          setMessage({ kind: 'error', text: `保存失败：${messageOf(error)}` })
        } finally {
          setBusy('')
        }
      }

      async function chooseVoice(id) {
        const next = String(id || '').trim()
        setVoicesBusy(true)
        setMessage(null)
        setDraft((current) => {
          const copy = { ...current }
          delete copy.voice
          return copy
        })
        try {
          await ttsCall('/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: next }),
          })
          setConfig((current) => (current
            ? { ...current, config: { ...current.config, voice: next } }
            : current))
          setMessage({ kind: 'ok', text: next ? `已切换到音色「${next}」` : '已取消音色选择' })
          await refresh({ silent: true })
        } catch (error) {
          setMessage({ kind: 'error', text: `切换失败：${messageOf(error)}` })
        } finally {
          setVoicesBusy(false)
        }
      }

      async function speakPreview() {
        const text = String(probe || '').trim()
        if (!text) {
          setMessage({ kind: 'error', text: '先写一句要念的话。' })
          return
        }
        setBusy('speak')
        setMessage(null)
        try {
          const result = await ttsCall('/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text,
              voice: value('voice', ''),
              instruction: String(probeInstruction || '').trim() || value('instruction', ''),
              cfgScale: Number(value('cfgScale', 1)),
              format: value('format', 'wav'),
              // 试听先送播放服务：声音从那儿出来，页面播放器只当兜底。
              play: true,
            }),
          })
          if (result.played) {
            setProbeAudio('')
            setMessage({
              kind: 'ok',
              text: `已送播放服务 ${String(result.playbackUrl || '')}：${result.playbackSeconds || result.durationSec || 0}s`,
            })
          } else {
            setProbeAudio(`${result.url}?t=${Date.now()}`)
            setMessage({
              kind: 'info',
              text: `${result.note ? `${result.note}；` : ''}已改用页面播放器（${Math.round((result.bytes || 0) / 1024)} KB）`,
            })
          }
        } catch (error) {
          setMessage({ kind: 'error', text: `合成失败：${messageOf(error)}` })
        } finally {
          setBusy('')
        }
      }

      function patchWorkshop(patch) {
        setWorkshop((current) => ({ ...current, ...patch }))
      }

      // One short tone through the whole chain: relay → playback service → speaker.
      async function testPlayback() {
        setRelayBusy('test')
        setMessage(null)
        try {
          const result = await ttsCall('/playback/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seconds: 0.6, frequency: 440 }),
          })
          if (result && result.status) setRelay(result.status)
          setMessage({
            kind: 'ok',
            text: `测试音已送 ${String(result.url || '')}：${result.seconds ? `${result.seconds}s` : ''} / ${Math.round((result.bytes || 0) / 1024)} KB`,
          })
        } catch (error) {
          setMessage({ kind: 'error', text: `测试音失败：${messageOf(error)}` })
          void refresh({ silent: true })
        } finally {
          setRelayBusy('')
        }
      }

      function workshopPickFile(file) {
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = String(reader.result || '')
          const comma = dataUrl.indexOf(',')
          workshopUpload.current = {
            base64: comma > -1 ? dataUrl.slice(comma + 1) : dataUrl,
            filename: file.name,
            mime: file.type || 'audio/wav',
          }
          patchWorkshop({ fileName: file.name, fileBytes: file.size, fileReady: true, message: null })
        }
        reader.onerror = () => {
          patchWorkshop({ message: { kind: 'error', text: '读取本地文件失败' } })
        }
        reader.readAsDataURL(file)
      }

      async function workshopPreview() {
        const text = String(workshop.text || '').trim()
        if (!text) {
          patchWorkshop({ message: { kind: 'error', text: '先写一句要念的话。' } })
          return
        }
        patchWorkshop({ busy: 'preview', message: null })
        try {
          const result = await ttsCall('/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text,
              voice: '',
              instruction: String(workshop.instruction || '').trim(),
              cfgScale: Number(value('cfgScale', 1)),
              format: 'wav',
              // 工坊的「试听这段」也走播放服务；文件照样落地，保存音色不受影响。
              play: true,
            }),
          })
          const generated = result.durationSec ? `${result.durationSec}s` : '一段'
          if (result.played) {
            patchWorkshop({
              busy: '',
              audioPath: result.path,
              audioUrl: '',
              message: { kind: 'ok', text: `已送播放服务 ${String(result.playbackUrl || '')}：${result.playbackSeconds || result.durationSec || 0}s，满意就保存为音色` },
            })
          } else {
            patchWorkshop({
              busy: '',
              audioPath: result.path,
              audioUrl: `${result.url}?t=${Date.now()}`,
              message: {
                kind: 'info',
                text: `${result.note ? `${result.note}；` : ''}已生成 ${generated}样本并在页面里播放，满意就保存为音色`,
              },
            })
          }
        } catch (error) {
          patchWorkshop({ busy: '', message: { kind: 'error', text: `生成失败：${messageOf(error)}` } })
        }
      }

      async function workshopSave() {
        const name = String(workshop.name || '').trim()
        if (!name) {
          patchWorkshop({ message: { kind: 'error', text: '先给音色起个名字（字母数字、- 和 _）。' } })
          return
        }
        let payload
        if (workshop.mode === 'clone') {
          if (!workshopUpload.current) {
            patchWorkshop({ message: { kind: 'error', text: '先选一个参考音频。' } })
            return
          }
          if (!String(workshop.refText || '').trim()) {
            patchWorkshop({ message: { kind: 'error', text: '转录文本必须填，而且要跟录音逐字一致。' } })
            return
          }
          payload = {
            name,
            refText: String(workshop.refText).trim(),
            audioBase64: workshopUpload.current.base64,
            filename: workshopUpload.current.filename,
            mime: workshopUpload.current.mime,
          }
        } else {
          if (!workshop.audioPath) {
            patchWorkshop({ message: { kind: 'error', text: '先试听一段，再保存。' } })
            return
          }
          payload = {
            name,
            refText: String(workshop.text || '').trim(),
            audioPath: workshop.audioPath,
            description: String(workshop.instruction || '').trim(),
          }
        }
        patchWorkshop({ busy: 'save', message: null })
        try {
          const saved = await ttsCall('/voices/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (saved.voices) setVoices(saved.voices)
          else void refresh({ silent: true })
          workshopUpload.current = null
          patchWorkshop({
            busy: '',
            name: '',
            fileReady: false,
            fileName: '',
            fileBytes: 0,
            message: { kind: 'ok', text: `已保存音色「${saved.id}」并切换过去` },
          })
          await chooseVoice(saved.id)
        } catch (error) {
          patchWorkshop({ busy: '', message: { kind: 'error', text: `保存失败：${messageOf(error)}` } })
        }
      }

      return BreezePanelView({
        status,
        config,
        voices,
        busy,
        message,
        draft,
        probe,
        probeInstruction,
        probeAudio,
        workshop,
        voicesBusy,
        playback: relay,
        playbackBusy: relayBusy,
        value,
        set,
        onRefresh: () => { refresh() },
        onSave: save,
        onReset: () => { setDraft({}); setMessage(null) },
        onSpeak: speakPreview,
        setProbe,
        setProbeInstruction,
        onChooseVoice: chooseVoice,
        onPlaybackTest: testPlayback,
        onWorkshop: patchWorkshop,
        onWorkshopPreview: workshopPreview,
        onWorkshopSave: workshopSave,
        onWorkshopFile: workshopPickFile,
      })
    }

    /** Speech tool results get their own card with an inline player. */
    function SpeechCard(props) {
      const block = (props && props.block) || {}
      const meta = (block && typeof block.meta === 'object' && block.meta) || {}
      const running = block.kind !== 'tool-result'

      if (running) {
        return h('div', { style: BS.card },
          h('div', { style: BS.head },
            h('span', { style: BS.dot(null) }),
            h('span', { style: BS.title }, 'Breeze 合成中…')))
      }
      if (block.isError === true) {
        return h('div', { style: BS.card },
          h('div', { style: BS.head },
            h('span', { style: BS.dot('bad') }),
            h('span', { style: BS.title }, '合成失败')),
          h('div', { style: BS.sub }, String((block.error && block.error.name) || 'error').slice(0, 200)))
      }
      if (!meta.url) {
        return h('div', { style: BS.card }, h('span', { style: BS.sub }, '没有可播放的音频'))
      }

      const facts = []
      if (meta.durationSec) facts.push(`${meta.durationSec}s`)
      if (meta.format) facts.push(meta.format)
      if (meta.bytes) facts.push(`${Math.round(meta.bytes / 1024)} KB`)
      facts.push(meta.voice ? `音色 ${meta.voice}` : '按描述生成')

      return h('div', { style: BS.card, 'data-breeze': 'speech-card' },
        h('div', { style: BS.head },
          h('span', { style: BS.dot('ok') }),
          h('span', { style: BS.title }, 'Breeze 语音'),
          h('span', { style: BS.sub }, facts.join(' · '))),
        meta.text ? h('div', { style: BS.sub }, `「${meta.text}」`) : null,
        h('div', { style: BS.audioWrap },
          h('audio', { src: meta.url, controls: true, preload: 'metadata', style: { width: '100%' } })))
    }

    /** The「服务」tab: pick a TTS provider, then configure it. */
    function ServicePanel() {
      const [providers, setProviders] = React.useState({
        providers: [{ id: 'breeze', label: 'Breeze TTS 2' }],
        selected: 'breeze',
      })
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        ttsCall('/providers')
          .then((value) => {
            if (!alive) return
            if (Array.isArray(value.providers) && value.providers.length > 0) setProviders(value)
          })
          .catch(() => undefined)
        return () => { alive = false }
      }, [])

      const selected = providers.selected || 'breeze'

      async function choose(id) {
        const next = String(id || '').trim()
        if (!next || next === selected) return
        setBusy('provider')
        setMessage(null)
        try {
          await ttsCall('/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: next }),
          })
          setProviders((current) => ({ ...current, selected: next }))
          const found = providers.providers.find((entry) => entry.id === next)
          setMessage({ kind: 'ok', text: `已切换到「${found ? found.label : next}」` })
        } catch (error) {
          setMessage({ kind: 'error', text: `切换服务失败：${messageOf(error)}` })
        } finally {
          setBusy('')
        }
      }

      const options = providers.providers.length > 0
        ? providers.providers
        : [{ id: 'breeze', label: 'Breeze TTS 2' }]
      const current = options.find((entry) => entry.id === selected) || options[0]

      return h('div', { style: S.stack, 'data-dsh-speak': 'service' },
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.dot('ok') }),
            h('span', { style: S.title }, '文本转语音服务'),
            h('span', { style: S.sub }, '合成、音色库与播放都走这里选中的服务')),
          h('div', { style: S.row },
            h('span', { style: S.label }, '服务'),
            h('select', {
              style: S.select,
              value: selected,
              'aria-label': '文本转语音服务',
              disabled: busy === 'provider',
              onChange: (event) => choose(event.target.value),
            }, options.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)))),
          current && current.description ? h('div', { style: S.note }, current.description) : null,
          h('div', { style: S.note }, '默认 Breeze TTS 2。换服务后，下面的面板、breeze_* 工具与配置文件都跟着切换。'),
          message ? h('div', { style: S.msg(message.kind) }, message.text) : null),

        selected === 'breeze'
          ? h(BreezePanel)
          : h('div', { style: S.card },
            h('div', { style: S.head }, h('span', { style: S.title }, '该服务尚未安装')),
            h('div', { style: S.note }, `「${current ? current.label : selected}」还没有接入这个插件。`)))
    }

    /** The settings section: a tab for the sound card, a tab for the TTS service. */
    function AudioPanel() {
      const [tab, setTab] = React.useState('device')
      const tabs = [
        { id: 'device', label: '声卡配置' },
        { id: 'service', label: '服务' },
      ]
      return h('div', { style: S.root, 'data-dsh-speak': 'section' },
        h('div', { style: S.tabs, role: 'tablist' },
          tabs.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === entry.id ? 'true' : 'false',
            style: tab === entry.id ? { ...S.tab, ...S.tabActive } : S.tab,
            onClick: () => setTab(entry.id),
          }, entry.label))),
        tab === 'device' ? h(DevicePanel) : h(ServicePanel))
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

        // Speech tool calls render their own card with an inline player.
        slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: 'breeze_speak' }, SpeechCard))
        slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: 'breeze_convert' }, SpeechCard))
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
    exports.DevicePanel = DevicePanel
    exports.ServicePanel = ServicePanel
    exports.BreezePanel = BreezePanel
    exports.BreezePanelView = BreezePanelView
    exports.SpeechCard = SpeechCard
    exports.engine = engine
    return module.exports
  },
})
