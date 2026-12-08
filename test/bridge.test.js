// End-to-end against a throwaway hub and a stand-in herdr: the category and its
// channels, the read-only knowledge view, one thread per message, Kimaki's
// lines (text per step, tool lines, footer, error, banner), typing and the
// Overview state, the queue and its acks, /abort, attachments, worker lines,
// and the restructure. Nothing here touches the live hub, a real home or a
// real firstmate.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'
import { restructure } from '../src/restructure.js'
import { startThrowawayHub, makeHome } from './helpers/hub.js'
import { startFakeHerdr, fakePane, screen } from './helpers/fake-herdr.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(fn, { timeout = 8000, every = 50, what = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-e2e-'))
let hub
let bot
let owner
let home
let sessionFile
let fake
let bridge
let cfg
let agentDir
const logs = []
const bridges = []

function line(v) {
  return JSON.stringify(v) + '\n'
}

// A Pi assistant step, as the session file records it: one complete message
// per model step, with its tool calls and usage.
function assistantEntry({ text = null, tool = null, stopReason = 'stop', id = null, ts = null, errorMessage = null, model = 'claude-sonnet-5-5', provider = 'anthropic', usage = null } = {}) {
  const content = []
  if (text) content.push({ type: 'text', text })
  if (tool) content.push({ type: 'toolCall', id: tool.id ?? 'c1', name: tool.name ?? 'bash', arguments: tool.arguments ?? { command: 'true' } })
  return line({
    type: 'message',
    id: id ?? `a${Math.random().toString(36).slice(2)}`,
    timestamp: ts ?? Date.now(),
    message: {
      role: 'assistant',
      multi: undefined,
      model,
      provider,
      stopReason,
      errorMessage,
      usage: usage ?? { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
      thinkingLevel: 'high',
      timestamp: ts ?? Date.now(),
      content,
    },
  })
}

function toolResult({ id, isError = false, text = 'ok', name = 'bash' }) {
  return line({ type: 'message', id: `r${Math.random().toString(36).slice(2)}`, timestamp: Date.now(), message: { role: 'toolResult', toolCallId: id, toolName: name, isError, content: [{ type: 'text', text }] } })
}

function userEntry(text) {
  return line({ type: 'message', id: `u${Math.random().toString(36).slice(2)}`, timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } })
}

function makeCfg() {
  return {
    hub: { tokenFile: bot.file, guild: 'Home', stateDir: hub.root },
    herdr: { socket: fake.socket, pollMs: 100, reconcileMs: 1000 },
    pi: { agentDir },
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
        extraChannels: [{ name: 'game-dev', folder: path.join(root, 'game-dev-folder'), project: false, moveExisting: true }],
      },
    ],
  }
}

function writeConfig() {
  fs.writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({
      hub: { tokenFile: bot.file, guild: 'Home', stateDir: hub.root },
      herdr: { socket: fake.socket, pollMs: 100, reconcileMs: 1000 },
      pi: { agentDir },
      homes: [
        {
          ...makeCfg().homes[0],
          projectsFile: 'data/projects.md',
          projectsDir: 'projects',
          extraChannels: [{ name: 'game-dev', folder: path.join(root, 'game-dev-folder'), project: false, moveExisting: true }],
        },
      ],
    }),
  )
  cfg = makeCfg()
}

