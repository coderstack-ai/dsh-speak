// Minimal WebSocket PCM producer: handshake, masked frames, streamed sine.
// Usage: node ws-client.cjs [url] [seconds] [sampleRate]
const net = require('node:net')
const crypto = require('node:crypto')

const url = new URL(process.argv[2] || 'ws://127.0.0.1:28817/dsh-speak-api/ws')
const seconds = Number(process.argv[3] || 2)
const sampleRate = Number(process.argv[4] || 24000)
const burst = process.argv[5] === 'burst'
const frequency = Number(process.argv[6] || 523.25)
const host = url.hostname
const port = Number(url.port || 80)
const path = url.pathname

const key = crypto.randomBytes(16).toString('base64')
const socket = net.connect(port, host, () => {
  socket.write([
    `GET ${path} HTTP/1.1`,
    `Host: ${host}:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    '',
    '',
  ].join('\r\n'))
})

let handshaken = false
let buffer = Buffer.alloc(0)
const startedAt = Date.now()

function sendFrame(opcode, payload) {
  const mask = crypto.randomBytes(4)
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  const masked = Buffer.alloc(length)
  for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3]
  socket.write(Buffer.concat([header, mask, masked]))
}

function sendText(text) {
  sendFrame(0x1, Buffer.from(text, 'utf8'))
}

function parseFrames() {
  for (;;) {
    if (buffer.length < 2) return
    const opcode = buffer[0] & 0x0f
    let length = buffer[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < 4) return
      length = buffer.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buffer.length < 10) return
      length = Number(buffer.readBigUInt64BE(2))
      offset = 10
    }
    if (buffer.length < offset + length) return
    const payload = buffer.subarray(offset, offset + length)
    buffer = buffer.subarray(offset + length)
    if (opcode === 0x1) console.log(`<- ${payload.toString('utf8')}`)
    else if (opcode === 0x8) {
      console.log('<- close')
      socket.end()
      return
    } else if (opcode === 0x9) sendFrame(0xA, payload)
  }
}

socket.on('data', (chunk) => {
  if (!handshaken) {
    const text = chunk.toString('latin1')
    const end = text.indexOf('\r\n\r\n')
    if (end === -1) {
      buffer = Buffer.concat([buffer, chunk])
      return
    }
    console.log(`<- ${text.slice(0, text.indexOf('\r\n'))}`)
    handshaken = true
    const rest = Buffer.concat([buffer, chunk]).subarray(Buffer.byteLength(text.slice(0, end + 4), 'latin1'))
    buffer = rest
    parseFrames()
    start()
    return
  }
  buffer = Buffer.concat([buffer, chunk])
  parseFrames()
})

socket.on('close', () => {
  console.log(`closed after ${Date.now() - startedAt} ms`)
  process.exit(0)
})
socket.on('error', (error) => {
  console.log(`error: ${error.message}`)
  process.exit(1)
})

function pcmChunk(beginSeconds, chunkSeconds) {
  const frames = Math.round(sampleRate * chunkSeconds)
  const out = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i += 1) {
    const t = beginSeconds + i / sampleRate
    const value = Math.sin(2 * Math.PI * frequency * t) * 0.28 * 32767
    out.writeInt16LE(Math.round(value), i * 2)
  }
  return out
}

async function start() {
  sendText(JSON.stringify({ type: 'start', sampleRate, channels: 1 }))
  const chunkSeconds = 0.05
  const total = Math.round(seconds / chunkSeconds)
  for (let index = 0; index < total; index += 1) {
    sendFrame(0x2, pcmChunk(index * chunkSeconds, chunkSeconds))
    if (!burst) await new Promise((resolve) => setTimeout(resolve, chunkSeconds * 1000))
  }
  sendText(JSON.stringify({ type: 'end' }))
  setTimeout(() => {
    socket.end()
    setTimeout(() => {
      console.log('force exit (server never closed)')
      process.exit(0)
    }, 5000)
  }, 15000)
}
