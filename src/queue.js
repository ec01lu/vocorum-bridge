// The queue, as the native path shows it.
//
// Kimaki keeps no queue of its own: it mirrors OpenCode's inbox and posts its
// acks (`src/queue.ts`). A firstmate home has one live session and no inbox the
// bridge can read, so the bridge holds the queue itself and posts the same
// lines: position ack, ack edit, "Queued message sent", "Removed from queue",
// and the cleared list with each removed prompt. The strings are Kimaki's.
//
// Kimaki's rule is followed exactly: a plain message interrupts (steers), a
// message ending in `queue` or `q` waits its turn.
import { asSubtext, truncate } from './render.js'

export const TEXT_LIMIT = 2000

// routes.ts QUEUE_SUFFIX_RE / stripQueueSuffix, unchanged.
const QUEUE_SUFFIX_RE = /(?:[.!?,;:]|^)\s*(?:queue|q)\.?\s*$|\n\s*(?:queue|q)\.?\s*$/i

export function stripQueueSuffix(text) {
  if (!QUEUE_SUFFIX_RE.test(text)) return { text, queue: false }
  return { text: text.replace(QUEUE_SUFFIX_RE, '').trimEnd(), queue: true }
}

// queue.ts ackContent: a prompt with a message replies to it and shows the status.
export function queueAck({ position, hasMessage = true }) {
  const remove = hasMessage ? 'Delete the original message to remove it, or use' : 'Remove it with'
  return asSubtext(`Queued at position ${position}. ${remove} /clear-queue position:${position}`)
}

export const QUEUED_ACK = asSubtext('Queued')
export const QUEUED_SENT = asSubtext('Queued message sent')
export const REMOVED_FROM_QUEUE = asSubtext('Removed from queue')

const CLEARED_PREVIEW_CHARS = 120

// queue.ts formatCleared: the status, then one `» preview` line per removed prompt.
export function formatCleared({ status, texts }) {
  const previews = texts.map((text) => asSubtext(`» ${truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), CLEARED_PREVIEW_CHARS) || '(no text)'}`))
  return truncate([asSubtext(status), ...previews].join('\n'), TEXT_LIMIT)
}

// queue.ts formatEcho: every non-empty line is subtext, so a multi-line prompt
// posted by a command reads apart from model output. Code fences are kept as
// they are; headings become bold (subtext only renders inline markdown).
const BLOCK_MARKDOWN_START = /^ {0,3}(#{1,6}(\s|$)|-#\s|>|[-*+]\s|\d{1,9}[.)]\s|```|~~~|-{3,}\s*$|\|)/
const CODE_FENCE = /^ {0,3}(```|~~~)/
const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*$/

function subtext(text) {
  let fenced = false
  return text
    .split('\n')
    .flatMap((line) => {
      if (CODE_FENCE.test(line)) fenced = !fenced
      else if (!fenced && line.trim() === '') return []
      else if (!fenced && !line.startsWith('-# ')) return [asSubtext(line.replace(HEADING, '**$1**'))]
      return [line]
    })
    .join('\n')
}

export function formatEcho({ username, text }) {
  const value = String(text ?? '')
  const separator = BLOCK_MARKDOWN_START.test(value) ? '\n' : ' '
  return subtext(`» **${username ?? 'queued'}:**${separator}${value}`)
}

// `btw: <text>`, `Resume: <title>` and plain thread names, as sessions.ts names them.
export function threadNameFor(text, max = 80) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max) || 'Session'
}

export function btwThreadName(text) {
  return `btw: ${threadNameFor(text, 100)}`.slice(0, 100)
}

// ---- the hub's view of the queue (delivery) --------------------------------
//
// A hub that offers `delivery` shows the list this bridge keeps, as the hub's
// agent-queues document describes it: items in delivery order, how each item
// left, and a sleep. The hub runs none of it; these functions only shape what
// the bridge already holds.

export const MERGED_ACK = asSubtext('Merged into one queued message')

const ITEM_ID_MAX = 64
const REPORT_TEXT_MAX = 160
const LEFT_MAX = 200

// A hub item id is 1 to 64 characters and unique in the list.
export function newItemId(items, base) {
  const taken = new Set(items.flatMap((item) => [item.id, ...(item.parts ?? []).map((p) => p.id)]))
  const stem = String(base ?? 'q').slice(0, ITEM_ID_MAX - 8)
  for (let n = 0; ; n++) {
    const id = `${stem}-${n}`
    if (!taken.has(id)) return id
  }
}

function plain(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

// One item as the hub reads it. A message of the thread speaks for itself (its
// author and text come from it); otherwise the bridge says who and what.
function reportEntry(item, { name = 'queued' } = {}) {
  const out = { id: item.id, queuedAt: Number(item.at) || Date.now() }
  // An item a command made points at the bot's own echo: say who and what instead.
  if (item.messageId && !item.command) out.messageId = String(item.messageId)
  else {
    out.from = item.parts ? { kind: 'button', name: 'merged' } : { kind: 'person', name: item.command ?? name }
    out.text = plain(item.text).slice(0, REPORT_TEXT_MAX) || '(no text)'
  }
  return out
}

export function reportItem(item) {
  const out = reportEntry(item)
  if (item.undelivered) out.undelivered = String(item.undelivered).slice(0, 80)
  if (item.parts?.length) out.parts = item.parts.map((p) => reportEntry(p))
  return out
}

// The whole report for one thread. `left` is what went since the last one the
// hub took; `sleep` is `{until, reason}` or null.
export function queueReport({ seq, items, left = [], sleep = null, mergeAuto }) {
  return {
    seq,
    items: items.map(reportItem),
    left: left.slice(-LEFT_MAX),
    sleep,
    ...(typeof mergeAuto === 'boolean' ? { merge_auto: mergeAuto } : {}),
  }
}

// Fold one queued prompt into another (or two plain ones into a merged item).
// The merged item keeps each message as a part, so the hub can say which went
// into it, and a delete or an edit of one message can still find it.
export function mergedOf(first, next, id) {
  const base = first.parts
    ? first
    : { id, text: first.text, files: [...(first.files ?? [])], messageId: null, ackId: null, at: first.at, parts: [partOf(first)] }
  const parts = [...base.parts, ...(next.parts ?? [partOf(next)])]
  return { ...base, parts, text: parts.map((p) => p.text).join('\n\n'), files: parts.flatMap((p) => p.files ?? []), undelivered: null }
}

export function partOf(item) {
  return { id: item.id, messageId: item.messageId ?? null, text: item.text, files: item.files ?? [], ackId: item.ackId ?? null, at: item.at ?? Date.now(), ...(item.command && { command: item.command }) }
}
