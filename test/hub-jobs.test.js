// Live jobs and the safe stop (`jobs`, `job-cancel`, `job-cancel-hook`),
// against a throwaway hub: the running turn and each worker as cards, the
// owner's stop mapped to /abort, and an older hub that has none of it.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'
import { JobReporter, jobIdOf } from '../src/jobs.js'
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
})

after(async () => {
  if (env) await env.stop()
})

const jobsOf = async (threadId) => (await env.owner.req('GET', `/client/threads/${threadId}/jobs`)).jobs
const cancel = (threadId, id, runId) => env.owner.req('POST', `/client/threads/${threadId}/jobs/${id}/cancel`, { run_id: runId })
const pane = () => env.fake.panes[0]

test('the bridge opts in to jobs and both stop features', async (t) => {
  if (needs(t)) return
  for (const feature of ['jobs', 'job-cancel', 'job-cancel-hook']) assert.ok(bridge.hubCaps.features.has(feature), feature)
})

test('the running turn is a job card with a run id and a stop, and ends done', async (t) => {
  if (needs(t)) return
  run = await env.openTurn('alpha', 'a job for the turn')
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running'), { what: 'the turn job' })
  assert.equal(job.cancellable, true)
  assert.match(job.run_id, /^[0-9a-f-]{36}$/)
  assert.equal(job.label, 'Firstmate is working')
  assert.match(job.detail ?? '', /Last step: /)

  env.finishTurn('That turn is done.')
  const done = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'done'), { what: 'the done job' })
  assert.equal(done.run_id, job.run_id)
  assert.equal(done.cancellable, false)
})

test('a safe stop on a run is /abort: the escape key, the queue cleared, then cancelled', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${run.thread.id} #alpha]\na run to stop`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Stop me.', tool: {}, stopReason: 'toolUse' }))
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running' && j.cancellable), { what: 'the new run' })
  const keys = env.fake.keys.length
  const requested = await cancel(run.thread.id, 'turn', job.run_id)
  assert.equal(requested.job.cancel.state, 'requested')

  await waitFor(() => env.fake.keys.length > keys, { what: 'the escape key' })
  assert.deepEqual(env.fake.keys.at(-1), { target: 'default:w1:p1', keys: ['esc'] })
  const stopped = await waitFor(async () => {
    const j = (await jobsOf(run.thread.id)).find((x) => x.id === 'turn' && x.run_id === job.run_id)
    return j?.cancel?.state === 'cancelled' ? j : null
  }, { what: 'the cancelled job' })
  assert.equal(stopped.state, 'failed')
  assert.equal(stopped.error, 'Cancelled')
  assert.equal(stopped.cancel.id, requested.job.cancel.id)
  // The same request is answered once, however often the hub wakes the bot.
  const count = env.fake.keys.length
  await bridge.readStopRequests()
  await sleep(300)
  assert.equal(env.fake.keys.length, count)
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(400)
})

test('a stop that did not stop the run says so, and the run keeps going', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${run.thread.id} #alpha]\na stubborn run`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Stubborn.', tool: {}, stopReason: 'toolUse' }))
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running' && j.cancellable && !j.cancel), { what: 'the stubborn run' })
  // The pane stays at work after the escape key.
  pane().agent_status = 'working'
  bridge.stopWaitMs = 700
  try {
    await cancel(run.thread.id, 'turn', job.run_id)
    const refused = await waitFor(async () => {
      const j = (await jobsOf(run.thread.id)).find((x) => x.id === 'turn' && x.run_id === job.run_id)
      return j?.cancel?.state === 'failed' ? j : null
    }, { what: 'the refused stop' })
    assert.match(refused.cancel.error, /still working/)
    assert.equal(refused.state, 'running')
    assert.equal(refused.run_id, job.run_id, 'the same run keeps its card')
  } finally {
    bridge.stopWaitMs = undefined
    pane().agent_status = 'idle'
  }
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Stubborn done.' }))
  const ended = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'done'), { what: 'the run ends on its own' })
  assert.equal(ended.run_id, job.run_id)
})

