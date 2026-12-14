// A needs-decision call as the hub's Briefing page.
//
// Crew chat shows a call as a card with one box per row of the report's
// Decisions table, set to the recommended option, and sends one message:
// `About <task>: D1 yes, D2 up-down flats.` The hub's Briefing is the same
// thing drawn in a thread: the report's Decisions table becomes the items that
// ask (one choice each, the recommended one marked primary), and the page's one
// Send comes back as one turn. A call with no table is a single written answer.
//
// The Briefing JSON is the hub's own format (docs/briefing.md); the hub checks
// it and refuses what does not fit, and the bridge then falls back to the plain
// Question line.
import fs from 'node:fs'
import path from 'node:path'

const MAX_REPORT_BYTES = 1 << 20
const MAX_DECISIONS = 12
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

// A Briefing's own id follows its answers across versions: one per task, so a
// new call starts from nothing instead of inheriting the last call's picks.
export function briefingIdOf(task) {
  const slug = String(task ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return ID_RE.test(slug) ? slug : 'call'
}

const clip = (text, max) => {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('')
}

// Markdown inside a table cell, as plain words, exactly as crew chat reads it
// (src/serve/reader.rs plain): link text without its target, no bold marks or
// code ticks, an escaped pipe as a pipe.
function plain(cell) {
  let out = ''
  let rest = String(cell ?? '')
  for (;;) {
    const i = rest.indexOf('[')
    if (i < 0) break
    const after = rest.slice(i + 1)
    const close = after.indexOf('](')
    const first = after.indexOf(']')
    if (close >= 0 && close === first) {
      const tail = after.slice(close + 2)
      const end = tail.indexOf(')')
      if (end < 0) break
      out += rest.slice(0, i) + after.slice(0, close)
      rest = tail.slice(end + 1)
    } else {
      out += rest.slice(0, i + 1)
      rest = after
    }
  }
  out += rest
  return out.replaceAll('**', '').replaceAll('`', '').replaceAll('\\|', '|').split(/\s+/).filter(Boolean).join(' ')
}

const headingLevel = (line) => {
  const m = /^(#{1,6})\s/.exec(line)
  return m ? m[1].length : 0
}
const isRow = (line) => line.length > 1 && line.startsWith('|') && line.endsWith('|')
const isRule = (line) => isRow(line) && line.includes('-') && /^[|\-: ]+$/.test(line)
const cellsOf = (line) => line.slice(1, -1).split('|').map((c) => c.trim())

// `## Decision needed`, `## 8 · Decisions needed`, `### Decisions for you`.
function isDecisionHeading(line) {
  const level = headingLevel(line)
  if (!level) return 0
  const text = line.slice(level).replace(/^[\d\s.)·]+/, '').toLowerCase()
  return text.startsWith('decision') ? level : 0
}

function sameOption(option, rec) {
  const o = option.toLowerCase()
  const r = rec.toLowerCase()
  const starts = (a, b) => a.startsWith(b) && !/^[\p{L}\p{N}]/u.test(a.slice(b.length))
  return o === r || starts(o, r) || starts(r, o)
}

// The option whose first word is the recommendation's first word, when only one
// option has it: "**Keep**, wide margin" is "Keep, thresholds with a wide margin".
function sameFirstWord(options, rec) {
  const first = (text) => String(text).split(/[^\p{L}\p{N}]/u)[0].toLowerCase()
  const want = first(rec)
  if (!want) return -1
  const hits = options.map((o, i) => (first(o) === want ? i : -1)).filter((i) => i >= 0)
  return hits.length === 1 ? hits[0] : -1
}

// The recommendation in a cell: its bold words when it has any, else the words
// before an explanation (crew chat's `recommended`).
function recommendedOf(cell) {
  const start = cell.indexOf('**')
  if (start >= 0) {
    const len = cell.slice(start + 2).indexOf('**')
    if (len >= 0) return plain(cell.slice(start + 2, start + 2 + len))
  }
  const p = plain(cell)
  const cuts = [':', ' — ', ' - ', ';', ' (', '. '].map((s) => p.indexOf(s)).filter((i) => i >= 0)
  return (cuts.length ? p.slice(0, Math.min(...cuts)) : p).trim()
}

// Crew chat's clip: the first max-1 characters and an ellipsis.
const clipLike = (text, max) => {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

function decisionRows(rows) {
  const head = rows[0].map((c) => plain(c).toLowerCase())
  const find = (test) => head.findIndex(test)
  const id = find((h) => h === '#' || h === 'id' || h === 'no.' || h === 'd')
  const question = find((h) => h.includes('question') || h.includes('decision'))
  const options = find((h) => h.includes('option') || h.includes('choice'))
  const rec = find((h) => h.includes('recommend') || h.includes('default') || h.includes('suggest'))
  if (question < 0 || (options < 0 && rec < 0)) return []
  const out = []
  for (const [n, row] of rows.slice(1).entries()) {
    const q = clipLike(plain(row[question] ?? ''), 300)
    if (!q) continue
    const opts = (options >= 0 ? String(row[options] ?? '').split('·') : []).map((o) => clipLike(plain(o), 120)).filter(Boolean)
    const r = rec >= 0 ? recommendedOf(String(row[rec] ?? '')) : ''
    let pick = 0
    if (r) {
      let at = opts.findIndex((o) => sameOption(o, r))
      if (at < 0) at = sameFirstWord(opts, r)
      if (at >= 0) pick = at
      else opts.unshift(clipLike(r, 120))
    }
    if (!opts.length) continue
    const given = plain(id >= 0 ? (row[id] ?? '') : '')
    out.push({ id: !given || /^\d+$/.test(given) ? `D${given || n + 1}` : clipLike(given, 8), question: q, options: opts, recommended: pick })
    if (out.length === MAX_DECISIONS) break
  }
  return out
}

// The first table under a "Decision…" heading whose columns name a question and
// its options or recommendation, as the report style writes it
// (`| Question | Options | Recommended |`, options split by `·`).
export function decisionsOf(markdown) {
  const lines = String(markdown ?? '').split('\n').map((l) => l.trim())
  let fence = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('```')) fence = !fence
    if (fence) continue
    const level = isDecisionHeading(lines[i])
    if (!level) continue
    for (let j = i + 1; j + 1 < lines.length; j++) {
      const h = headingLevel(lines[j])
      if (h && h <= level) break
      if (isRow(lines[j]) && isRule(lines[j + 1])) {
        const rows = [cellsOf(lines[j])]
        for (let k = j + 2; k < lines.length && isRow(lines[k]); k++) rows.push(cellsOf(lines[k]))
        const found = decisionRows(rows)
        if (found.length) return found
        break
      }
    }
  }
  return []
}

