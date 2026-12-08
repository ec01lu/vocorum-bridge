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