before(async () => {
  hub = await startThrowawayHub()
  bot = await hub.mintBot('vocorum-bridge')
  owner = hub.owner()
  await owner.signIn()
  home = makeHome(root)
  agentDir = path.join(root, 'pi-agent')
  fs.mkdirSync(agentDir, { recursive: true })
  fs.writeFileSync(
    path.join(agentDir, 'models-store.json'),
    JSON.stringify({ anthropic: { models: [{ id: 'claude-sonnet-5-5', contextWindow: 100_000 }] } }),
  )
  sessionFile = path.join(root, 'session.jsonl')
  fs.writeFileSync(sessionFile, line({ type: 'session', version: 3, id: 'sess-test-1', cwd: home }) + line({ type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-5-5' }))
  fake = await startFakeHerdr()
  fake.addPane(fakePane({ paneId: 'default:w1:p1', cwd: home, sessionPath: sessionFile }))
  fake.setScreen('default:w1:p1', screen())
  writeConfig()

  // The pre-bridge layout the captain approved removing: two categories with
  // their channels, one of them holding game-dev's history, a voice channel,
  // the old names, the default general, and one channel nobody planned.
  const guild = hub.config.guildId
  const bc = hub.bot(bot.secret)
  const kimakiCat = await bc.createChannel(guild, { name: 'Kimaki old-machine', type: 4 })
  for (const name of ['kimaki', 'herdr-board', 'report-hub']) {
    await bc.createChannel(guild, { name, type: 0, parentId: kimakiCat.id })
  }
  const gameDev = await bc.createChannel(guild, { name: 'game-dev', type: 0, parentId: kimakiCat.id })
  await bc.createThread(gameDev.id, 'arena')
  await owner.send(gameDev.id, 'game dev history that must survive the move')
  const testCat = await bc.createChannel(guild, { name: 'test', type: 4 })
  await bc.createChannel(guild, { name: 'Kimaki voice old-machine', type: 2, parentId: testCat.id })
})

after(async () => {
  for (const b of bridges) await b.stop().catch(() => {})
  if (fake) await fake.stop().catch(() => {})
  if (hub) await hub.stop().catch(() => {})
  fs.rmSync(root, { recursive: true, force: true })
})

async function startBridge(c) {
  bridge = new Bridge(c ?? cfg, { log: (...a) => logs.push(a.join(' ')) })
  bridges.push(bridge)
  await bridge.start()
  await waitFor(async () => (await layout()).category !== null, { what: 'category' })
  return bridge
}

async function layout() {
  const channels = await hub.bot(bot.secret).channels(hub.config.guildId)
  const category = channels.find((c) => c.type === 4 && c.name === 'firstmate-home') ?? null
  return { channels, category }
}

async function channel(name) {
  const { channels, category } = await layout()
  return channels.find((c) => c.type === 0 && c.parent_id === category?.id && c.name === name) ?? null
}

async function messages(channelId) {
  return (await owner.messages(channelId)).messages
}

async function overview() {
  return owner.req('GET', '/client/overview')
}

async function stateOf(threadId) {
  const o = await overview()
  return o.sessions?.find((s) => s.id === threadId)?.state ?? null
}

// The thread a channel message opened, newest first.
async function threadsOf(channelId) {
  return hub.bot(bot.secret).threads(channelId)
}

async function threadFor(channelId, name) {
  return (await threadsOf(channelId)).find((t) => t.name === name) ?? null
}

test('the category, its channels and the read-only knowledge view exist', async () => {
  await startBridge()
  const { category } = await layout()
  assert.ok(category, 'category firstmate-home')
  const names = (await hub.bot(bot.secret).channels(hub.config.guildId))
    .filter((c) => c.parent_id === category.id && c.type === 0)
    .map((c) => c.name)
    .sort()
  assert.deepEqual(names, ['alpha', 'beta', 'firstmate', 'game-dev', 'knowledge'])
  const knowledge = await channel('knowledge')
  await waitFor(async () => (await messages(knowledge.id)).length >= 3, { what: 'knowledge messages' })
  const all = await messages(knowledge.id)
  assert.match(all.map((m) => m.content).join('\n'), /Preferences - data\/captain\.md/)
  assert.match(all.map((m) => m.content).join('\n'), /Prefers short answers/)
  assert.match(all.map((m) => m.content).join('\n'), /lab-skill - A test skill\./)
})

test('a channel message opens a thread named after it and answers there', async () => {
  const alpha = await channel('alpha')
  const before = fake.prompts.length
  await owner.send(alpha.id, 'what is the state of alpha?')
  await waitFor(() => fake.prompts.length > before, { what: 'a prompt' })
  const prompt = fake.prompts.at(-1)
  assert.equal(prompt.target, 'default:w1:p1')
  const thread = await waitFor(() => threadFor(alpha.id, 'what is the state of alpha?'), { what: 'the thread' })
  assert.match(prompt.text, new RegExp(`^\\[vocorum channel=${thread.id} #alpha thread "what is the state of alpha\\?" · project alpha`))
  assert.match(prompt.text, /what is the state of alpha\?$/)
  // The channel itself is only the launcher: the bridge posts no reply there.
  assert.ok(!(await messages(alpha.id)).some((m) => m.author.bot), 'no bot reply in the channel')
})

test('a turn is mirrored as Kimaki\'s lines: text per step, tool line, footer', async () => {
  const alpha = await channel('alpha')
  const thread = await threadFor(alpha.id, 'what is the state of alpha?')
  const startedAt = Date.now()
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Checking the build.', tool: {}, stopReason: 'toolUse', ts: startedAt }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Checking the build.'), { what: 'the step text' })
  const tool = await waitFor(async () => (await messages(thread.id)).find((m) => m.content.trim().startsWith('-# ┣ shell')), { what: 'a tool line' })
  assert.equal(tool.content.trim(), '-# ┣ shell _true_')
  // The hub sees a tool-only last message until the turn ends: Overview is busy.
  assert.equal(await stateOf(thread.id), 'busy')

  fs.appendFileSync(sessionFile, toolResult({ id: 'c1' }))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'It is clean.', ts: startedAt + 15_000, usage: { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 31_000 } }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'It is clean.'), { what: 'the answer' })
  const footer = await waitFor(async () => (await messages(thread.id)).find((m) => /^-# \*.*⋅.*%/.test(m.content)), { what: 'the footer' })
  assert.equal(footer.content, '-# *15s ⋅ 31% ⋅ claude-sonnet-5-5*')
  await waitFor(async () => (await stateOf(thread.id)) === 'done', { what: 'the done state' })
})

