// Kimaki's Discord formatting, ported for vocorum.
//
// The native path shows Kimaki + OpenCode; this bridge replaces Kimaki with a
// firstmate home on Pi. A user must not be able to tell the difference, so the
// lines below are not "similar" to Kimaki's: they are the same strings, taken
// from kimaki 1.10.0 `src/format-parts.ts`, `src/queue.ts` and
// `src/session-events.ts`. `test/render.test.js` locks them, and
// `test/parity.test.js` can re-derive them from a real Kimaki copy.
//
// Everything non-model is Discord subtext (`-# `). Pi session facts go in,
// Discord payloads come out; nothing here touches the hub, the disk or a clock.
import path from 'node:path'

// Discord's per-message limit; Kimaki splits model markdown at it.
export const TEXT_LIMIT = 2000

export function asSubtext(text) {
  return `-# ${text}`
}

export function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

// One line, no markdown control characters, so `_x_` and `*x*` stay intact.
export function inline(text, max = 80) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return truncate(flat, max).replace(/([\\_*`~|])/g, '\\$1')
}

export function formatDuration(ms) {
  if (ms < 1_000) return '<1s'
  const seconds = Math.floor(ms / 1_000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function formatTokens(tokens) {
  return tokens < 1_000 ? String(tokens) : `${Math.round(tokens / 1_000)}k`
}

export function contextPercent({ tokens, limit }) {
  return tokens > 0 && limit !== null && limit > 0 ? Math.round((tokens / limit) * 100) : null
}

// OpenCode reports `default` when no variant is selected.
function selectedVariant(variant) {
  return variant && variant !== 'default' ? variant : null
}

export function formatBanner({ model, agent }) {
  const variant = selectedVariant(model?.variant)
  return asSubtext(`*using ${model.providerID}/${model.id}${variant ? ` ${variant}` : ''} ⋅ ${agent}*`)
}

export function formatModelSwitched({ name, variant }) {
  const selected = selectedVariant(variant)
  return asSubtext(`Switched model to ${name}${selected ? ` (${selected})` : ''}`)
}

function agentLabel(agent) {
  return agent.charAt(0).toUpperCase() + agent.slice(1)
}

export function formatAgentSwitched({ agent, previous }) {
  return asSubtext(`Switched agent ${previous ? `from ${agentLabel(previous)} ` : ''}to ${agentLabel(agent)}`)
}

export function formatFooter({
  directory,
  projectDirectory,
  branch,
  defaultBranch,
  durationMs,
  contextTokens,
  contextLimit,
  model,
  agent,
  defaultAgent,
  backgroundShells = 0,
  backgroundTasks = 0,
}) {
  const inProject = projectDirectory !== null && path.resolve(directory) === path.resolve(projectDirectory)
  const variant = selectedVariant(model?.variant)
  const percent = contextPercent({ tokens: contextTokens, limit: contextLimit })
  const parts = [
    inProject ? null : path.basename(directory),
    branch === defaultBranch ? null : branch,
    formatDuration(durationMs),
    percent === null ? null : `${percent}%`,
    model ? `${model.id}${variant ? `#${variant}` : ''}` : null,
    agent && agent.toLowerCase() !== defaultAgent?.toLowerCase() ? agent : null,
    backgroundShells ? `${backgroundShells} bg shell${backgroundShells === 1 ? '' : 's'}` : null,
    backgroundTasks ? `${backgroundTasks} bg task${backgroundTasks === 1 ? '' : 's'}` : null,
  ].filter((part) => Boolean(part))
  return asSubtext(`*${parts.join(' ⋅ ')}*`)
}

export function formatError(message) {
  return asSubtext(`✗ ${truncate(String(message ?? '').replace(/\s+/g, ' ').trim() || 'unknown error', 400)}`)
}

export function formatCompacted({ tokens, percent }) {
  if (tokens === null) return asSubtext('context compacted')
  return asSubtext(`context compacted to ${formatTokens(tokens)} tokens${percent === null ? '' : ` (${percent}%)`}`)
}

function stringField(input, key) {
  const value = input?.[key]
  return typeof value === 'string' && value.trim() ? value : null
}

// Lines added/removed after dropping the common leading and trailing lines.
export function editStats({ oldString, newString }) {
  const before = String(oldString ?? '').split('\n')
  const after = String(newString ?? '').split('\n')
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  return { added: after.length - start - end, removed: before.length - start - end }
}

function fileName(value) {
  return inline(path.basename(value))
}

const FILE_EDIT_TOOLS = new Set(['edit', 'write', 'patch'])
const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'find'])

export function hasNoLine(name) {
  return name === 'question' || name.startsWith('kimaki_')
}

// `verbosity: 'tools'` is Kimaki's default; `'text'` hides every tool line.
export function isToolVisible({ name, input }, verbosity = 'tools') {
  if (hasNoLine(name)) return false
  if (FILE_EDIT_TOOLS.has(name)) return true
  if (verbosity === 'text') return false
  if (READ_ONLY_TOOLS.has(name)) return false
  if (name === 'shell' && input?.hasSideEffect === false && input?.background !== true) return false
  return true
}

function patchStats(patchText) {
  const files = []
  for (const line of String(patchText ?? '').split('\n')) {
    const header = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/)
    if (header) {
      files.push({ file: header[1].trim(), added: 0, removed: 0 })
      continue
    }
    const current = files[files.length - 1]
    if (!current || line.startsWith('***')) continue
    if (line.startsWith('+')) current.added++
    if (line.startsWith('-')) current.removed++
  }
  return files
}

function inputFields(input) {
  return Object.entries(input ?? {})
    .flatMap(([key, value]) => {
      if (value === null || value === '') return []
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return [`${key}: ${truncate(text.replace(/\s+/g, ' ').trim(), 50)}`]
    })
    .join(', ')
}

// Kimaki's tool bodies (format-parts.ts toolBody). `input` is already in
// Kimaki's shape, so Pi's tools are mapped by piToolCall() before they land here.
export function toolBody({ name, input }) {
  if (name === 'shell') {
    const detail = stringField(input, 'description') ?? stringField(input, 'command')
    const background = input?.background === true ? ' (background)' : ''
    return { glyph: '┣', text: `${detail ? `shell _${inline(detail)}_` : 'shell'}${background}` }
  }
  if (name === 'edit') {
    const { added, removed } = editStats({ oldString: stringField(input, 'oldString') ?? '', newString: stringField(input, 'newString') ?? '' })
    return { glyph: '◼︎', text: `edit *${fileName(stringField(input, 'path') ?? '')}* (+${added}-${removed})` }
  }
  if (name === 'write') {
    const content = typeof input?.content === 'string' ? input.content : ''
    const lines = content === '' ? 0 : content.split('\n').length
    return { glyph: '◼︎', text: `write *${fileName(stringField(input, 'path') ?? '')}* (${lines} lines)` }
  }
  if (name === 'patch') {
    const files = patchStats(stringField(input, 'patchText') ?? '')
    const summary = files.map((file) => `*${fileName(file.file)}* (+${file.added}-${file.removed})`).join(', ')
    return { glyph: '◼︎', text: `patch${summary ? ` ${summary}` : ''}` }
  }
  if (name === 'subagent') {
    const background = input?.background === true ? ' (background)' : ''
    return { glyph: '┣', text: `${inline(stringField(input, 'agent') ?? 'subagent')} **${inline(stringField(input, 'description') ?? '')}**${background}` }
  }
  if (name === 'skill') {
    const id = stringField(input, 'id')
    return { glyph: '┣', text: id ? `skill _${inline(id)}_` : 'skill' }
  }
  if (name === 'execute') {
    const description = stringField(input, 'description')
    return { glyph: '┣', text: description ? `execute _${inline(description)}_` : 'execute' }
  }
  const detail = ['path', 'pattern', 'url', 'query', 'command', 'name', 'directory', 'title']
    .map((key) => stringField(input, key))
    .find((value) => value !== null)
  if (detail) return { glyph: '┣', text: `${inline(name)} _${inline(detail)}_` }
  const fields = inputFields(input)
  return { glyph: '┣', text: `${inline(name)}${fields ? ` (${inline(fields, 200)})` : ''}` }
}

export function formatToolLine(call, { label } = {}) {
  const { glyph, text } = toolBody(call)
  return asSubtext(`${glyph} ${label ? `${inline(label)} ⋅ ` : ''}${text}`)
}

export function formatToolFailed({ name, message, label }) {
  const firstLine = String(message ?? '')
    .split('\n')
    .find((line) => line.trim()) ?? 'failed'
  const prefix = label ? `${inline(label)} ⋅ ` : ''
  return asSubtext(` ⨯  ${prefix}${inline(name)} _${inline(firstLine, 150)}_`)
}

export function formatSubagentFinished({ agent, description }) {
  return asSubtext(`${inline(agent)} finished: ${inline(description)}`)
}

// A Pi tool call, in Kimaki's shape. Pi names its tools `bash`, `read`, `edit`,
// `write`; OpenCode calls them `shell`, `read`, `edit`, `write`. Everything
// else keeps its name and gets Kimaki's generic line.
export function piToolCall(part) {
  const name = String(part?.name ?? 'tool')
  const args = part?.arguments && typeof part.arguments === 'object' ? part.arguments : {}
  if (name === 'bash') {
    // OpenCode's tool is `bash`, and so is Pi's: Kimaki shows `┣ bash _cmd_`.
    // (`shell` is a different OpenCode tool; only a tool literally named shell
    // gets the description-first body.)
    return { name: 'bash', input: { command: String(args.command ?? ''), ...(typeof args.description === 'string' ? { description: args.description } : {}) } }
  }
  if (name === 'edit') {
    // Pi sends `edits: [{ oldText, newText }]`; older builds send the pair directly.
    const edits = Array.isArray(args.edits) ? args.edits : null
    const oldString = typeof args.oldText === 'string' ? args.oldText : (edits ?? []).map((e) => e?.oldText ?? '').join('\n')
    const newString = typeof args.newText === 'string' ? args.newText : (edits ?? []).map((e) => e?.newText ?? '').join('\n')
    return { name: 'edit', input: { path: String(args.path ?? args.file_path ?? ''), oldString, newString } }
  }
  if (name === 'write') {
    return { name: 'write', input: { path: String(args.path ?? args.file_path ?? ''), content: String(args.content ?? '') } }
  }
  if (name === 'read' || name === 'ls' || name === 'grep' || name === 'find' || name === 'glob') {
    return { name, input: args }
  }
  return { name, input: args }
}

// Kimaki posts one message per assistant text block, split at Discord's limit
// (renderMarkdown/segmentPayloads). The hub renders markdown itself, so the
// split keeps markdown valid: prose is cut at paragraph/line/word boundaries
// near the limit, and a code block that does not fit is closed and reopened
// with the same fence, exactly like renderMarkdown does.
export function splitText(text, limit = TEXT_LIMIT) {
  const value = String(text ?? '').trim()
  if (!value) return []
  if (value.length <= limit) return [value]

  const pieces = []
  const lines = value.split('\n')

  // Group lines into prose runs and fenced code blocks (``` or ~~~).
  const blocks = []
  let current = { kind: 'prose', lines: [] }
  const push = () => {
    if (current.lines.length) blocks.push(current)
    current = { kind: 'prose', lines: [] }
  }
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i])
    if (!fence) {
      current.lines.push(lines[i])
      continue
    }
    push()
    const mark = fence[1]
    const block = { kind: 'code', mark, lang: fence[2].trim(), lines: [lines[i]] }
    i++
    for (; i < lines.length; i++) {
      block.lines.push(lines[i])
      if (new RegExp(`^\\s*${mark[0]}{${mark.length},}\\s*$`).test(lines[i])) break
    }
    blocks.push(block)
  }
  push()

  for (const block of blocks) {
    if (block.kind === 'prose') {
      splitProse(block.lines.join('\n'), limit, pieces)
      continue
    }
    splitCode(block, limit, pieces)
  }
  // Adjacent blocks share a message while they fit, as Kimaki's segmentPayloads does.
  const merged = []
  for (const piece of pieces) {
    if (!piece) continue
    const last = merged.at(-1)
    if (last !== undefined && last.length + 2 + piece.length <= limit) merged[merged.length - 1] = `${last}\n\n${piece}`
    else merged.push(piece)
  }
  return merged
}

