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

const MAX_REPORT_BYTES = 256 * 1024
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

// Markdown inside a table cell, as plain words.
function plain(cell) {
  return String(cell ?? '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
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

// The recommendation in a cell: its bold words when it has any, else the words
// before an explanation.
function recommendedOf(cell) {
  const bold = /\*\*(.+?)\*\*/.exec(cell)
  if (bold) return plain(bold[1])
  const p = plain(cell)
  const cuts = [':', ' — ', ' - ', ';', ' (', '. '].map((s) => p.indexOf(s)).filter((i) => i >= 0)
  return (cuts.length ? p.slice(0, Math.min(...cuts)) : p).trim()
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
  rows.slice(1).forEach((row, n) => {
    const q = clip(plain(row[question]), 300)
    if (!q) return
    const opts = (options >= 0 ? String(row[options] ?? '').split('·') : []).map((o) => clip(plain(o), 120)).filter(Boolean)
    const r = rec >= 0 ? recommendedOf(String(row[rec] ?? '')) : ''
    let pick = 0
    if (r) {
      const at = opts.findIndex((o) => sameOption(o, r))
      if (at >= 0) pick = at
      else opts.unshift(clip(r, 120))
    }
    if (!opts.length) return
    const given = plain(id >= 0 ? row[id] : '')
    out.push({ id: !given || /^\d+$/.test(given) ? `D${given || n + 1}` : clip(given, 8), question: q, options: [...new Set(opts)], recommended: pick })
  })
  return out.slice(0, MAX_DECISIONS)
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
  const items = asked
    ? decisions.map((d) => ({
        id: d.id,
        title: clip(`${d.id} · ${d.question}`, 200),
        badge: 'your call',
        text: [clip(`Recommended: ${d.options[d.recommended] ?? d.options[0]}`, 2000)],
        choices: d.options.slice(0, 12).map((label, i) => ({ label, ...(i === d.recommended && { primary: true }) })),
      }))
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

// What the Send becomes: crew chat's line, `About <task>: D1 yes, D2 up-down
// flats.`, then the hub's own shape of the answers for an agent that reads it.
export function answerTurn({ task, data }) {
  const answers = Array.isArray(data?.answers) ? data.answers.filter((a) => a && typeof a === 'object') : []
  const done = answers.filter((a) => a.state === 'answered' && typeof a.answer === 'string')
  const skipped = answers.filter((a) => a.state === 'skipped')
  const open = answers.filter((a) => a.state === 'open')
  let line
  if (answers.length === 1 && answers[0].id === 'call') {
    line = `About ${task}: ${done[0]?.answer ?? 'skipped'}`
  } else {
    const parts = [...done.map((a) => `${a.id} ${optionWord(a.answer)}`), ...skipped.map((a) => `${a.id} skipped`)]
    line = `About ${task}: ${parts.join(', ')}${parts.length ? '.' : ''}`
    if (open.length) line += ` Left open: ${open.map((a) => a.id).join(', ')}.`
  }
  const json = JSON.stringify({ answers })
  return json.length <= 6000 ? `${line}\n\nWorkspace status: answers ${json}` : line
}