// The report of a task, where a home keeps it: data/<task>/report.md.
export function readDecisions(homePath, task) {
  if (!task || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(task)) return []
  const file = path.join(homePath, 'data', task, 'report.md')
  try {
    if (fs.statSync(file).size > MAX_REPORT_BYTES) return []
    return decisionsOf(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

// The Briefing a call is published as. `task` names it, `body` is the one line
// the status carries, `decisions` the report's table (empty: a written answer).
export function buildBriefing({ task, body, decisions = [], at = null }) {
  const asked = decisions.length > 0
  // The hub keys answers by item id: ids are unique and plain, the person reads
  // the report's own label in the title (the answer line reads it back from there).
  const taken = new Set()
  const idFor = (label) => {
    const stem = String(label).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 28) || 'D'
    let id = stem
    for (let n = 2; taken.has(id); n++) id = `${stem}-${n}`
    taken.add(id)
    return id
  }
  const items = asked
    ? decisions.map((d) => {
        const labels = []
        const choices = []
        d.options.forEach((label, i) => {
          const dup = labels.indexOf(label)
          if (dup >= 0 && i === d.recommended) choices[dup].primary = true
          if (dup >= 0 || choices.length >= 12) return
          labels.push(label)
          choices.push({ label, ...(i === d.recommended && { primary: true }) })
        })
        return {
          id: idFor(d.id),
          title: clip(`${d.id} · ${d.question}`, 200),
          badge: 'your call',
          text: [clip(`Recommended: ${d.options[d.recommended] ?? d.options[0]}`, 2000)],
          choices,
        }
      })
    : [
        {
          id: 'call',
          title: 'Your call',
          badge: 'needs you',
          text: [clip(body || 'firstmate is waiting for your answer', 2000)],
          free: true,
          free_hint: 'Your answer',
        },
      ]
  const when = at ? new Date(at).toISOString().replace('T', ' ').slice(0, 16) : null
  return {
    id: briefingIdOf(task),
    title: clip(`${task} needs a decision`, 200),
    subtitle: clip(when ? `Waiting since ${when} UTC.` : 'firstmate is waiting for you.', 600),
    send: 'Send answers',
    callouts: asked && body ? [{ tone: 'warn', title: 'Status', text: clip(body, 2000) }] : [],
    sections: [{ title: 'Needs you', hint: 'answer these and firstmate goes on', items }],
  }
}

// An answer in a sentence: "Yes" -> "yes", "Code CAD" -> "code CAD", "DIY laser" stays.
function optionWord(text) {
  const s = String(text ?? '').trim()
  return /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s
}

// The report's own label for a decision (D1, D7), which the item's title starts
// with; the item id is only the hub's key and may carry a suffix to be unique.
const labelOf = (a) => (typeof a.title === 'string' && a.title.includes(' · ') ? a.title.split(' · ')[0] : a.id)

// What the Send becomes: crew chat's line, `About <task>: D1 yes, D2 up-down
// flats.`, then the hub's own shape of the answers for an agent that reads it.
export function answerTurn({ task, data }) {
  const answers = Array.isArray(data?.answers) ? data.answers.filter((a) => a && typeof a === 'object') : []
  const done = answers.filter((a) => a.state === 'answered' && typeof a.answer === 'string')
  const skipped = answers.filter((a) => a.state === 'skipped')
  const open = answers.filter((a) => a.state === 'open')
  // One space between the parts, and a full stop unless the words already end in one.
  const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`)
  let line
  if (answers.length === 1 && answers[0].id === 'call') {
    line = `About ${task}: ${sentence(String(done[0]?.answer ?? 'skipped'))}`
  } else {
    const parts = [...done.map((a) => `${labelOf(a)} ${optionWord(a.answer)}`), ...skipped.map((a) => `${labelOf(a)} skipped`)]
    line = [`About ${task}:`, parts.length ? sentence(parts.join(', ')) : '', open.length ? `Left open: ${open.map(labelOf).join(', ')}.` : ''].filter(Boolean).join(' ')
  }
  const json = JSON.stringify({ answers })
  return json.length <= 6000 ? `${line}\n\nWorkspace status: answers ${json}` : line
}
