// The read-only "knowledge" view: firstmate already applies its preferences,
// skills and memories, so the bridge never copies them into a second store.
// It only mirrors them into a category channel and refreshes when the files
// change: a home's data/captain.md, data/learnings.md and the available
// skills (the home's .agents/skills and the user's ~/.agents/skills).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function readIfExists(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

export function fileStamp(p) {
  try {
    const st = fs.statSync(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

function frontMatter(text) {
  const m = String(text ?? '').match(/^---\s*\n([\s\S]*?)\n---\s*\n?/)
  if (!m) return {}
  const out = {}
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (kv) out[kv[1]] = kv[2].trim()
  }
  return out
}

// Skill name + description from one SKILL.md file.
export function skillOf(file) {
  const text = readIfExists(file)
  if (text == null) return null
  const fm = frontMatter(text)
  const name = fm.name || path.basename(path.dirname(file))
  if (!fm.description && !fm.name) return null
  return { name, description: fm.description || '', file }
}

// All skills visible to a home: the user's skills plus the home's own.
export function skillsFor(homePath) {
  const dirs = [path.join(os.homedir(), '.agents', 'skills'), path.join(homePath, '.agents', 'skills')]
  const seen = new Map()
  for (const dir of dirs) {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const skill = skillOf(path.join(dir, e.name, 'SKILL.md'))
      if (skill && !seen.has(skill.name)) seen.set(skill.name, skill)
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function skillsText(homePath) {
  const skills = skillsFor(homePath)
  const lines = ['Available skills (read-only)']
  if (skills.length === 0) {
    lines.push('(none found)')
  } else {
    for (const s of skills) {
      lines.push(`- ${s.name}${s.description ? ` - ${s.description}` : ''}`)
    }
  }
  return lines.join('\n')
}

// The skill files (not their contents): enough to notice a change without
// re-reading every SKILL.md on every poll.
export function skillFiles(homePath) {
  const dirs = [path.join(os.homedir(), '.agents', 'skills'), path.join(homePath, '.agents', 'skills')]
  const files = []
  for (const dir of dirs) {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.isDirectory()) files.push(path.join(dir, e.name, 'SKILL.md'))
    }
  }
  return files
}

const skillsCache = new Map()

// The skills text, rebuilt only when a SKILL.md's size or mtime changed.
export function skillsTextCached(homePath) {
  const files = skillFiles(homePath)
  const stamp = files.map(fileStamp).join('|')
  const hit = skillsCache.get(homePath)
  if (hit && hit.stamp === stamp && hit.text !== undefined) return hit.text
  const text = skillsText(homePath)
  skillsCache.set(homePath, { stamp, text })
  return text
}

// Compute the knowledge view for one home. Returns { key, changed, items }
// where items are the channel messages to show, and key is a stamp that
// changes when any source file changes.
export function knowledgeView(home) {
  const homePath = home.path
  const captain = readIfExists(path.join(homePath, 'data', 'captain.md'))
  const learnings = readIfExists(path.join(homePath, 'data', 'learnings.md'))
  const skills = skillsTextCached(homePath)
  const stamp = [
    fileStamp(path.join(homePath, 'data', 'captain.md')),
    fileStamp(path.join(homePath, 'data', 'learnings.md')),
    skillFiles(homePath).map(fileStamp).join(','),
  ].join('|')
  const items = [
    { id: 'captain', title: `Preferences - data/captain.md (${home.name})`, body: captain ?? '(no data/captain.md)' },
    { id: 'learnings', title: `Memories - data/learnings.md (${home.name})`, body: learnings ?? '(no data/learnings.md)' },
    { id: 'skills', title: `Skills (${home.name})`, body: skills },
  ]
  return { stamp, items }
}
