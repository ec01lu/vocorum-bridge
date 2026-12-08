// The parity oracle: our lines against Kimaki's own functions.
//
// Kimaki's formatting modules are pure (no Discord, no OpenCode), so a copy of
// its `dist/` can be imported and asked what it would post. This test asks both
// implementations the same questions and fails on any difference, which is the
// drift net the bug-hunt trio runs.
//
// It is skipped unless KIMAKI_REF points at such a copy, because the package is
// not a dependency of this repo and must never be imported from an installed
// firstmate machine's Kimaki directory. The recipe in
// `data/vocorum-bridge-parity/test-recipe.md` shows how to make the copy:
//
//   npm pack kimaki@1.10.0 --pack-destination /tmp && tar xzf /tmp/kimaki-1.10.0.tgz -C /tmp
//   KIMAKI_REF=/tmp/package/dist npm test
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import * as ours from '../src/render.js'
import { stripQueueSuffix } from '../src/queue.js'

const REF = process.env.KIMAKI_REF || ''
const available = REF && fs.existsSync(path.join(REF, 'format-parts.js'))

const TOOL_CASES = [
  // OpenCode's shell tool is a real tool named `shell`; its bash tool is `bash`.
  { name: 'shell', input: { command: 'pnpm test', description: 'run tests' } },
  { name: 'shell', input: { command: 'ls -la' } },
  { name: 'shell', input: { command: 'serve', background: true } },
  { name: 'bash', input: { command: 'printf "ok"' } },
  { name: 'bash', input: { command: 'pnpm test', description: 'run tests' } },
  { name: 'edit', input: { path: '/a/b/c.ts', oldString: 'a\nb\nc', newString: 'a\nB\nc\nd' } },
  { name: 'write', input: { path: '/a/b.md', content: 'x\ny' } },
  { name: 'patch', input: { patchText: '*** Begin Patch\n*** Update File: a.ts\n+x\n-y\n*** End Patch' } },
  { name: 'subagent', input: { agent: 'general', description: 'scan docs', background: true } },
  { name: 'skill', input: { id: 'bug-hunt' } },
  { name: 'execute', input: { description: 'run it' } },
  { name: 'grep', input: { pattern: 'foo.*bar' } },
  { name: 'glob', input: { pattern: '*.md' } },
  { name: 'webfetch', input: { url: 'https://x.y' } },
  { name: 'mcp__x', input: { query: 'hello world', n: 3 } },
  { name: 'read', input: { path: '/a/b' } },
]

