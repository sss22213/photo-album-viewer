import fs from 'fs'
import zlib from 'zlib'

// Pure-Node PNG metadata reader. No external dependencies.
//
// Extracts:
//   - width / height       (from the IHDR chunk)
//   - parameters           (Stable Diffusion prompt, stored in a tEXt/zTXt/iTXt
//                           chunk keyed "parameters")
//
// We only need the chunks that appear before the pixel data, so we stop reading
// as soon as we hit IDAT/IEND. The reader is defensive: any malformed or
// non-PNG file yields nulls instead of throwing.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// How many bytes to read from the front of the file. SD parameter blocks are a
// couple of KB; 256 KiB is plenty of headroom while avoiding reading whole 36GB
// worth of pixels. If a parameters chunk somehow sits past this we just miss it.
const HEADER_BYTES = 256 * 1024

function readHead(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    const size = Math.min(stat.size, HEADER_BYTES)
    const buf = Buffer.alloc(size)
    fs.readSync(fd, buf, 0, size, 0)
    return buf
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function decodeTextChunk(type, data) {
  // tEXt: keyword \0 text                       (latin1, uncompressed)
  // zTXt: keyword \0 method(1) compressed-text  (zlib deflated)
  // iTXt: keyword \0 flag(1) method(1) langTag \0 translatedKeyword \0 text
  try {
    const sep = data.indexOf(0x00)
    if (sep < 0) return null
    const keyword = data.toString('latin1', 0, sep)

    if (type === 'tEXt') {
      return { keyword, text: data.toString('latin1', sep + 1) }
    }

    if (type === 'zTXt') {
      const method = data[sep + 1]
      const compressed = data.subarray(sep + 2)
      if (method !== 0) return { keyword, text: '' }
      return { keyword, text: zlib.inflateSync(compressed).toString('utf8') }
    }

    if (type === 'iTXt') {
      const compressionFlag = data[sep + 1]
      // skip: compressionMethod(1), langTag\0, translatedKeyword\0
      let p = sep + 3
      const langEnd = data.indexOf(0x00, p)
      if (langEnd < 0) return null
      p = langEnd + 1
      const transEnd = data.indexOf(0x00, p)
      if (transEnd < 0) return null
      p = transEnd + 1
      const rest = data.subarray(p)
      const text = compressionFlag === 1
        ? zlib.inflateSync(rest).toString('utf8')
        : rest.toString('utf8')
      return { keyword, text }
    }
  } catch {
    return null
  }
  return null
}

export function readPngMeta(filePath) {
  const result = { width: null, height: null, parameters: null }
  const buf = readHead(filePath)
  if (!buf || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return result
  }

  let offset = 8
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length

    if (type === 'IHDR' && length >= 8 && dataEnd <= buf.length) {
      result.width = buf.readUInt32BE(dataStart)
      result.height = buf.readUInt32BE(dataStart + 4)
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      // If the chunk is truncated by our header cap, decode what we have.
      const end = Math.min(dataEnd, buf.length)
      const chunk = decodeTextChunk(type, buf.subarray(dataStart, end))
      if (chunk && chunk.keyword === 'parameters' && chunk.text) {
        result.parameters = chunk.text
      }
    } else if (type === 'IDAT' || type === 'IEND') {
      // Pixel data / end — all useful metadata precedes this.
      break
    }

    offset = dataEnd + 4 // skip data + 4-byte CRC
  }

  return result
}

export default readPngMeta
