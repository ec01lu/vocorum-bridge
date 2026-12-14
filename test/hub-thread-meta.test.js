// Thread metadata (`PUT /hub/threads/{thread}/meta`): each thread the bridge
// makes or uses says in one line what it is for, and a worker that is a
// scheduled routine is marked, against a throwaway hub. A line a person set
// from a device is kept, and a hub without the route is asked once.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'
import { startEnv, waitFor } from './helpers/e2e.js'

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

before(async () => {
  env = await startEnv()
  bridge = await env.startBridge()
  modern = bridge.hubCaps.features.has('job-cancel-hook')
})

after(async () => {
  if (env) await env.stop()
})

async function metaOf(threadId) {
  const res = await fetch(`${env.hub.api}/hub/threads/meta?thread=${threadId}`, { headers: { authorization: `Bot ${env.bot.secret}` } })
  assert.equal(res.status, 200)
  return (await res.json()).threads[0]
}

async function startThread(channelName, text) {
  const channel = await env.channel(channelName)
  const before = env.fake.prompts.length
  await env.owner.send(channel.id, text)
  await waitFor(() => env.fake.prompts.length > before, { what: 'the prompt' })
  const thread = await waitFor(() => env.threadFor(channel.id, text), { what: 'the thread' })
  await env.closeLastPrompt()
  return thread
}

test('a thread a message opens says what it is for, by the channel it belongs to', async (t) => {
  if (needs(t)) return
  const thread = await startThread('alpha', 'first thread with a line')
  const meta = await waitFor(async () => {
    const m = await metaOf(thread.id)
    return m.role_line ? m : null
  }, { what: 'the role line' })
  assert.equal(meta.role_line, 'Firstmate on the alpha project')
  assert.equal(meta.lifecycle === 'routine', false)

  const home = await startThread('firstmate', 'a word with the home')
  const homeMeta = await waitFor(async () => ((await metaOf(home.id)).role_line ? metaOf(home.id) : null), { what: 'the home thread line' })
  assert.equal(homeMeta.role_line, 'Firstmate for the firstmate-home home')
})

test('a message sent as fork gives its new thread a line too', async (t) => {
  if (needs(t)) return
  // A turn is open so the fork is a thread of its own, not a prompt for this one.
  const { thread } = await env.openTurn('beta', 'a turn that forks')
  await waitFor(async () => (await env.owner.req('GET', '/client/overview')).sessions?.find((s) => s.id === thread.id)?.sendChoice === true, { what: 'sendChoice' })
  const channel = await env.channel('beta')
  await env.owner.req('POST', `/client/channels/${thread.id}/messages`, { content: 'a fork with a line', delivery: 'fork' })
  const forked = await waitFor(() => env.threadFor(channel.id, 'a fork with a line'), { what: 'the fork thread' })
  const meta = await waitFor(async () => ((await metaOf(forked.id)).role_line ? metaOf(forked.id) : null), { what: 'the fork line' })
  assert.equal(meta.role_line, 'Firstmate on the beta project')
  // The fork's prompt waits for the open turn, then runs; close it too.
  env.finishTurn('Fork turn done.')
  await waitFor(() => /a fork with a line$/.test(env.fake.prompts.at(-1).text), { what: 'the fork prompt' })
  await env.closeLastPrompt()
})

test('a line a person set from a device is kept when the bridge adopts the thread again', async (t) => {
  if (needs(t)) return
  const alpha = await env.channel('alpha')
  const own = await waitFor(() => env.threadFor(alpha.id, 'first thread with a line'), { what: 'the thread' })
  await env.owner.req('PATCH', `/client/channels/${own.id}`, { role_line: 'Set by hand' })
  // A thread from before the bridge made any (no line at all).
  const bare = await env.hub.bot(env.bot.secret).createThread(alpha.id, 'a thread from before')

  await bridge.stop()
  bridge = await env.startBridge()
  for (const thread of [own, bare]) {
    const before = env.fake.prompts.length
    await env.owner.send(thread.id, `a word in ${thread.name}`)
    await waitFor(() => env.fake.prompts.length > before, { what: 'the prompt' })
    await env.closeLastPrompt()
  }
  await waitFor(async () => (await metaOf(bare.id)).role_line === 'Firstmate on the alpha project', { what: 'the line of the adopted thread' })
  assert.equal((await metaOf(own.id)).role_line, 'Set by hand')
})

