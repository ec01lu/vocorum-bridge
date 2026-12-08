// Read a Pi session file (JSONL) incrementally, the same file crew chat's
// `src/chat.rs` follows. The bridge uses this to mirror firstmate's replies
// into a vocorum channel: tool steps become `-# ┣` lines, the final assistant
// words become the answer, and the model name feeds the done footer.
//
// A line is only consumed when its newline has arrived. Pi writes large entries
// in one go, but a read can still land mid-line; bytes after the last newline
// are kept (as bytes, so a split multi-byte character survives) and joined to
// the next read, instead of being parsed and lost.
import fs from 'node:fs'

const SUMMARY_CHARS = 240

export function shorten(s, max) {
  if (charLen(s) <= max) return s
  const cut = [...s].slice(0, Math.max(0, max - 1)).join('')
  return `${cut.trimEnd()}…`
}

function charLen(s) {
  return [...s].length
}

// A one-line summary of a tool call's arguments, as crew chat folds it.
export function callSummary(name, args) {
  const get = (k) => (args && typeof args[k] === 'string' ? args[k] : null)
  let s = null
  switch (name) {
    case 'bash':
      s = get('command')
      break
    case 'read':
    case 'write':
    case 'edit':
    case 'ls':
      s = get('path') ?? get('file_path')
      break
    case 'grep':
    case 'find':
      s = get('pattern')
      break
    default:
      s = null
  }
  if (s == null) {
    if (args && typeof args === 'object' && Object.keys(args).length) {
      s = JSON.stringify(args)
    } else {
      s = ''
    }
  }
  return shorten(s.split(/\s+/).join(' '), SUMMARY_CHARS)
}

export function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const p of content) {
      if (p && p.type === 'text' && typeof p.text === 'string') parts.push(p.text)
    }
    return parts.join('\n')
  }
  return ''
}

// Parse one session entry line into a compact shape, or null when the line
// is not JSON or not a type the bridge cares about.
export function parseLine(line) {
  let v
  try {
    v = JSON.parse(line)
  } catch {
    return null
  }
  const type = v.type
  if (type === 'session') {
    return { type: 'session', cwd: v.cwd ?? null }
  }
  if (type === 'model_change') {
    return { type, provider: v.provider ?? null, modelId: v.modelId ?? null, timestamp: v.timestamp ?? null }
  }
  if (type === 'thinking_level_change') {
    return { type, thinkingLevel: v.thinkingLevel ?? null, timestamp: v.timestamp ?? null }
  }
  if (type === 'compaction') {
    return { type, summary: v.summary ?? '', timestamp: v.timestamp ?? null }
  }
  if (type !== 'message') return { type: type || 'other' }
  const m = v.message
  if (!m || !m.role) return { type: 'message', role: 'other' }
  if (m.role === 'assistant') {
    const toolCalls = []
    let text = ''
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text' && typeof p.text === 'string') {
          text += p.text
        } else if (p.type === 'toolCall') {
          const name = p.name || 'tool'
          toolCalls.push({
            id: p.id || '',
            name,
            arguments: p.arguments ?? {},
            summary: callSummary(name, p.arguments),
          })
        }
      }
    } else if (typeof m.content === 'string') {
      text = m.content
    }
    return {
      type: 'message',
      role: 'assistant',
      id: v.id,
      parentId: v.parentId ?? null,
      text,
      toolCalls,
      model: m.model ?? null,
      provider: m.provider ?? null,
      stopReason: m.stopReason ?? null,
      errorMessage: m.errorMessage ?? null,
      usage: m.usage ?? null,
      thinkingLevel: m.thinkingLevel ?? null,
      timestamp: m.timestamp ?? v.timestamp ?? null,
      durationMs: m.durationMs ?? null,
    }
  }
  if (m.role === 'user') {
    return {
      type: 'message',
      role: 'user',
      id: v.id,
      parentId: v.parentId ?? null,
      text: textOf(m.content),
      timestamp: m.timestamp ?? v.timestamp ?? null,
    }
  }
  if (m.role === 'toolResult' || m.role === 'tool_result') {
    return {
      type: 'message',
      role: 'toolResult',
      id: v.id,
      parentId: v.parentId ?? null,
      toolCallId: m.toolCallId ?? null,
      toolName: m.toolName ?? null,
      isError: !!m.isError,
      text: textOf(m.content),
      timestamp: m.timestamp ?? v.timestamp ?? null,
    }
  }
  return { type: 'message', role: m.role }
}

// Follow a JSONL session file from its current end. `read()` returns every
// entry appended since the previous read. It also notices the file being
// replaced (a new session) and resets to the new file's end.
export class SessionReader {
  // `startAt` resumes a reader exactly where a previous process stopped (the
  // bridge persists it), so entries written while the bridge was down are read.
  constructor(path, { startAtEnd = true, startAt = null } = {}) {
    this.path = path
    this.offset = 0
    this.partial = Buffer.alloc(0)
    this.ready = false
    this.cwd = null
    this._init(startAtEnd, startAt)
  }

