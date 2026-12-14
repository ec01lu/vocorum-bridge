// The queue the hub shows and drives (the `delivery` feature), against a
// throwaway hub: the bridge's own queue reported with its items and how each
// left, the app's queue/fork choices, the queue buttons (remove, first, retry,
// merge) and the Kimaki-style `. queue` suffix beside them. An older hub that
// has none of it is covered with a stand-in at the end.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import { Bridge } from '../src/bridge.js'
import { mergedOf, newItemId, queueReport } from '../src/queue.js'
import { screen } from './helpers/fake-herdr.js'
import { assistantEntry, sleep, startEnv, userEntry, waitFor } from './helpers/e2e.js'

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
  run = await env.openTurn('alpha', 'keep the run going')
  // The hub offers queue and fork once the machine has said it takes them and
  // the thread's agent has posted: wait for the app's summary to say so.
  if (modern) await waitFor(async () => (await env.owner.req('GET', '/client/overview')).sessions?.find((s) => s.id === run.thread.id)?.sendChoice === true, { what: 'sendChoice' })
})

after(async () => {
  if (env) await env.stop()
})

const queueOf = (threadId) => env.owner.req('GET', `/client/threads/${threadId}/queue`)
const send = (threadId, content, delivery) => env.owner.req('POST', `/client/channels/${threadId}/messages`, { content, ...(delivery ? { delivery } : {}) })
const act = (threadId, action, item) => env.owner.req('POST', `/client/threads/${threadId}/queue/actions`, { action, item })
const thread = () => run.thread
const messageOf = async (id) => (await env.messages(thread().id, 100)).find((m) => m.id === id)

test('the bridge opts in to the hub queue and reports an empty list at connect', async (t) => {
  if (needs(t)) return
  assert.ok(bridge.hubCaps.features.has('delivery'), 'the hub named delivery')
  const list = await queueOf(thread().id)
  assert.equal(list.total, 0)
})

test('a message sent as queue waits behind the running turn and the hub lists it', async (t) => {
  if (needs(t)) return
  const before = env.fake.prompts.length
  const a = await send(thread().id, 'first queued task', 'queue')
  const b = await send(thread().id, 'second queued task', 'queue')
  const c = await send(thread().id, 'third queued task', 'queue')
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 3 ? l : null
  }, { what: 'three queued items' })
  assert.equal(list.vouched, true)
  assert.deepEqual(list.items.map((i) => i.messageId), [a.id, b.id, c.id])
  assert.equal(env.fake.prompts.length, before, 'a queued message is not typed')
  const acks = (await env.messages(thread().id)).filter((m) => m.content.includes('Queued at position'))
  assert.deepEqual(acks.map((m) => m.content.match(/position (\d)/)[1]), ['1', '2', '3'])
  run.ids = { a: a.id, b: b.id, c: c.id }
})

test('first moves an item to the front, remove drops one and edits its ack', async (t) => {
  if (needs(t)) return
  const { a, b, c } = run.ids
  let list = await queueOf(thread().id)
  const idOf = (messageId) => list.items.find((i) => i.messageId === messageId).id
  assert.equal((await act(thread().id, 'first', idOf(c))).result, 'done')
  list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.items[0]?.messageId === c ? l : null
  }, { what: 'the reordered list' })
  assert.deepEqual(list.items.map((i) => i.messageId), [c, a, b])

  const removedId = idOf(b)
  assert.equal((await act(thread().id, 'remove', removedId)).result, 'done')
  list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 2 ? l : null
  }, { what: 'the shortened list' })
  assert.deepEqual(list.items.map((i) => i.messageId), [c, a])
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === '-# Removed from queue'), { what: 'the removed ack' })
  // The hub itself refuses an item that is not on its list.
  await assert.rejects(() => act(thread().id, 'remove', removedId), /404/)
  // The removal is the message's own outcome.
  await waitFor(async () => (await messageOf(b))?.delivery_outcome === 'removed', { what: 'the removed outcome' })
})

