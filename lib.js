/**
 * 工作区迁移的纯函数：项目目录键、路径映射、会话头改写。
 * 不碰 Cordis，方便单独测试。
 * @module @local/dsh-workspace-migrate/lib
 */

import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { win32 } from 'node:path'

const compressFrame = promisify(zstdCompress)
const decompressFrame = promisify(zstdDecompress)

/** 与会话日志相同的带校验 Zstandard 帧。 */
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** Zstandard 魔数。 */
const ZSTD_MAGIC = 0xfd2fb528

/**
 * 把任意字符串编成单个安全路径段。规则与会话存储的 encodeSegment 一致。
 * @param {string} raw
 * @returns {string}
 */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * 会话日志按 cwd 分目录时用的目录名。规则与持久化后端的 projectKey 一致。
 * @param {string} cwd
 * @returns {string}
 */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/**
 * Windows 绝对路径：盘符或 UNC。拒绝相对路径和盘符相对路径（C:work）。
 * @param {string} value
 * @returns {boolean}
 */
export function isFullyQualified(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/**
 * 比较两条 Windows 路径，忽略大小写、多余斜杠和末尾分隔符。
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function pathsEqual(left, right) {
  return normalizePath(left) === normalizePath(right)
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizePath(value) {
  const stripped = value.replace(/[\\/]+$/, '')
  return win32.normalize(stripped).toLowerCase()
}

/**
 * child 是否严格位于 parent 里面。
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isInside(parent, child) {
  const rel = win32.relative(normalizePath(parent), normalizePath(child))
  return rel !== '' && !rel.startsWith('..') && !win32.isAbsolute(rel)
}

/**
 * 把一条会话 cwd 映射到新工作区。
 * move：工作区根以及它下面的子目录一起平移。
 * retarget：只改正好等于工作区根的 cwd，子目录会话保持不动。
 * @param {string} cwd
 * @param {string} from 旧工作区规范路径
 * @param {string} to 新工作区规范路径
 * @param {'move' | 'retarget'} mode
 * @returns {string | undefined} 需要改写时返回新 cwd，否则 undefined
 */
export function mapCwd(cwd, from, to, mode) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  if (pathsEqual(cwd, from)) return to
  if (mode !== 'move' || !isInside(from, cwd)) return undefined
  const rel = win32.relative(normalizePath(from), normalizePath(cwd))
  return win32.join(to, rel)
}

/**
 * 改写会话头文本的第一行 cwd。其余行原样保留。
 * @param {string} text 第一帧明文，至少一行 JSON
 * @param {(cwd: string) => string | undefined} mapFn
 * @returns {{ text: string, changed: boolean }}
 */
export function patchHeaderText(text, mapFn) {
  const nl = text.indexOf('\n')
  const head = nl === -1 ? text : text.slice(0, nl)
  const rest = nl === -1 ? '' : text.slice(nl)
  const trimmed = head.trim()
  if (trimmed.length === 0) return { text, changed: false }
  const obj = JSON.parse(trimmed)
  if (obj === null || typeof obj !== 'object' || typeof obj.cwd !== 'string') {
    return { text, changed: false }
  }
  const next = mapFn(obj.cwd)
  if (next === undefined || next === obj.cwd) return { text, changed: false }
  const rewritten = { ...obj, cwd: next }
  return { text: JSON.stringify(rewritten) + rest, changed: true }
}

/**
 * 扫描拼接在一起的 Zstandard 帧。只信任结构完整的帧。
 * @param {Buffer} buffer
 * @param {number} [maxFrames]
 * @returns {{ frames: { start: number, end: number }[], tornStart?: number }}
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

/**
 * 改写一个会话日志缓冲的第一帧头。后面的事件帧原样接上。
 * @param {Buffer} buffer
 * @param {(cwd: string) => string | undefined} mapFn
 * @returns {Promise<{ buffer: Buffer, changed: boolean }>}
 */
export async function patchZstdBuffer(buffer, mapFn) {
  const scan = scanZstdFrames(buffer, 1)
  const frame = scan.frames[0]
  if (frame === undefined) throw new Error('session log has no complete header frame')
  const plain = await decompressFrame(buffer.subarray(frame.start, frame.end))
  const patched = patchHeaderText(plain.toString('utf8'), mapFn)
  if (!patched.changed) return { buffer, changed: false }
  const nextFrame = await compressFrame(Buffer.from(patched.text), CHECKSUM_OPTIONS)
  return {
    buffer: Buffer.concat([nextFrame, buffer.subarray(frame.end)]),
    changed: true,
  }
}
