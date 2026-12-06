// dsh-breeze — a minimal RFC 6455 WebSocket, both directions.
//
// The plugin needs two things and should not gain an npm dependency for either:
// a server side that accepts one upgrade from an external PCM producer, and a
// client side that dials the audio playback service and pushes the same bytes on
// to it. Both are the same frame codec with the mask bit flipped, so the codec
// lives once in this file: binary and text frames (fragmented or not), ping/pong
// and the close handshake — nothing more.
//
// Direction rules that matter here:
//   * a client frame MUST be masked, a server frame MUST NOT be;
//   * control frames must stay under 126 bytes and must not be fragmented;
//   * the reader keeps a rolling buffer, so one TCP chunk holding several frames
//     (or half a frame) is handled without a notification from the sender.

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** A frame bigger than this is a protocol error, not audio. */
const DEFAULT_MAX_FRAME = 1024 * 1024;

const OP = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

/** True when the request asks to upgrade to a WebSocket. */
export function isWebSocketRequest(req) {
  const upgrade = String((req && req.headers && req.headers.upgrade) || '').toLowerCase();
  const key = req && req.headers ? req.headers['sec-websocket-key'] : undefined;
  return upgrade === 'websocket' && typeof key === 'string' && key !== '';
}

/** Answer an upgrade we turn down, then drop the socket. */
export function refuseUpgrade(socket, status = '400 Bad Request') {
  try {
    if (!socket.writableEnded) {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch {
    // A socket that already died needs no reply.
  }
  try {
    socket.destroy();
  } catch {
    // Same.
  }
}

function acceptValue(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/**
 * Encode one frame.
 * @param opcode one of OP
 * @param payload Buffer/string/typed array
 * @param masked true for client → server frames
 */
export function encodeFrame(opcode, payload, masked = false) {
  const data = Buffer.isBuffer(payload)
    ? payload
    : payload instanceof Uint8Array
      ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
      : Buffer.from(String(payload), 'utf8');
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  if (!masked) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = randomBytes(4);
  const maskedData = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) maskedData[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, maskedData]);
}

/**
 * One live connection: frame writer, frame reader, close bookkeeping.
 *
 * @param options `socket`, `maskOut` (true for the client side), `maxFrameBytes`,
 *                `onText`, `onBinary`, `onDrain`, `onEnd`, `onClose`
 */
function attachConnection(options) {
  const { socket } = options;
  const maskOut = options.maskOut === true;
  const maxFrameBytes = Math.max(65536, Number(options.maxFrameBytes) || DEFAULT_MAX_FRAME);

  const state = {
    finished: false,
    closeReported: false,
    closeSent: false,
    buffer: Buffer.alloc(0),
    fragments: [],
    fragmentOpcode: 0,
  };

  function reportClose() {
    if (state.closeReported) return;
    state.closeReported = true;
    try {
      options.onClose?.();
    } catch {
      // A listener that throws must not break the socket bookkeeping.
    }
  }

  function writeFrame(opcode, payload) {
    if (state.finished || state.closeSent || socket.destroyed || socket.writableEnded) return false;
    try {
      return socket.write(encodeFrame(opcode, payload, maskOut));
    } catch {
      return false;
    }
  }

  function sendText(text) {
    return writeFrame(OP.TEXT, Buffer.from(String(text), 'utf8'));
  }

  function sendBinary(bytes) {
    return writeFrame(OP.BINARY, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  }

  function close(code = 1000, reason = '') {
    if (state.closeSent) return;
    state.closeSent = true;
    const text = Buffer.from(String(reason || ''), 'utf8');
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(Number.isInteger(code) && code >= 1000 && code < 5000 ? code : 1000, 0);
    text.copy(payload, 2);
    writeFrame(OP.CLOSE, payload);
    state.finished = true;
    try {
      socket.end();
    } catch {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
  }

  function deliver(opcode, payload) {
    try {
      if (opcode === OP.TEXT) options.onText?.(payload.toString('utf8'));
      else options.onBinary?.(payload);
    } catch {
      // One bad chunk is not fatal for the stream.
    }
  }

  function handleFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      if (opcode === OP.PING) {
        writeFrame(OP.PONG, payload);
        return;
      }
      if (opcode === OP.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const clean = code === 1005 || code === 1006 ? 1000 : code;
        if (!state.closeSent) close(clean);
        else state.finished = true;
        reportClose();
      }
      return;
    }
    if (opcode === OP.CONTINUATION) {
      state.fragments.push(payload);
      if (!fin) return;
      const whole = Buffer.concat(state.fragments);
      const type = state.fragmentOpcode;
      state.fragments = [];
      state.fragmentOpcode = 0;
      deliver(type, whole);
      return;
    }
    if (!fin) {
      state.fragments = [payload];
      state.fragmentOpcode = opcode;
      return;
    }
    deliver(opcode, payload);
  }

  function parse() {
    for (;;) {
      if (state.finished) return;
      const buffer = state.buffer;
      if (buffer.length < 2) return;
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(maxFrameBytes)) {
          close(1009, 'frame too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > maxFrameBytes) {
        close(1009, 'frame too large');
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        const copy = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i += 1) copy[i] = payload[i] ^ mask[i & 3];
        payload = copy;
      } else {
        payload = Buffer.from(payload);
      }
      state.buffer = buffer.subarray(offset + length);
      handleFrame(fin, opcode, payload);
    }
  }

  function feed(chunk) {
    if (state.finished || !chunk || chunk.length === 0) return;
    state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
    // A peer that never completes a frame must not grow the buffer forever.
    if (state.buffer.length > maxFrameBytes * 2) {
      close(1009, 'buffer overflow');
      return;
    }
    parse();
  }

  socket.on('data', feed);
  socket.on('drain', () => {
    try {
      options.onDrain?.();
    } catch {
      // The writer's policy must not break the socket.
    }
  });
  socket.on('error', () => {
    state.finished = true;
    reportClose();
  });
  socket.on('end', () => {
    // A producer that half-closes after its last frame may still be written to:
    // let the owner finish its queued work, then close politely.
    try {
      options.onEnd?.();
    } catch {
      // The owner's ending policy must not break the socket.
    }
  });
  socket.on('close', () => {
    state.finished = true;
    reportClose();
  });

  return {
    sendText,
    sendBinary,
    close,
    feed,
    pause: () => {
      try {
        socket.pause();
      } catch {
        // A paused socket that is already gone needs nothing.
      }
    },
    resume: () => {
      try {
        socket.resume();
      } catch {
        // Same.
      }
    },
    get closed() {
      return state.finished || socket.destroyed;
    },
    get remoteAddress() {
      return String(socket.remoteAddress || '').replace(/^::ffff:/, '');
    },
  };
}

