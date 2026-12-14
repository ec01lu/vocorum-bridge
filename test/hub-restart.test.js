// What a bridge restart must not lose, against a throwaway hub: a message a
// person sent while the bridge was down (the hello gives it again at once, and
// it is taken only once the herdr pane is known).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startEnv, waitFor } from './helpers/e2e.js'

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
