/**
 * dsh-workspace-migrate — Host 半边。
 *
 * 「迁移工作区」把工作区文件夹改名/移动到新路径。
 * 「设置新工作区」不碰工作区里的任何文件，只把 DSH 登记的目录改到另一个文件夹。
 * 两种操作都会把已经归入该工作区的会话记录改到新目录，否则下次启动会因为
 * cwd 对不上而被剔出这个工作区，正在打开的会话也会继续停在旧目录。
 *
 * @module @local/dsh-workspace-migrate
 */

import { rename, realpath, stat, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { win32 } from 'node:path'
import { randomBytes } from 'node:crypto'

import {
  encodeSegment,
  isFullyQualified,
  isInside,
  mapCwd,
  patchHeaderText,
  patchZstdBuffer,
  pathsEqual,
  projectKey,
} from './lib.js'

/** 插件名。 */
export const name = 'dsh-workspace-migrate'

/** 路由在 Host 挂上之前不存在。 */
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence']

/** 浏览器调用的唯一入口。 */
export const APPLY_ROUTE = '/api/dsh-workspace-migrate.apply'

/** 请求体上限。 */
const MAX_BODY_BYTES = 16 * 1024

/** 同一时刻只跑一次迁移，避免两路改同一批会话日志。 */
let tail = Promise.resolve()

/** 带稳定 code 的拒绝。 */
export class MigrateError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} status
   */
  constructor(code, message, status) {
    super(message)
    this.name = 'MigrateError'
    this.code = code
    this.status = status
  }
}

/**
 * @param {number} status
 * @param {unknown} body
 */
function json(status, body) {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

/** @param {unknown} value */
function ok(value) {
  return json(200, { ok: true, value })
}

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
function fail(status, code, message) {
  return json(status, { ok: false, error: { code, message } })
}

/** @param {unknown} value */
function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/**
 * @param {Request} request
 * @returns {Promise<{ workspaceId: string, mode: 'move' | 'retarget', destination: string }>}
 */
export async function readApplyRequest(request) {
  const media = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (media !== 'application/json') {
    throw new MigrateError('request/unsupported-media-type', 'content-type 必须是 application/json', 415)
  }
  let text
  try {
    text = await request.text()
  } catch {
    throw new MigrateError('request/unreadable', '读不到请求正文', 400)
  }
  if (text.length > MAX_BODY_BYTES) {
    throw new MigrateError('request/too-large', '请求太大', 413)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new MigrateError('request/invalid-json', '请求正文不是 JSON', 400)
  }
  const record = asRecord(value)
  const workspaceId = record?.workspaceId
  const mode = record?.mode
  const destination = record?.destination
  if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 256) {
    throw new MigrateError('request/invalid-workspace', 'workspaceId 无效', 400)
  }
  if (mode !== 'move' && mode !== 'retarget') {
    throw new MigrateError('request/invalid-mode', 'mode 只能是 move 或 retarget', 400)
  }
  if (typeof destination !== 'string' || !isFullyQualified(destination)) {
    throw new MigrateError('request/invalid-destination', '新路径必须是绝对路径', 400)
  }
  return { workspaceId, mode, destination }
}

/**
 * @param {() => Promise<unknown>} fn
 */
function enqueue(fn) {
  const run = tail.then(fn, fn)
  tail = run.then(() => undefined, () => undefined)
  return run
}

/**
 * @param {string} path
 * @returns {Promise<string>}
 */
async function canonicalDirectory(path) {
  let real
  try {
    real = await realpath(path)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
    if (code === 'ENOENT') throw new MigrateError('path/missing', '目录不存在：' + path, 404)
    throw new MigrateError('path/unreadable', '无法解析路径：' + path, 400)
  }
  const info = await stat(real)
  if (!info.isDirectory()) throw new MigrateError('path/not-directory', '不是文件夹：' + real, 400)
  return real
}

/**
 * 把文件夹改到新路径。只使用同卷 rename；跨盘拒绝，避免复制一半再删掉原件。
 * @param {string} from
 * @param {string} to
 * @returns {Promise<string>} 新路径的 realpath
 */