test('a stop that did not stop the run leaves the queue as it was', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${run.thread.id} #alpha]\na run with a queue`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Queued behind me.', tool: {}, stopReason: 'toolUse' }))
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running' && j.cancellable && !j.cancel), { what: 'the run' })
  await waitFor(async () => (await env.owner.req('GET', `/client/overview`)).sessions?.find((s) => s.id === run.thread.id)?.sendChoice === true, { what: 'sendChoice' })
  const queued = await env.owner.req('POST', `/client/channels/${run.thread.id}/messages`, { content: 'still wanted', delivery: 'queue' })
  const queueOf = () => env.owner.req('GET', `/client/threads/${run.thread.id}/queue`)
  await waitFor(async () => (await queueOf()).total === 1, { what: 'the queued item' })
  pane().agent_status = 'working'
  bridge.stopWaitMs = 700
  try {
    await cancel(run.thread.id, 'turn', job.run_id)
    await waitFor(async () => {
      const j = (await jobsOf(run.thread.id)).find((x) => x.id === 'turn' && x.run_id === job.run_id)
      return j?.cancel?.state === 'failed'
    }, { what: 'the refused stop' })
  } finally {
    bridge.stopWaitMs = undefined
    pane().agent_status = 'idle'
  }
  // The run is still going, so its queue is untouched: still listed, still
  // waiting, no "Removed from queue" and no removed outcome.
  assert.equal((await queueOf()).total, 1)
  const st = [...bridge.homes.values()][0]
  assert.equal(st.queues.get(run.thread.id)?.length, 1)
  const msgs = await env.messages(run.thread.id, 100)
  assert.ok(!msgs.some((m) => m.content === '-# Removed from queue'))
  assert.notEqual(msgs.find((m) => m.id === queued.id)?.delivery_outcome, 'removed')
  // Clear it by hand and close the run.
  const item = (await queueOf()).items[0]
  await env.owner.req('POST', `/client/threads/${run.thread.id}/queue/actions`, { action: 'remove', item: item.id })
  await waitFor(async () => (await queueOf()).total === 0, { what: 'the queue emptied' })
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Queue run done.' }))
  await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'done' && j.run_id === job.run_id), { what: 'the run ends on its own' })
})

test('a worker is a card without a stop, running then done when it leaves', async (t) => {
  if (needs(t)) return
  const summaryFile = path.join(env.home, 'state', 'home-summary.json')
  const summary = {
    schema: 'fm-secondmate-home-summary.v1',
    active_children: [{ id: 'w1', name: 'bug-hunt', kind: 'qa', repo: 'alpha' }],
    endpoints: [{ id: 'w1', state: 'working', endpoint: { target: 'default:w1:p9', exists: true } }],
  }
  fs.writeFileSync(summaryFile, JSON.stringify(summary))
  const alpha = await env.channel('alpha')
  const worker = await waitFor(async () => (await env.hub.bot(env.bot.secret).threads(alpha.id)).find((t) => t.name === 'bug-hunt'), { what: 'the worker thread' })
  const card = await waitFor(async () => {
    const all = [...(await jobsOf(worker.id)), ...(await jobsOf(run.thread.id))]
    return all.find((j) => j.id === 'worker-w1' && j.state === 'running')
  }, { what: 'the worker job' })
  assert.equal(card.label, 'bug-hunt (qa)')
  assert.equal(card.cancellable ?? false, false)

  summary.active_children = []
  summary.endpoints = [{ id: 'w1', endpoint: { target: 'default:w1:p9', exists: false } }]
  fs.writeFileSync(summaryFile, JSON.stringify(summary))
  await waitFor(async () => {
    const all = [...(await jobsOf(worker.id)), ...(await jobsOf(run.thread.id))]
    return all.find((j) => j.id === 'worker-w1' && j.state === 'done')
  }, { what: 'the worker job done' })
})