test('merge all folds the queued messages into one item and its parts', async (t) => {
  if (needs(t)) return
  const { a, c } = run.ids
  assert.equal((await act(thread().id, 'merge', 'all')).result, 'done')
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 1 ? l : null
  }, { what: 'the merged list' })
  assert.equal(list.items[0].parts.length, 2)
  assert.deepEqual(list.items[0].parts.map((p) => p.messageId), [c, a])
  assert.equal(env.fake.prompts.length > 0, true)
  await waitFor(async () => (await env.messages(thread().id)).filter((m) => m.content === '-# Merged into one queued message').length === 2, { what: 'the merged acks' })
  run.merged = list.items[0].id
})

test('when the turn ends the merged item is typed once and its messages are marked delivered and merged', async (t) => {
  if (needs(t)) return
  const before = env.fake.prompts.length
  env.finishTurn('Done with the first run.')
  await waitFor(() => env.fake.prompts.length > before, { what: 'the merged prompt' })
  const prompt = env.fake.prompts.at(-1).text
  assert.match(prompt, /third queued task\n\nfirst queued task$/)
  await waitFor(async () => (await queueOf(thread().id)).total === 0, { what: 'an empty list' })
  for (const id of [run.ids.a, run.ids.c]) {
    const m = await waitFor(async () => {
      const found = await messageOf(id)
      return found?.delivery_outcome === 'delivered' ? found : null
    }, { what: 'the delivered outcome' })
    assert.equal(m.delivery_merged, true)
  }
  fs.appendFileSync(env.sessionFile, userEntry(prompt))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Merged work done.' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Merged work done.'), { what: 'the merged answer' })
})

test('an item that could not be typed stays listed as undelivered until retry', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nanother long run`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Long run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Long run.'), { what: 'the next run' })
  const queued = await send(thread().id, 'needs a retry', 'queue')
  await waitFor(async () => (await queueOf(thread().id)).total === 1, { what: 'the queued item' })
  // An unsent draft in the pane: the prompt cannot be typed.
  env.fake.setScreen('default:w1:p1', screen({ draft: 'half a thought' }))
  const before = env.fake.prompts.length
  env.finishTurn('Long run done.')
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.items[0]?.undelivered ? l : null
  }, { what: 'the undelivered item' })
  assert.equal(env.fake.prompts.length, before)
  assert.equal(list.total, 1)
  assert.match(list.items[0].undelivered, /unsent text/)

  env.fake.setScreen('default:w1:p1', screen())
  assert.equal((await act(thread().id, 'retry', list.items[0].id)).result, 'done')
  await waitFor(() => env.fake.prompts.length > before, { what: 'the retried prompt' })
  assert.match(env.fake.prompts.at(-1).text, /needs a retry$/)
  await waitFor(async () => (await messageOf(queued.id))?.delivery_outcome === 'delivered', { what: 'the delivered outcome' })
  fs.appendFileSync(env.sessionFile, userEntry(env.fake.prompts.at(-1).text))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Retry done.' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Retry done.'), { what: 'the retry answer' })
})

test('merge auto-on folds a later message into the one before it, and the hub says so', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nrun for auto merge`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Auto run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Auto run.'), { what: 'the auto run' })
  assert.equal((await act(thread().id, 'merge', 'auto-on')).result, 'done')
  await waitFor(async () => (await queueOf(thread().id)).merge_auto === true, { what: 'merge_auto on' })
  await send(thread().id, 'one part', 'queue')
  await waitFor(async () => (await queueOf(thread().id)).total === 1, { what: 'the first part' })
  await send(thread().id, 'two part', 'queue')
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 1 && l.items[0].parts?.length === 2 ? l : null
  }, { what: 'the merged item' })
  assert.equal(list.items.length, 1)
  assert.equal((await act(thread().id, 'merge', 'auto-off')).result, 'done')
  await waitFor(async () => (await queueOf(thread().id)).merge_auto === false, { what: 'merge_auto off' })
  // Remove what is left, then close the run.
  assert.equal((await act(thread().id, 'remove', list.items[0].id)).result, 'done')
  await waitFor(async () => (await queueOf(thread().id)).total === 0, { what: 'an empty list' })
  env.finishTurn('Auto run done.')
  await sleep(400)
})