const FOOTERS = [
  { directory: '/p/repo', projectDirectory: '/p/repo', branch: 'main', defaultBranch: 'main', durationMs: 15_000, contextTokens: 31_000, contextLimit: 100_000, model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' }, agent: 'build', defaultAgent: 'build', backgroundShells: 0, backgroundTasks: 0 },
  { directory: '/p/repo', projectDirectory: null, branch: 'fm/x', defaultBranch: 'main', durationMs: 900, contextTokens: 10, contextLimit: null, model: { providerID: 'x', id: 'y' }, agent: null, defaultAgent: null, backgroundShells: 2, backgroundTasks: 1 },
  { directory: '/p/repo', projectDirectory: '/p/repo', branch: 'dev', defaultBranch: 'main', durationMs: 3_700_000, contextTokens: 99_999, contextLimit: 100_000, model: { providerID: 'x', id: 'y', variant: 'high' }, agent: 'general', defaultAgent: 'build', backgroundShells: 0, backgroundTasks: 0 },
]

const SUFFIXES = ['do it', 'do it. queue', 'do it queue', 'do it q', 'faq', 'a\nq', 'a? q.', 'queue', 'x btw', 'x. btw queue']

test('our lines equal Kimaki\'s own formatting functions', { skip: available ? false : 'set KIMAKI_REF to a copy of kimaki\'s dist/ to run the oracle' }, async () => {
  const kimaki = await import(path.join(REF, 'format-parts.js'))
  const se = await import(path.join(REF, 'session-events.js'))

  for (const call of TOOL_CASES) {
    assert.equal(ours.formatToolLine(call), kimaki.formatToolLine(call), `tool ${call.name}`)
    assert.equal(ours.formatToolLine(call, { label: 'general' }), kimaki.formatToolLine(call, { label: 'general' }), `labelled tool ${call.name}`)
  }
  for (const args of FOOTERS) assert.equal(ours.formatFooter(args), kimaki.formatFooter(args), `footer ${JSON.stringify(args)}`)
  for (const args of [
    { model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' }, agent: 'build' },
    { model: { providerID: 'x', id: 'y', variant: 'high' }, agent: 'general' },
  ]) {
    assert.equal(ours.formatBanner(args), kimaki.formatBanner(args))
  }
  assert.equal(ours.formatError('boom  again'), kimaki.formatError('boom  again'))
  assert.equal(ours.formatCompacted({ tokens: 12_000, percent: 12 }), kimaki.formatCompacted({ tokens: 12_000, percent: 12 }))
  assert.equal(ours.formatCompacted({ tokens: null, percent: null }), kimaki.formatCompacted({ tokens: null, percent: null }))
  assert.equal(ours.formatModelSwitched({ name: 'Claude Opus 5.5', variant: 'high' }), kimaki.formatModelSwitched({ name: 'Claude Opus 5.5', variant: 'high' }))
  assert.equal(ours.formatAgentSwitched({ agent: 'general', previous: 'build' }), kimaki.formatAgentSwitched({ agent: 'general', previous: 'build' }))
  assert.equal(ours.formatSubagentFinished({ agent: 'general', description: 'docs' }), kimaki.formatSubagentFinished({ agent: 'general', description: 'docs' }))
  assert.equal(ours.formatToolFailed({ name: 'shell', message: 'exit 1\nmore' }), kimaki.formatToolFailed({ name: 'shell', message: 'exit 1\nmore' }))
  assert.equal(ours.formatToolFailed({ name: 'glob', message: 'no match', label: 'general' }), kimaki.formatToolFailed({ name: 'glob', message: 'no match', label: 'general' }))
  for (const ms of [999, 1000, 79_000, 3_700_000]) assert.equal(ours.formatDuration(ms), se.formatDuration(ms))
  for (const n of [0, 999, 1_250]) assert.equal(ours.formatTokens(n), se.formatTokens(n))
  for (const v of ['text', 'tools']) {
    // Kimaki's own tool names. Pi's `ls`/`find` have no Kimaki name; the bridge
    // hides them like `glob`, which is the closest faithful choice.
    for (const name of ['read', 'glob', 'grep', 'shell', 'edit', 'write', 'patch', 'subagent', 'question', 'kimaki_x', 'webfetch']) {
      assert.equal(ours.isToolVisible({ name, input: {} }, v), kimaki.isToolVisible({ name, input: {} }, v), `${v} ${name}`)
    }
  }

  // The queue suffix is parsed by Kimaki's routes.ts; the same rule decides
  // whether a message waits or interrupts.
  const routesPath = path.join(REF, '..', 'src', 'routes.ts')
  const routesDist = path.join(REF, 'routes.js')
  if (fs.existsSync(routesDist)) {
    const routes = await import(routesDist)
    for (const text of SUFFIXES) {
      const parsed = routes.parseTextMessage({ content: text })
      const expected = parsed && parsed.kind === 'queue'
      const stripped = stripQueueSuffix(text)
      // An empty prompt is dropped by both sides before it reaches a queue.
      assert.equal(stripped.queue && stripped.text !== '', Boolean(expected), `suffix ${JSON.stringify(text)}`)
    }
  }

  // The reference implements none of the hub-only features: adding them would
  // be drift, so the bridge must not either (plan rows I1-I3).
  const srcDir = fs.existsSync(routesPath) ? path.dirname(routesPath) : null
  if (srcDir) {
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.includes('.test.'))
    const all = files.map((f) => fs.readFileSync(path.join(srcDir, f), 'utf8')).join('\n')
    for (const needle of ['/hub/hello', '/hub/live', '/hub/queues', 'run-resume:']) {
      assert.ok(!all.includes(needle), `Kimaki ${needle} must stay absent on both paths`)
    }
  }
})
