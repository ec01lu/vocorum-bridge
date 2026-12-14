// What a bridge restart must not lose, against a throwaway hub: a message a
// person sent while the bridge was down (the hello gives it again at once, and
// it is taken only once the herdr pane is known), and a stop the owner asked
// for while the bridge was down (read only once the run's card is registered).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs'
import { assistantEntry, sleep, startEnv, userEntry, waitFor } from './helpers/e2e.js'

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

const jobsOf = async (threadId) => (await env.owner.req('GET', `/client/threads/${threadId}/jobs`)).jobs
const cancel = (threadId, id, runId) => env.owner.req('POST', `/client/threads/${threadId}/jobs/${id}/cancel`, { run_id: runId })
const messageOf = async (channelId, id) => (await env.messages(channelId, 100)).find((m) => m.id === id)

test('a message sent while the bridge was down is taken and answered accepted after a restart', async (t) => {
  if (needs(t)) return
  const alpha = await env.channel('alpha')
  await bridge.stop()
  const before = env.fake.prompts.length
  const sent = await env.owner.send(alpha.id, 'owed while the bridge was down')
  assert.equal(sent.inbox?.state, 'committed')
  bridge = await env.startBridge()
  await waitFor(() => env.fake.prompts.length > before, { what: 'the owed prompt', timeout: 20_000 })
  assert.match(env.fake.prompts.at(-1).text, /owed while the bridge was down$/)
  const answered = await waitFor(async () => {
    const m = await messageOf(alpha.id, sent.id)
    return m?.inbox?.state === 'accepted' ? m : null
  }, { what: 'the accepted receipt' })
  assert.equal(answered.inbox.state, 'accepted')
  await env.closeLastPrompt()
})

test('a stop asked for while the bridge was down is carried out after a restart', async (t) => {
  if (needs(t)) return
  const run = await env.openTurn('alpha', 'a run to stop across a restart')
  const job = await waitFor(async () => (await jobsOf(run.thread.id)).find((j) => j.id === 'turn' && j.state === 'running' && j.cancellable), { what: 'the run card' })
  await bridge.stop()
  const requested = await cancel(run.thread.id, 'turn', job.run_id)
  assert.equal(requested.job.cancel.state, 'requested')
  const keys = env.fake.keys.length
  bridge = await env.startBridge()
  await waitFor(() => env.fake.keys.length > keys, { what: 'the escape key', timeout: 20_000 })
  assert.deepEqual(env.fake.keys.at(-1), { target: 'default:w1:p1', keys: ['esc'] })
  const stopped = await waitFor(async () => {
    const j = (await jobsOf(run.thread.id)).find((x) => x.id === 'turn' && x.run_id === job.run_id)
    return j?.cancel?.state === 'cancelled' ? j : null
  }, { what: 'the cancelled job' })
  assert.equal(stopped.error, 'Cancelled')
  fs.appendFileSync(env.sessionFile, assistantEntry({ text: '', stopReason: 'aborted', errorMessage: 'Operation aborted' }))
  await sleep(300)
})