test('a message sent as fork starts a thread of its own and never interrupts', async (t) => {
  if (needs(t)) return
  const before = env.fake.prompts.length
  const sent = await send(thread().id, 'look into the side question', 'fork')
  await waitFor(() => env.fake.prompts.length > before, { what: 'the fork prompt' })
  const forked = await waitFor(() => env.threadFor(run.channel.id, 'look into the side question'), { what: 'the fork thread' })
  assert.notEqual(forked.id, thread().id)
  assert.match(env.fake.prompts.at(-1).text, new RegExp(`^\\[vocorum channel=${forked.id} #alpha`))
  assert.equal(env.fake.keys.length, 0, 'no escape was sent')
  const message = await waitFor(async () => {
    const m = await messageOf(sent.id)
    return m?.fork_thread ? m : null
  }, { what: 'the fork outcome' })
  assert.equal(message.fork_thread, forked.id)
  assert.equal(message.delivery_outcome, 'delivered')
  await waitFor(async () => (await env.messages(forked.id)).some((m) => m.content.includes(`Reusing context from <#${thread().id}>`)), { what: 'the fork banner' })
  fs.appendFileSync(env.sessionFile, userEntry(env.fake.prompts.at(-1).text))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Fork answered.' }))
  await waitFor(async () => (await env.messages(forked.id)).some((m) => m.content === 'Fork answered.'), { what: 'the fork answer' })
})

test('a message sent as fork while a run is going gets its receipt when its prompt is typed', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nrun for a held fork`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Fork run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Fork run.'), { what: 'the run' })
  const before = env.fake.prompts.length
  const sent = await send(thread().id, 'a side question held for the run', 'fork')
  const forked = await waitFor(() => env.threadFor(run.channel.id, 'a side question held for the run'), { what: 'the fork thread' })
  await sleep(300)
  assert.equal(env.fake.prompts.length, before, 'the fork waits for the run')
  assert.equal((await messageOf(sent.id)).inbox?.state, 'committed')
  env.finishTurn('Fork run done.')
  await waitFor(() => env.fake.prompts.length > before, { what: 'the fork prompt' })
  assert.match(env.fake.prompts.at(-1).text, new RegExp(`^\\[vocorum channel=${forked.id} #alpha`))
  const m = await waitFor(async () => {
    const x = await messageOf(sent.id)
    return x?.inbox?.state === 'accepted' ? x : null
  }, { what: 'the accepted receipt' })
  assert.equal(m.fork_thread, forked.id)
  fs.appendFileSync(env.sessionFile, userEntry(env.fake.prompts.at(-1).text))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Held fork answered.' }))
  await waitFor(async () => (await env.messages(forked.id)).some((x) => x.content === 'Held fork answered.'), { what: 'the fork answer' })
})

test('a message queued by /queue is listed as what the person asked, not as the bot\'s own echo', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nrun for the command`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Command run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Command run.'), { what: 'the run' })
  await env.owner.req('POST', '/client/commands', { channelId: thread().id, name: 'queue', options: [{ name: 'message', type: 3, value: 'queued from a command' }] })
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 1 ? l : null
  }, { what: 'the command item' })
  const echo = (await env.messages(thread().id)).find((m) => m.content === '-# » **owner:** queued from a command')
  assert.ok(echo, 'the command is echoed in the thread')
  const item = list.items[0]
  assert.notEqual(item.messageId, echo.id, 'the item is not the echo message')
  assert.equal(item.messageId ?? null, null)
  assert.equal(item.from?.kind, 'person')
  assert.equal(item.from?.name, 'owner')
  assert.equal(item.text, 'queued from a command')
  assert.equal((await act(thread().id, 'remove', item.id)).result, 'done')
  await waitFor(async () => (await queueOf(thread().id)).total === 0, { what: 'an empty list' })
  env.finishTurn('Command run done.')
  await sleep(300)
})

test('the Kimaki-style `. queue` suffix still queues, and the hub lists it too', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nrun for the suffix`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Suffix run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Suffix run.'), { what: 'the suffix run' })
  const before = env.fake.prompts.length
  const sent = await send(thread().id, 'the suffix task. queue')
  const list = await waitFor(async () => {
    const l = await queueOf(thread().id)
    return l.total === 1 ? l : null
  }, { what: 'the suffix item' })
  assert.equal(list.items[0].messageId, sent.id)
  assert.equal(env.fake.prompts.length, before)
  assert.ok((await env.messages(thread().id)).some((m) => m.content.includes('Queued at position 1')))
  env.finishTurn('Suffix run done.')
  await waitFor(() => /the suffix task$/.test(env.fake.prompts.at(-1).text), { what: 'the suffix prompt' })
  await waitFor(async () => (await queueOf(thread().id)).total === 0, { what: 'an empty list' })
  fs.appendFileSync(env.sessionFile, userEntry(env.fake.prompts.at(-1).text))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Suffix task done.' }))
  await sleep(300)
})

