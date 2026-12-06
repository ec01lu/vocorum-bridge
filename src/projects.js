// Parse a firstmate home's data/projects.md into the home's project list.
// Each line looks like:
//   - name [tag] [tag] - one-line description (added 2026-11-14)
//
// The name becomes a channel name and a folder under the home's projects
// directory, so it is validated here: only a simple, lowercase, single path
// segment is accepted, reserved channel names are refused, and a repeated name
// is kept once. Lines that do not look like a project are skipped and reported,
// instead of turning into a channel nobody asked for.
import fs from 'node:fs'
import path from 'node:path'

// The names the bridge itself uses in a category.
export const RESERVED_NAMES = new Set(['firstmate', 'knowledge'])

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,90}$/

export function validChannelName(name) {
  if (typeof name !== 'string') return false
  if (!NAME_RE.test(name)) return false
  if (name.includes('..')) return false
  if (RESERVED_NAMES.has(name)) return false
  return true
}

// Parse with the reason each rejected line was skipped, for the log.
export function parseProjectsDetailed(text) {
  const projects = []
  const skipped = []
  const seen = new Set()
  for (const line of String(text ?? '').split('\n')) {
    // Only a top-level bullet is a project: an indented sub-bullet is prose.
    if (!line.startsWith('-')) continue
    const body = line.replace(/^-/, '').trim()
    if (!body) continue
    const m = body.match(/^([^\s[]+)\s*(.*)$/)
    if (!m) {
      skipped.push({ line: line.trim(), reason: 'no name' })
      continue
    }
    const name = m[1]
    if (!validChannelName(name)) {
      skipped.push({ line: line.trim(), reason: RESERVED_NAMES.has(name) ? `reserved name ${name}` : `invalid name ${name}` })
      continue
    }
    if (seen.has(name)) {
      skipped.push({ line: line.trim(), reason: `duplicate ${name}` })
      continue
    }
    seen.add(name)
    const rest = m[2] || ''
    const tags = []
    let desc = rest
    // Leading [tag] [tag] ...
    const tagM = rest.match(/^((?:\[[^\]]*\]\s*)+)(.*)$/)
    if (tagM) {
      for (const t of tagM[1].match(/\[[^\]]*\]/g) || []) tags.push(t.slice(1, -1))
      desc = tagM[2].trim()
    }
    if (desc.startsWith('-')) desc = desc.replace(/^-\s*/, '')
    // Drop the trailing "(added ...)" note.
    desc = desc.replace(/\s*\(added [^)]*\)\s*$/, '')
    projects.push({ name, tags, description: desc })
  }
  return { projects, skipped }
}

export function parseProjectsMd(text) {
  return parseProjectsDetailed(text).projects
}

// The channel list for one home: its projects (in file order) plus the
// explicitly configured extra channels (game-dev, which is not a project).
// Returns { channels, skipped }.
export function homeChannelPlan(home, homePath) {
  const projectsFile = home.projectsFile || path.join(homePath, 'data', 'projects.md')
  const skipped = []
  let projects = []
  if (fs.existsSync(projectsFile)) {
    const parsed = parseProjectsDetailed(fs.readFileSync(projectsFile, 'utf8'))
    projects = parsed.projects
    skipped.push(...parsed.skipped)
  }
  const used = new Set([home.firstmateChannel || 'firstmate', 'knowledge'])
  const channels = []
  for (const p of projects) {
    if (used.has(p.name)) {
      skipped.push({ line: p.name, reason: `collides with a bridge channel` })
      continue
    }
    used.add(p.name)
    channels.push({
      name: p.name,
      kind: 'project',
      project: p.name,
      description: p.description,
      folder: path.join(home.projectsDir || path.join(homePath, 'projects'), p.name),
      tags: p.tags,
    })
  }
  for (const c of home.extraChannels || []) {
    if (!validChannelName(c.name)) {
      skipped.push({ line: c.name, reason: 'invalid extra channel name' })
      continue
    }
    if (used.has(c.name)) {
      skipped.push({ line: c.name, reason: 'collides with a bridge or project channel' })
      continue
    }
    used.add(c.name)
    channels.push({
      name: c.name,
      kind: 'extra',
      project: c.project === false ? null : c.name,
      description: c.description ?? null,
      folder: c.folder,
      tags: [],
      moveExisting: !!c.moveExisting,
    })
  }
  return { channels, skipped }
}

export function homeChannels(home, homePath) {
  return homeChannelPlan(home, homePath).channels
}
