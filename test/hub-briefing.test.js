// A needs-decision call as the hub's Briefing page (`workspace-briefing`):
// published in the thread from the report's Decisions table, answered in place,
// and sent back as one turn into the firstmate session. The plain Question line
// stays the fallback where the hub has no Briefing.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { Bridge, readHomeHold, readHomeStatus } from '../src/bridge.js'
import { answerTurn, briefingIdOf, buildBriefing, decisionsOf, readDecisions } from '../src/briefing.js'
import { startEnv, waitFor } from './helpers/e2e.js'

const REPORT = `# Report

## Verdict

Something.

## Decision needed

| # | Question | Options | Recommended |
|---|---|---|---|
| 1 | Send choices: hub-native or suffix? | Hub-native queue/fork · Keep \`. queue\` | **Hub-native**, suffix as fallback |
| 2 | Measure parity against what? | Kimaki · Crew chat | **Crew chat** |

## Plan

| Step | What |
|---|---|
| 1 | Do it |
`

// These run against a hub built from the current hub source; against an older
// hub (one that does not name `job-cancel-hook`) they skip and only the
// fallback tests, which need no hub feature, count.
let modern = false
const needs = (t) => {
  if (modern) return false
  t.skip('this hub is older than the feature')
  return true
}

let env
let bridge
let run

before(async () => {
  env = await startEnv()
  bridge = await env.startBridge()
  modern = bridge.hubCaps.features.has('job-cancel-hook')
  run = await env.openTurn('alpha', 'a call is coming')
  env.finishTurn('Waiting on you.')
})

after(async () => {
  if (env) await env.stop()
})

const statusFile = (task) => path.join(env.home, 'state', `${task}.status`)
const workspace = async (threadId) => (await env.owner.req('GET', `/client/threads/${threadId}/workspace`)).items

function writeCall(task, body, { report = true } = {}) {
  if (report) {
    fs.mkdirSync(path.join(env.home, 'data', task), { recursive: true })
    fs.writeFileSync(path.join(env.home, 'data', task, 'report.md'), REPORT)
  }
  fs.writeFileSync(statusFile(task), `working [at=1]: started\nneeds-decision [at=${Math.floor(Date.now() / 1000)}] [key=call-1]: ${body}\n`)
}

test('the bridge asks the hub for the Briefing and reads its answer as a feature or a refusal', async (t) => {
  if (needs(t)) return
  assert.notEqual(bridge.briefingState, 'no')
})

test('a needs-decision status becomes a Briefing page in the thread, with a row per decision', async (t) => {
  if (needs(t)) return
  writeCall('parity-call', 'Two calls before the next step')
  const item = await waitFor(async () => (await workspace(run.thread.id)).find((i) => i.id === 'status'), { what: 'the Briefing item' })
  assert.equal(item.kind, 'html')
  assert.equal(item.title, 'parity-call needs a decision')
  // The page is the hub's own drawing of the Briefing JSON.
  const page = await (await fetch(`${env.hub.api}${item.versions[0].url}`)).text()
  const json = JSON.parse(/data-vk-briefing>(.*?)<\/script>/s.exec(page)[1])
  assert.equal(json.id, 'parity-call')
  const items = json.sections[0].items
  assert.deepEqual(items.map((i) => i.id), ['D1', 'D2'])
  assert.deepEqual(items[0].choices.map((c) => [c.label, c.primary === true]), [['Hub-native queue/fork', true], ['Keep . queue', false]])
  assert.deepEqual(items[1].choices.map((c) => [c.label, c.primary === true]), [['Kimaki', false], ['Crew chat', true]])
  // A card asks the person to look; the plain Question line is not posted.
  const all = await env.messages(run.thread.id)
  assert.ok(all.some((m) => m.content.startsWith('Page:') || m.workspace), 'the hub posted its card')
  assert.ok(!all.some((m) => m.content.includes('**Question:**')), 'no Question line')
  const st = [...bridge.homes.values()][0]
  assert.equal(st.question.briefing.item, 'status')
  assert.ok(st.waiting)
})

