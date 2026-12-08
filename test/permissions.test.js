// Who may drive the bot, and the busy signal: both are visible behaviour, so
// both follow Kimaki rather than the bridge's older "owner only" rule.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge, memberMayDrive } from '../src/bridge.js'

const roles = new Map([
  ['r-admin', { name: 'Admin', permissions: '8' }],
  ['r-manage', { name: 'Mod', permissions: '32' }],
  ['r-kimaki', { name: 'Kimaki', permissions: '0' }],
  ['r-no', { name: 'No-Kimaki', permissions: '0' }],
  ['r-plain', { name: 'Member', permissions: '0' }],
])

test('permission follows Kimaki\'s memberCanUseKimaki', () => {
  const base = { ownerId: 'owner', userId: 'u', isBot: false, roles }
  assert.equal(memberMayDrive({ ...base, userId: 'owner' }), true, 'the owner')
  assert.equal(memberMayDrive({ ...base, roleIds: ['r-admin'] }), true, 'Administrator')
  assert.equal(memberMayDrive({ ...base, roleIds: ['r-manage'] }), true, 'Manage Server')
  assert.equal(memberMayDrive({ ...base, roleIds: ['r-kimaki'] }), true, 'a Kimaki role')
  assert.equal(memberMayDrive({ ...base, roleIds: ['r-plain'] }), false, 'a plain member')
  assert.equal(memberMayDrive({ ...base, roleIds: ['r-kimaki', 'r-no'] }), false, 'no-kimaki always denies')
  assert.equal(memberMayDrive({ ...base, isBot: true, roleIds: ['r-admin'] }), false, 'another bot needs the Kimaki role')
  assert.equal(memberMayDrive({ ...base, isBot: true, roleIds: ['r-kimaki'] }), true, 'a bot with the Kimaki role')
})

test('a refused knowledge update backs off instead of retrying every poll', async () => {
  const calls = []
  const bridge = new Bridge({ hub: {}, herdr: {}, homes: [] })
  bridge.cfg = { pi: { agentDir: '/nonexistent' } }
  bridge.hub = { userId: 'bot', editMessage: async () => { calls.push('edit'); throw new Error('403 Forbidden') }, sendMessage: async () => { calls.push('send'); throw new Error('403 Forbidden') } }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-kb-'))
  fs.mkdirSync(path.join(home, 'data'))
  fs.writeFileSync(path.join(home, 'data', 'captain.md'), '# Captain\n')
  const st = { home: { name: 'lab', path: home }, knowledgeChannelId: 'k', knowledgeStamp: null, knowledgeMessageIds: {}, knowledgeAdopted: true, knowledgeRetryAt: 0, knowledgeAttempts: 0, log: () => {} }
  bridge.homes.set('h', st)
  await bridge.refreshKnowledge(st)
  const afterFirst = calls.length
  assert.ok(afterFirst > 0, 'the first attempt runs')
  // Every poll inside the backoff window is skipped.
  for (let i = 0; i < 20; i++) await bridge.refreshKnowledge(st)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls.length, afterFirst, 'no retry storm during the backoff')
  assert.ok(st.knowledgeRetryAt > Date.now(), 'a retry time is set')
  fs.rmSync(home, { recursive: true, force: true })
})

test('typing is pulsed for a busy conversation and throttled like Kimaki\'s 7s', async () => {
  const calls = []
  const bridge = new Bridge({ hub: {}, herdr: {}, homes: [] })
  bridge.hub = { typing: async (id) => calls.push(id) }
  const st = { typingAt: new Map(), firstmateChannelId: 'c1', turn: null, currentChannelId: null }

  await bridge.pulseTyping(st, 'c1', true)
  await bridge.pulseTyping(st, 'c1', true)
  assert.equal(calls.length, 2, 'a forced pulse always sends')

  // Not busy: the poll leaves the indicator alone.
  await bridge.pulseTypingIfBusy(st)
  const before = calls.length
  await bridge.pulseTypingIfBusy(st)
  assert.equal(calls.length, before, 'idle posts no typing')

  // Busy through an open turn, and throttled inside 6.5s.
  st.turn = { channelId: 'c1' }
  st.currentChannelId = 'c1'
  st.typingAt.set('c1', Date.now())
  await bridge.pulseTypingIfBusy(st)
  assert.equal(calls.length, before, 'a second pulse inside the window is skipped')
})