test('a reconnect says every list again, so a queue the app still shows after a restart is emptied', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${thread().id} #alpha]\nrun before restart`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Restart run.', tool: {}, stopReason: 'toolUse' }))
  await waitFor(async () => (await env.messages(thread().id)).some((m) => m.content === 'Restart run.'), { what: 'the restart run' })
  await send(thread().id, 'survives the sweep', 'queue')
  await waitFor(async () => (await queueOf(thread().id)).total === 1, { what: 'the queued item' })
  // A report the hub holds that the bridge no longer has: empty the bridge's
  // list behind its back, then connect again.
  const st = [...bridge.homes.values()][0]
  st.queues.get(thread().id).length = 0
  await bridge.sayHello()
  await waitFor(async () => (await queueOf(thread().id)).total === 0, { what: 'the swept list' })
  env.finishTurn('Restart run done.')
  await sleep(300)
})

test('queue helpers: ids are unique, a merge keeps its parts in order, a report is shaped for the hub', () => {
  const items = [{ id: 'm1-0' }, { id: 'm1-1' }]
  assert.equal(newItemId(items, 'm1'), 'm1-2')
  const a = { id: 'a', text: 'one', messageId: '1', files: [], ackId: 'x', at: 5 }
  const b = { id: 'b', text: 'two', messageId: '2', files: [], ackId: 'y', at: 6 }
  const merged = mergedOf(a, b, 'merged-0')
  assert.equal(merged.text, 'one\n\ntwo')
  assert.deepEqual(merged.parts.map((p) => p.id), ['a', 'b'])
  const report = queueReport({ seq: 9, items: [merged, { ...a, id: 'c', messageId: null, undelivered: 'busy' }], left: [{ id: 'z', outcome: 'removed' }], mergeAuto: true })
  assert.equal(report.seq, 9)
  assert.equal(report.merge_auto, true)
  assert.equal(report.items[0].parts.length, 2)
  assert.equal(report.items[0].messageId, undefined)
  assert.equal(report.items[1].text, 'one')
  assert.equal(report.items[1].undelivered, 'busy')
})

test('a hub without the delivery feature gets no queue report, and the suffix still queues', async () => {
  const calls = []
  const fakeBridge = new Bridge({ hub: { stateDir: env.root }, herdr: { pollMs: 1000 }, homes: [] }, { log: () => {} })
  fakeBridge.hub = {
    hello: async () => ({ features: ['send-once'] }),
    reportQueue: async (...args) => calls.push(['report', ...args]),
    sweepQueues: async (...args) => calls.push(['sweep', ...args]),
    sendMessage: async () => ({ id: 'posted' }),
    typing: async () => {},
  }
  fakeBridge.broker = async (_st, id) => id
  await fakeBridge.sayHello()
  const st = {
    home: { name: 'h', path: '/tmp/home' },
    channels: new Map(),
    queues: new Map(),
    cursors: new Map(),
    pending: [],
    verbosity: new Map(),
    typingAt: new Map(),
    bannered: new Set(),
    workers: new Map(),
    lastConversationByChannel: new Map(),
    turn: { channelId: '2' },
    currentChannelId: '2',
  }
  fakeBridge.homes.set('h', st)
  await fakeBridge.enqueue(st, '2', { text: 'later', messageId: '10', ackReplyTo: '10' })
  assert.equal(st.queues.get('2').length, 1)
  await fakeBridge.flushQueueReports()
  assert.deepEqual(calls, [])
})