test('a restart mid-turn goes on with the same card, and a run the restart lost is closed', async (t) => {
  if (needs(t)) return
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${run.thread.id} #alpha]\na run across a restart`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Across.', tool: {}, stopReason: 'toolUse' }))
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running'), { what: 'the run' })
  await bridge.stop()
  bridge = await env.startBridge()
  await waitFor(async () => bridge.jobs.records.size > 0, { what: 'the card adopted again' })
  const after = (await jobsOf(run.thread.id)).find((j) => j.id === 'turn')
  assert.equal(after.run_id, job.run_id, 'the same run id')
  assert.equal(after.state, 'running')
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Across done.' }))
  await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'done'), { what: 'done after the restart' })

  // A run the old process left open, with nothing running now: the next
  // connect closes it instead of leaving it to stall for good.
  fs.appendFileSync(env.sessionFile, userEntry(`[vocorum channel=${run.thread.id} #alpha]\nthe last run`))
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Last.', tool: {}, stopReason: 'toolUse' }))
  const last = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running'), { what: 'the last run' })
  await bridge.stop()
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: 'Finished while the bridge was down.' }))
  const state = path.join(env.hub.root, 'vocorum-bridge.state.json')
  const saved = JSON.parse(fs.readFileSync(state, 'utf8'))
  saved.homes[env.machine].jobRun = null
  fs.writeFileSync(state, JSON.stringify(saved))
  bridge = await env.startBridge()
  const closed = await waitFor(async () => {
    const j = (await jobsOf(run.thread.id)).find((x) => x.id === 'turn' && x.run_id === last.run_id)
    return j && j.state !== 'running' ? j : null
  }, { what: 'the lost run closed' })
  assert.equal(closed.state, 'failed')
  assert.match(closed.error, /restarted/)
})

test('job ids are safe for the hub', () => {
  assert.equal(jobIdOf('worker', 'a b/c'), 'worker-a_b_c')
  assert.equal(jobIdOf('x'.repeat(100)).length, 64)
})

test('without the jobs feature nothing is reported and nothing is offered', async () => {
  const calls = []
  const b = new Bridge({ hub: { stateDir: env.root }, herdr: { pollMs: 1000 }, homes: [] }, { log: () => {} })
  b.hub = {
    hello: async () => ({ features: ['send-once'] }),
    putJob: async (...a) => calls.push(a),
    listJobs: async () => ({ jobs: [] }),
    jobCancellations: async () => ({ jobs: [] }),
  }
  b.jobs.hub = b.hub
  await b.sayHello()
  b.homes.set('h', {
    home: { name: 'h', path: '/tmp/h' },
    channels: new Map([['2', { name: 'alpha', kind: 'project', thread: 'x', parentId: '1' }]]),
    workers: new Map(),
    lastConversationByChannel: new Map(),
    currentChannelId: '2',
    queues: new Map(),
    pending: [],
  })
  await b.syncJobs()
  await b.readStopRequests()
  assert.deepEqual(calls, [])
  assert.equal(b.jobs.cancel, false)
})

