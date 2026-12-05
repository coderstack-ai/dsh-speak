// dsh-speak — the model-facing tools.
//
// Each factory returns one registry-ready definition: JSON Schema parameters (the
// supported subset), a declared output schema, a pure render for the transcript,
// and an execute body that queues one command for the open page. Nothing imports a
// DSH package, so the plugin loads from a linked directory.

import { statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { mimeFor } from './api.mjs'

const text = (value) => [{ type: 'text', text: value }]

/** Outputs are documented properties rather than a closed object: the tools differ per action. */
const OUTPUT = {
  type: 'object',
  properties: {},
  additionalProperties: true,
}

/** Tool results are canonical JSON: `undefined` members are dropped, not sent. */
function compact(value) {
  if (Array.isArray(value)) return value.map((entry) => compact(entry))
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      out[key] = compact(entry)
    }
    return out
  }
  return value
}

function clamp01(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(1, Math.max(0, parsed))
}

const NO_PAGE_HINT = '网页端没有连上，所以没有出声。请在被 DSH 打开的网页界面里停留一下（或刷新该页面），'
  + '再重试；页面只需存在一次，之后一直保持连接。'

/** The device/volume facts a tool reports back, flattened for the model. */
function pageFacts(snapshot) {
  const state = snapshot.state ?? {}
  return {
    connected: snapshot.connected,
    devices: Array.isArray(state.devices) ? state.devices : [],
    selected: state.selected ?? null,
    selectedLabel: state.selectedLabel ?? null,
    volume: state.volume ?? null,
    sink: state.sink ?? null,
    playing: state.playing ?? null,
    busy: state.busy ?? null,
    lastOp: state.lastOp ?? null,
    unlocked: state.unlocked ?? null,
    hint: snapshot.connected ? undefined : NO_PAGE_HINT,
  }
}

/** Render a device list for the transcript. */
function renderDevices(facts) {
  if (!facts.connected) return text(`未连接网页端。${NO_PAGE_HINT}`)
  const lines = [`输出声卡 ${facts.devices.length} 个 · 当前：${facts.selectedLabel ?? facts.selected ?? '系统默认'}`]
  for (const device of facts.devices) {
    const marks = []
    if (device.deviceId === facts.selected) marks.push('已选')
    if (device.deviceId === 'default') marks.push('系统默认')
    lines.push(`- ${device.label || device.deviceId}${marks.length ? `  · ${marks.join(' · ')}` : ''}`)
  }
  if (facts.sink && facts.sink.supported === false) {
    lines.push(`注意：${facts.sink.note ?? '此页面无法选择输出设备，声音走系统默认声卡。'}`)
  }
  return text(lines.join('\n'))
}

/**
 * @param config resolved plugin config
 * @param bridge the audio bridge
 * @param extra `hub` — the WebSocket PCM intake, when the composition has a web server
 */