test('read and search tools stay hidden, edits and failures get their lines', async () => {
  const beta = await channel('beta')
  await owner.send(beta.id, 'edit the file')
  await waitFor(() => /edit the file$/.test(fake.prompts.at(-1).text), { what: 'the beta prompt' })
  const thread = await waitFor(() => threadFor(beta.id, 'edit the file'), { what: 'the beta thread' })
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Looking.', tool: { id: 't1', name: 'read', arguments: { path: '/x/y.js' } }, stopReason: 'toolUse' }))
  fs.appendFileSync(sessionFile, toolResult({ id: 't1', name: 'read' }))
  fs.appendFileSync(
    sessionFile,
    assistantEntry({
      tool: { id: 't2', name: 'edit', arguments: { path: '/x/y.js', edits: [{ oldText: 'a\nb', newText: 'a\nB' }] } },
      stopReason: 'toolUse',
    }),
  )
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.includes('edit *y.js*')), { what: 'the edit line' })
  const all = (await messages(thread.id)).map((m) => m.content)
  assert.ok(all.includes('\n-# ◼︎ edit *y.js* (+1-1)'), all.join('\n---\n'))
  assert.ok(!all.some((m) => m.includes('read')), 'a read gets no line')

  fs.appendFileSync(sessionFile, toolResult({ id: 't2', name: 'edit', isError: true, text: 'oldText not found\nmore' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.includes('⨯')), { what: 'the failure line' })
  assert.ok((await messages(thread.id)).some((m) => m.content.trim() === '-#  ⨯  edit _oldText not found_'))
})

test('a failed run posts the error line and no footer', async () => {
  const beta = await channel('beta')
  const thread = await threadFor(beta.id, 'edit the file')
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'error', errorMessage: 'rate limit reached' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === '-# ✗ rate limit reached'), { what: 'the error line' })
  assert.ok(!(await messages(thread.id)).some((m) => /^-# \*.*%/.test(m.content)), 'no footer after an error')
})

