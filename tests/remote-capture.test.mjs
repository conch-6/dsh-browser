import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { ExtensionBrowserViewHost } from '../src/browser-electron/extension-browser.ts'
import { decodePng, encodePng, fitPng } from '../src/browser-electron/png-scale.ts'
import { testScope, tabIn } from './canonical-fixtures.mjs'

/** Build a solid-colour 8-bit RGB PNG, the shape `captureVisibleTab` returns. */
function solidPng(width, height, colour = [200, 30, 40]) {
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1)
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = colour[0]
      raw[row + 1 + x * 3 + 1] = colour[1]
      raw[row + 1 + x * 3 + 2] = colour[2]
    }
  }
  return rawPng(width, height, raw)
}

function rawPng(width, height, raw) {
  const table = (() => {
    const t = new Int32Array(256)
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c }
    return t
  })()
  const crc = bytes => { let c = -1; for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0 }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** A carrier whose relay writes one PNG to disk, exactly like the real remote relay. */
function carrier(png) {
  const directory = mkdtempSync(join(tmpdir(), 'remote-capture-'))
  const path = join(directory, 'shot.png')
  writeFileSync(path, png)
  const requests = []
  const client = {
    onEvent() { return () => {} },
    status: () => ({ connected: true, state: 'connected', browser: 'edge', profile: 'phone', epoch: 'remote', detail: 'test' }),
    async connect() {},
    async request(operation) {
      requests.push(operation)
      if (operation.kind === 'shot') return { ok: true, path, chunks: 1 }
      if (operation.kind === 'create' || operation.kind === 'attach') return { lease: 'lease-1', tabId: 7 }
      return {}
    },
    dispose() {},
  }
  return { host: new ExtensionBrowserViewHost('edge', client), requests, path, directory }
}

test('a capture reads the relay file back and answers with its bytes', async () => {
  const png = solidPng(40, 30)
  const h = carrier(png)
  try {
    const view = h.host.createView(tabIn(testScope('owner'), 'tab'))
    const shot = await view.capture({ maxWidth: 1280, maxHeight: 960 })
    assert.equal(shot.mime, 'image/png')
    assert.deepEqual(Buffer.from(shot.base64, 'base64'), png, 'the exact bytes the phone captured')
    // No width/height: the provider would compare a reported size against the page viewport and
    // send a window capture back to the CDP path that hangs on mobile Edge.
    assert.equal(shot.width, undefined)
    assert.equal(shot.height, undefined)
    const shotRequest = h.requests.find(request => request.kind === 'shot')
    assert.equal(shotRequest.tabId, 7, 'the shot names the leased tab')
    assert.equal(shotRequest.lightReturn, false, 'a full upload, not a length probe')
  } finally {
    h.host.dispose()
    rmSync(h.directory, { recursive: true, force: true })
  }
})

test('an oversized phone capture is scaled inside the carrier to fit the tool ceiling', async () => {
  const png = solidPng(719, 1096)
  const h = carrier(png)
  try {
    const view = h.host.createView(tabIn(testScope('owner'), 'tall'))
    const shot = await view.capture({ maxWidth: 1280, maxHeight: 960 })
    const decoded = decodePng(Buffer.from(shot.base64, 'base64'))
    assert.ok(decoded, 'the answer is still a decodable PNG')
    assert.ok(decoded.height <= 960, `height ${decoded.height} fits the 960 ceiling`)
    assert.ok(decoded.width <= 1280, `width ${decoded.width} fits the 1280 ceiling`)
    // Aspect ratio preserved, so the picture is not distorted.
    assert.ok(Math.abs(decoded.width / decoded.height - 719 / 1096) < 0.01)
  } finally {
    h.host.dispose()
    rmSync(h.directory, { recursive: true, force: true })
  }
})

test('a relay answer without a usable file is an explicit failure, not a silent empty image', async () => {
  const client = {
    onEvent() { return () => {} },
    status: () => ({ connected: true, state: 'connected', browser: 'edge', profile: 'phone', epoch: 'remote', detail: 'test' }),
    async connect() {},
    async request(operation) {
      if (operation.kind === 'shot') return { ok: false, error: '手机扩展没回话（超时）' }
      return { lease: 'lease-1', tabId: 7 }
    },
    dispose() {},
  }
  const host = new ExtensionBrowserViewHost('edge', client)
  try {
    const view = host.createView(tabIn(testScope('owner'), 'tab'))
    await assert.rejects(view.capture({}), /no screenshot file/)
  } finally { host.dispose() }
})

test('a region or full-page capture fails fast instead of hanging on mobile Edge CDP', async () => {
  const png = solidPng(20, 20)
  const h = carrier(png)
  try {
    const view = h.host.createView(tabIn(testScope('owner'), 'tab'))
    await assert.rejects(view.sendCommand('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } }),
      /cannot capture a region or a full page/)
    // Nothing reached the phone: the refusal is local and immediate.
    assert.equal(h.requests.some(request => request.kind === 'cdp'), false)
  } finally {
    h.host.dispose()
    rmSync(h.directory, { recursive: true, force: true })
  }
})

test('the PNG scaler leaves an image that already fits byte-for-byte alone', () => {
  const png = solidPng(100, 80)
  assert.equal(fitPng(png, 1280, 960), png)
  assert.equal(decodePng(Buffer.from('not a png')), undefined)
})

test('the PNG scaler round-trips a synthetic image through encode and decode', () => {
  const pixels = Buffer.alloc(4 * 3 * 4)
  for (let i = 0; i < 4 * 3; i++) { pixels[i * 4] = i * 10; pixels[i * 4 + 1] = 255 - i * 10; pixels[i * 4 + 2] = 7; pixels[i * 4 + 3] = 255 }
  const png = encodePng({ width: 4, height: 3, channels: 4, pixels })
  const decoded = decodePng(png)
  assert.deepEqual([decoded.width, decoded.height, decoded.channels], [4, 3, 4])
  assert.deepEqual(decoded.pixels, pixels)
})