export function createTools(config, bridge, extra = {}) {
  const { apiPath, maxFileBytes, defaultVolume } = config
  const hub = extra.hub ?? null
  const wsServer = extra.wsServer ?? null

  /** Queue one command, and turn "the page never answered" into a readable result. */
  async function ask(op, payload, settings = {}) {
    const snapshot = bridge.snapshot()
    if (!snapshot.connected) {
      return { ok: false, ...pageFacts(snapshot) }
    }
    const answer = await bridge.call(op, payload, settings)
    const after = bridge.snapshot()
    if (answer.ok === false && answer.timedOut && after.state?.busy) {
      // Say what the page was stuck on: a bare timeout is not actionable.
      const busy = after.state.busy
      answer.error = `${answer.error}（页面当时在执行 ${busy.op}，已 ${Math.round((busy.ms ?? 0) / 1000)} 秒）`
    }
    return { ...answer, ...pageFacts(after), ok: answer.ok !== false, queued: true }
  }

  const devicesTool = {
    name: 'audio_devices',
    description:
      'List the output sound cards the open DSH page can play through, and which one is selected. '
      + 'Sound-card names and selection live in the browser page, so this asks that page for a fresh list. '
      + 'Call this before choosing a device with audio_select_device.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Ask the page to re-enumerate devices (default true).' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => renderDevices(value) },
    async execute(args = {}, exec) {
      const result = await ask('refresh', {}, { signal: exec?.signal })
      return compact({ ...pageFacts(bridge.snapshot()), ok: result.ok !== false, error: result.error })
    },
  }

  const selectTool = {
    name: 'audio_select_device',
    description:
      'Choose the output sound card for playback. `device` matches a deviceId exactly, or a label substring '
      + 'case-insensitively, or "default" for the system default device. The choice is remembered by the page.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        device: { type: 'string', description: 'deviceId, a label substring, or "default".' },
      },
      required: ['device'],
    },
    output: { schema: OUTPUT, render: (_args, value) => renderDevices(value) },
    async execute(args = {}, exec) {
      const device = String(args.device ?? '').trim()
      if (!device) throw new Error('device 不能为空')
      const result = await ask('select', { device }, { signal: exec?.signal })
      if (result.ok === false && result.error) throw new Error(result.error)
      return compact({ ...pageFacts(bridge.snapshot()), ok: true })
    },
  }

  const testTool = {
    name: 'audio_test',
    description:
      'Play a short test sweep through the selected sound card and report whether it actually started. '
      + 'Use it to confirm the output path before playing something long.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: { type: 'number', description: 'Length of the sweep in seconds (default 1.2, max 10).' },
        device: { type: 'string', description: 'Optional deviceId or label substring to test instead of the selected one.' },
        volume: { type: 'number', description: 'Volume 0..1 (default: the page volume).' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => text(value.played ? `测试音已播放：${value.device ?? '当前声卡'} · ${Math.round((value.durationMs ?? 0))} ms` : `测试音没有播放：${value.error ?? '未知原因'}`) },
    async execute(args = {}, exec) {
      const seconds = Math.min(10, Math.max(0.1, Number(args.seconds) || 1.2))
      const result = await ask('test', {
        seconds,
        device: args.device === undefined ? undefined : String(args.device),
        volume: args.volume === undefined ? undefined : clamp01(args.volume, defaultVolume),
      }, { signal: exec?.signal, timeoutMs: Math.round(seconds * 1000) + 12_000 })
      return compact({
        played: result.played === true,
        durationMs: result.durationMs ?? Math.round(seconds * 1000),
        device: result.selectedLabel ?? args.device ?? null,
        error: result.error,
        ...pageFacts(bridge.snapshot()),
      })
    },
  }

  const playTool = {
    name: 'audio_play',
    description:
      'Play audio on the selected sound card. kind=file plays a file on this computer (absolute path, or relative '
      + 'to the host working directory); kind=url plays an HTTP(S) URL or a data: URL, including live streams and '
      + 'internet radio; kind=tone synthesizes a steady tone. Playback happens in the open DSH page, so the call '
      + 'returns once playback started, not when it ends. Use audio_stop to silence it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['file', 'url', 'tone'], description: 'What to play.' },
        path: { type: 'string', description: 'kind=file: path to the audio file on this computer.' },
        url: { type: 'string', description: 'kind=url: http(s) or data URL. A live stream keeps playing until audio_stop.' },
        frequency: { type: 'number', description: 'kind=tone: frequency in Hz (default 440).' },
        seconds: { type: 'number', description: 'kind=tone: length in seconds (default 1, max 600).' },
        waveform: { type: 'string', enum: ['sine', 'square', 'triangle', 'sawtooth'], description: 'kind=tone: waveform (default sine).' },
        volume: { type: 'number', description: 'Volume 0..1 (default: the page volume).' },
        loop: { type: 'boolean', description: 'Repeat the source until audio_stop.' },
        device: { type: 'string', description: 'Optional deviceId or label substring for this playback only.' },
        wait: { type: 'boolean', description: 'Wait for the page to confirm playback started (default true).' },
      },
      required: ['kind'],
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => text(value.ok
        ? `▶ ${value.name ?? value.kind} · ${value.selectedLabel ?? '当前声卡'}${value.loop ? ' · 循环' : ''}`
        : `没有播放：${value.error ?? value.hint ?? '未知原因'}`),
    },
    async execute(args = {}, exec) {
      const kind = String(args.kind ?? '')
      const volume = args.volume === undefined ? undefined : clamp01(args.volume, defaultVolume)
      const common = {
        volume,
        loop: args.loop === true,
        device: args.device === undefined ? undefined : String(args.device),
      }
      let payload
      let name
      let mediaId
      if (kind === 'file') {
        const raw = String(args.path ?? '').trim()
        if (!raw) throw new Error('kind=file 需要 path')
        const absolute = resolve(raw)
        let stat
        try {
          stat = statSync(absolute)
        } catch {
          throw new Error(`找不到文件：${absolute}`)
        }
        if (!stat.isFile()) throw new Error(`不是文件：${absolute}`)
        if (stat.size > maxFileBytes) {
          throw new Error(`文件太大：${(stat.size / 1048576).toFixed(1)} MiB > 上限 ${(maxFileBytes / 1048576).toFixed(0)} MiB`)
        }
        name = basename(absolute)
        mediaId = bridge.registerMedia(absolute, mimeFor(absolute), stat.size, name)
        payload = { kind: 'file', url: `${apiPath}/media/${mediaId}`, name, bytes: stat.size, ...common }
      } else if (kind === 'url') {
        const url = String(args.url ?? '').trim()
        if (!/^(https?:|data:)/i.test(url)) throw new Error('url 必须是 http(s) 或 data: 地址')
        name = url.length > 90 ? `${url.slice(0, 90)}…` : url
        payload = { kind: 'url', url, name, ...common }
      } else if (kind === 'tone') {
        const frequency = Math.min(20_000, Math.max(20, Number(args.frequency) || 440))
        const seconds = Math.min(600, Math.max(0.02, Number(args.seconds) || 1))
        payload = {
          kind: 'tone',
          frequency,
          seconds,
          waveform: typeof args.waveform === 'string' ? args.waveform : 'sine',
          name: `${frequency} Hz · ${seconds}s`,
          ...common,
        }
        name = payload.name
      } else {
        throw new Error(`kind 必须是 file、url 或 tone，收到 "${kind}"`)
      }

      const wantWait = args.wait !== false
      const answer = await ask('play', payload, wantWait
        ? { signal: exec?.signal, timeoutMs: 15_000 }
        : { signal: exec?.signal, detached: true })

      return compact({
        ok: answer.ok !== false,
        kind,
        name,
        mediaId,
        url: payload.url,
        loop: payload.loop,
        error: answer.error,
        ...pageFacts(bridge.snapshot()),
      })
    },
  }

  const streamTool = {
    name: 'audio_stream',
    description:
      'Push raw PCM audio (signed 16-bit little-endian) to the selected sound card in real time, for audio that '
      + 'has no file: action=start opens a stream, action=write appends base64 PCM, action=end closes it and waits '
      + 'for the queue to drain. Chunks are buffered and scheduled gaplessly by the page, so small frequent writes '
      + 'sound continuous. Prefer audio_play for files and URLs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'write', 'end', 'status'], description: 'Stream operation.' },
        sampleRate: { type: 'integer', description: 'action=start: samples per second (default 24000).' },
        channels: { type: 'integer', description: 'action=start: 1 or 2 (default 1).' },
        data: { type: 'string', description: 'action=write: base64 of s16le samples.' },
        device: { type: 'string', description: 'action=start: optional deviceId or label substring.' },
      },
      required: ['action'],
    },
    output: { schema: OUTPUT, render: (_args, value) => text(value.message ?? JSON.stringify(value)) },
    async execute(args = {}, exec) {
      const action = String(args.action ?? '')
      if (action === 'start') {
        const sampleRate = Math.min(192_000, Math.max(8000, Math.round(Number(args.sampleRate) || 24_000)))
        const channels = Number(args.channels) === 2 ? 2 : 1
        const answer = await ask('stream-open', {
          sampleRate,
          channels,
          device: args.device === undefined ? undefined : String(args.device),
        }, { signal: exec?.signal })
        if (answer.ok === false) throw new Error(answer.error ?? '无法打开音频流')
        return compact({
          ok: true,
          message: `音频流已打开：${sampleRate} Hz · ${channels} 声道`,
          sampleRate,
          channels,
          chunkMs: 100,
          streamId: answer.streamId ?? null,
        })
      }
      if (action === 'write') {
        const base64 = String(args.data ?? '').trim()
        if (!base64) throw new Error('action=write 需要 data')
        if (!/^[A-Za-z0-9+/=\r\n]+$/.test(base64)) throw new Error('data 不是合法的 base64')
        const pcm = Buffer.from(base64, 'base64')
        if (pcm.length === 0) throw new Error('data 解码后是空的')
        if (pcm.length % 2 !== 0) throw new Error('s16le 数据长度必须是偶数')
        return compact(await writeChunks(pcm))
      }
      if (action === 'end') {
        const answer = await ask('stream-close', {}, { signal: exec?.signal, timeoutMs: 30_000 })
        return compact({
          ok: answer.ok !== false,
          message: answer.ok === false ? `关闭音频流失败：${answer.error ?? ''}` : '音频流已关闭，队列已播完',
          drainedMs: answer.drainedMs ?? null,
        })
      }
      if (action === 'status') {
        return compact({ ...pageFacts(bridge.snapshot()), stream: bridge.snapshot().state?.stream ?? null })
      }
      throw new Error(`action 必须是 start、write、end 或 status，收到 "${action}"`)
    },
  }

  /**
   * Split one PCM buffer into ~100 ms commands. Ordering is the queue's, so the
   * chunks need no per-chunk acknowledgement.
   */
  async function writeChunks(pcm) {
    const state = bridge.snapshot().state
    const sampleRate = Number(state?.stream?.sampleRate) || 24_000
    const channels = Number(state?.stream?.channels) || 1
    const frameBytes = 2 * channels
    const chunkBytes = Math.max(frameBytes, Math.round(sampleRate * 0.1) * frameBytes)
    let queuedChunks = 0
    for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
      const slice = pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.length))
      if (slice.length % frameBytes !== 0) continue
      await bridge.call('stream-pcm', { data: slice.toString('base64') }, { detached: true })
      queuedChunks += 1
    }
    const frames = Math.floor(pcm.length / frameBytes)
    return {
      ok: queuedChunks > 0,
      queuedChunks,
      bytes: pcm.length,
      ms: Math.round((frames / sampleRate) * 1000),
      message: `已排队 ${queuedChunks} 个 PCM 块（${Math.round((frames / sampleRate) * 1000)} ms）`,
    }
  }

  const stopTool = {
    name: 'audio_stop',
    description: 'Stop whatever the page is playing — a file, a stream URL, a tone, or the PCM queue — and silence the sound card.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: OUTPUT, render: (_args, value) => text(value.ok ? '已停止播放' : `停止失败：${value.error ?? '未知原因'}`) },
    async execute(_args = {}, exec) {
      const answer = await ask('stop', {}, { signal: exec?.signal, timeoutMs: 10_000 })
      return compact({ ok: answer.ok !== false, error: answer.error, ...pageFacts(bridge.snapshot()) })
    },
  }

  const statusTool = {
    name: 'audio_status',
    description:
      'Report the page bridge, the selected sound card, the volume, the sink capability and what is playing right '
      + 'now, without starting anything. Cheap: it reads the last state the page reported.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: OUTPUT, render: (_args, value) => text(value.connected ? `声卡：${value.selectedLabel ?? '系统默认'} · ${value.playing?.active ? `正在播放 ${value.playing.name ?? ''}` : '空闲'}${value.busy ? ` · 执行中 ${value.busy.op}` : ''}` : `未连接网页端。${NO_PAGE_HINT}`) },
    async execute() {
      const snapshot = bridge.snapshot()
      return compact({
        ...pageFacts(snapshot),
        pageSeenMsAgo: snapshot.pageSeenMsAgo,
        lastPollMsAgo: snapshot.lastPollMsAgo,
        queuedCommands: snapshot.queuedCommands,
        ws: hub === null
          ? null
          : {
            listener: wsServer === null ? null : wsServer.status(),
            sameportPath: hub.info().path,
            clients: hub.info().clients,
            streaming: hub.info().streaming,
          },
      })
    },
  }

  const wsTool = {
    name: 'audio_ws',
    description:
      'Control the WebSocket PCM intake. The plugin runs a standalone listener on its own port (Settings → 音频输出 '
      + 'can start and stop it); the DSH port also serves a fixed path. Any producer that connects can stream signed '
      + '16-bit little-endian PCM, which plays immediately on the selected sound card. '
      + 'action=info reports the listener, its port, the fixed same-port path and the connected producers; '
      + 'action=start (optional port) starts or moves the standalone listener; action=stop shuts that listener down '
      + 'and drops every producer; action=kick drops producers but keeps the listener.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['info', 'start', 'stop', 'kick'], description: 'What to do with the WebSocket service.' },
        port: { type: 'integer', description: 'action=start: TCP port to listen on (1..65535, 0 for an OS-assigned port). The choice is remembered.' },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        const listener = value.listener ?? null
        const lines = []
        if (value.started !== undefined) lines.push(`已启动 WebSocket 服务：${listener?.url ?? ''}`)
        if (value.listenerStopped === true) lines.push('已停止 WebSocket 服务')
        if (value.kicked !== undefined) lines.push(`已断开 ${value.kicked} 个生产者`)
        lines.push(listener === null
          ? '独立监听：不可用（这个组合没有 webServer）'
          : `独立监听：${listener.running ? listener.url : '已停止'}${listener.running ? ` · ${listener.clients} 个生产者` : ''}${listener.error ? ` · ${listener.error}` : ''}`)
        lines.push(`同端口入口：ws://127.0.0.1:<DSH 端口>${value.sameportPath ?? '/dsh-speak-api/ws'}`)
        lines.push('协议：二进制帧 = s16le PCM；可选 {"type":"start","sampleRate":24000,"channels":1}；{"type":"end"} 收尾。')
        for (const client of value.clients_detail ?? []) {
          lines.push(`- ${client.id} ${client.remote} · ${client.sampleRate} Hz/${client.channels}ch · ${client.bytes} 字节`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args = {}) {
      if (hub === null) throw new Error('WebSocket 端点不可用：这个组合没有 webServer')
      const action = String(args.action ?? '')
      if (action === 'info') return compact({ ok: true, ...hub.info(), listener: wsServer?.status() ?? null })
      if (action === 'start') {
        if (wsServer === null) throw new Error('独立 WebSocket 监听不可用')
        const port = args.port === undefined || args.port === null ? undefined : Number(args.port)
        const started = await wsServer.start(port)
        return compact({ ok: true, started: true, ...hub.info(), listener: started })
      }
      if (action === 'stop') {
        if (wsServer === null) throw new Error('独立 WebSocket 监听不可用')
        const closed = hub.stopAll()
        const stopped = wsServer.stop()
        return compact({ ok: true, listenerStopped: true, stopped: closed.stopped, ...hub.info(), listener: stopped })
      }
      if (action === 'kick') {
        const closed = hub.stopAll()
        return compact({ ok: true, kicked: closed.stopped, ...hub.info(), listener: wsServer?.status() ?? null })
      }
      throw new Error(`action 必须是 info、start、stop 或 kick，收到 "${action}"`)
    },
  }

  return [devicesTool, selectTool, testTool, playTool, streamTool, stopTool, statusTool, wsTool]
}
