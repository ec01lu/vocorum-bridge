import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HerdrClient, discoverSocket, findFirstmatePane, isPanel, parsePane, sameDir, sessionPathOf, workingDirs } from '../src/herdr.js'

const pane = (over = {}) => ({
  pane_id: 'w1:p1',
  tab_id: 'w1:t1',
  workspace_id: 'w1',
  label: null,
  agent: 'pi',
  agent_status: 'idle',
  cwd: '/home/x',
  foreground_cwd: null,
  agent_session: null,
  focused: false,
  ...over,
})

test('parsePane keeps only the fields the bridge trusts', () => {
  const p = parsePane({
    pane_id: 'w1:p1',
    tab_id: 'w1:t1',
    workspace_id: 'w1',
    label: '',
    agent: 'pi',
    display_agent: 'pi',
    agent_status: 'working',
    cwd: '/home/x',
    foreground_cwd: '/home/x/proj',
    agent_session: { kind: 'path', value: '/s.jsonl' },
    focused: true,
  })
  assert.equal(p.pane_id, 'w1:p1')
  assert.equal(p.label, null)
  assert.equal(p.agent, 'pi')
  assert.equal(p.agent_status, 'working')
  assert.equal(sessionPathOf(p), '/s.jsonl')
  assert.deepEqual(workingDirs(p), ['/home/x', '/home/x/proj'])
  assert.equal(parsePane({}), null)
})

test('an id-only agent_session is not a transcript path', () => {
  const p = parsePane({ pane_id: 'w1:p1', agent_session: { kind: 'id', value: 'abc' } })
  assert.equal(sessionPathOf(p), null)
})

test('the crew chat panel is never mistaken for firstmate', () => {
  const panel = pane({ label: 'herdr-wsl-panel' })
  assert.equal(isPanel(panel), true)
  assert.equal(findFirstmatePane([panel, pane({ pane_id: 'w1:p2' })], '/home/x')?.pane_id, 'w1:p2')
})

test('firstmate is the agent pane whose directory is the home, not a worker', () => {
  const worker = pane({ pane_id: 'w1:p2', cwd: '/home/x/.treehouse/a/1/proj' })
  const fm = pane({ pane_id: 'w1:p3', cwd: '/home/x' })
  const noAgent = pane({ pane_id: 'w1:p4', cwd: '/home/x', agent: null })
  assert.equal(findFirstmatePane([worker, noAgent, fm], '/home/x/')?.pane_id, 'w1:p3')
  assert.equal(findFirstmatePane([worker], '/home/x'), null)
})

test('sameDir ignores a trailing slash only', () => {
  assert.equal(sameDir('/a/b/', '/a/b'), true)
  assert.equal(sameDir('/a/b', '/a/bc'), false)
})

test('a configured socket that does not exist is not used', () => {
  assert.equal(discoverSocket({ herdr: { socket: '/nonexistent/herdr.sock' } }), null)
})

test('a Pi pane wins when another agent also sits in the home', () => {
  const claude = pane({ pane_id: 'w1:p1', agent: 'claude', cwd: '/home/x' })
  const pi = pane({ pane_id: 'w1:p2', agent: 'pi', cwd: '/home/x' })
  assert.equal(findFirstmatePane([claude, pi], '/home/x').pane_id, 'w1:p2')
  assert.equal(findFirstmatePane([claude], '/home/x').pane_id, 'w1:p1')
})

test('a wedged herdr request times out instead of hanging', async () => {
  const net = await import('node:net')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-hang-'))
  const sock = path.join(root, 'h.sock')
  const server = net.createServer(() => {})
  await new Promise((r) => server.listen(sock, r))
  const client = new HerdrClient(sock, { timeoutMs: 300 })
  const started = Date.now()
  await assert.rejects(() => client.paneList(), /timed out/)
  assert.ok(Date.now() - started < 3000)
  client.close()
  server.unref()
  server.closeAllConnections?.()
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})
