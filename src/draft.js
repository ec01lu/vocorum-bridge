// Read the draft out of an agent's input box, ported from crew chat's
// `src/serve/talk.rs` (`is_rule` + `input_box`). Used before the bridge sends
// a message to a firstmate: a non-empty draft means firstmate is mid-thought
// and the bridge must refuse rather than clobber unsent text.

const RULE_EDGES = new Set(['─', '╭', '╰', '┌', '└'])

function charCount(s) {
  return [...s].length
}

function isRule(line) {
  const t = line.trim()
  if (t.length === 0) return false
  const first = [...t][0]
  if (!RULE_EDGES.has(first)) return false
  return [...t].filter((c) => c === '─').length >= 8
}

// One typed line may wrap into several rows. A row continues the line before
// it when that row's first word would not have fitted on the row before, in
// an editor one column narrower than the rule.
export function inputBox(screen) {
  const lines = String(screen ?? '').split('\n')
  const rules = []
  lines.forEach((l, i) => {
    if (isRule(l)) rules.push(i)
  })
  if (rules.length < 2) return { kind: 'unknown' }
  const a = rules[rules.length - 2]
  const b = rules[rules.length - 1]
  const width = Math.max(0, charCount(lines[b].trim()) - 1)
  const typed = []
  let lastRow = null
  for (let i = a + 1; i < b; i++) {
    let row = lines[i]
      .trim()
      .replace(/^│+|│+$/g, '')
      .trim()
      .replace(/^[>❯]+/, '')
      .trim()
    if (row === '') {
      lastRow = null
      continue
    }
    const len = charCount(row)
    const firstWord = charCount(row.split(' ')[0] || '')
    if (lastRow !== null && typed.length > 0 && lastRow + 1 + firstWord + 1 > width) {
      const prev = typed[typed.length - 1]
      if (lastRow < width) typed[typed.length - 1] = prev + ' '
      typed[typed.length - 1] += row
    } else {
      typed.push(row)
    }
    lastRow = len
  }
  if (typed.length === 0) return { kind: 'empty' }
  return { kind: 'draft', text: typed.join('\n') }
}

export function draftOf(screen) {
  const box = inputBox(screen)
  return box.kind === 'draft' ? box.text : null
}