test('a worker thread says which worker it is, and a routine is marked', async (t) => {
  if (needs(t)) return
  const summaryFile = path.join(env.home, 'state', 'home-summary.json')
  fs.writeFileSync(
    summaryFile,
    JSON.stringify({
      schema: 'fm-secondmate-home-summary.v1',
      active_children: [
        { id: 'w1', name: 'bug-hunt', kind: 'qa', repo: 'alpha' },
        { id: 'w2', name: 'nightly-check', kind: 'routine', repo: 'alpha' },
      ],
      endpoints: [
        { id: 'w1', state: 'working', endpoint: { target: 'default:w1:p9', exists: true } },
        { id: 'w2', state: 'working', endpoint: { target: 'default:w1:p8', exists: true } },
      ],
    }),
  )
  const alpha = await env.channel('alpha')
  const threads = async (name) => waitFor(() => env.threadFor(alpha.id, name), { what: `the ${name} thread` })
  const hunt = await threads('bug-hunt')
  const nightly = await threads('nightly-check')
  const huntMeta = await waitFor(async () => ((await metaOf(hunt.id)).role_line ? metaOf(hunt.id) : null), { what: 'the worker line' })
  assert.equal(huntMeta.role_line, 'Worker bug-hunt (qa)')
  assert.notEqual(huntMeta.lifecycle, 'routine')
  const nightlyMeta = await waitFor(async () => {
    const m = await metaOf(nightly.id)
    return m.role_line && m.lifecycle === 'routine' ? m : null
  }, { what: 'the routine mark' })
  assert.equal(nightlyMeta.role_line, 'Worker nightly-check (routine)')
  fs.writeFileSync(summaryFile, JSON.stringify({ schema: 'fm-secondmate-home-summary.v1', active_children: [], endpoints: [] }))
})

test('a routine is marked even when a person already set the thread\'s line', async (t) => {
  if (needs(t)) return
  const summaryFile = path.join(env.home, 'state', 'home-summary.json')
  const alpha = await env.channel('alpha')
  // The thread exists with a line a person wrote, before the worker is known as a routine.
  const thread = await env.hub.bot(env.bot.secret).createThread(alpha.id, 'weekly-sweep')
  await env.owner.req('PATCH', `/client/channels/${thread.id}`, { role_line: 'Kept by hand' })
  fs.writeFileSync(
    summaryFile,
    JSON.stringify({
      schema: 'fm-secondmate-home-summary.v1',
      active_children: [{ id: 'w3', name: 'weekly-sweep', kind: 'routine', repo: 'alpha' }],
      endpoints: [{ id: 'w3', state: 'working', endpoint: { target: 'default:w1:p7', exists: true } }],
    }),
  )
  const meta = await waitFor(async () => {
    const m = await metaOf(thread.id)
    return m.lifecycle === 'routine' ? m : null
  }, { what: 'the routine mark' })
  assert.equal(meta.role_line, 'Kept by hand', 'the person\'s line is kept')
  fs.writeFileSync(summaryFile, JSON.stringify({ schema: 'fm-secondmate-home-summary.v1', active_children: [], endpoints: [] }))
})

function standIn(setThreadMeta) {
  const calls = { get: 0, set: [] }
  const b = new Bridge({ hub: { stateDir: env.root }, herdr: { pollMs: 1000 }, homes: [] }, { log: () => {} })
  b.hub = {
    getThreadMeta: async () => {
      calls.get += 1
      return { threads: [{ role_line: null }] }
    },
    setThreadMeta: async (thread, body) => {
      calls.set.push({ thread, body })
      return setThreadMeta(thread, body)
    },
  }
  return { b, calls }
}

test('a hub before the route is asked once and then left alone; one with it is asked once per thread', async () => {
  const old = standIn(async () => {
    const e = new Error('vocorum REST PUT /hub/threads/2/meta: 404 Not found')
    e.status = 404
    throw e
  })
  old.b.describeThread('2', 'Firstmate on the alpha project', { fresh: true })
  await waitFor(() => old.b.metaState === 'no', { what: 'the refusal' })
  old.b.describeThread('3', 'Firstmate on the alpha project', { fresh: true })
  assert.equal(old.calls.set.length, 1)

  const hub = standIn(async () => ({ thread_id: '2' }))
  hub.b.describeThread('2', 'Firstmate on the alpha project', { fresh: true })
  hub.b.describeThread('2', 'Firstmate on the alpha project', { fresh: true })
  hub.b.describeThread('2', 'Firstmate on the alpha project')
  await waitFor(() => hub.calls.set.length === 1, { what: 'one set' })
  assert.equal(hub.calls.get, 0, 'a thread just made is not read first')
  assert.deepEqual(hub.calls.set[0].body, { role_line: 'Firstmate on the alpha project' })
  await waitFor(() => hub.b.metaState === 'yes', { what: 'the route known' })

  // Another machine's or an unknown thread is that thread's own refusal, not the hub's.
  const mine = standIn(async () => {
    const e = new Error('vocorum REST PUT /hub/threads/9/meta: 404 Unknown thread')
    e.status = 404
    throw e
  })
  mine.b.describeThread('9', 'Firstmate on the alpha project', { fresh: true })
  await waitFor(() => mine.calls.set.length === 1, { what: 'the unknown thread' })
  assert.notEqual(mine.b.metaState, 'no')
})

test('a hub that failed hello is never asked for a role line', async () => {
  const { b, calls } = standIn(async () => ({}))
  b.hub.hello = async () => {
    const e = new Error('404 Not found')
    e.status = 404
    throw e
  }
  await b.sayHello()
  b.describeThread('2', 'Firstmate on the alpha project', { fresh: true })
  assert.equal(calls.set.length, 0)
})
