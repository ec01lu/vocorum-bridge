// Recovery paths, against a throwaway hub and a stand-in herdr: herdr down at
// start and coming up later, a herdr restart, a hub outage while firstmate
// answers, a message sent while the bridge itself is down, and a wedged herdr
// prompt that must tell the owner instead of swallowing the message.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'
import { startThrowawayHub, makeHome } from './helpers/hub.js'
import { startFakeHerdr, fakePane, screen } from './helpers/fake-herdr.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, { timeout = 10000, every = 100, what = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-res-'))
const socketPath = path.join(root, 'herdr.sock')
let hub
let bot
let owner
let home
let sessionFile
let fake
let bridge
let cfg
const logs = []
const bridges = []

function line(v) {
  return JSON.stringify(v) + '\n'
}

function assistantEntry(text, stopReason = 'stop') {
  return line({ type: 'message', timestamp: Date.now(), message: { role: 'assistant', model: 'test/model', stopReason, timestamp: Date.now(), content: [{ type: 'text', text }] } })
}

function userEntry(text) {
  return line({ type: 'message', timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } })
}

// Pi records every typed prompt before it answers; close it so the next test starts idle.
// The bridge is connected, nothing is waiting in the outbox and the live
// session is idle: every later assertion can rely on a settled pipeline.
async function settled() {
  await waitFor(() => bridge.hub?.ws?.readyState === 1, { what: 'the hub socket', timeout: 20_000 })
  await waitFor(() => bridge.outbox.length === 0, { what: 'the outbox to drain', timeout: 20_000 })
  await waitFor(
    () => {
      const st = [...bridge.homes.values()][0]
      return st && !st.currentChannelId && !st.turn && !st.awaiting
    },
    { what: 'an idle session', timeout: 20_000 },
  )
}

// Finish the delivered prompt in the session and wait until the bridge is idle,
// rather than sleeping a fixed time: the next test's message must not be held
// behind this turn (the one live session is serialised).
async function closeLastPrompt() {
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry('', 'aborted'))
  await waitFor(
    () => {
      const st = [...bridge.homes.values()][0]
      return st && !st.currentChannelId && !st.turn && !st.awaiting
    },
    { what: 'the session to go idle', timeout: 15_000 },
  )
}

function makeCfg() {
  return {
    hub: { tokenFile: bot.file, guild: 'Home', stateDir: hub.root },
    herdr: { socket: socketPath, pollMs: 100, timeoutMs: 600 },
    botEnv: {
      token: bot.secret,
      appId: bot.env.KIMAKI_GATEWAY_APP_ID,
      baseUrl: hub.api,
      gatewayUrl: hub.api.replace(/^http/, 'ws'),
    },
    homes: [
      {
        name: 'firstmate-home',
        path: home,
        firstmateChannel: 'firstmate',
        projectsFile: path.join(home, 'data', 'projects.md'),
        projectsDir: path.join(home, 'projects'),
        extraChannels: [],
      },
    ],
  }
}

before(async () => {
  hub = await startThrowawayHub()
  bot = await hub.mintBot('vocorum-bridge')
  owner = hub.owner()
  await owner.signIn()
  home = makeHome(root)
  sessionFile = path.join(root, 'session.jsonl')
  fs.writeFileSync(sessionFile, line({ type: 'session', cwd: home }))
  cfg = makeCfg()
})

after(async () => {
  for (const b of bridges) await b.stop().catch(() => {})
  if (fake) await fake.stop().catch(() => {})
  if (hub) await hub.stop().catch(() => {})
  fs.rmSync(root, { recursive: true, force: true })
})

async function startBridge() {
  const b = new Bridge(cfg, { log: (...a) => logs.push(a.join(' ')) })
  bridges.push(b)
  await b.start()
  return b
}

async function channel(name) {
  const channels = await hub.bot(bot.secret).channels(hub.config.guildId)
  return channels.find((c) => c.type === 0 && c.name === name) ?? null
}

async function messages(channelId) {
  return (await owner.messages(channelId)).messages
}

test('the bridge starts without herdr, then picks it up when it appears', async () => {
  assert.equal(fs.existsSync(socketPath), false, 'herdr is not up yet')
  bridge = await startBridge()
  assert.ok(logs.some((l) => /did not answer yet|not found/.test(l)), 'the missing herdr is reported, not fatal')
  const alpha = await channel('alpha')
  assert.ok(alpha, 'the layout was built without herdr')

  fake = await startFakeHerdr({ socket: socketPath })
  fake.addPane(fakePane({ paneId: 'default:w1:p1', cwd: home, sessionPath: sessionFile }))
  fake.setScreen('default:w1:p1', screen())
  await waitFor(() => bridge.herdr, { what: 'herdr rediscovery' })

  await owner.send(alpha.id, 'delivered after herdr came up')
  await waitFor(() => fake.prompts.some((p) => /delivered after herdr came up/.test(p.text)), { what: 'delivery after rediscovery' })
  await closeLastPrompt()
})

