/**
 * Minimal PNG decode / downscale / re-encode, used only by the remote carrier.
 *
 * Why this exists: the phone answers a capture with a PNG of the whole browser window, and a
 * tall phone screen (719x1096 measured on a real device) exceeds the 960-pixel height the
 * screenshot tool allows, so the attachment service rejects it. Every other carrier scales
 * inside its own runtime (Electron's NativeImage, or a CDP clip); this carrier has neither, so
 * it does the arithmetic itself rather than pulling in an image dependency for one scale-down.
 *
 * Scope is deliberately narrow: 8-bit non-interlaced greyscale/RGB/RGBA PNGs — exactly what
 * `chrome.tabs.captureVisibleTab` produces. Anything else is reported as undecodable and the
 * caller keeps the original bytes.
 */

import { deflateSync, inflateSync } from 'node:zlib'

export interface PngImage {
  readonly width: number
  readonly height: number
  /** 1 = greyscale, 2 = grey+alpha, 3 = RGB, 4 = RGBA. */
  readonly channels: 1 | 2 | 3 | 4
  /** Row-major samples, `channels` bytes per pixel, no filter bytes. */
  readonly pixels: Buffer
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(bytes: Buffer): number {
  let c = -1
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

/** Decode a PNG into raw samples, or `undefined` when it is outside the supported subset. */
export function decodePng(bytes: Buffer): PngImage | undefined {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) return undefined
  let offset = 8
  let width = 0
  let height = 0
  let channels: 1 | 2 | 3 | 4 | undefined
  const idat: Buffer[] = []
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    if (data.length !== length) return undefined
    offset += 12 + length
    if (type === 'IHDR') {
      if (length < 13) return undefined
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8]
      const colorType = data[9]
      const interlace = data[12]
      // 8-bit only, no interlacing: the subset `captureVisibleTab` emits.
      if (depth !== 8 || interlace !== 0) return undefined
      if (colorType === 0) channels = 1
      else if (colorType === 4) channels = 2
      else if (colorType === 2) channels = 3
      else if (colorType === 6) channels = 4
      else return undefined
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
  }
  if (channels === undefined || width <= 0 || height <= 0 || idat.length === 0) return undefined
  let raw: Buffer
  try { raw = inflateSync(Buffer.concat(idat)) } catch { return undefined }
  const stride = width * channels
  if (raw.length < (stride + 1) * height) return undefined
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const out = pixels.subarray(y * stride, (y + 1) * stride)
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : undefined
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[x - channels]! : 0
      const up = prev === undefined ? 0 : prev[x]!
      const upLeft = prev === undefined || x < channels ? 0 : prev[x - channels]!
      const value = line[x]!
      let restored: number
      switch (filter) {
        case 0: restored = value; break
        case 1: restored = value + left; break
        case 2: restored = value + up; break
        case 3: restored = value + ((left + up) >> 1); break
        case 4: restored = value + paeth(left, up, upLeft); break
        default: return undefined
      }
      out[x] = restored & 0xff
    }
  }
  return { width, height, channels, pixels }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Box-average downscale. Returns the input unchanged when it already fits. */
export function scalePngDown(image: PngImage, maxWidth: number, maxHeight: number): PngImage {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height)
  if (!(scale > 0) || scale >= 1) return image
  const width = Math.max(1, Math.floor(image.width * scale))
  const height = Math.max(1, Math.floor(image.height * scale))
  const { channels } = image
  const pixels = Buffer.alloc(width * height * channels)
  // Area averaging over the source rectangle each destination pixel covers. A box filter is the
  // right choice for a screenshot: it keeps thin glyph strokes readable instead of dropping every
  // other one, which nearest-neighbour would do at these ratios.
  const xRatio = image.width / width
  const yRatio = image.height / height
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * yRatio)
    const y1 = Math.max(y0 + 1, Math.min(image.height, Math.floor((y + 1) * yRatio)))
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * xRatio)
      const x1 = Math.max(x0 + 1, Math.min(image.width, Math.floor((x + 1) * xRatio)))
      let count = 0
      const sums = new Array<number>(channels).fill(0)
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const base = (sy * image.width + sx) * channels
          for (let c = 0; c < channels; c++) sums[c]! += image.pixels[base + c]!
          count++
        }
      }
      const target = (y * width + x) * channels
      for (let c = 0; c < channels; c++) pixels[target + c] = Math.round(sums[c]! / count)
    }
  }
  return { width, height, channels, pixels }
}

/** Encode raw samples as an 8-bit PNG with per-row filter 0. */
export function encodePng(image: PngImage): Buffer {
  const stride = image.width * image.channels
  const raw = Buffer.alloc((stride + 1) * image.height)
  for (let y = 0; y < image.height; y++) {
    raw[y * (stride + 1)] = 0
    image.pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const colorType = image.channels === 1 ? 0 : image.channels === 2 ? 4 : image.channels === 3 ? 2 : 6
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(image.width, 0)
  ihdr.writeUInt32BE(image.height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/**
 * Downscale a PNG buffer so it fits within `maxWidth` × `maxHeight`.
 *
 * Returns the original bytes whenever anything is outside the supported subset: a slightly
 * oversized image the caller may still reject beats a decode failure that loses the capture.
 */
export function fitPng(bytes: Buffer, maxWidth: number, maxHeight: number): Buffer {
  const image = decodePng(bytes)
  if (image === undefined) return bytes
  if (image.width <= maxWidth && image.height <= maxHeight) return bytes
  try { return encodePng(scalePngDown(image, maxWidth, maxHeight)) } catch { return bytes }
}