async function assertMoveDestination(from, to) {
  if (pathsEqual(from, to)) {
    throw new MigrateError('path/same', '新路径和当前工作区是同一个文件夹', 400)
  }
  if (isInside(from, to)) {
    throw new MigrateError('path/inside', '不能把文件夹移动到它自己里面', 400)
  }
  try {
    await stat(to)
    throw new MigrateError('path/exists', '目标路径已经存在：' + to, 409)
  } catch (error) {
    if (error instanceof MigrateError) throw error
    const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
    if (code !== 'ENOENT') throw new MigrateError('path/unreadable', '无法检查目标路径：' + to, 400)
  }
  const parent = win32.dirname(to)
  try {
    const parentInfo = await stat(parent)
    if (!parentInfo.isDirectory()) throw new MigrateError('path/not-directory', '目标的上一级不是文件夹：' + parent, 400)
  } catch (error) {
    if (error instanceof MigrateError) throw error
    throw new MigrateError('path/missing', '目标的上一级不存在：' + parent, 404)
  }
}

async function moveDirectory(from, to) {
  await assertMoveDestination(from, to)
  try {
    await rename(from, to)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
    if (code === 'EXDEV') {
      throw new MigrateError(
        'path/cross-volume',
        '目标在另一块磁盘上。请先在同一磁盘内迁移，或自己把文件夹移过去之后再用「设置新工作区」。',
        400,
      )
    }
    throw new MigrateError('path/move-failed', error instanceof Error ? error.message : String(error), 500)
  }
  return canonicalDirectory(to)
}

/**
 * @param {import('node:fs').PathLike} file
 * @param {(cwd: string) => string | undefined} mapFn
 * @returns {Promise<boolean>}
 */
async function rewriteLogFile(file, mapFn) {
  const buffer = await readFile(file)
  const name = win32.basename(String(file)).toLowerCase()
  if (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl.zst')) {
    const patched = await patchZstdBuffer(buffer, mapFn)
    if (!patched.changed) return false
    await replaceFile(String(file), patched.buffer)
    return true
  }
  if (name.endsWith('.jsonl')) {
    const patched = patchHeaderText(buffer.toString('utf8'), mapFn)
    if (!patched.changed) return false
    await replaceFile(String(file), Buffer.from(patched.text))
    return true
  }
  return false
}

/**
 * @param {string} file
 * @param {Buffer} contents
 */
