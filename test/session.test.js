import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SessionReader, callSummary, lastTurnInfo, parseLine, readSession, tailSession } from '../src/session.js'

const line = (v) => JSON.stringify(v) + '\n'

test('parseLine reads a session header, assistant text, tool calls and a tool result', () => {
  assert.deepEqual(parseLine(JSON.stringify({ type: 'session', cwd: '/home/x' })), { type: 'session', cwd: '/home/x' })
  const a = parseLine(
    JSON.stringify({
      type: 'message',
      id: 'm1',
      message: {
        role: 'assistant',
        model: 'deepseek/high',
        stopReason: 'toolUse',
        content: [
          { type: 'text', text: 'Let me look.' },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls -la' } },
        ],
      },
    }),
  )
  assert.equal(a.role, 'assistant')
  assert.equal(a.text, 'Let me look.')
  assert.equal(a.model, 'deepseek/high')
  assert.equal(a.stopReason, 'toolUse')
  assert.equal(a.toolCalls[0].summary, 'ls -la')
  const r = parseLine(
    JSON.stringify({ type: 'message', id: 'm2', message: { role: 'toolResult', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'ok' }] } }),
  )
  assert.deepEqual([r.role, r.toolName, r.isError, r.text], ['toolResult', 'bash', false, 'ok'])
  const u = parseLine(JSON.stringify({ type: 'message', id: 'm3', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }))
  assert.equal(u.text, 'hi')
  assert.equal(parseLine('not json'), null)
})

test('callSummary folds each tool to one short line', () => {
  assert.equal(callSummary('bash', { command: 'echo  a   b' }), 'echo a b')
  assert.equal(callSummary('read', { path: '/a/b.js' }), '/a/b.js')
  assert.equal(callSummary('grep', { pattern: 'needle' }), 'needle')
  assert.equal(callSummary('weird', { a: 1 }), '{"a":1}')
  assert.equal(callSummary('weird', {}), '')
  const long = callSummary('bash', { command: 'x'.repeat(400) })
  assert.equal([...long].length, 240)
  assert.ok(long.endsWith('…'))
})

test('SessionReader follows a file from where it was when attached', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line({ type: 'session', cwd: '/home/x' }) + line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] } }))
  const reader = new SessionReader(file, { startAtEnd: true })
  assert.deepEqual(reader.read(), [])
  fs.appendFileSync(file, line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'new' }], stopReason: 'stop' } }))
  const got = reader.read()
  assert.equal(got.length, 1)
  assert.equal(got[0].text, 'new')
  assert.deepEqual(reader.read(), [])
})

test('SessionReader reads the whole file when asked, and resets when the file is replaced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line({ type: 'session', cwd: '/home/x' }) + line({ type: 'message', message: { role: 'user', content: 'hello' } }))
  const reader = readSession(file)
  assert.equal(reader.read().length, 2)
  assert.equal(reader.cwd, '/home/x')
  const other = path.join(dir, 't.jsonl')
  fs.writeFileSync(other, line({ type: 'session', cwd: '/home/y' }))
  fs.renameSync(other, file)
  assert.deepEqual(reader.read(), [])
})

test('SessionReader restarts from the top when the file shrinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line({ type: 'message', message: { role: 'assistant', content: 'one' } }) + line({ type: 'message', message: { role: 'assistant', content: 'two' } }))
  const reader = tailSession(file)
  assert.deepEqual(reader.read(), [])
  fs.writeFileSync(file, line({ type: 'message', message: { role: 'assistant', content: 'only' } }))
  const got = reader.read()
  assert.deepEqual(
    got.map((e) => e.text),
    ['only'],
  )
})

test('a missing session file does not throw; it attaches once it appears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  const reader = new SessionReader(file)
  assert.deepEqual(reader.read(), [])
  fs.writeFileSync(file, line({ type: 'message', message: { role: 'assistant', content: 'hi' } }))
  assert.deepEqual(reader.read(), [])
})

test('a line written in two parts is mirrored once, not lost', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line({ type: 'session', cwd: '/home/x' }))
  const reader = tailSession(file)
  const full = line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'the whole answer' }], stopReason: 'stop' } })
  const half = Math.floor(full.length / 2)
  fs.appendFileSync(file, full.slice(0, half))
  assert.deepEqual(reader.read(), [], 'half a line is not an entry')
  fs.appendFileSync(file, full.slice(half))
  const got = reader.read()
  assert.equal(got.length, 1)
  assert.equal(got[0].text, 'the whole answer')
})

test('a multi-byte character split across two reads survives', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  const bytes = Buffer.from(line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'café ☕ done' }], stopReason: 'stop' } }), 'utf8')
  const cut = bytes.indexOf(Buffer.from('☕', 'utf8')) + 1
  fs.writeFileSync(file, bytes.subarray(0, cut))
  const reader = new SessionReader(file, { startAtEnd: false })
  assert.deepEqual(reader.read(), [])
  fs.appendFileSync(file, bytes.subarray(cut))
  const got = reader.read()
  assert.equal(got.length, 1)
  assert.equal(got[0].text, 'café ☕ done')
})

test('lastTurnInfo says whether a turn is still open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-sess-'))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line({ type: 'session', cwd: '/home/x' }) + line({ type: 'message', message: { role: 'user', content: 'hello' } }))
  let info = lastTurnInfo(file)
  assert.equal(info.last.role, 'user')
  assert.equal(info.lastUser.text, 'hello')
  fs.appendFileSync(file, line({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }], stopReason: 'toolUse' } }))
  info = lastTurnInfo(file)
  assert.equal(info.last.role, 'assistant')
  assert.equal(info.last.stopReason, 'toolUse')
  assert.equal(info.lastUser.text, 'hello')
  fs.appendFileSync(file, line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } }))
  info = lastTurnInfo(file)
  assert.equal(info.last.stopReason, 'stop')
})