function standIn() {
  const calls = { report: [], answers: [] }
  const b = new Bridge({ hub: { stateDir: env.root }, herdr: { pollMs: 1000 }, homes: [] }, { log: () => {} })
  b.hubCaps = { features: new Set(['delivery']), activityEpoch: null }
  b.hub = {
    reportQueue: async (thread, body) => calls.report.push({ thread, body }),
    deferInteraction: async (interaction, data) => calls.answers.push({ id: interaction.id, data }),
    sendMessage: async () => ({ id: 'posted' }),
    editMessage: async () => ({}),
    typing: async () => {},
  }
  b.broker = async (_st, id) => id
  const st = {
    home: { name: 'h', path: '/tmp/home' },
    channels: new Map([['2', { name: 'alpha', kind: 'project', thread: 'a thread', parentId: '1' }]]),
    queues: new Map(),
    cursors: new Map(),
    pending: [],
    verbosity: new Map(),
    typingAt: new Map(),
    bannered: new Set(),
    workers: new Map(),
    lastConversationByChannel: new Map(),
    firstmatePane: { pane_id: 'p1', agent_status: 'working' },
    turn: { channelId: '2' },
    currentChannelId: '2',
  }
  b.homes.set('h', st)
  b.herdr = {}
  const click = (action, id) => ({ id: `i-${action}-${id}`, token: 't', type: 3, channel_id: '2', data: { custom_id: `queue:${action}:${id}` }, member: { user: { id: '9' } } })
  b.ownerId = '9'
  return { b, st, calls, click }
}

test('a queue action on an item that has left answers started or gone, never an error', async () => {
  const { b, st, calls, click } = standIn()
  await b.enqueue(st, '2', { text: 'later', messageId: '10', ackReplyTo: '10' })
  const [item] = st.queues.get('2')
  st.queues.get('2').length = 0
  b.recordItemLeft(st, '2', item, 'delivered')
  await b.queueAction(click('remove', item.id))
  await b.queueAction(click('remove', 'never-was'))
  await b.queueAction(click('shuffle', item.id))
  assert.deepEqual(calls.answers.map((a) => a.data), [{ outcome: 'started' }, { outcome: 'gone' }, { outcome: 'gone' }])
})

test('an item that could not be typed is dropped without delivery, and kept with it', async () => {
  for (const feature of [false, true]) {
    const { b, st } = standIn()
    if (!feature) b.hubCaps = { features: new Set(), activityEpoch: null }
    st.turn = null
    st.currentChannelId = null
    st.firstmatePane = { pane_id: 'p1', agent_status: 'idle' }
    b.deliver = async () => ({ ok: false, reason: 'unsent text in the pane' })
    await b.enqueue(st, '2', { text: 'later', messageId: '10', ackReplyTo: '10' })
    await b.deliverNextQueued(st, '2')
    const q = st.queues.get('2')
    if (feature) {
      assert.equal(q.length, 1)
      assert.match(q[0].undelivered, /unsent text/)
    } else {
      assert.equal(q.length, 0)
    }
  }
})

test('the hub is told the queue waits while the firstmate pane is away, and when it is back', async () => {
  const { b, st, calls } = standIn()
  b.polled = true
  await b.enqueue(st, '2', { text: 'later', messageId: '10', ackReplyTo: '10' })
  await b.flushQueueReports()
  const first = calls.report.at(-1).body
  assert.equal(first.items.length, 1)
  assert.equal(first.sleep, null)

  st.firstmatePane = null
  await b.flushQueueReports()
  const asleep = calls.report.at(-1).body
  assert.match(asleep.sleep.reason, /not running in herdr/)
  assert.ok(asleep.sleep.until > Date.now())
  assert.ok(asleep.seq > first.seq, 'seq only grows')
  const count = calls.report.length
  await b.flushQueueReports()
  assert.equal(calls.report.length, count, 'an unchanged list is not reported again')

  st.firstmatePane = { pane_id: 'p1', agent_status: 'working' }
  await b.flushQueueReports()
  assert.equal(calls.report.at(-1).body.sleep, null)
})