function splitProse(text, limit, out) {
  let rest = text.trim()
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    let step = 2
    if (cut < limit * 0.6) {
      cut = rest.lastIndexOf('\n', limit)
      step = 1
    }
    if (cut < limit * 0.6) {
      cut = rest.lastIndexOf(' ', limit)
      step = 1
    }
    // No natural boundary near the limit: a hard cut reads better than a tiny
    // leading piece.
    if (cut < limit * 0.6) {
      cut = limit
      step = 0
    }
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut + step).trimStart()
  }
  if (rest) out.push(rest)
}

function splitCode(block, limit, out) {
  const open = `${block.mark}${block.lang}`
  const close = block.mark
  // The opening fence and the closing fence take this much of each message.
  const overhead = open.length + close.length + 2
  let body = block.lines.slice(1).join('\n').trimEnd()
  const closing = new RegExp(`^\\s*${block.mark[0]}{${block.mark.length},}\\s*$`)
  if (body.split('\n').at(-1)?.match?.(closing)) body = body.split('\n').slice(0, -1).join('\n').trimEnd()
  const room = Math.max(64, limit - overhead)
  while (body.length > room) {
    let cut = body.lastIndexOf('\n', room)
    if (cut < room * 0.6) cut = room
    const chunk = body.slice(0, cut).trimEnd()
    out.push(`${open}\n${chunk}\n${close}`)
    body = body.slice(cut).replace(/^\n/, '')
  }
  out.push(`${open}\n${body}\n${close}`)
}
