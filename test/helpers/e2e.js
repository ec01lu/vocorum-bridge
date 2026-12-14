// A real bridge on a throwaway hub, with a stand-in herdr and a session file the
// test writes Pi's entries to: the same set-up the protocol tests share. The
// bot is minted under the home's own name, so the hub maps the category to the
// bridge's machine. Nothing here touches a live hub, home or firstmate.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../../src/bridge.js'
import { startThrowawayHub, makeHome } from './hub.js'
import { startFakeHerdr, fakePane, screen } from './fake-herdr.js'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(fn, { timeout = 10_000, every = 50, what = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

export const line = (v) => JSON.stringify(v) + '\n'

export function userEntry(text, ts = Date.now()) {
  return line({ type: 'message', id: `u${Math.random().toString(36).slice(2)}`, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts } })
}

export function assistantEntry({ text = null, tool = null, stopReason = 'stop', ts = null, errorMessage = null } = {}) {
  const content = []
  if (text) content.push({ type: 'text', text })
  if (tool) content.push({ type: 'toolCall', id: tool.id ?? 'c1', name: tool.name ?? 'bash', arguments: tool.arguments ?? { command: 'true' } })
  const at = ts ?? Date.now()
  return line({
    type: 'message',
    id: `a${Math.random().toString(36).slice(2)}`,
    timestamp: at,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      stopReason,
      errorMessage,
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
      thinkingLevel: 'high',
      timestamp: at,
      content,
    },
  })
}

export async function startEnv({ machine = 'firstmate-home', extraHome = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-proto-'))
  const hub = await startThrowawayHub()
  const bot = await hub.mintBot(machine)
  const owner = hub.owner()
  await owner.signIn()
  const home = makeHome(root)
  const agentDir = path.join(root, 'pi-agent')
  fs.mkdirSync(agentDir, { recursive: true })
  const sessionFile = path.join(root, 'session.jsonl')
  fs.writeFileSync(sessionFile, line({ type: 'session', version: 3, id: 'sess-proto', cwd: home }))
  const fake = await startFakeHerdr()
  fake.addPane(fakePane({ paneId: 'default:w1:p1', cwd: home, sessionPath: sessionFile }))
  fake.setScreen('default:w1:p1', screen())
  const cfg = {
    hub: { tokenFile: bot.file, guild: 'Home', stateDir: hub.root },
    herdr: { socket: fake.socket, pollMs: 100, reconcileMs: 1000 },
    pi: { agentDir },
    botEnv: { token: bot.secret, appId: bot.env.KIMAKI_GATEWAY_APP_ID, baseUrl: hub.api, gatewayUrl: hub.api.replace(/^http/, 'ws') },
    homes: [
      {
        name: machine,
        path: home,
        firstmateChannel: 'firstmate',
        projectsFile: path.join(home, 'data', 'projects.md'),
        projectsDir: path.join(home, 'projects'),
        ...extraHome,
      },
    ],
  }
  const logs = []
  const bridges = []
  const env = {
    root,
    hub,
    bot,
    owner,
    home,
    sessionFile,
    fake,
    cfg,
    logs,
    machine,
    async startBridge(config = cfg) {
      const bridge = new Bridge(config, { log: (...a) => logs.push(a.join(' ')) })
      bridges.push(bridge)
      await bridge.start()
      return bridge
    },
    async channel(name) {
      const channels = await hub.bot(bot.secret).channels(hub.config.guildId)
      const category = channels.find((c) => c.type === 4 && c.name === machine)
      return channels.find((c) => c.type === 0 && c.parent_id === category?.id && c.name === name) ?? null
    },
    async messages(channelId, limit = 100) {
      return (await owner.messages(channelId, limit)).messages
    },
    async threadFor(channelId, name) {
      return (await hub.bot(bot.secret).threads(channelId)).find((t) => t.name === name) ?? null
    },
    // A conversation thread that is running a turn, as Pi's session records it.
    async openTurn(channelName, nameSeed, { project = channelName } = {}) {
      const channel = await env.channel(channelName)
      const before = fake.prompts.length
      await owner.send(channel.id, nameSeed)
      await waitFor(() => fake.prompts.length > before, { what: `the prompt for ${nameSeed}` })
      const thread = await waitFor(() => env.threadFor(channel.id, nameSeed), { what: 'the thread' })
      fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
      fs.appendFileSync(sessionFile, assistantEntry({ text: `Working on ${nameSeed}.`, tool: {}, stopReason: 'toolUse' }))
      await waitFor(async () => (await env.messages(thread.id)).some((m) => m.content === `Working on ${nameSeed}.`), { what: 'the running turn' })
      return { channel, thread, project }
    },
    // Pi records every typed prompt before it answers; close it (aborted) so
    // the next prompt is not held behind a turn that never ends.
    async closeLastPrompt() {
      fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
      fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
      await sleep(400)
    },
    finishTurn(text = 'Finished.') {
      fs.appendFileSync(sessionFile, assistantEntry({ text, ts: Date.now() }))
    },
    async stop() {
      for (const b of bridges) await b.stop().catch(() => {})
      await fake.stop().catch(() => {})
      await hub.stop().catch(() => {})
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
  return env
}
