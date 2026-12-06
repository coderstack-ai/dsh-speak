// dsh-speak · tts — the audio playback relay.
//
// One job: bytes that arrive over a WebSocket are handed on over a WebSocket to
// the playback service (this plugin's own PCM intake by default, ws://127.0.0.1:8765/).
// Two producers feed it:
//
//   * an external producer that connects to the TTS intake route and pushes
//     s16le PCM frames — the same wire protocol the playback service speaks, so
//     audio can be forwarded unchanged;
//   * the plugin itself after a synthesis, when `playbackOnSpeak` is on: the WAV
//     header is stripped and the samples go out as one short stream.
//
// The playback service owns the sound card; this process only holds one
// upstream connection at a time and re-dials when it drops. Nothing is cached
// in memory between calls: the address and the sample rate are read from the
// settings file at the moment they are needed, so a save takes effect on the
// next byte, not after a restart.

import { readConfig } from './config.mjs';
import { acceptWebSocket, connectWebSocket, isWebSocketRequest, refuseUpgrade } from './ws.mjs';
import { pcmDuration, wavToPcm } from './wav.mjs';

/**
 * Where an external producer connects (same-port upgrade route on the DSH host).
 * The plugin entry points it at the route it registered, so the intake follows
 * the loopback prefix the composition chose instead of a hard-coded name.
 */
let INTAKE_PATH = '/dsh-speak-api/tts/ws';

/** Point the intake at the route the plugin actually registered. */
export function setIntakePath(value) {
  const next = String(value ?? '').trim();
  if (!next) return;
  INTAKE_PATH = next.startsWith('/') ? next : `/${next}`;
}

/** The current intake path, without the origin. */
export function intakePath() {
  return INTAKE_PATH;
}

const MAX_FRAME_BYTES = 1024 * 1024;
/** Queued audio the playback service has not drained yet, in seconds. Past this, the oldest goes. */
const MAX_QUEUE_SECONDS = 2;

function clamp(value, low, high, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(high, Math.max(low, Math.round(n)));
}

/** Current relay settings, read fresh from disk. */
export function playbackSettings() {
  const config = readConfig();
  const url = String(config.playbackUrl || '').trim();
  const sampleRate = clamp(config.playbackSampleRate, 8000, 192000, 24000);
  const gainRaw = Number(config.playbackGain);
  return {
    url,
    sampleRate,
    gain: Number.isFinite(gainRaw) ? Math.min(8, Math.max(0.1, gainRaw)) : 1,
    loudness: config.playbackLoudness !== false,
    enabled: config.playbackEnabled !== false && url !== '',
    onSpeak: config.playbackOnSpeak === true,
  };
}

/** Peak absolute value of an s16le buffer, and the same number in dBFS. */
function peakOf(pcm) {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const value = Math.abs(pcm.readInt16LE(i));
    if (value > peak) peak = value;
  }
  return peak;
}

/** `-inf` for silence, otherwise a one-decimal dBFS figure. */
export function dbOf(value) {
  return value > 0 ? Number((20 * Math.log10(value / 32768)).toFixed(1)) : -Infinity;
}

/** RMS of an s16le buffer, in dBFS. */
export function rmsDbOf(pcm) {
  const source = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 1 < source.length; i += 2) {
    const value = source.readInt16LE(i);
    sum += value * value;
    count += 1;
  }
  if (count === 0 || sum === 0) return -Infinity;
  return dbOf(Math.sqrt(sum / count));
}

/**
 * Bring a clip to a usable loudness, soft limiting the peaks instead of clipping.
 *
 * Speech is peaky: this clip peaks at -5 dBFS while its RMS sits at -27 dBFS, so
 * raising it by its peaks alone buys ~5 dB and it still sounds small next to a
 * full-scale tone. Targeting the average level is what actually makes it audible;
 * tanh on the way out keeps every sample under the ceiling, so nothing distorts.
 *
 * It only ever boosts (up to +12 dB) — audio that is already loud is left alone,
 * because quietly folding down someone's master would be a different feature.
 *
 * @returns `{ pcm, gain, rmsBeforeDb, rmsAfterDb, peakAfterDb, limited }`
 */
