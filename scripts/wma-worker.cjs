// Run in a bounded worker. No filesystem paths, access tokens or network handles are passed in.
const { parentPort, workerData } = require('node:worker_threads')
const maxBytes = 160 * 1024 * 1024
function check(value) { if (!value) throw new Error('Invalid or unsupported ASF audio') }

// Some files named .wma are an MP3 and an attached picture multiplexed in ASF.
// parsePacket returns the bodies without their stream numbers. Read their stream
// selectors too, so image bytes are never inserted between MP3 frames.
function mp3InAsf(input, packets, parsePacket) {
  const audioType = Buffer.from('409e69f84d5bcf11a8fd00805f5c442b', 'hex')
  const prop = Buffer.from('9107dcb7b7a9cf118ee600c00c205365', 'hex')
  let stream = 0
  const end = Number(input.readBigUInt64LE(16))
  check(end <= input.length)
  for (let i = 30; i + 24 <= end;) {
    const n = Number(input.readBigUInt64LE(i + 16))
    check(n >= 24 && n <= end - i)
    if (n >= 96 && input.subarray(i, i + 16).equals(prop) &&
        input.subarray(i + 24, i + 40).equals(audioType) && input.readUInt16LE(i + 78) === 0x55) {
      stream = input[i + 72] & 127
      break
    }
    i += n
  }
  check(stream)
  const parts = []
  const width = n => [0, 1, 2, 4][n & 3]
  for (const packet of packets) {
    let offset = 1 + (packet[0] & 128 ? packet[0] & 15 : 0)
    const flags = packet[offset]
    offset += 8 + width(flags >> 5) + width(flags >> 1) + width(flags >> 3) + (flags & 1)
    for (const body of parsePacket(packet, packet.length)) {
      check(offset < body.byteOffset - packet.byteOffset)
      if ((packet[offset] & 127) === stream) parts.push(body)
      offset = body.byteOffset - packet.byteOffset + body.byteLength
    }
  }
  const data = Buffer.concat(parts)
  check(data.length > 4 && data.length <= input.length && data[0] === 255 && (data[1] & 224) === 224)
  return { type: 'audio/mpeg', data }
}

async function decode(input) {
  const { decoder, demuxASF, parsePacket } = await import('@audio/decode-wma')
  const info = demuxASF(input.subarray(0, 65536))
  check(info.packetSize >= 64 && info.packetSize <= 1048576 && info.blockAlign > 0 &&
    info.channels >= 1 && info.channels <= 8 && info.sampleRate >= 8000 && info.sampleRate <= 192000)
  if (info.formatTag === 0x55) return mp3InAsf(input, demuxASF(input).packets, parsePacket)
  const d = await decoder()
  const blocks = []
  let rate = 0, channels = 0, size = 0
  function collect({ sampleRate, channelData }) {
    if (!channelData.length) return
    rate ||= sampleRate
    channels ||= channelData.length
    const frames = channelData[0].length
    check(rate === sampleRate && rate >= 8000 && rate <= 192000 && channels === channelData.length &&
      channels <= 8 && channelData.every(c => c.length === frames))
    const length = frames * channels * 2
    size += length
    check(size <= maxBytes)
    const block = Buffer.allocUnsafe(length)
    let pos = 0
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < channels; c++) {
        const sample = Math.max(-32768, Math.min(32767, Math.round(channelData[c][i] * 32768)))
        block.writeInt16LE(sample, pos)
        pos += 2
      }
    }
    blocks.push(block)
  }
  try {
    for (let p = 0; p < input.length; p += 65536) collect(d.decode(input.subarray(p, p + 65536)))
    collect(d.flush())
  } finally { d.free() }
  check(size > 0)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + size, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(size, 40)
  return { type: 'audio/wav', data: Buffer.concat([header, ...blocks], size + 44) }
}

decode(Buffer.from(workerData)).then(({ type, data }) => {
  const audio = data.byteOffset === 0 && data.buffer.byteLength === data.length
    ? data.buffer : Uint8Array.from(data).buffer
  parentPort.postMessage({ type, audio }, [audio])
}).catch(() => parentPort.postMessage(null))