test('an outcome recorded while a report is in flight goes in the next report, and empties the hub\'s list', async () => {
  const { b, st, calls } = standIn()
  b.polled = true
  let release
  const gate = new Promise((r) => (release = r))
  const reports = []
  let hold = false
  b.hub.reportQueue = async (thread, body) => {
    reports.push(body)
    if (hold) {
      hold = false
      await gate
    }
  }
  await b.enqueue(st, '2', { text: 'one', messageId: '10', ackReplyTo: '10' })
  await b.enqueue(st, '2', { text: 'two', messageId: '11', ackReplyTo: '11' })
  await b.flushQueueReports()
  reports.length = 0
  hold = true
  // An earlier outcome is waiting to be said, so the report in flight carries a list already.
  b.recordLeft(st, '2', { id: 'old-0', messageId: '9', outcome: 'removed' })
  await b.enqueue(st, '2', { text: 'three', messageId: '12', ackReplyTo: '12' })
  const flight = b.flushQueueReports()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(reports.length, 1)
  // Both queued messages are removed while that report is on its way.
  const q = st.queues.get('2')
  for (const item of [...q]) {
    q.splice(q.indexOf(item), 1)
    b.recordItemLeft(st, '2', item, 'removed')
    b.queueChanged(st, '2')
  }
  release()
  await flight
  await b.flushQueueReports()
  const left = reports.flatMap((r) => r.left.map((e) => e.messageId))
  assert.deepEqual([...new Set(left)].sort(), ['10', '11', '12', '9'], 'every outcome reached the hub')
  assert.deepEqual(reports.at(-1).items, [], 'the last report is the empty list')
  assert.deepEqual(b.qs(st).left.get('2') ?? [], [])
})

test('an outcome recorded while the hub was away is said again at connect', async () => {
  const { b, st } = standIn()
  b.polled = true
  const sweeps = []
  let fail = true
  b.hub.sweepQueues = async (threads) => {
    sweeps.push(threads)
    if (fail) throw new Error('hub unreachable')
    return { threads: threads.length, emptied: 0, refused: [] }
  }
  // The item was removed (no list left), and its outcome never reached the hub.
  b.recordLeft(st, '2', { id: 'q1-0', messageId: '10', outcome: 'removed' })
  st.queues.set('2', [])
  await assert.rejects(() => b.sweepQueues(), /unreachable/)
  assert.deepEqual(sweeps[0].map((t) => [t.thread, t.left.map((e) => e.messageId)]), [['2', ['10']]])
  assert.equal(b.qs(st).left.get('2')?.length, 1, 'not forgotten until the hub took it')
  fail = false
  await b.sweepQueues()
  assert.deepEqual(sweeps[1][0].left.map((e) => e.messageId), ['10'])
  assert.equal(b.qs(st).left.get('2')?.length ?? 0, 0)
})

test('deleting one message of a merged item leaves a plain item that is not reported as merged', async () => {
  const { b, st, calls, click } = standIn()
  b.polled = true
  const edits = []
  b.hub.editMessage = async (channel, id, content) => edits.push({ id, content })
  await b.enqueue(st, '2', { text: 'one', messageId: '10', ackReplyTo: '10' })
  await b.enqueue(st, '2', { text: 'two', messageId: '11', ackReplyTo: '11' })
  await b.queueAction(click('merge', 'all'))
  const [merged] = st.queues.get('2')
  assert.equal(merged.parts.length, 2)

  await b.onMessageDelete({ id: '10' })
  const q = st.queues.get('2')
  assert.equal(q.length, 1)
  assert.equal(q[0].parts, undefined, 'one message left is no merge')
  assert.equal(q[0].messageId, '11')
  assert.equal(q[0].text, 'two')
  await b.flushQueueReports()
  const item = calls.report.at(-1).body.items[0]
  assert.equal(item.messageId, '11')
  assert.equal(item.parts, undefined)
  assert.match(edits.at(-1).content, /Queued at position 1/)

  // When it is sent it is a plain delivery, not part of a merge.
  st.turn = null
  st.currentChannelId = null
  st.firstmatePane = { pane_id: 'p1', agent_status: 'idle' }
  b.deliver = async () => ({ ok: true })
  await b.deliverNextQueued(st, '2')
  await b.flushQueueReports()
  const delivered = calls.report.flatMap((r) => r.body.left).filter((e) => e.outcome === 'delivered')
  assert.deepEqual(delivered.map((e) => [e.messageId, e.mergedInto ?? null]), [['11', null]])
})