test('an interrupted run posts no footer', async () => {
  const beta = await channel('beta')
  await owner.send(beta.id, 'another question')
  await waitFor(() => /another question$/.test(fake.prompts.at(-1).text), { what: 'the prompt' })
  const thread = await waitFor(() => threadFor(beta.id, 'another question'), { what: 'the thread' })
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Partial.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Partial.'), { what: 'the partial answer' })
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(600)
  assert.ok(!(await messages(thread.id)).some((m) => /^-# \*.*%/.test(m.content)))
  assert.ok(!(await messages(thread.id)).some((m) => m.content.includes('✗')))
})

test('a message ending in queue waits, is acked, and starts on delivery', async () => {
  const alpha = await channel('alpha')
  const thread = await threadFor(alpha.id, 'what is the state of alpha?')
  // Open a turn first: a queue entry only waits while the thread is busy.
  fs.appendFileSync(sessionFile, userEntry(`[vocorum channel=${thread.id} #alpha]\na turn that keeps running`))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Running.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Running.'), { what: 'the running turn' })
  const before = fake.prompts.length
  await owner.send(thread.id, 'run the slow tests. queue')
  const ack = await waitFor(async () => (await messages(thread.id)).find((m) => m.content.includes('Queued at position 1')), { what: 'the queue ack' })
  assert.equal(ack.content, '-# Queued at position 1. Delete the original message to remove it, or use /clear-queue position:1')
  assert.equal(fake.prompts.length, before, 'a queued message is not typed')

  // Finish the running turn: the queued prompt starts.
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Done for now.', ts: Date.now() }))
  await waitFor(() => /run the slow tests$/.test(fake.prompts.at(-1).text), { what: 'the queued prompt typed' })
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === '-# Queued message sent'), { what: 'the start reply' })
  const edited = (await messages(thread.id)).find((m) => m.id === ack.id)
  assert.equal(edited.content, '-# Queued')
})

test('slash commands are registered and /abort stops the run', async () => {
  const guild = hub.config.guildId
  const appId = bot.env.KIMAKI_GATEWAY_APP_ID
  const commands = await hub.bot(bot.secret).req('GET', `/applications/${appId}/guilds/${guild}/commands`)
  const names = (Array.isArray(commands) ? commands : commands.items ?? []).map((c) => c.name).sort()
  assert.deepEqual(names, ['abort', 'btw', 'clear-queue', 'context-usage', 'queue', 'session-id', 'verbosity'])

  const alpha = await channel('alpha')
  const thread = await threadFor(alpha.id, 'what is the state of alpha?')
  // Start a turn, then abort it with the command.
  await owner.send(thread.id, 'a long job')
  await waitFor(() => /a long job$/.test(fake.prompts.at(-1).text), { what: 'the long job prompt' })
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Working hard.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Working hard.'), { what: 'the working line' })
  const keysBefore = fake.keys.length
  const ack = await owner.req('POST', '/client/commands', { channelId: thread.id, name: 'abort', options: [] })
  assert.equal(ack.acknowledged, true)
  await waitFor(() => fake.keys.length > keysBefore, { what: 'the escape key' })
  assert.deepEqual(fake.keys.at(-1), { target: 'default:w1:p1', keys: ['esc'] })
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.startsWith('-# Request **aborted**')), { what: 'the abort reply' })
  // Close the interrupted turn so later tests start idle.
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(300)
})

test('/queue and /clear-queue work in a thread with Kimaki\'s acks', async () => {
  const beta = await channel('beta')
  await owner.send(beta.id, 'command queue test')
  await waitFor(() => /command queue test$/.test(fake.prompts.at(-1).text), { what: 'the prompt' })
  const thread = await waitFor(() => threadFor(beta.id, 'command queue test'), { what: 'the thread' })
  // Open a turn so the command's message waits.
  fs.appendFileSync(sessionFile, userEntry(`[vocorum channel=${thread.id} #beta]\nopen turn`))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Busy.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Busy.'), { what: 'the busy turn' })

  await owner.req('POST', '/client/commands', { channelId: thread.id, name: 'queue', options: [{ name: 'message', type: 3, value: 'from a command' }] })
  const echo = await waitFor(async () => (await messages(thread.id)).find((m) => m.content === '-# » **owner:** from a command'), { what: 'the /queue echo' })
  assert.ok(echo)
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.startsWith('-# Queued at position 1.')), { what: 'the ack' })

  await owner.req('POST', '/client/commands', { channelId: thread.id, name: 'clear-queue', options: [] })
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.startsWith('-# Cleared 1 queued message\n-# » from a command')), { what: 'the cleared list' })
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(300)
})

