// Kimaki's Discord strings, locked. Every value here was read from kimaki
// 1.10.0 `src/format-parts.ts` / `src/queue.ts` / `src/session-events.ts` and
// produced by its own functions from a copy of the package; the bridge must
// post exactly these, because a vocorum user should not be able to tell the
// Pi + firstmate path from the Kimaki + OpenCode one.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  asSubtext,
  contextPercent,
  formatBanner,
  formatCompacted,
  formatDuration,
  formatError,
  formatFooter,
  formatModelSwitched,
  formatSubagentFinished,
  formatTokens,
  formatToolFailed,
  formatToolLine,
  isToolVisible,
  piToolCall,
  splitText,
  TEXT_LIMIT,
} from '../src/render.js'
import { formatCleared, queueAck, REMOVED_FROM_QUEUE, QUEUED_ACK, QUEUED_SENT, stripQueueSuffix, threadNameFor } from '../src/queue.js'

const footerArgs = {
  directory: '/p/repo',
  projectDirectory: '/p/repo',
  branch: 'main',
  defaultBranch: 'main',
  durationMs: 15_000,
  contextTokens: 31_000,
  contextLimit: 100_000,
  model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
  agent: 'build',
  defaultAgent: 'build',
  backgroundShells: 0,
  backgroundTasks: 0,
}

