// Host-side regression checks; never package or run this synchronous suite on a watch.
'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const zlib = require('node:zlib')
const vectors = require('./fixtures/offline-vectors.json')
const root = path.resolve(__dirname, '..')
const projects = [['band', 180], ['band_pro', 180], ['circle_watch', 240]]

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function decodePng(bytes, channels) {
  const data = Buffer.from(bytes)
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const idat = []
  let width, height
  let offset = 8
  const types = []
  while (offset < data.length) {
    const size = data.readUInt32BE(offset)
    const type = data.toString('ascii', offset + 4, offset + 8)
    const payload = data.subarray(offset + 8, offset + 8 + size)
    assert.equal(crc32(data.subarray(offset + 4, offset + 8 + size)), data.readUInt32BE(offset + 8 + size))
    if (type === 'IHDR') {
      width = payload.readUInt32BE(0)
      height = payload.readUInt32BE(4)
      assert.equal(payload[8], 8)
      assert.equal(payload[9], channels === 3 ? 2 : 0)
      assert.deepEqual([...payload.subarray(10)], [0, 0, 0])
    }
    if (type === 'IDAT') idat.push(payload)
    types.push(type)
    offset += size + 12
  }
  assert.equal(offset, data.length)
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND'])
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels + 1
  assert.equal(raw.length, height * stride)
  for (let y = 0; y < height; y++) assert.equal(raw[y * stride], 0)
  return { width, height, stride, raw }
}

function assertQrPixels(png, qr, target) {
  const image = decodePng(png, 1)
  const scale = Math.max(1, Math.floor(target / (qr.size + 8)))
  const dim = (qr.size + 8) * scale
  assert.equal(image.width, dim)
  assert.equal(image.height, dim)
  for (let y = 0; y < dim; y++) {
    const my = Math.floor(y / scale) - 4
    for (let x = 0; x < dim; x++) {
      const mx = Math.floor(x / scale) - 4
      const dark = my >= 0 && my < qr.size && mx >= 0 && mx < qr.size && qr.modules[my][mx]
      assert.equal(image.raw[y * image.stride + x + 1], dark ? 0 : 255)
    }
  }
}

let qrChecks = 0
let signatureChecks = 0
let pngChecks = 0
for (const [project, target] of projects) {
  const png = require(path.join(root, project, 'src/common/png.js'))
  const qr = require(path.join(root, project, 'src/common/qr.js'))
  const sm2pkg = require(path.join(root, project, 'src/common/sm2.js'))
  const sm2 = sm2pkg.makeSm2(sm2pkg.CONSTS)
  const render = matrix => target === 240 ? png.qrToPngAt(matrix, target) : png.qrToPng(matrix)

  for (const vector of vectors.signatures) {
    assert.equal(sm2.signSync({
      privateKeyHex: '1'.padStart(64, '0'),
      publicKeyXHex: sm2pkg.CONSTS.GX,
      publicKeyYHex: sm2pkg.CONSTS.GY,
      message: Array.from(Buffer.from(vector.messageHex, 'hex'))
    }), vector.signatureHex)
    signatureChecks++
  }

  for (const vector of vectors.png) {
    const payload = Array.from({ length: vector.payloadBytes }, (_, i) => (i * 73 + 19) & 255)
    const matrix = qr.encodeQr(payload)
    const bytes = render(matrix)
    assert.equal((matrix.size - 17) / 4, vector.version)
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), vector.sha256[String(target)])
    assertQrPixels(bytes, matrix, target)
    qrChecks++
    for (let mask = 0; mask < 8; mask++) {
      const forced = qr.encodeQr(payload, { version: vector.version, mask })
      assertQrPixels(render(forced), forced, target)
      qrChecks++
    }
  }

  // Stored-DEFLATE boundary (including an exact 65535-byte scanline buffer).
  for (const [width, height] of [[1, 1], [254, 257], [256, 255], [257, 256]]) {
    const pixels = Uint8Array.from({ length: width * height }, (_, i) => (i * 17 + 3) & 255)
    const image = decodePng(png.encodeGrayPng(width, height, pixels), 1)
    assert.equal(image.width, width)
    assert.equal(image.height, height)
    for (let y = 0; y < height; y++) {
      assert.deepEqual(image.raw.subarray(y * image.stride + 1, (y + 1) * image.stride), Buffer.from(pixels.subarray(y * width, (y + 1) * width)))
    }
    pngChecks++
  }
  assert.throws(() => qr.encodeQr(new Array(214).fill(0)), /too long/)

  if (project === 'circle_watch') {
    for (const targetPx of [29, 65, 180, 240, 466]) {
      const matrix = qr.encodeQr([0, 255, 127])
      assertQrPixels(png.qrToPngAt(matrix, targetPx), matrix, targetPx)
      qrChecks++
    }
    assertQrPixels(png.qrToPng(qr.encodeQr([0])), qr.encodeQr([0]), 180)
    const pixels = Uint8Array.from({ length: 157 * 153 * 3 }, (_, i) => (i * 31) & 255)
    const image = decodePng(png.encodeRgbPng(157, 153, pixels), 3)
    for (let y = 0; y < 153; y++) {
      assert.deepEqual(image.raw.subarray(y * image.stride + 1, (y + 1) * image.stride), Buffer.from(pixels.subarray(y * 157 * 3, (y + 1) * 157 * 3)))
    }
    pngChecks++
  }
}
console.log(JSON.stringify({ result: 'PASS', projects: projects.length, signatureChecks, qrChecks, pngChecks }))