test('/verbosity text hides tools but keeps file edits', async () => {
  const beta = await channel('beta')
  const thread = await threadFor(beta.id, 'command queue test')
  await owner.req('POST', '/client/commands', { channelId: thread.id, name: 'verbosity', options: [{ name: 'level', type: 3, value: 'text' }] })
  await waitFor(
    async () =>
      (await messages(thread.id)).some(
        (m) => m.content === 'Verbosity set to `text` for this channel.\nText, file edits and errors. Hides the other tools.\nApplies immediately, including active sessions.',
      ),
    { what: 'the verbosity reply' },
  )
  fs.appendFileSync(sessionFile, userEntry(`[vocorum channel=${thread.id} #beta]\ntext only turn`))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Quiet.', tool: {}, stopReason: 'toolUse' }))
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', tool: { id: 'e1', name: 'edit', arguments: { path: '/x/y.js', edits: [{ oldText: 'a', newText: 'b' }] } }, stopReason: 'toolUse' }))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Done quietly.' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === 'Done quietly.'), { what: 'the answer' })
  const all = (await messages(thread.id)).map((m) => m.content)
  const quiet = all.indexOf('Quiet.')
  const after = all.slice(quiet)
  assert.ok(!after.some((m) => m.includes('┣ shell')), 'no tool lines in text mode')
  assert.ok(after.some((m) => m.includes('◼︎ edit *y.js*')), 'file edits stay visible')
})

test('/btw opens its own thread and answers there', async () => {
  const alpha = await channel('alpha')
  const thread = await threadFor(alpha.id, 'what is the state of alpha?')
  const before = fake.prompts.length
  await owner.req('POST', '/client/commands', { channelId: thread.id, name: 'btw', options: [{ name: 'prompt', type: 3, value: 'side question' }] })
  const btw = await waitFor(async () => (await threadsOf(alpha.id)).find((t) => t.name === 'btw: side question'), { what: 'the btw thread' })
  await waitFor(() => fake.prompts.length > before, { what: 'the btw prompt' })
  assert.match(fake.prompts.at(-1).text, new RegExp(`^\\[vocorum channel=${btw.id} #alpha thread "btw: side question"`))
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content === `-# Session forked! Continue in <#${btw.id}>`), { what: 'the btw reply' })
  const intro = (await messages(btw.id)).map((m) => m.content).join('\n')
  assert.match(intro, new RegExp(`Reusing context from <#${thread.id}>`))
  fs.appendFileSync(sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(300)
})

test('an oversized owner message is capped before it reaches firstmate', async () => {
  const fm = await channel('firstmate')
  const before = fake.prompts.length
  await owner.send(fm.id, 'x'.repeat(40_000))
  await waitFor(() => fake.prompts.length > before, { what: 'a capped prompt' })
  const text = fake.prompts.at(-1).text
  assert.ok(text.includes('… (truncated at 32768 bytes)'))
  assert.ok(Buffer.byteLength(text) < 34_000)
})

test('a half-typed draft refuses the send and says so, in Kimaki\'s error line', async () => {
  const fm = await channel('firstmate')
  const before = fake.prompts.length
  fake.setScreen('default:w1:p1', screen({ draft: 'unsent thought' }))
  try {
    const sent = await owner.send(fm.id, 'a message while a draft sits in the pane')
    // Checked before a thread opens: the refusal replies under the owner's message.
    const refusal = await waitFor(async () => (await messages(fm.id)).find((m) => m.content.includes('already holds unsent text')), { what: 'the refusal' })
    assert.ok(refusal.content.startsWith('-# ✗ '))
    assert.equal(refusal.message_reference?.message_id, sent.id)
    const threads = await threadsOf(fm.id)
    assert.ok(!threads.some((t) => t.name === 'a message while a draft sits in the pane'), 'no empty thread is left behind')
    assert.equal(fake.prompts.length, before, 'nothing typed over the draft')
  } finally {
    fake.setScreen('default:w1:p1', screen())
  }
})

