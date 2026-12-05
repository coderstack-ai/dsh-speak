// dsh-speak — a minimal server-side WebSocket (RFC 6455) endpoint.
//
// The harness route table hands an upgrade route the raw socket, and no
// WebSocket library ships with the composition, so the handshake and the frame
// codec live here: text and binary frames, fragmentation, ping/pong and the
// close handshake — nothing more. Client frames must be masked; ours are not.

import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** True when the request asks to upgrade to a WebSocket. */
export function isWebSocketRequest(req) {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  return upgrade === 'websocket' && typeof req.headers['sec-websocket-key'] === 'string'
}

/** Answer an upgrade we refuse, then drop the socket. */
export function refuseUpgrade(socket, status = '400 Bad Request') {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // A socket that already died needs no reply.
  }
  socket.destroy()
}

/**
 * Complete the handshake and return one connection.
 * @param req the upgrade request
 * @param socket the raw duplex
 * @param options `maxFrameBytes`, `onText`, `onBinary`, `onClose`
 * @returns connection API, or null when the handshake cannot be completed
 */
export function acceptWebSocket(req, socket, options = {}) {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || key === '') {
    refuseUpgrade(socket)
    return null
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'))
  if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true)

  const maxFrameBytes = Math.max(65536, Number(options.maxFrameBytes) || 1024 * 1024)
  let buffer = Buffer.alloc(0)
  let fragments = []
  let fragmentOpcode = 0
  let finished = false
  let closeReported = false

  function reportClose() {
    if (closeReported) return
    closeReported = true
    try {
      options.onClose?.()
    } catch {
      // Closing is best effort.
    }
  }

  function writeFrame(opcode, payload) {
    if (finished || socket.destroyed || socket.writableEnded) return false
    const length = payload.length
    let header
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length])
    } else if (length < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    try {
      socket.write(Buffer.concat([header, payload]))
      return true
    } catch {
      return false
    }
  }

  function sendText(text) {
    return writeFrame(0x1, Buffer.from(String(text), 'utf8'))
  }

  function sendBinary(bytes) {
    return writeFrame(0x2, Buffer.from(bytes))
  }

  function sendPong(payload) {
    return writeFrame(0xA, payload)
  }

  function close(code = 1000, reason = '') {
    if (finished) return
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2)
    writeFrame(0x8, payload)
    finished = true
    try {
      socket.end()
    } catch {
      socket.destroy()
    }
  }

  /** A control frame: FIN must be set and the payload stays under 126 bytes. */
  function control(opcode, payload) {
    if (opcode === 0x9) {
      sendPong(payload)
      return
    }
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
      close(code === 1005 || code === 1006 ? 1000 : code)
    }
  }

  function deliver(opcode, payload) {
    if (opcode === 0x1) {
      try {
        options.onText?.(payload.toString('utf8'))
      } catch {
        // A listener that throws must not kill the socket loop.
      }
    } else if (opcode === 0x2) {
      try {
        options.onBinary?.(payload)
      } catch {
        // Same: one bad chunk is not fatal.
      }
    }
  }

  function handleFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      control(opcode, payload)
      return
    }
    if (opcode === 0x0) {
      // Continuation of a fragmented message.
      fragments.push(payload)
      if (!fin) return
      const whole = Buffer.concat(fragments)
      const type = fragmentOpcode
      fragments = []
      fragmentOpcode = 0
      deliver(type, whole)
      return
    }
    if (!fin) {
      fragments = [payload]
      fragmentOpcode = opcode
      return
    }
    deliver(opcode, payload)
  }

  function parse() {
    for (;;) {
      if (finished) return
      if (buffer.length < 2) return
      const first = buffer[0]
      const second = buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(maxFrameBytes)) {
          close(1009, 'frame too large')
          return
        }
        length = Number(big)
        offset = 10
      }
      if (length > maxFrameBytes) {
        close(1009, 'frame too large')
        return
      }
      const maskOffset = offset
      if (masked) offset += 4
      if (buffer.length < offset + length) return
      let payload = buffer.subarray(offset, offset + length)
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4)
        const copy = Buffer.allocUnsafe(payload.length)
        for (let i = 0; i < payload.length; i += 1) copy[i] = payload[i] ^ mask[i & 3]
        payload = copy
      } else {
        payload = Buffer.from(payload)
      }
      buffer = buffer.subarray(offset + length)
      handleFrame(fin, opcode, payload)
    }
  }

  socket.on('data', (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    // A peer that never completes a frame must not grow the buffer forever.
    if (buffer.length > maxFrameBytes * 2) {
      close(1009, 'buffer overflow')
      return
    }
    parse()
  })
  socket.on('error', () => {
    finished = true
    reportClose()
  })
  socket.on('end', () => {
    // A producer that half-closes after its last frame can still be written to:
    // let the owner finish the queued work, then close politely.
    try {
      options.onEnd?.()
    } catch {
      // The owner's ending policy must not break the socket.
    }
  })
  socket.on('close', () => {
    finished = true
    reportClose()
  })

  return {
    sendText,
    sendBinary,
    close,
    pause: () => {
      try {
        socket.pause()
      } catch {
        // A paused socket that is already gone needs nothing.
      }
    },
    resume: () => {
      try {
        socket.resume()
      } catch {
        // Same.
      }
    },
    get closed() {
      return finished || socket.destroyed
    },
    remoteAddress: (socket.remoteAddress ?? '') || '',
  }
}