export function normalizeLoudness(pcm, options = {}) {
  const targetRmsDb = Number.isFinite(Number(options.targetRmsDb)) ? Number(options.targetRmsDb) : -16;
  const ceiling = Math.min(0.99, Math.max(0.5, Number(options.ceiling) || 0.98));
  const source = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const rmsBeforeDb = rmsDbOf(source);
  const peakBefore = peakOf(source);
  const untouched = {
    pcm: source,
    gain: 1,
    rmsBeforeDb,
    rmsAfterDb: rmsBeforeDb,
    peakAfterDb: dbOf(peakBefore),
    limited: false,
  };
  if (!Number.isFinite(rmsBeforeDb) || peakBefore === 0) return untouched;

  const wanted = 10 ** ((targetRmsDb - rmsBeforeDb) / 20);
  const gain = Math.min(4, Math.max(1, wanted));
  if (gain <= 1.001) return untouched;

  const scaled = Buffer.allocUnsafe(source.length);
  let limited = false;
  for (let i = 0; i + 1 < source.length; i += 2) {
    const value = (source.readInt16LE(i) / 32768) * gain;
    // tanh is linear well below the ceiling and saturates smoothly above it.
    const shaped = ceiling * Math.tanh(value / ceiling);
    if (Math.abs(value) > ceiling && Math.abs(shaped) > 0) limited = true;
    scaled.writeInt16LE(Math.round(Math.min(32767, Math.max(-32768, shaped * 32768))), i);
  }
  return {
    pcm: scaled,
    gain: Math.round(gain * 100) / 100,
    rmsBeforeDb,
    rmsAfterDb: rmsDbOf(scaled),
    peakAfterDb: dbOf(peakOf(scaled)),
    limited,
  };
}

/**
 * Scale one s16le buffer by the configured gain, staying out of the clip.
 *
 * Speech peaks around -6 dBFS while its RMS sits near -22 dBFS, so a clip played
 * at unity sounds much quieter than a full-scale test tone. Raising the gain hits
 * the top of the range long before the average loudness gets there, so the gain
 * is capped at whatever still fits under full scale: it is a boost, never a
 * distortion, and `gain` in the result says how much was actually applied.
 *
 * @returns `{ pcm, gain, peakBeforeDb, peakAfterDb, limited }`
 */
export function applyGain(pcm, gain) {
  const wanted = Number.isFinite(Number(gain)) ? Math.min(8, Math.max(0.1, Number(gain))) : 1;
  const source = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const peakBefore = peakOf(source);
  const measured = { pcm: source, gain: 1, peakBeforeDb: dbOf(peakBefore), peakAfterDb: dbOf(peakBefore), limited: false };
  if (peakBefore === 0 || Math.abs(wanted - 1) < 0.001) return measured;

  // 0.99 leaves ~1% of headroom: rounding at the top must not wrap to a negative sample.
  const headroom = (0.99 * 32767) / peakBefore;
  const applied = wanted < 1 ? wanted : Math.min(wanted, headroom);
  if (Math.abs(applied - 1) < 0.005) return { ...measured, limited: wanted > 1 };

  const scaled = Buffer.allocUnsafe(source.length);
  for (let i = 0; i + 1 < source.length; i += 2) {
    const value = Math.round(source.readInt16LE(i) * applied);
    scaled.writeInt16LE(value > 32767 ? 32767 : value < -32768 ? -32768 : value, i);
  }
  const peakAfter = peakOf(scaled);
  return {
    pcm: scaled,
    gain: Math.round(applied * 100) / 100,
    peakBeforeDb: dbOf(peakBefore),
    peakAfterDb: dbOf(peakAfter),
    limited: wanted > applied + 0.005,
  };
}

