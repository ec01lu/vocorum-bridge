// A real-herdr check for the bridge's Herdr client, run inside the Herdr lab
// session by test/lab/run-lab.sh. It reads a Pi pane's input line, types a
// half-typed draft, refuses to prompt over it, clears it, sends the prompt
// through agent.prompt and confirms Pi answered and wrote a session file the
// bridge's reader can follow. Stand-in model only; no captain credentials.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { HerdrClient, findFirstmatePane, sameDir, workingDirs } from '../../src/herdr.js'
import { inputBox } from '../../src/draft.js'
import { SessionReader } from '../../src/session.js'

const [socket, paneId, labHome, sessionsDir] = process.argv.slice(2)
const helper = process.env.HERDR_LAB_HELPER
const session = process.env.HERDR_LAB_SESSION

const cli = (...args) => execFileSync(helper, ['run', session, ...args], { encoding: 'utf8', env: process.env })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fail = (m) => {
  console.error(`FAIL ${m}`)
  process.exit(1)
}
const ok = (m) => console.log(`ok   ${m}`)

async function waitFor(fn, { timeout = 30000, every = 300, what = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeout) fail(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

const client = new HerdrClient(socket)
await client.paneList()
ok('the herdr socket answers pane.list')

const panes = await client.paneList()
const pane = findFirstmatePane(panes, labHome)
if (!pane) fail(`no agent pane with cwd ${labHome} (${panes.map((p) => `${p.pane_id}:${p.agent}:${p.cwd}`).join(', ')})`)
if (pane.pane_id !== paneId) fail(`found ${pane.pane_id}, expected ${paneId}`)
if (pane.agent !== 'pi') fail(`pane agent is ${pane.agent}, expected pi`)
ok(`found the Pi pane ${pane.pane_id} in the lab home`)

if (!pane.agent_session?.value) fail('herdr reported no Pi session path for the pane')
if (!pane.agent_session.value.startsWith(sessionsDir)) fail(`session file ${pane.agent_session.value} is outside the lab session dir`)
ok(`herdr reports the Pi session file ${pane.agent_session.value}${fs.existsSync(pane.agent_session.value) ? '' : ' (not written yet)'}`)

const screenText = await client.agentRead(pane.pane_id, 'visible', 'text')
if (!screenText || !screenText.trim()) fail('agent.read returned an empty screen')
let box = inputBox(screenText)
if (box.kind !== 'empty') fail(`expected an empty input line, got ${box.kind} ${box.text ?? ''}`)
ok('agent.read finds the empty input line (no draft)')

cli('pane', 'send-text', pane.pane_id, 'half typed lab draft')
await waitFor(async () => inputBox(await client.agentRead(pane.pane_id, 'visible', 'text')).kind === 'draft', { what: 'the draft to show' })
box = inputBox(await client.agentRead(pane.pane_id, 'visible', 'text'))
ok(`the draft is seen as a draft: ${JSON.stringify(box.text)}`)

cli('pane', 'send-keys', pane.pane_id, 'ctrl+u')
await waitFor(async () => inputBox(await client.agentRead(pane.pane_id, 'visible', 'text')).kind === 'empty', { what: 'the draft to clear' })
ok('ctrl+u clears the draft, so a send is allowed again')

await client.agentPrompt(pane.pane_id, 'say hello from the lab')
ok('agent.prompt returned')
const sessionPath = await waitFor(() => (fs.existsSync(pane.agent_session.value) ? pane.agent_session.value : null), {
  timeout: 30000,
  what: 'Pi to write its session file',
})
const reader = new SessionReader(sessionPath, { startAtEnd: false })

const seen = []
await waitFor(
  async () => {
    seen.push(...reader.read())
    return seen.some((e) => e.role === 'assistant' && /Lab answer from the stand-in model/.test(e.text))
  },
  { timeout: 60000, what: 'Pi to answer from the stand-in model' },
)
ok('Pi took the prompt over agent.prompt and answered through the stand-in model')

const user = seen.filter((e) => e.role === 'assistant')
if (!user.length) fail('no assistant entry in the session file')
const final = user.at(-1)
if (!/echo/.test(final.model ?? '')) fail(`session entry model is ${final.model}, expected the stand-in echo model`)
if (final.stopReason !== 'stop') fail(`session entry stopReason is ${final.stopReason}`)
ok(`the session file is readable: model ${final.model}, stopReason ${final.stopReason}`)

// The bridge's own notion of "is this pane firstmate" is the working directory.
if (!workingDirs(pane).some((d) => sameDir(d.trimEnd('/'), labHome))) fail('workingDirs does not contain the lab home')
ok('workingDirs matches the lab home, as findFirstmatePane requires')

await client.close()
console.log('LAB SMOKE PASSED')