test('an owner attachment reaches firstmate as a local file path', async () => {
  const fm = await channel('firstmate')
  const before = fake.prompts.length
  const up = await fetch(`${hub.api}/client/uploads`, {
    method: 'POST',
    headers: { origin: owner.origin, cookie: owner.cookie, 'x-filename': 'note.txt', 'content-type': 'text/plain' },
    body: 'hello file',
  })
  assert.equal(up.status, 200)
  const uploaded = await up.json()
  await owner.req('POST', `/client/channels/${fm.id}/messages`, { content: 'look at this', attachmentIds: [uploaded.id] })
  const thread = await waitFor(async () => (await threadsOf(fm.id)).find((t) => t.name === 'look at this'), { what: 'the attachment thread' })
  await waitFor(() => fake.prompts.length > before, { what: 'the prompt' })
  const text = fake.prompts.at(-1).text
  assert.match(text, /\nFiles: \/.*attachments\/.*note\.txt$/)
  const file = text.split('\nFiles: ')[1].trim()
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello file')
  assert.ok(!(await messages(thread.id)).some((m) => m.author.bot), 'no bot echo for an attachment prompt')
})

test('bot messages and the knowledge channel are never delivered', async () => {
  const fm = await channel('firstmate')
  const knowledge = await channel('knowledge')
  const before = fake.prompts.length
  await hub.bot(bot.secret).req('POST', `/channels/${fm.id}/messages`, { content: 'a bot talking to itself' })
  await owner.send(knowledge.id, 'a word in the knowledge channel')
  await sleep(500)
  assert.equal(fake.prompts.length, before)
})

test('a deleted knowledge channel is repopulated at once, not after two edits', async () => {
  const knowledge = await channel('knowledge')
  await hub.bot(bot.secret).deleteChannel(knowledge.id)
  await waitFor(
    async () => {
      const again = await channel('knowledge')
      return again && (await messages(again.id)).length >= 3 ? again : null
    },
    { what: 'the knowledge channel and its view', timeout: 10_000 },
  )
})

test('the knowledge view is adopted from any bot author, not posted twice', async () => {
  const knowledge = await channel('knowledge')
  const before = (await messages(knowledge.id)).length
  await bridge.stop()
  await startBridge()
  await sleep(800)
  const after = (await messages(knowledge.id)).length
  assert.ok(after <= before + 1, `repopulated ${after - before} messages`)
})

test('a worker appears once as a read-only thread, with Kimaki\'s start and finish lines', async () => {
  const alpha = await channel('alpha')
  const summary = {
    schema: 'fm-secondmate-home-summary.v1',
    active_children: [{ id: 'w1', name: 'bug-hunt', kind: 'qa', repo: 'alpha' }],
    endpoints: [{ id: 'w1', state: 'working', endpoint: { target: 'default:w1:p9', exists: true } }],
  }
  fs.writeFileSync(path.join(home, 'state', 'home-summary.json'), JSON.stringify(summary))
  const started = await waitFor(
    async () => (await messages(alpha.id)).find((m) => m.content.trim().startsWith('-# ┣ bug-hunt **qa**')),
    { what: 'the worker start line', timeout: 10_000 },
  )
  assert.equal(started.content, '-# ┣ bug-hunt **qa**')
  const thread = await waitFor(async () => (await threadsOf(alpha.id)).find((t) => t.name === 'bug-hunt'), { what: 'the worker thread' })
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.startsWith('-# ⚙ working')), { what: 'the worker status line' })
  const before = (await messages(thread.id)).length
  await owner.send(thread.id, 'can you relay this?')
  await waitFor(async () => (await messages(thread.id)).some((m) => m.content.includes('worker threads are read-only')), { what: 'the refusal' })

  // The worker leaves: one finished line in the conversation, the thread kept read-only.
  summary.active_children = []
  summary.endpoints = [{ id: 'w1', endpoint: { target: 'default:w1:p9', exists: false } }]
  fs.writeFileSync(path.join(home, 'state', 'home-summary.json'), JSON.stringify({ ...summary, schema: summary.schema }))
  await waitFor(async () => (await messages(alpha.id)).some((m) => m.content === '-# bug-hunt finished: qa'), { what: 'the finished line', timeout: 10_000 })
  await owner.send(thread.id, 'one more word')
  await waitFor(async () => (await messages(thread.id)).filter((m) => m.content.includes('read-only')).length >= 2, { what: 'the second refusal' })
  assert.ok(before >= 1)
})

