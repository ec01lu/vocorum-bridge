// A prompt held for its turn (another conversation was running) is promised to
// the person, so it must be there after a bridge restart: a Briefing's Send is
// acknowledged as soon as it is held, and the hub does not give it again.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'

function stubHub() {
  const channels = []
  let n = 0
  return {
    getChannels: async () => channels,
    createChannel: async (_guild, body) => {
      const c = { id: String(100 + ++n), name: body.name, type: body.type, parent_id: body.parentId ?? null }
      channels.push(c)
      return c
    },
    listThreads: async () => [],
    setChannelPositions: async () => {},
  }
}

test('a held prompt is saved and is held again after a restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-pending-'))
  const home = path.join(root, 'h')
  fs.mkdirSync(path.join(home, 'data'), { recursive: true })
  const cfg = { hub: { stateDir: path.join(root, 'state') }, herdr: {}, homes: [{ name: 'h', path: home, firstmateChannel: 'firstmate' }] }
  const hub = stubHub()

  const first = new Bridge(cfg, { log: () => {} })
  first.loadState()
  first.hub = hub
  first.guildId = 'g'
  await first.reconcile()
  const st = first.homes.get('h')
  const held = { channelId: '222', text: 'About call: D1 yes.', files: [{ name: 'a.txt', path: '/tmp/a.txt' }], messageId: null, obligation: null, messageChannelId: null }
  st.pending.push(held)
  first.saveState()

  const second = new Bridge(cfg, { log: () => {} })
  assert.equal(second.loadState(), true)
  second.hub = hub
  second.guildId = 'g'
  await second.reconcile()
  assert.deepEqual(second.homes.get('h').pending, [held])
})