test('the banner, footer, error and switch lines are Kimaki\'s', () => {
  assert.equal(formatBanner({ model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' }, agent: 'build' }), '-# *using anthropic/claude-sonnet-5-5 ⋅ build*')
  assert.equal(formatBanner({ model: { providerID: 'anthropic', id: 'x', variant: 'high' }, agent: 'build' }), '-# *using anthropic/x high ⋅ build*')
  assert.equal(formatFooter(footerArgs), '-# *15s ⋅ 31% ⋅ claude-sonnet-5-5*')
  // A non-project conversation shows the folder and a non-default branch.
  assert.equal(formatFooter({ ...footerArgs, projectDirectory: null, branch: 'fm/x' }), '-# *repo ⋅ fm/x ⋅ 15s ⋅ 31% ⋅ claude-sonnet-5-5*')
  assert.equal(formatFooter({ ...footerArgs, durationMs: 3_700_000, branch: 'dev' }), '-# *dev ⋅ 1h 1m ⋅ 31% ⋅ claude-sonnet-5-5*')
  assert.equal(formatFooter({ ...footerArgs, backgroundShells: 2, backgroundTasks: 1 }), '-# *15s ⋅ 31% ⋅ claude-sonnet-5-5 ⋅ 2 bg shells ⋅ 1 bg task*')
  assert.equal(formatError('boom  again'), '-# ✗ boom again')
  assert.equal(formatCompacted({ tokens: 12_000, percent: 12 }), '-# context compacted to 12k tokens (12%)')
  assert.equal(formatCompacted({ tokens: null, percent: null }), '-# context compacted')
  assert.equal(formatModelSwitched({ name: 'Claude Opus 5.5', variant: 'high' }), '-# Switched model to Claude Opus 5.5 (high)')
  assert.equal(formatSubagentFinished({ agent: 'general', description: 'docs' }), '-# general finished: docs')
  assert.equal(asSubtext('x'), '-# x')
})

test('durations, tokens and the context percentage match Kimaki', () => {
  assert.equal(formatDuration(999), '<1s')
  assert.equal(formatDuration(1_000), '1s')
  assert.equal(formatDuration(79_000), '1m 19s')
  assert.equal(formatDuration(3_700_000), '1h 1m')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1_250), '1k')
  assert.equal(contextPercent({ tokens: 31_000, limit: 100_000 }), 31)
  assert.equal(contextPercent({ tokens: 0, limit: 100_000 }), null)
  assert.equal(contextPercent({ tokens: 10, limit: null }), null)
})

test('tool lines are Kimaki\'s, including blank-line and label rules', () => {
  assert.equal(formatToolLine({ name: 'shell', input: { command: 'ls' } }), '-# ┣ shell _ls_')
  assert.equal(formatToolLine({ name: 'shell', input: { command: 'pnpm test', description: 'run tests' } }), '-# ┣ shell _run tests_')
  assert.equal(formatToolLine({ name: 'edit', input: { path: '/a/b/c.ts', oldString: 'a\nb\nc', newString: 'a\nB\nc\nd' } }), '-# ◼︎ edit *c.ts* (+3-2)')
  assert.equal(formatToolLine({ name: 'write', input: { path: '/a/b.md', content: 'x\ny' } }), '-# ◼︎ write *b.md* (2 lines)')
  assert.equal(formatToolLine({ name: 'patch', input: { patchText: '*** Begin Patch\n*** Update File: a.ts\n+x\n-y\n*** End Patch' } }), '-# ◼︎ patch *a.ts* (+1-1)')
  assert.equal(formatToolLine({ name: 'subagent', input: { agent: 'general', description: 'scan docs', background: true } }), '-# ┣ general **scan docs** (background)')
  assert.equal(formatToolLine({ name: 'skill', input: { id: 'bug-hunt' } }), '-# ┣ skill _bug-hunt_')
  assert.equal(formatToolLine({ name: 'execute', input: { description: 'run it' } }), '-# ┣ execute _run it_')
  assert.equal(formatToolLine({ name: 'grep', input: { pattern: 'foo.*bar' } }), '-# ┣ grep _foo.\\*bar_')
  assert.equal(formatToolLine({ name: 'webfetch', input: { url: 'https://x.y' } }), '-# ┣ webfetch _https://x.y_')
  assert.equal(formatToolLine({ name: 'mcp__x', input: { query: 'hello world', n: 3 } }), '-# ┣ mcp\\_\\_x _hello world_')
  assert.equal(formatToolLine({ name: 'glob', input: { pattern: '*.md' } }, { label: 'general' }), '-# ┣ general ⋅ glob _\\*.md_')
  assert.equal(formatToolFailed({ name: 'shell', message: 'exit 1\nmore' }), '-#  ⨯  shell _exit 1_')
  assert.equal(formatToolFailed({ name: 'glob', message: 'no match', label: 'general' }), '-#  ⨯  general ⋅ glob _no match_')
})

test('Pi tools are mapped to Kimaki\'s shape before they are formatted', () => {
  assert.deepEqual(piToolCall({ name: 'bash', arguments: { command: 'pnpm test' } }), { name: 'bash', input: { command: 'pnpm test' } })
  assert.deepEqual(piToolCall({ name: 'bash', arguments: { command: 'x', description: 'do x' } }), { name: 'bash', input: { command: 'x', description: 'do x' } })
  // Pi sends `edits: [{ oldText, newText }]`.
  assert.deepEqual(piToolCall({ name: 'edit', arguments: { path: '/f', edits: [{ oldText: 'a', newText: 'b' }] } }), { name: 'edit', input: { path: '/f', oldString: 'a', newString: 'b' } })
  assert.deepEqual(piToolCall({ name: 'write', arguments: { path: '/f', content: 'x' } }), { name: 'write', input: { path: '/f', content: 'x' } })
  assert.deepEqual(piToolCall({ name: 'read', arguments: { path: '/f' } }), { name: 'read', input: { path: '/f' } })
  // OpenCode's tool is bash too, so the line shows `bash`, not `shell`.
  assert.equal(formatToolLine(piToolCall({ name: 'bash', arguments: { command: 'printf ok' } })), '-# ┣ bash _printf ok_')
})

test('verbosity hides reads and searches exactly as Kimaki does', () => {
  for (const name of ['read', 'glob', 'grep', 'ls', 'find']) assert.equal(isToolVisible({ name, input: {} }, 'tools'), false, name)
  for (const name of ['edit', 'write', 'patch']) assert.equal(isToolVisible({ name, input: {} }, 'text'), true, name)
  for (const name of ['shell', 'subagent', 'webfetch']) assert.equal(isToolVisible({ name, input: {} }, 'tools'), true, name)
  for (const name of ['shell', 'subagent', 'webfetch', 'read', 'edit']) assert.equal(isToolVisible({ name, input: {} }, 'text'), name === 'edit' || false, name)
  assert.equal(isToolVisible({ name: 'question', input: {} }, 'tools'), false)
  assert.equal(isToolVisible({ name: 'kimaki_buttons', input: {} }, 'tools'), false)
  assert.equal(isToolVisible({ name: 'shell', input: { hasSideEffect: false } }, 'tools'), false)
})

test('model text is split at Discord\'s 2000 characters, never mid-code-fence', () => {
  // A long fenced block is closed and reopened, never left open between messages.
  const code = '```js\n' + `${'x'.repeat(80)}\n`.repeat(40) + '```'
  const longBlock = `Intro paragraph. ${'a'.repeat(1500)}\n\n${code}\n\nEnd paragraph.`
  const pieces = splitText(longBlock)
  assert.ok(pieces.length >= 2)
  for (const piece of pieces) {
    const fences = (piece.match(/^```/gm) ?? []).length
    assert.equal(fences % 2, 0, `a fence is closed in every piece: ${piece.slice(0, 40)}`)
    assert.ok(piece.length <= TEXT_LIMIT)
  }
  assert.ok(pieces[0].length > 300, 'no tiny leading piece')
  assert.deepEqual(splitText('  short  '), ['short'])
  assert.deepEqual(splitText(''), [])
  const para = 'a'.repeat(1500)
  const text = `${para}\n\n${para}`
  const parts = splitText(text)
  assert.equal(parts.length, 2)
  assert.ok(parts.every((p) => p.length <= TEXT_LIMIT))
  assert.equal(parts.join('\n\n'), text)
  const long = 'x'.repeat(5000)
  const hard = splitText(long)
  assert.ok(hard.every((p) => p.length <= TEXT_LIMIT))
  assert.equal(hard.join(''), long)
})

test('the queue texts and the suffix rule are Kimaki\'s', () => {
  assert.equal(queueAck({ position: 2 }), '-# Queued at position 2. Delete the original message to remove it, or use /clear-queue position:2')
  assert.equal(QUEUED_ACK, '-# Queued')
  assert.equal(QUEUED_SENT, '-# Queued message sent')
  assert.equal(REMOVED_FROM_QUEUE, '-# Removed from queue')
  assert.deepEqual(stripQueueSuffix('do it. queue'), { text: 'do it', queue: true })
  assert.deepEqual(stripQueueSuffix('do it? q.'), { text: 'do it', queue: true })
  assert.deepEqual(stripQueueSuffix('do it q'), { text: 'do it q', queue: false })
  assert.deepEqual(stripQueueSuffix('faq'), { text: 'faq', queue: false })
  assert.deepEqual(stripQueueSuffix('do it'), { text: 'do it', queue: false })
  assert.deepEqual(stripQueueSuffix('a\nq'), { text: 'a', queue: true })
  assert.equal(
    formatCleared({ status: 'Request **aborted**, cleared 1 queued message', texts: ['run the slow tests'] }),
    '-# Request **aborted**, cleared 1 queued message\n-# » run the slow tests',
  )
  assert.equal(threadNameFor('  two   words  '), 'two words')
  assert.equal(threadNameFor('x'.repeat(100)), 'x'.repeat(80))
})