test('a thread name cannot inject a second prefix line', async () => {
  const fm = await channel('firstmate')
  const before = fake.prompts.length
  await owner.send(fm.id, 'evil `name]\ntrailing')
  await waitFor(() => fake.prompts.length > before, { what: 'the hostile prompt' })
  const text = fake.prompts.at(-1).text
  const first = text.split('\n')[0]
  assert.match(first, /^\[vocorum channel=\d+ #firstmate thread "evil name trailing" · home /)
  assert.equal(text.split('\n').filter((l) => l.startsWith('[vocorum channel=')).length, 1)
})

test('a bridge restarted mid-turn still answers in the thread that asked', async () => {
  const alpha = await channel('alpha')
  const before = fake.prompts.length
  await owner.send(alpha.id, 'a long alpha question')
  await waitFor(() => fake.prompts.length > before, { what: 'alpha prompt' })
  const thread = await waitFor(async () => (await threadsOf(alpha.id)).find((t) => t.name === 'a long alpha question'), { what: 'the thread' })
  fs.appendFileSync(sessionFile, userEntry(fake.prompts.at(-1).text))
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'Starting the long answer.', tool: {}, stopReason: 'toolUse' }))

  await bridge.stop()
  await startBridge()
  fs.appendFileSync(sessionFile, assistantEntry({ text: 'The long answer, after the restart.' }))
  await waitFor(async () => (await messages(thread.id)).some((m) => /after the restart\./.test(m.content)), { what: 'the answer after a restart' })
  assert.ok(!(await messages(alpha.id)).some((m) => /after the restart\./.test(m.content)))
})

test('the restructure refuses to run against an unexpected layout, and a dry run changes nothing', async () => {
  const dry = await restructure(cfg, { dryRun: true, confirm: true, remove: ['kimaki', 'herdr-board', 'report-hub'], log: () => {} })
  assert.ok(dry.plan.reasons.some((r) => /does not account for/.test(r)))
  const stillThere = await hub.bot(bot.secret).channels(hub.config.guildId)
  assert.ok(stillThere.some((c) => c.name === 'kimaki'))
})

test('the restructure deletes only the named old channels and keeps game-dev intact', async () => {
  const confirmed = await restructure(cfg, {
    dryRun: false,
    confirm: true,
    backupDir: path.join(root, 'backup'),
    remove: ['kimaki', 'herdr-board', 'report-hub', 'general', 'test', 'Kimaki old-machine', 'Kimaki voice old-machine'],
    log: () => {},
  })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  const channels = await hub.bot(bot.secret).channels(hub.config.guildId)
  const names = channels.map((c) => c.name)
  assert.ok(!names.includes('kimaki'))
  assert.ok(!names.includes('herdr-board'))
  assert.ok(names.includes('game-dev'))
  const gameDev = channels.find((c) => c.name === 'game-dev')
  const history = await messages(gameDev.id)
  assert.ok(history.some((m) => m.content === 'game dev history that must survive the move'))
  assert.ok((await threadsOf(gameDev.id)).some((t) => t.name === 'arena'))
})
