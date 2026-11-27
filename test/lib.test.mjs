import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'

import {
  isInside,
  mapCwd,
  patchHeaderText,
  patchZstdBuffer,
  projectKey,
  pathsEqual,
  scanZstdFrames,
} from '../lib.js'
import { readApplyRequest, MigrateError } from '../index.js'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

test('project key matches the on-disk session folder', () => {
  assert.equal(projectKey('C:\\Work\\demo'), '--C-Work-demo--')
  // 非 ASCII 目录名按 UTF-16 码点编码成 ~XXXX，编码规则要和持久化后端一致
  assert.equal(projectKey('D:\\示例\\工作区'), '--D-~793A~4F8B-~5DE5~4F5C~533A--')
})

test('retarget only rewrites the workspace root', () => {
  const from = 'D:\\Work\\app'
  const to = 'E:\\Next\\app'
  assert.equal(mapCwd('D:/work/app', from, to, 'retarget'), to)
  assert.equal(mapCwd('D:\\Work\\app\\pkg', from, to, 'retarget'), undefined)
})

test('move rewrites the root and descendants', () => {
  const from = 'D:\\Work\\app'
  const to = 'D:\\Archive\\app'
  assert.equal(mapCwd(from, from, to, 'move'), to)
  assert.equal(mapCwd('D:\\Work\\app\\pkg', from, to, 'move'), 'D:\\Archive\\app\\pkg')
  assert.equal(mapCwd('D:\\Work\\other', from, to, 'move'), undefined)
  assert.equal(isInside(from, 'D:\\Work\\application'), false)
})

test('paths ignore case and trailing slashes', () => {
  assert.equal(pathsEqual('D:\\Work\\App\\', 'd:/work/app'), true)
})

test('header line keeps the rest of the frame', () => {
  const text = '{"version":4,"id":"session-1","cwd":"D:\\\\Work\\\\app"}\n{"seq":1}\n'
  const patched = patchHeaderText(text, (cwd) => cwd.replace('Work', 'Archive'))
  assert.equal(patched.changed, true)
  const [head, event] = patched.text.split('\n')
  assert.equal(JSON.parse(head).cwd, 'D:\\Archive\\app')
  assert.equal(JSON.parse(head).id, 'session-1')
  assert.equal(event, '{"seq":1}')
})

test('zstd header frame round-trips and leaves later frames in place', async () => {
  const header = Buffer.from('{"cwd":"D:\\\\Old","id":"s"}\n')
  const event = Buffer.from('{"seq":1}\n')
  const input = Buffer.concat([await compress(header, checksum), await compress(event, checksum)])
  const patched = await patchZstdBuffer(input, () => 'D:\\New')
  assert.equal(patched.changed, true)
  const frames = scanZstdFrames(patched.buffer).frames
  assert.equal(frames.length, 2)
  const head = JSON.parse((await decompress(patched.buffer.subarray(frames[0].start, frames[0].end))).toString())
  const body = (await decompress(patched.buffer.subarray(frames[1].start, frames[1].end))).toString()
  assert.equal(head.cwd, 'D:\\New')
  assert.equal(body, '{"seq":1}\n')
})

test('request reader rejects a relative destination', async () => {
  const request = new Request('http://127.0.0.1/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'w', mode: 'retarget', destination: 'relative' }),
  })
  await assert.rejects(readApplyRequest(request), (error) => {
    assert.ok(error instanceof MigrateError)
    assert.equal(error.code, 'request/invalid-destination')
    return true
  })
})

test('temp dir can be created for future file tests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-migrate-'))
  await rm(root, { recursive: true, force: true })
})