test('a herdr restart is recovered without a bridge restart', async () => {
  fake.dropConnections()
  await new Promise((r) => fake.stop().then(r))
  await sleep(300)
  fake = await startFakeHerdr({ socket: socketPath })
  fake.addPane(fakePane({ paneId: 'default:w1:p1', cwd: home, sessionPath: sessionFile }))
  fake.setScreen('default:w1:p1', screen())
  await waitFor(() => bridge.herdr && logs.filter((l) => /herdr connected at/.test(l)).length >= 2, { what: 'herdr reconnection', timeout: 20_000 })
  const alpha = await channel('alpha')
  await owner.send(alpha.id, 'delivered after a herdr restart')
  await waitFor(() => fake.prompts.some((p) => /delivered after a herdr restart/.test(p.text)), { what: 'delivery after the herdr restart' })
  await closeLastPrompt()
})

test('a reply written while the hub is down is posted when it returns', async () => {
  const fm = await channel('firstmate')
  const before = fake.prompts.length
  await owner.send(fm.id, 'a question before the outage')
  await waitFor(() => fake.prompts.length > before, { what: 'the prompt' })
  const thread = await waitFor(async () => {
    const r = await hub.bot(bot.secret).req('GET', `/guilds/${hub.config.guildId}/threads/active`)
    return (r.threads ?? []).find((t) => t.name === 'a question before the outage') ?? null
  }, { what: 'the thread' })
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  await hub.stop()
  await sleep(200)
  // Pi answers while the bridge cannot post; the offset makes it replay after.
  fs.appendFileSync(sessionFile, assistantEntry('An answer during the outage.'))
  await sleep(1200)
  await hub.restart()
  await owner.signIn()
  await waitFor(async () => (await messages(thread.id)).some((m) => /An answer during the outage\./.test(m.content)), {
    timeout: 20000,
    what: 'the answer in its thread',
  })
})

test('the bridge waits for the hub instead of exiting when it starts first', async () => {
  // Both units start together at WSL boot: the bridge must wait, not fail.
  await hub.stop()
  const waiting = []
  const early = new Bridge(cfg, { log: (...a) => waiting.push(a.join(' ')) })
  bridges.push(early)
  const started = early.start()
  await waitFor(() => waiting.some((l) => /did not answer yet/.test(l)), { what: 'the waiting line' })
  await hub.restart()
  await started
  assert.ok(waiting.some((l) => /gateway connected/.test(l)))
  // Only one bridge may drive the home: a second one would open the same
  // threads and post the same answers twice.
  await early.stop()
})

test('a message sent while the bridge is down is delivered when it starts', async () => {
  const alpha = await channel('alpha')
  await bridge.stop()
  await owner.send(alpha.id, 'sent while the bridge was down')
  bridge = await startBridge()
  await waitFor(() => fake.prompts.some((p) => /sent while the bridge was down/.test(p.text)), { what: 'catch-up delivery' })
  await closeLastPrompt()
  await settled()
})

test('a wedged herdr prompt says so in the channel instead of swallowing the message', async () => {
  const alpha = await channel('alpha')
  await settled()
  fake.holdPrompts(true)
  const count = (await messages(alpha.id)).length
  await owner.send(alpha.id, 'this prompt will hang')
  // The message opens its thread; the refusal lands there, in Kimaki's error line.
  const thread = await waitFor(async () => {
    const r = await hub.bot(bot.secret).req('GET', `/guilds/${hub.config.guildId}/threads/active`)
    return (r.threads ?? []).find((t) => t.name === 'this prompt will hang') ?? null
  }, { what: 'the thread' })
  const all = await waitFor(async () => {
    const msgs = await messages(thread.id)
    return msgs.some((m) => /herdr did not take the message/.test(m.content)) ? msgs : null
  }, { what: 'the timeout note', timeout: 20_000 })
  assert.ok(all.some((m) => m.content.startsWith('-# ✗ herdr did not take the message')))
  assert.ok(!(await messages(alpha.id)).some((m) => m.author.bot), 'the channel keeps only the launcher message')
  fake.releasePrompts()
  fake.holdPrompts(false)
})
