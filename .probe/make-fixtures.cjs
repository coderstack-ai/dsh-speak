// Test fixtures: a small WAV file for kind=file, and base64 s16le PCM for streaming.
const fs = require('node:fs')
const path = require('node:path')

function tone(sampleRate, seconds, frequency) {
  const frames = Math.round(sampleRate * seconds)
  const samples = new Int16Array(frames)
  for (let i = 0; i < frames; i += 1) {
    const edge = Math.max(1, Math.round(sampleRate * 0.01))
    const gain = Math.min(1, i / edge, (frames - 1 - i) / edge)
    samples[i] = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * gain * 12000)
  }
  return samples
}

function wav(samples, sampleRate, channels) {
  const bytes = Buffer.alloc(44 + samples.length * 2)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(36 + samples.length * 2, 4)
  bytes.write('WAVE', 8)
  bytes.write('fmt ', 12)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * channels * 2, 28)
  bytes.writeUInt16LE(channels * 2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i += 1) bytes.writeInt16LE(samples[i], 44 + i * 2)
  return bytes
}

const out = path.join(__dirname, 'test-tone.wav')
const fileSamples = tone(24000, 0.9, 523.25)
fs.writeFileSync(out, wav(fileSamples, 24000, 1))
console.log(`wav ${out} bytes=${fs.statSync(out).size}`)

const pcmSamples = tone(8000, 0.3, 659.25)
const pcm = Buffer.alloc(pcmSamples.length * 2)
for (let i = 0; i < pcmSamples.length; i += 1) pcm.writeInt16LE(pcmSamples[i], i * 2)
console.log(`pcm frames=${pcmSamples.length} rate=8000 bytes=${pcm.length}`)
console.log(`PCM_BASE64=${pcm.toString('base64')}`)
