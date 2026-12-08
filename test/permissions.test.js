// Who may drive the bot, and the busy signal: both are visible behaviour, so
// both follow Kimaki rather than the bridge's older "owner only" rule.
import assert from 'node:assert/strict'
import { test } from 'node:test'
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