async function replaceFile(file, contents) {
  const temp = file + '.migrate-' + randomBytes(4).toString('hex')
  await writeFile(temp, contents)
  try {
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * @param {string} root
 * @param {string} cwd
 * @param {string} id
 */
function sessionDirectory(root, cwd, id) {
  return win32.join(root, projectKey(cwd), encodeSegment(id))
}

/**
 * @param {object} ctx
 * @param {string} sessionId
 */
async function assertSessionIdle(ctx, sessionId) {
  const agents = ctx.get?.('agents') ?? ctx.agents
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (agent !== undefined && agent.status !== 'idle') {
    throw new MigrateError('session/busy', '有会话还在运行，请等它结束后再迁移：' + sessionId, 409)
  }
  if (typeof ctx.waterfall !== 'function') return
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  if (Array.isArray(activity) && activity.length > 0) {
    const kinds = activity.map((entry) => entry && entry.kind).filter((kind) => typeof kind === 'string')
    throw new MigrateError('session/busy', '有会话还有未结束的工作（' + (kinds.join(', ') || 'activity') + '）：' + sessionId, 409)
  }
}

/**
 * 改登记路径，并改写归入这个工作区的会话记录。
 * @param {object} ctx
 * @param {{ workspaceId: string, mode: 'move' | 'retarget', destination: string }} request
 */
export async function applyRelocation(ctx, request) {
  const registry = ctx.workspaceRegistry
  const workspace = registry.get(request.workspaceId)
  if (workspace === undefined) throw new MigrateError('workspace/missing', '找不到这个工作区', 404)
  const storedPath = workspace.path
  let from
  try {
    from = await canonicalDirectory(storedPath)
  } catch (error) {
    if (request.mode === 'move' || !(error instanceof MigrateError) || error.code !== 'path/missing') throw error
    from = win32.normalize(storedPath)
  }

  const sessionIds = Array.isArray(workspace.record?.sessionIds) ? workspace.record.sessionIds.slice() : []
  for (const sessionId of sessionIds) await assertSessionIdle(ctx, sessionId)

  const destination = win32.normalize(request.destination)
  let to
  if (request.mode === 'move') {
    await assertMoveDestination(from, destination)
    to = destination
  } else {
    try {
      await mkdir(destination, { recursive: true })
    } catch (error) {
      throw new MigrateError('path/create-failed', error instanceof Error ? error.message : String(error), 400)
    }
    to = await canonicalDirectory(destination)
    if (pathsEqual(from, to)) throw new MigrateError('path/same', '新路径和当前工作区是同一个文件夹', 400)
  }

  for (const other of registry.list()) {
    if (other.id === workspace.id) continue
    if (pathsEqual(other.path, to)) {
      throw new MigrateError('path/claimed', '已经有另一个工作区使用这个文件夹', 409)
    }
  }

  const persistence = ctx.sessionPersistence
  const root = persistence?.config?.root
  if (typeof root !== 'string' || root.length === 0) {
    throw new MigrateError('session/no-root', '找不到会话日志目录，已停止，没有改工作区登记', 500)
  }

  const mapFn = (cwd) => mapCwd(cwd, from, to, request.mode)
  const snapshots = await persistence.list()
  /** @type {{ id: string, fromDir: string, toDir: string }[]} */
  const movedDirs = []
  /** @type {{ file: string, bytes: Buffer }[]} */
  const originals = []
  let folderMoved = false
  let restorePaths = () => {}
  try {
    for (const snapshot of snapshots) {
      const cwd = snapshot?.header?.cwd
      if (typeof cwd === 'string' && mapFn(cwd) !== undefined) await assertSessionIdle(ctx, snapshot.header.id)
    }
    if (request.mode === 'move') {
      to = await moveDirectory(from, destination)
      folderMoved = true
    }
    for (const snapshot of snapshots) {
      const cwd = snapshot?.header?.cwd
      const next = typeof cwd === 'string' ? mapFn(cwd) : undefined
      if (next === undefined) continue
      const id = snapshot.header.id
      const fromDir = sessionDirectory(root, cwd, id)
      const toDir = sessionDirectory(root, next, id)
      let fromInfo
      try {
        fromInfo = await stat(fromDir)
      } catch {
        if (sessionIds.includes(id)) {
          throw new MigrateError('session/missing-log', '找不到会话记录，已停止：' + id, 409)
        }
        continue
      }
      if (!fromInfo.isDirectory()) continue
      if (!pathsEqual(fromDir, toDir)) {
        try {
          await stat(toDir)
          throw new MigrateError('session/collision', '新目录下已经有同名会话记录：' + id, 409)
        } catch (error) {
          if (error instanceof MigrateError) throw error
        }
        await mkdir(win32.dirname(toDir), { recursive: true })
        await rename(fromDir, toDir)
        movedDirs.push({ id, fromDir, toDir })
      }
      const dir = pathsEqual(fromDir, toDir) ? fromDir : toDir
      const names = await readdir(dir)
      for (const name of names) {
        const lower = name.toLowerCase()
        if (!lower.endsWith('.jsonl') && !lower.endsWith('.jsonl.zstd') && !lower.endsWith('.jsonl.zst')) continue
        const file = win32.join(dir, name)
        const bytes = await readFile(file)
        originals.push({ file, bytes })
        const changed = await rewriteLogFile(file, mapFn)
        if (!changed) originals.pop()
      }
    }

    restorePaths = rememberPaths(registry, snapshots, mapFn, to)
    if (typeof workspace.mutate !== 'function') {
      throw new MigrateError('workspace/no-mutate', '当前 Host 不能改工作区路径', 500)
    }
    await workspace.mutate((record) => ({ ...record, path: to }))
    retargetLiveSessions(ctx, mapFn)
  } catch (error) {
    restorePaths()
    await rollback(originals, movedDirs, folderMoved ? { from, to } : undefined)
    throw error instanceof MigrateError
      ? error
      : new MigrateError('migrate/failed', error instanceof Error ? error.message : String(error), 500)
  }

  return {
    workspaceId: workspace.id,
    mode: request.mode,
    from,
    to,
    sessions: originals.length,
  }
}

/**
 * 在改登记之前，让成员校验把这些会话认成新路径，避免 mutate 把它们剪掉。
 * @param {object} registry
 * @param {readonly { header?: { id?: string, cwd?: string } }[]} snapshots
 * @param {(cwd: string) => string | undefined} mapFn
 * @param {string} workspacePath
 */
function rememberPaths(registry, snapshots, mapFn, workspacePath) {
  const paths = registry.sessionPaths
  const undo = []
  if (paths !== undefined && typeof paths.set === 'function') {
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id
      const cwd = snapshot?.header?.cwd
      if (typeof id !== 'string' || typeof cwd !== 'string') continue
      const next = mapFn(cwd)
      if (next === undefined) continue
      undo.push({
        id,
        had: paths.has(id),
        path: paths.get(id),
        missing: registry.missingSessionPaths?.has?.(id) === true,
        invalid: registry.invalidSessionPaths?.get?.(id),
        header: registry.headers?.get?.(id),
      })
      paths.set(id, pathsEqual(next, workspacePath) ? workspacePath : next)
      registry.missingSessionPaths?.delete?.(id)
      registry.invalidSessionPaths?.delete?.(id)
      const header = registry.headers?.get?.(id)
      if (header && typeof header === 'object') registry.headers.set(id, { ...header, cwd: next })
    }
  }
  return () => {
    for (const item of undo.reverse()) {
      if (item.had) paths.set(item.id, item.path)
      else paths?.delete?.(item.id)
      if (item.missing) registry.missingSessionPaths?.add?.(item.id)
      if (item.invalid !== undefined) registry.invalidSessionPaths?.set?.(item.id, item.invalid)
      if (item.header !== undefined) registry.headers?.set?.(item.id, item.header)
    }
  }
}

/**
 * @param {object} ctx
 * @param {(cwd: string) => string | undefined} mapFn
 */
function retargetLiveSessions(ctx, mapFn) {
  const sessions = ctx.get?.('sessions') ?? ctx.sessions
  const list = typeof sessions?.list === 'function' ? sessions.list() : []
  for (const session of list) {
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string') continue
    const next = mapFn(cwd)
    if (next === undefined || next === cwd) continue
    try {
      session.header = { ...session.header, cwd: next }
    } catch {
      // 头被冻结时至少磁盘和注册表已经改完；重新打开会话会读到新目录。
    }
  }
}

/**
 * @param {{ file: string, bytes: Buffer }[]} originals
 * @param {{ fromDir: string, toDir: string }[]} movedDirs
 * @param {{ from: string, to: string } | undefined} folder
 */
async function rollback(originals, movedDirs, folder) {
  for (const item of originals.reverse()) {
    await writeFile(item.file, item.bytes).catch(() => undefined)
  }
  for (const item of movedDirs.reverse()) {
    await rename(item.toDir, item.fromDir).catch(() => undefined)
  }
  if (folder !== undefined) {
    await rename(folder.to, folder.from).catch(() => undefined)
  }
}

/**
 * @param {object} ctx
 */
export function apply(ctx) {
  ctx.connection.fetch.register({
    path: APPLY_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try {
        body = await readApplyRequest(request)
      } catch (error) {
        return error instanceof MigrateError
          ? fail(error.status, error.code, error.message)
          : fail(400, 'request/invalid', error instanceof Error ? error.message : String(error))
      }
      try {
        return ok(await enqueue(() => applyRelocation(ctx, body)))
      } catch (error) {
        if (error instanceof MigrateError) return fail(error.status, error.code, error.message)
        return fail(500, 'migrate/failed', error instanceof Error ? error.message : String(error))
      }
    },
  })
}