/**
 * Complete a server-side handshake.
 * @returns the connection API, or null when the handshake cannot be completed
 */
export function acceptWebSocket(req, socket, options = {}) {
  const key = req && req.headers ? req.headers['sec-websocket-key'] : undefined;
  if (!isWebSocketRequest(req)) {
    refuseUpgrade(socket);
    return null;
  }
  try {
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptValue(key)}`,
      '',
      '',
    ].join('\r\n'));
  } catch {
    return null;
  }
  if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  return attachConnection({ ...options, socket, maskOut: false });
}

/** Split a ws(s) URL into the http(s) request pieces Node wants. */
function requestTarget(target) {
  const raw = String(target == null ? '' : target).trim();
  if (!raw) throw new Error('播放地址为空');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `ws://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`播放地址不是合法 URL：${raw}`);
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`播放地址必须是 ws:// 或 wss://，收到 ${url.protocol}`);
  }
  const secure = url.protocol === 'wss:';
  return {
    secure,
    url,
    origin: `${secure ? 'https:' : 'http:'}//${url.host}`,
    // What the person typed, canonicalised: ws(s)://, which error messages use.
    display: url.toString(),
    options: {
      host: url.hostname,
      port: url.port ? Number(url.port) : (secure ? 443 : 80),
      path: `${url.pathname || '/'}${url.search || ''}`,
      headers: {
        Host: url.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
      },
      agent: false,
    },
  };
}

/**
 * Dial a playback endpoint and resolve with one connection.
 *
 * @param target ws:// or wss:// URL (a bare host becomes ws://)
 * @param options `timeoutMs`, `maxFrameBytes`, `headers`, `onText`, `onBinary`,
 *                `onDrain`, `onClose`
 * @returns Promise<connection>
 */
export function connectWebSocket(target, options = {}) {
  return new Promise((resolve, reject) => {
    let parts;
    try {
      parts = requestTarget(target);
    } catch (error) {
      reject(error);
      return;
    }
    const key = randomBytes(16).toString('base64');
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    const request = (parts.secure ? https : http).request({
      ...parts.options,
      headers: {
        ...parts.options.headers,
        'Sec-WebSocket-Key': key,
        ...(options.headers && typeof options.headers === 'object' ? options.headers : {}),
      },
    });

    const timeoutMs = Math.max(200, Number(options.timeoutMs) || 4000);
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`${parts.display} 在 ${timeoutMs} ms 内没有完成 WebSocket 握手`));
    });

    request.on('upgrade', (response, socket, head) => {
      const expected = acceptValue(key);
      const got = String((response.headers && response.headers['sec-websocket-accept']) || '');
      if (got !== expected) {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
        finish(new Error(`${parts.display} 的 WebSocket 握手校验失败（Sec-WebSocket-Accept 不匹配）`));
        return;
      }
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
      const connection = attachConnection({ ...options, socket, maskOut: true });
      if (head && head.length) connection.feed(head);
      finish(null, connection);
    });

    request.on('response', (response) => {
      // A server that does not speak WebSocket answers with an ordinary HTTP
      // response instead of upgrading: that is a wrong address, not a slow one.
      const status = `${response.statusCode} ${response.statusMessage || ''}`.trim();
      response.resume();
      request.destroy();
      finish(new Error(`${parts.display} 没有升级到 WebSocket（HTTP ${status}）`));
    });

    request.on('error', (error) => {
      finish(new Error(`${parts.display} 连不上：${(error && error.message) || error}`));
    });

    try {
      request.end();
    } catch (error) {
      finish(error);
    }
  });
}

export { OP as WEBSOCKET_OPCODES };