/** One second of a soft sine at 24 kHz mono s16le, with short fades so it does not click. */
export function tone(seconds = 0.6, frequency = 440, sampleRate = 24000, amplitude = 0.25) {
  const total = Math.max(1, Math.round(sampleRate * Math.min(5, Math.max(0.05, seconds))));
  const pcm = Buffer.alloc(total * 2);
  const fade = Math.max(1, Math.round(sampleRate * 0.008));
  const peak = Math.min(1, Math.max(0.01, amplitude));
  for (let i = 0; i < total; i += 1) {
    const envelope = Math.min(1, i / fade, (total - i) / fade);
    const value = Math.sin((i / sampleRate) * 2 * Math.PI * frequency) * peak * envelope;
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return pcm;
}

function createRelay() {
  /** Upstream connection to the playback service. */
  let conn = null;
  let connUrl = '';
  let connecting = null;
  let paused = false;
  let queue = [];
  let queuedBytes = 0;
  let streaming = false;
  let streamSampleRate = 0;
  let streamChannels = 1;
  let streamBytes = 0;
  let streamStartedAt = 0;
  let bytes = 0;
  let streams = 0;
  let dropped = 0;
  let lastError = null;
  let connectedAt = 0;
  let origin = null;
  /** The one producer currently streaming in, if any. */
  let producer = null;

  function originUrl() {
    let value = null;
    try {
      value = typeof origin === 'function' ? origin() : origin;
    } catch {
      value = null;
    }
    if (!value) return null;
    return String(value);
  }

  function intakeUrl() {
    const base = originUrl();
    if (!base) return INTAKE_PATH;
    return `${base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')}${INTAKE_PATH}`;
  }

  function status() {
    const settings = playbackSettings();
    return {
      enabled: settings.enabled,
      url: settings.url,
      sampleRate: settings.sampleRate,
      gain: settings.gain,
      loudness: settings.loudness,
      onSpeak: settings.onSpeak,
      connected: Boolean(conn && !conn.closed),
      streaming,
      streamSampleRate: streamSampleRate || 0,
      streamChannels: streamChannels || 1,
      producers: producer === null ? 0 : 1,
      bytes,
      streams,
      dropped,
      queuedBytes,
      intakePath: INTAKE_PATH,
      intakeUrl: intakeUrl(),
      lastError,
    };
  }

  function reset() {
    conn = null;
    connUrl = '';
    connecting = null;
    paused = false;
    queue = [];
    queuedBytes = 0;
    streaming = false;
    streamBytes = 0;
    streamStartedAt = 0;
  }

  /** Flush what piled up while the socket was busy. */
  function flush() {
    if (!conn || conn.closed) return;
    paused = false;
    while (queue.length > 0) {
      const chunk = queue.shift();
      queuedBytes -= chunk.length;
      if (conn.sendBinary(chunk) === false) {
        paused = true;
        return;
      }
    }
  }

  async function ensureConn(settings) {
    // A saved address takes effect on the next byte: re-dial instead of writing to
    // a connection that no longer belongs to the configured target.
    if (conn && !conn.closed && connUrl !== settings.url) {
      try {
        conn.close(1000, 'address changed');
      } catch {
        // Already gone.
      }
      reset();
    }
    if (conn && !conn.closed) return conn;
    if (!settings.enabled) throw new Error('音频播放中继未启用（播放地址为空或已关闭）');
    if (connecting) return connecting;
    connecting = (async () => {
      const opened = await connectWebSocket(settings.url, {
        timeoutMs: 4000,
        maxFrameBytes: MAX_FRAME_BYTES,
        onText: (text) => {
          // The playback service answers started/ack/ended/error. A plain ack is
          // noise; an error is the only text worth keeping.
          try {
            const answer = JSON.parse(text);
            if (answer && answer.type === 'error') lastError = String(answer.message || '播放服务报错');
            if (answer && answer.type === 'ended') streaming = false;
          } catch {
            // Non-JSON text is not part of the protocol we speak.
          }
        },
        onDrain: () => flush(),
        onClose: () => {
          reset();
        },
      });
      conn = opened;
      connUrl = settings.url;
      connectedAt = Date.now();
      lastError = null;
      return opened;
    })().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  /** Tell the playback service a stream starts; sample rate and channel count travel with it. */
  async function begin(options = {}) {
    const settings = playbackSettings();
    const channels = Number(options.channels) === 2 ? 2 : 1;
    const sampleRate = clamp(options.sampleRate, 8000, 192000, settings.sampleRate);
    const opened = await ensureConn(settings);
    opened.sendText(JSON.stringify({ type: 'start', sampleRate, channels }));
    streaming = true;
    streamSampleRate = sampleRate;
    streamChannels = channels;
    streamBytes = 0;
    streamStartedAt = Date.now();
    return { url: settings.url, sampleRate, channels };
  }

  /** Push one PCM chunk, honouring backpressure. */
  function write(pcm) {
    const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    if (data.length === 0) return 0;
    if (!conn || conn.closed) throw new Error('播放连接已断开');
    const even = data.length - (data.length % (2 * streamChannels));
    const payload = even === data.length ? data : data.subarray(0, even);
    if (payload.length === 0) return 0;
    bytes += payload.length;
    streamBytes += payload.length;
    if (paused) {
      queue.push(payload);
      queuedBytes += payload.length;
      const limit = Math.max(4096, streamSampleRate * 2 * streamChannels * MAX_QUEUE_SECONDS);
      while (queuedBytes > limit && queue.length > 1) {
        const oldest = queue.shift();
        queuedBytes -= oldest.length;
        dropped += oldest.length;
      }
      return payload.length;
    }
    if (conn.sendBinary(payload) === false) paused = true;
    return payload.length;
  }

  /** Close the stream on the playback side and release this one. */
  function end() {
    if (conn && !conn.closed) {
      try {
        conn.sendText(JSON.stringify({ type: 'end' }));
      } catch {
        // A dead socket drops its own last message.
      }
    }
    const seconds = streamSampleRate > 0 ? pcmDuration(streamBytes, streamSampleRate, streamChannels) : 0;
    const summary = {
      url: playbackSettings().url,
      bytes: streamBytes,
      seconds,
      sampleRate: streamSampleRate,
      channels: streamChannels,
      ms: streamStartedAt ? Date.now() - streamStartedAt : 0,
    };
    if (streaming) streams += 1;
    streaming = false;
    streamBytes = 0;
    streamStartedAt = 0;
    return summary;
  }

  /** One complete stream out of a single buffer: begin, write, end. */
  async function feed(pcm, options = {}) {
    // The playback service carries one stream at a time: speaking over a live
    // producer would interleave two sources into one queue.
    if (streaming) throw new Error('播放服务上已有一条实时流在跑，等它结束再送这一段');
    const started = await begin(options);
    write(pcm);
    const summary = end();
    return { ...summary, sampleRate: started.sampleRate, channels: started.channels };
  }

  async function playTone(options = {}) {
    const settings = playbackSettings();
    if (!settings.enabled) throw new Error(`音频播放中继未启用：先填写播放地址并启用（当前 ${settings.url || '空'}）`);
    const sampleRate = clamp(options.sampleRate, 8000, 192000, settings.sampleRate);
    const seconds = Math.min(5, Math.max(0.05, Number(options.seconds) || 0.6));
    const frequency = Math.min(4000, Math.max(80, Number(options.frequency) || 440));
    const pcm = tone(seconds, frequency, sampleRate, Number(options.amplitude) || 0.25);
    // The same chain the preview gets, so the test tells the truth about loudness.
    const scaled = applyGain(pcm, settings.gain);
    const loud = settings.loudness ? normalizeLoudness(scaled.pcm) : null;
    const summary = await feed(loud ? loud.pcm : scaled.pcm, { sampleRate, channels: 1 });
    return { ...summary, gain: scaled.gain, loudnessGain: loud ? loud.gain : 1, tone: { seconds, frequency } };
  }

  /**
   * Accept one external producer: handshake, then forward every binary frame and
   * every start/end control message to the playback service.
   */
  function acceptProducer(req, socket) {
    if (!isWebSocketRequest(req)) {
      refuseUpgrade(socket);
      return null;
    }
    const settings = playbackSettings();
    if (!settings.enabled) {
      refuseUpgrade(socket, '503 Service Unavailable');
      return null;
    }
    if (producer !== null) {
      refuseUpgrade(socket, '503 Service Unavailable');
      return null;
    }

    const session = {
      id: `p${Math.random().toString(36).slice(2, 8)}`,
      remote: String(socket.remoteAddress || '').replace(/^::ffff:/, ''),
      startedAt: Date.now(),
      bytes: 0,
      chain: Promise.resolve(),
      conn: null,
      open: false,
    };

    const send = (payload) => {
      try {
        session.conn?.sendText(JSON.stringify(payload));
      } catch {
        // A dead socket drops its own messages.
      }
    };

    const fail = (error) => {
      lastError = String((error && error.message) || error || 'forward failed');
      send({ type: 'error', message: lastError });
    };

    const queued = (task) => {
      session.chain = session.chain.then(task).catch(fail);
      return session.chain;
    };

    const conn = acceptWebSocket(req, socket, {
      maxFrameBytes: MAX_FRAME_BYTES,
      onText: (text) => {
        queued(async () => {
          let message;
          try {
            message = JSON.parse(text);
          } catch {
            send({ type: 'error', message: 'text frames must be JSON' });
            return;
          }
          const type = String(message && message.type ? message.type : '');
          if (type === 'start') {
            if (session.open) {
              send({ type: 'error', message: 'stream already open; send {"type":"end"} first' });
              return;
            }
            // `open` only flips once the playback service accepted the stream: a
            // failed begin must not leave the session looking usable.
            const opened = await begin({ sampleRate: message.sampleRate, channels: message.channels });
            session.open = true;
            send({ type: 'started', id: session.id, sampleRate: opened.sampleRate, channels: opened.channels, target: opened.url });
            return;
          }
          if (type === 'end') {
            const summary = end();
            session.open = false;
            send({ type: 'ended', bytes: session.bytes, seconds: summary.seconds, target: summary.url });
            return;
          }
          if (type === 'status') {
            send({
              type: 'status',
              id: session.id,
              bytes: session.bytes,
              target: playbackSettings().url,
              upstream: status(),
            });
            return;
          }
          if (type === 'ping') {
            send({ type: 'pong', at: Date.now() });
            return;
          }
          send({ type: 'error', message: `unknown command "${type}"` });
        });
      },
      onBinary: (payload) => {
        queued(async () => {
          if (!session.open) {
            await begin({});
            session.open = true;
          }
          const forwarded = write(payload);
          session.bytes += forwarded;
          // Acknowledge sparsely: one text frame per half second, not per chunk.
          const now = Date.now();
          if (now - (session.ackedAt || 0) > 500) {
            session.ackedAt = now;
            send({ type: 'ack', bytes: session.bytes });
          }
        });
      },
      onEnd: () => {
        // The producer stopped sending but may still be listening.
        void queued(async () => {
          if (session.open) {
            const summary = end();
            session.open = false;
            send({ type: 'ended', bytes: session.bytes, seconds: summary.seconds, trigger: 'peer-end' });
          }
          try {
            session.conn?.close(1000, 'peer end');
          } catch {
            // Already gone.
          }
        });
      },
      onClose: () => {
        if (producer === session) producer = null;
        if (session.open) {
          session.open = false;
          void session.chain.then(() => {
            end();
          }).catch(() => undefined);
        }
      },
    });

    if (conn === null) return null;
    session.conn = conn;
    producer = session;
    send({
      type: 'ready',
      id: session.id,
      format: 's16le',
      target: settings.url,
      note: 'send binary s16le PCM; {"type":"start","sampleRate":24000,"channels":1} is optional',
    });
    return session;
  }

  function dispose() {
    try {
      producer?.conn?.close(1001, 'plugin unloaded');
    } catch {
      // Already gone.
    }
    producer = null;
    try {
      if (conn) {
        if (streaming) conn.sendText(JSON.stringify({ type: 'end' }));
        conn.close(1001, 'plugin unloaded');
      }
    } catch {
      // Already gone.
    }
    reset();
  }

  return {
    status,
    begin,
    write,
    end,
    feed,
    playTone,
    acceptProducer,
    dispose,
    setOrigin: (value) => {
      origin = value;
    },
  };
}

let current = null;

/** The process-wide relay: one upstream connection, one producer at a time. */
export function playback() {
  if (current === null) current = createRelay();
  return current;
}

/**
 * Send one finished clip to the playback service, whatever the reason.
 *
 * Callers decide *when* — the settings preview plays on demand, `breeze_speak`
 * plays when `playbackOnSpeak` is on — and this decides *how*: a WAV loses its
 * header, a headerless PCM goes as it is, an mp3 is skipped with the reason,
 * because pushing compressed bytes at a PCM player only produces noise.
 *
 * It never throws: a failed preview must still hand back the file URL so the
 * page can fall back to its own player instead of losing the audio.
 *
 * @returns {Promise<{played: boolean, note: string, url: string, seconds: number, bytes: number}>}
 */
export async function playAudioBuffer(buffer, format = 'wav') {
  const settings = playbackSettings();
  const empty = { played: false, note: '', url: settings.url, seconds: 0, bytes: 0 };
  if (!settings.enabled) {
    return { ...empty, note: `音频播放中继未启用（${settings.url || '播放地址为空'}）` };
  }
  const kind = String(format || 'wav').toLowerCase();
  if (kind === 'mp3') {
    return { ...empty, note: '播放服务只收 s16le PCM，mp3 送不了：把输出格式改成 wav 或 pcm' };
  }
  const samples = kind === 'pcm'
    ? { pcm: buffer, sampleRate: settings.sampleRate, channels: 1 }
    : wavToPcm(buffer);
  if (!samples || !samples.pcm || samples.pcm.length === 0) {
    return { ...empty, note: '这段音频不是 16-bit PCM，送不了播放服务' };
  }
  const scaled = applyGain(samples.pcm, settings.gain);
  const loud = settings.loudness ? normalizeLoudness(scaled.pcm) : null;
  const pcm = loud ? loud.pcm : scaled.pcm;
  try {
    const summary = await playback().feed(pcm, { sampleRate: samples.sampleRate, channels: samples.channels });
    // Say exactly what was done to the samples: "still quiet" then has a number
    // to argue with instead of a guess.
    const parts = [];
    if (scaled.gain !== 1) parts.push(`增益 ×${scaled.gain}`);
    if (loud && loud.gain !== 1) parts.push(`响度 ${fmtDb(loud.rmsBeforeDb)}→${fmtDb(loud.rmsAfterDb)} dBFS RMS`);
    parts.push(`峰值 ${fmtDb(dbOf(peakOf(pcm)))} dBFS`);
    return {
      played: true,
      note: `已送播放服务 ${summary.url}：${summary.seconds}s / ${summary.bytes} 字节 · ${parts.join(' · ')}`,
      url: summary.url,
      seconds: summary.seconds,
      bytes: summary.bytes,
      gain: scaled.gain,
      loudnessGain: loud ? loud.gain : 1,
      peakDb: dbOf(peakOf(pcm)),
      rmsDb: rmsDbOf(pcm),
    };
  } catch (error) {
    return { ...empty, note: `送播放失败：${error && error.message ? error.message : error}` };
  }
}

/** `-27.5` rather than `-Infinity` in a sentence. */
function fmtDb(value) {
  return Number.isFinite(value) ? String(value) : '-∞';
}