test('a hub that has jobs but no stop gets a card with no run id and no stop', async () => {
  const calls = []
  const hub = { putJob: async (thread, id, body) => calls.push({ thread, id, body }), listJobs: async () => ({ jobs: [] }) }
  const jobs = new JobReporter(hub, { log: () => {} })
  jobs.enable({ jobs: true, cancel: false })
  await jobs.sync([{ key: 'k', thread: '9', id: 'turn', label: 'Firstmate is working', state: 'running', runId: 'run-1', cancellable: true }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.run_id, undefined)
  assert.equal(calls[0].body.cancellable, undefined)
  assert.equal(calls[0].body.state, 'running')
  assert.ok(Number.isSafeInteger(calls[0].body.at))
  // An unchanged card is only repeated as a heartbeat, never on every poll.
  await jobs.sync([{ key: 'k', thread: '9', id: 'turn', label: 'Firstmate is working', state: 'running', runId: 'run-1', cancellable: true }])
  assert.equal(calls.length, 1)
  await jobs.sync([])
  assert.equal(calls.at(-1).body.state, 'done')
})

test('a stop request for a run that is not registered here is refused, never guessed at, and answered once', async () => {
  const puts = []
  const hub = {
    putJob: async (thread, id, body) => puts.push({ thread, id, body }),
    jobCancellations: async () => ({ jobs: [{ id: 'turn', thread_id: '9', run_id: 'run-from-before', state: 'running', label: 'Firstmate is working', cancel: { id: 'c-1', state: 'requested' } }] }),
  }
  const jobs = new JobReporter(hub, { log: () => {} })
  jobs.enable({ jobs: true, cancel: true })
  let stops = 0
  const stop = async () => {
    stops += 1
    return { ok: true }
  }
  await jobs.readCancellations(stop)
  await jobs.readCancellations(stop)
  assert.equal(stops, 0, 'nothing is stopped for a run this process does not hold')
  assert.equal(puts.length, 1, 'the same request is answered once')
  assert.equal(puts[0].body.cancel_result, 'failed')
  assert.equal(puts[0].body.cancel_id, 'c-1')
  assert.equal(puts[0].body.run_id, 'run-from-before')
  assert.equal(puts[0].body.state, 'running')
  assert.match(puts[0].body.cancel_error, /not active/)
})

test('a transient error on the cancel report is retried with the cancel answer, and the run is not stopped twice', async () => {
  const puts = []
  let fail = true
  const run = { outcome: null }
  const hub = {
    putJob: async (thread, id, body) => {
      puts.push({ thread, id, body })
      if (fail && body.cancel_result === 'cancelled') {
        fail = false
        throw new Error('fetch failed')
      }
    },
    jobCancellations: async () => ({ jobs: [{ id: 'turn', thread_id: '9', run_id: 'run-1', state: 'running', label: 'Firstmate is working', cancel: { id: 'c-1', state: 'requested' } }] }),
  }
  let now = 1_000_000
  const jobs = new JobReporter(hub, { log: () => {}, now: () => now })
  jobs.enable({ jobs: true, cancel: true })
  await jobs.sync([{ key: 'k', thread: '9', id: 'turn', label: 'Firstmate is working', state: 'running', runId: 'run-1', run, cancellable: true }])
  let stops = 0
  const stop = async () => {
    stops += 1
    return { ok: true }
  }
  await jobs.readCancellations(stop)
  assert.equal(stops, 1)
  const first = puts.at(-1).body
  assert.equal(first.cancel_result, 'cancelled')
  // The hub wakes the bot again for the same request: the run is not stopped twice, the answer is sent again.
  await jobs.readCancellations(stop)
  assert.equal(stops, 1, 'stopped once')
  const retried = puts.at(-1).body
  assert.equal(retried.cancel_id, 'c-1')
  assert.equal(retried.cancel_result, 'cancelled')
  assert.equal(retried.state, 'failed')
  assert.equal(jobs.records.size, 0)

  // The same through the poll's own retry of a card that did not close.
  const again = []
  let failAgain = true
  const hub2 = {
    putJob: async (thread, id, body) => {
      again.push(body)
      if (failAgain && body.cancel_result === 'cancelled') {
        failAgain = false
        throw new Error('fetch failed')
      }
    },
    jobCancellations: hub.jobCancellations,
  }
  const jobs2 = new JobReporter(hub2, { log: () => {}, now: () => now })
  jobs2.enable({ jobs: true, cancel: true })
  await jobs2.sync([{ key: 'k', thread: '9', id: 'turn', label: 'Firstmate is working', state: 'running', runId: 'run-1', run: { outcome: null }, cancellable: true }])
  await jobs2.readCancellations(stop)
  now += 11_000
  await jobs2.sync([])
  assert.equal(again.at(-1).cancel_result, 'cancelled', 'the poll retry carries the cancel answer too')
  assert.equal(again.at(-1).cancel_id, 'c-1')
})