test('the page\'s Send is one turn into the firstmate session, and is kept once', async (t) => {
  if (needs(t)) return
  const item = (await workspace(run.thread.id)).find((i) => i.id === 'status')
  const before = env.fake.prompts.length
  const data = {
    briefing: 'parity-call',
    picks: { D1: { choice: 'Hub-native queue/fork' }, D2: { choice: 'Crew chat' } },
    answers: [
      { id: 'D1', title: 'D1 · Send choices: hub-native or suffix?', state: 'answered', answer: 'Hub-native queue/fork' },
      { id: 'D2', title: 'D2 · Measure parity against what?', state: 'answered', answer: 'Crew chat' },
    ],
    text: 'Answers to parity-call needs a decision (2 answered)',
  }
  const sent = await env.owner.req('POST', `/client/threads/${run.thread.id}/workspace/status/actions`, { v: item.v, name: 'briefing', data })
  assert.equal(sent.result, 'done')
  assert.equal(sent.sent.briefing, 'parity-call')
  await waitFor(() => env.fake.prompts.length > before, { what: 'the answer turn' })
  assert.equal(env.fake.prompts.length, before + 1, 'one turn')
  const prompt = env.fake.prompts.at(-1).text
  assert.match(prompt, new RegExp(`^\\[vocorum channel=${run.thread.id} #alpha`))
  assert.match(prompt, /About parity-call: D1 hub-native queue\/fork, D2 crew chat\./)
  assert.match(prompt, /Workspace status: answers \{"answers":\[\{"id":"D1"/)
  // The hub keeps one Send per version: a second is refused there, not typed again.
  await assert.rejects(() => env.owner.req('POST', `/client/threads/${run.thread.id}/workspace/status/actions`, { v: item.v, name: 'briefing', data }), /409/)
  assert.equal(env.fake.prompts.length, before + 1)
  const st = [...bridge.homes.values()][0]
  assert.equal(st.question.briefing.answered, true)
})

test('a call with no Decisions table is one written answer, and the next call is the page\'s next version', async (t) => {
  if (needs(t)) return
  // The first call is over.
  fs.writeFileSync(statusFile('parity-call'), 'done [at=1]: finished\n')
  const st = [...bridge.homes.values()][0]
  await waitFor(() => !st.waiting, { what: 'the first call cleared' })
  writeCall('plain-call', 'Which branch should ship?', { report: false })
  const item = await waitFor(async () => {
    const found = (await workspace(run.thread.id)).find((i) => i.id === 'status')
    return found?.v === 2 ? found : null
  }, { what: 'the next version' })
  const page = await (await fetch(`${env.hub.api}${item.versions.at(-1).url}`)).text()
  const json = JSON.parse(/data-vk-briefing>(.*?)<\/script>/s.exec(page)[1])
  assert.equal(json.id, 'plain-call')
  assert.equal(json.sections[0].items[0].id, 'call')
  assert.equal(json.sections[0].items[0].free, true)
  assert.deepEqual(json.sections[0].items[0].text, ['Which branch should ship?'])

  const before = env.fake.prompts.length
  const data = {
    briefing: 'plain-call',
    picks: { call: { text: 'ship the beta branch' } },
    answers: [{ id: 'call', title: 'Your call', state: 'answered', answer: 'ship the beta branch' }],
    text: 'Answers to plain-call needs a decision (1 answered)',
  }
  await env.owner.req('POST', `/client/threads/${run.thread.id}/workspace/status/actions`, { v: item.v, name: 'briefing', data })
  await waitFor(() => env.fake.prompts.length > before, { what: 'the written answer' })
  assert.match(env.fake.prompts.at(-1).text, /About plain-call: ship the beta branch\.\n\nWorkspace status: answers/)
})

test('a call nobody answered is closed when it clears', async (t) => {
  if (needs(t)) return
  fs.writeFileSync(statusFile('plain-call'), 'done [at=1]: finished\n')
  const st = [...bridge.homes.values()][0]
  await waitFor(() => !st.waiting, { what: 'the call cleared' })
  writeCall('open-call', 'Never answered', { report: false })
  await waitFor(async () => (await workspace(run.thread.id)).find((i) => i.id === 'status')?.v === 3, { what: 'the third version' })
  fs.writeFileSync(statusFile('open-call'), 'done [at=1]: answered elsewhere\n')
  await waitFor(async () => !(await workspace(run.thread.id)).some((i) => i.id === 'status'), { what: 'the page closed' })
})

test('blocked and a pane waiting for an answer keep the plain Question line', async (t) => {
  if (needs(t)) return
  fs.writeFileSync(statusFile('stuck'), `blocked [at=${Math.floor(Date.now() / 1000)}]: need a token\n`)
  const line = await waitFor(async () => (await env.messages(run.thread.id)).find((m) => m.content.includes('**Question:**')), { what: 'the question line' })
  assert.match(line.content, /^-# \*\*Question:\*\* the home needs a decision: need a token <@!?\d+>$/)
  fs.writeFileSync(statusFile('stuck'), 'done [at=1]: fine\n')
})

function standIn({ publish }) {
  const posts = []
  const closes = []
  const b = new Bridge({ hub: { stateDir: env.root }, herdr: { pollMs: 1000 }, homes: [] }, { log: () => {} })
  b.hub = {
    publishBriefing: publish,
    sendMessage: async (channel, content) => {
      posts.push({ channel, content })
      return { id: `m${posts.length}` }
    },
    getChannel: async () => ({ id: '2', parent_id: '1', type: 11, name: 'a thread' }),
    closeWorkspaceItem: async (channel, item) => {
      closes.push({ channel, item })
    },
  }
  b.broker = async (_st, id) => id
  b.ownerId = '9'
  b.briefingState = null
  const home = path.join(env.root, `stand-in-${Math.random().toString(36).slice(2)}`)
  fs.mkdirSync(path.join(home, 'state'), { recursive: true })
  fs.writeFileSync(path.join(home, 'state', 'a-task.status'), `needs-decision [at=${Math.floor(Date.now() / 1000)}]: Which one?\n`)
  const st = {
    home: { name: 'h', path: home },
    channels: new Map([['2', { name: 'alpha', kind: 'project', thread: 'a thread', parentId: '1' }]]),
    queues: new Map(),
    pending: [],
    currentChannelId: null,
    lastChannelId: '2',
    firstmateChannelId: '1',
    firstmatePane: { pane_id: 'p1', agent_status: 'idle' },
    waiting: null,
    question: null,
    cursors: new Map(),
    verbosity: new Map(),
    bannered: new Set(),
    mergeAuto: new Map(),
    workers: new Map(),
  }
  b.homes.set('h', st)
  return { b, st, posts, home, closes }
}

test('a Send from an older page version is not typed as the current call\'s answer', async () => {
  const { b, st } = standIn({ publish: async () => ({ v: 2 }) })
  const typed = []
  b.deliver = async (_st, _info, _channel, text) => {
    typed.push(text)
    return { ok: true }
  }
  const deferred = []
  b.hub.workspaceAction = async () => ({
    name: 'briefing',
    item: 'status',
    v: 1,
    data: { answers: [{ id: 'call', state: 'answered', answer: 'ship it' }] },
  })
  b.hub.deferInteraction = async (i) => deferred.push(i.id)
  st.question = { channelId: '2', briefing: { item: 'status', v: 2, task: 'call-b', answered: false } }
  const interaction = (id) => ({ id, channel_id: '2', data: { custom_id: 'ws:status:1:send' }, member: { user: { id: '9' } } })
  await b.workspaceAction(interaction('old'))
  assert.deepEqual(typed, [])
  assert.equal(st.question.briefing.answered, false)

  b.hub.workspaceAction = async () => ({
    name: 'briefing',
    item: 'status',
    v: 2,
    data: { answers: [{ id: 'call', state: 'answered', answer: 'ship it' }] },
  })
  await b.workspaceAction(interaction('current'))
  assert.equal(typed.length, 1)
  assert.match(typed[0], /^About call-b: /)
  assert.equal(st.question.briefing.answered, true)
})

test('a hub before the Briefing is asked once, then the Question line says the same thing', async () => {
  let calls = 0
  const { b, st, posts, home } = standIn({
    publish: async () => {
      calls += 1
      const e = new Error('vocorum REST PUT /hub/workspace/2/items/status: 400 x-ws-kind must be one of html, doc, site')
      e.status = 400
      throw e
    },
  })
  await b.refreshWaiting(st)
  assert.equal(calls, 1)
  assert.equal(b.briefingState, 'no')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].content, '-# **Question:** the home needs a decision: Which one? <@9>')
  assert.equal(st.question.briefing, undefined)

  // A later call does not ask the same hub again.
  fs.writeFileSync(path.join(home, 'state', 'b-task.status'), `needs-decision [at=${Math.floor(Date.now() / 1000)}]: And this?\n`)
  st.waiting = null
  st.question = null
  await b.refreshWaiting(st)
  assert.equal(calls, 1)
  assert.equal(posts.length, 2)
})

test('a hub with no hello, or a page it refuses, or a channel that is not a thread, uses the Question line', async () => {
  // No hello at all: the bridge says no before it asks.
  let asked = 0
  const a = standIn({ publish: async () => asked++ })
  a.b.briefingState = 'no'
  await a.b.refreshWaiting(a.st)
  assert.equal(asked, 0)
  assert.equal(a.posts.length, 1)

  // A page the hub refuses (a secret in the text): the Question line, and the next call may try again.
  const r = standIn({
    publish: async () => {
      const e = new Error('422 The file holds what looks like a secret')
      e.status = 422
      throw e
    },
  })
  await r.b.refreshWaiting(r.st)
  assert.equal(r.posts.length, 1)
  assert.notEqual(r.b.briefingState, 'no')

  // A call whose conversation is a channel, not a thread, has no page to live in.
  let ch = 0
  const c = standIn({ publish: async () => ch++ })
  c.st.lastChannelId = '1'
  c.st.channels.set('1', { name: 'alpha', kind: 'project' })
  await c.b.refreshWaiting(c.st)
  assert.equal(ch, 0)
  assert.equal(c.posts.length, 1)
})

test('the Decisions table is read as crew chat reads it, and the answer is crew chat\'s line', () => {
  const found = decisionsOf(REPORT)
  assert.equal(found.length, 2)
  assert.deepEqual(found[0], { id: 'D1', question: 'Send choices: hub-native or suffix?', options: ['Hub-native queue/fork', 'Keep . queue'], recommended: 0 })
  assert.equal(found[1].options[found[1].recommended], 'Crew chat')
  // The first table under a Decision heading only; other tables are not calls.
  assert.deepEqual(decisionsOf('## Plan\n\n| Question | Options |\n|---|---|\n| a | b · c |\n'), [])
  // A recommendation that is not among the options is added first and picked.
  const odd = decisionsOf('## Decisions\n\n| Question | Options | Recommended |\n|---|---|---|\n| Where? | North · South | **East**: closer |\n')
  assert.deepEqual(odd[0].options, ['East', 'North', 'South'])
  assert.equal(odd[0].recommended, 0)
  assert.deepEqual(readDecisions(env.home, 'no-such-task'), [])
  assert.deepEqual(readDecisions(env.home, '../escape'), [])

  assert.equal(
    answerTurn({ task: 't', data: { answers: [{ id: 'D1', state: 'answered', answer: 'Yes' }, { id: 'D2', state: 'skipped', answer: null }, { id: 'D3', state: 'open', answer: null }] } }).split('\n')[0],
    'About t: D1 yes, D2 skipped. Left open: D3.',
  )
  assert.equal(briefingIdOf('Parity Call #2 (v2)'), 'parity-call-2-v2')
  assert.equal(briefingIdOf('!!!'), 'call')
  assert.ok(briefingIdOf('x'.repeat(80)).length <= 32)
  const briefing = buildBriefing({ task: 't', body: 'Pick', decisions: found, at: Date.UTC(2026, 11, 9, 15, 0) })
  assert.equal(briefing.subtitle, 'Waiting since 2026-12-09 15:00 UTC.')
  assert.equal(briefing.sections[0].items[0].choices[0].primary, true)
})

test('the status line keeps its key, and now yields the task, the state and when it was written', () => {
  const home = path.join(env.root, 'hold-home')
  fs.mkdirSync(path.join(home, 'state'), { recursive: true })
  assert.equal(readHomeHold(home), null)
  fs.writeFileSync(path.join(home, 'state', 'x-task.status'), 'working [at=1]: go\nneeds-decision [at=1797000000] [key=k-1]: pick one\n')
  const hold = readHomeHold(home)
  assert.deepEqual({ ...hold }, { state: 'needs-decision', task: 'x-task', body: 'pick one', at: 1797000000000, key: 'status: the home needs a decision: pick one' })
  assert.equal(readHomeStatus(home), 'status: the home needs a decision: pick one')
  fs.writeFileSync(path.join(home, 'state', 'x-task.status'), 'done [at=2]: ok\n')
  assert.equal(readHomeStatus(home), null)
})

const sendOf = (answer = 'ship it', v = 1) => ({ name: 'briefing', item: 'status', v, data: { answers: [{ id: 'call', state: 'answered', answer }] } })
const sendClick = (id = 'click') => ({ id, channel_id: '2', data: { custom_id: 'ws:status:1:send' }, member: { user: { id: '9' } } })

test('a Send is typed once: not again after a restart, nor when two Sends overlap', async () => {
  const { b, st } = standIn({ publish: async () => ({ v: 1 }) })
  const typed = []
  const deferred = []
  let release
  const gate = new Promise((r) => (release = r))
  b.deliver = async (_st, _info, _channel, text) => {
    typed.push(text)
    await gate
    return { ok: true }
  }
  b.hub.workspaceAction = async () => sendOf()
  b.hub.deferInteraction = async (i) => deferred.push(i.id)
  st.question = { key: 'k', channelId: '2', briefing: { item: 'status', v: 1, task: 'call-b', answered: false } }
  // Two Sends while the first turn is still being typed.
  const first = b.workspaceAction(sendClick('one'))
  const second = b.workspaceAction(sendClick('two'))
  await new Promise((r) => setTimeout(r, 20))
  release()
  await Promise.all([first, second])
  assert.equal(typed.length, 1, 'typed once')
  assert.deepEqual(deferred.sort(), ['one', 'two'], 'both clicks are answered')
  // The answered mark is on disk before the hub is told: a restart keeps it.
  const saved = JSON.parse(fs.readFileSync(b.stateFile, 'utf8'))
  assert.equal(saved.homes.h.question.briefing.answered, true)

  // A restarted bridge is given the same Send again (its click was never acknowledged).
  const again = standIn({ publish: async () => ({ v: 1 }) })
  const typedAgain = []
  again.b.deliver = async (_st, _info, _channel, text) => (typedAgain.push(text), { ok: true })
  again.b.hub.workspaceAction = async () => sendOf()
  again.b.hub.deferInteraction = async () => {}
  again.st.question = saved.homes.h.question
  await again.b.workspaceAction(sendClick('after-restart'))
  assert.deepEqual(typedAgain, [])
})
test('a call that clears is closed, and the same call again is a new page', async () => {
  let published = 0
  const { b, st, home, closes, posts } = standIn({ publish: async () => ({ v: ++published }) })
  await b.refreshWaiting(st)
  assert.equal(published, 1)
  assert.equal(st.question.briefing.v, 1)
  // The call clears: its page is closed and nothing is remembered of it.
  fs.writeFileSync(path.join(home, 'state', 'a-task.status'), 'done [at=1]: ok\n')
  await b.refreshWaiting(st)
  assert.equal(closes.length, 1)
  assert.equal(st.waiting, null)
  assert.equal(st.question, null)
  // The same words again are a new call.
  fs.writeFileSync(path.join(home, 'state', 'a-task.status'), `needs-decision [at=${Math.floor(Date.now() / 1000)}]: Which one?\n`)
  await b.refreshWaiting(st)
  assert.equal(published, 2)
  assert.ok(st.waiting)
  assert.equal(st.question.briefing.v, 2)

  // The hold turns into a plain block: the page nobody can answer is closed, the line is posted.
  fs.writeFileSync(path.join(home, 'state', 'a-task.status'), `blocked [at=${Math.floor(Date.now() / 1000)}]: need a token\n`)
  await b.refreshWaiting(st)
  assert.equal(closes.length, 2)
  assert.equal(st.question.briefing, undefined)
  assert.match(posts.at(-1).content, /need a token/)
})

// Crew chat's own test report (src/serve/reader.rs): the rows it reads as boxes.
const CREW_CHAT_REPORT = `# Shorts numbering

## Decision needed

| # | Question | Options | Recommended |
|---|---|---|---|
| 1 | How Shorts number picks | 1..N per Short · blog ranks (1, 3, 10) | **1..N** |
| 2 | Keep "under $N" titles? | Keep, thresholds with a wide margin · Drop them · Add dated prices | **Keep, wide margin, re-check weekly** |
| 3 | Install the server unit? | Unit (starts with WSL) · always-on setting only | Unit: Windows cannot start the server itself |
| 4 | Adopt [the style](https://x.example/a)? | \`yes\` · no | Maybe later |

## Details

| Thing | Check |
|---|---|
| a | ✓ |
`

test('the Decisions table is split as crew chat splits it: first-word match, links and code as words', () => {
  const d = decisionsOf(CREW_CHAT_REPORT)
  assert.equal(d.length, 4)
  assert.deepEqual(d[0], { id: 'D1', question: 'How Shorts number picks', options: ['1..N per Short', 'blog ranks (1, 3, 10)'], recommended: 0 })
  // "**Keep**, wide margin" is the one option that starts with Keep: no fourth option is made up.
  assert.deepEqual(d[1].options, ['Keep, thresholds with a wide margin', 'Drop them', 'Add dated prices'])
  assert.equal(d[1].recommended, 0)
  assert.equal(d[2].options[d[2].recommended], 'Unit (starts with WSL)')
  assert.equal(d[3].question, 'Adopt the style?')
  assert.deepEqual(d[3].options, ['Maybe later', 'yes', 'no'])
  assert.equal(d[3].recommended, 0)
  // A first word two options share is no match: the recommendation is added first.
  const two = decisionsOf('## Decisions\n\n| Question | Options | Recommended |\n|---|---|---|\n| Which? | Keep it · Keep that · Drop | **Keep, wide** |\n')
  assert.deepEqual(two[0].options, ['Keep, wide', 'Keep it', 'Keep that', 'Drop'])
  assert.equal(two[0].recommended, 0)
})

test('a report as large as crew chat reads is read, and two rows with one id make two valid items', () => {
  const home = path.join(env.root, 'big-home')
  fs.mkdirSync(path.join(home, 'data', 'big'), { recursive: true })
  const filler = '\nSome words in the report.'.repeat(12_000)
  fs.writeFileSync(path.join(home, 'data', 'big', 'report.md'), `# R\n${filler}\n\n## Decisions\n\n| # | Question | Options | Recommended |\n|---|---|---|---|\n| 1 | One? | a · b | **a** |\n| 1 | Two? | c · d | **d** |\n`)
  assert.ok(fs.statSync(path.join(home, 'data', 'big', 'report.md')).size > 256 * 1024)
  const found = readDecisions(home, 'big')
  assert.equal(found.length, 2)
  const briefing = buildBriefing({ task: 'big', body: 'x', decisions: found })
  const ids = briefing.sections[0].items.map((i) => i.id)
  assert.equal(new Set(ids).size, 2, 'the hub refuses two items with one id')
  assert.deepEqual(briefing.sections[0].items.map((i) => i.title), ['D1 · One?', 'D1 · Two?'])
  const answers = briefing.sections[0].items.map((i, n) => ({ id: i.id, title: i.title, state: 'answered', answer: ['a', 'd'][n] }))
  assert.equal(answerTurn({ task: 'big', data: { answers } }).split('\n')[0], 'About big: D1 a, D1 d.')
})

test('the answer line reads as crew chat\'s does: one space, one full stop, none doubled', () => {
  const line = (answers) => answerTurn({ task: 't', data: { answers } }).split('\n')[0]
  const a = (id, state, answer = null) => ({ id, state, answer })
  // Nothing answered yet: no gap before what is left open.
  assert.equal(line([a('D1', 'open')]), 'About t: Left open: D1.')
  assert.equal(line([a('D1', 'open'), a('D2', 'open')]), 'About t: Left open: D1, D2.')
  // A written answer, skipped or given, ends in a full stop like crew chat's line.
  assert.equal(line([a('call', 'skipped')]), 'About t: skipped.')
  assert.equal(line([a('call', 'answered', 'ship the beta branch')]), 'About t: ship the beta branch.')
  assert.equal(line([a('call', 'answered', 'ship it!')]), 'About t: ship it!')
  // An option that ends in punctuation is not given a second mark.
  assert.equal(line([a('D1', 'answered', 'Keep it?')]), 'About t: D1 keep it?')
  assert.equal(line([a('D1', 'answered', 'Yes'), a('D2', 'answered', 'No.')]), 'About t: D1 yes, D2 no.')
  assert.equal(line([a('D1', 'answered', 'Yes'), a('D2', 'open')]), 'About t: D1 yes. Left open: D2.')
})