  _init(startAtEnd, startAt = null) {
    try {
      const st = fs.statSync(this.path)
      this.ino = st.ino
      const resume = Number.isFinite(startAt) && startAt >= 0 && startAt <= st.size ? startAt : null
      this.offset = resume ?? (startAtEnd ? st.size : 0)
      this.partial = Buffer.alloc(0)
      this.ready = true
    } catch {
      this.ready = false
      this.offset = 0
      this.partial = Buffer.alloc(0)
    }
  }

  read() {
    const out = []
    if (!this.ready) {
      this._init(true)
      return out
    }
    let st
    try {
      st = fs.statSync(this.path)
    } catch {
      return out
    }
    if (st.ino !== this.ino) {
      // File replaced: a fresh session. Skip to its end.
      this.ino = st.ino
      this.offset = st.size
      this.partial = Buffer.alloc(0)
      return out
    }
    if (st.size < this.offset) {
      // Truncated: restart from the beginning of the file.
      this.offset = 0
      this.partial = Buffer.alloc(0)
    }
    if (st.size === this.offset) return out
    const fd = fs.openSync(this.path, 'r')
    try {
      const buf = Buffer.alloc(st.size - this.offset)
      let off = 0
      while (off < buf.length) {
        const n = fs.readSync(fd, buf, off, buf.length - off, this.offset + off)
        if (n <= 0) break
        off += n
      }
      const data = Buffer.concat([this.partial, buf.subarray(0, off)])
      const nl = data.lastIndexOf(0x0a)
      // The offset is how much of the file has been read, partial tail included;
      // the partial is joined to the next read instead of being parsed twice.
      this.offset = st.size
      if (nl < 0) {
        // No complete line yet: keep the bytes for the next read.
        this.partial = data
        return out
      }
      const complete = data.subarray(0, nl).toString('utf8')
      this.partial = Buffer.from(data.subarray(nl + 1))
      for (const line of complete.split('\n')) {
        const t = line.trim()
        if (!t) continue
        const e = parseLine(t)
        if (!e) continue
        if (e.type === 'session') this.cwd = e.cwd
        out.push(e)
      }
    } finally {
      fs.closeSync(fd)
    }
    return out
  }
}

// The Pi session id from the file's header line, for /session-id. Cheap and
// cached: the header is the first line and never changes.
const HEADER_IDS = new Map()
export function sessionIdOf(path) {
  if (HEADER_IDS.has(path)) return HEADER_IDS.get(path)
  let id = null
  try {
    const fd = fs.openSync(path, 'r')
    try {
      const buf = Buffer.alloc(4096)
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      const first = buf.subarray(0, n).toString('utf8').split('\n')[0]
      const v = JSON.parse(first)
      if (v && v.type === 'session' && typeof v.id === 'string') id = v.id
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    id = null
  }
  HEADER_IDS.set(path, id)
  return id
}

// A single reader that skips whatever is already in the file and only returns
// entries appended afterwards.
export function tailSession(path) {
  return new SessionReader(path, { startAtEnd: true })
}

// Read the whole session file from the start (used to catch up when a file is
// first discovered).
export function readSession(path) {
  return new SessionReader(path, { startAtEnd: false })
}

// The last message entry and the last user entry of the session, read from the
// end of the file in bounded chunks. Used when attaching mid-turn: a turn is
// still in flight when the most recent message entry is a user prompt, or an
// assistant entry that stopped to call a tool. Returns nulls when the file
// cannot be read.
export function lastTurnInfo(path, { maxBytes = 512 * 1024 } = {}) {
  let st
  try {
    st = fs.statSync(path)
  } catch {
    return { last: null, lastUser: null }
  }
  let fd
  try {
    fd = fs.openSync(path, 'r')
  } catch {
    return { last: null, lastUser: null }
  }
  try {
    const start = Math.max(0, st.size - maxBytes)
    const buf = Buffer.alloc(st.size - start)
    let off = 0
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, start + off)
      if (n <= 0) break
      off += n
    }
    const lines = buf.subarray(0, off).toString('utf8').split('\n')
    let last = null
    let lastUser = null
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim()
      if (!t) continue
      const e = parseLine(t)
      if (e?.type === 'session') break
      if (e?.type !== 'message') continue
      if (!last) last = e
      if (e.role === 'user') {
        lastUser = e
        break
      }
    }
    // The last entry of the turn that the last user prompt opened: a trailing
    // tool result still belongs to an open turn.
    let lastAfterUser = null
    if (lastUser) {
      for (let i = lines.length - 1; i >= 0; i--) {
        const t = lines[i].trim()
        if (!t) continue
        const e = parseLine(t)
        if (e?.type !== 'message') continue
        if (e.role === 'user') break
        if (!lastAfterUser) lastAfterUser = e
      }
    }
    return { last, lastUser, lastAfterUser }
  } catch {
    return { last: null, lastUser: null }
  } finally {
    fs.closeSync(fd)
  }
}
