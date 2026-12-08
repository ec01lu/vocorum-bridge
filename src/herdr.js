// A JSON-RPC client for herdr's Unix socket, the same wire the `herdr` CLI
// and crew chat's `src/herdr.rs` use. The bridge only reads panes and sends
// one prompt; it never drives herdr lifecycle.
import fs from 'node:fs'
import net from 'node:net'
import { execFileSync } from 'node:child_process'

export const PANEL_AGENT = 'herdr-wsl-panel'

function nextId(prefix) {
  let n = 0
  return () => `${prefix}:${++n}`
}

// Resolve the herdr socket path: config, then the pane's own env, then
// `herdr status --json` (optionally scoped to a named session).
export function discoverSocket(cfg) {
  const herdr = cfg.herdr || {}
  // A configured socket is only used when it exists: a stale path must mean
  // "not up yet" (the poll rediscovers), never a crash at startup.
  if (herdr.socket) return fs.existsSync(herdr.socket) ? herdr.socket : null
  const env = process.env.HERDR_SOCKET_PATH
  if (env) return fs.existsSync(env) ? env : null
  try {
    const args = herdr.session ? ['--session', herdr.session, 'status', '--json'] : ['status', '--json']
    const out = execFileSync('herdr', args, { encoding: 'utf8', timeout: 5000 })
    const v = JSON.parse(out)
    const socket = v?.server?.socket || null
    return socket && fs.existsSync(socket) ? socket : null
  } catch {
    return null
  }
}

export class HerdrClient {
  // `timeoutMs` bounds every request: a wedged herdr must fail (and be
  // retried) instead of hanging the bridge's poll or its message delivery.
  constructor(socketPath, { timeoutMs = 10_000 } = {}) {
    this.path = socketPath
    this.timeoutMs = timeoutMs
    this.sock = null
    this.buf = ''
    this.pending = new Map()
    this.id = nextId('vcb')
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.path })
      sock.setTimeout(5000)
      sock.on('connect', () => {
        sock.setTimeout(0)
        this.sock = sock
        resolve()
      })
      sock.on('error', (e) => {
        if (this.sock === sock) this.sock = null
        reject(e)
      })
      sock.on('data', (chunk) => this._onData(chunk))
      sock.on('close', () => {
        // A socket replaced after a timeout may close later; it must not fail
        // the requests already in flight on the new one.
        if (this.sock !== sock) return
        this.sock = null
        for (const [, p] of this.pending) p.reject(new Error('herdr socket closed'))
        this.pending.clear()
      })
    })
  }

  _onData(chunk) {
    this.buf += chunk.toString('utf8')
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!line.trim()) continue
      let v
      try {
        v = JSON.parse(line)
      } catch {
        continue
      }
      const id = v?.id
      const p = this.pending.get(id)
      if (!p) continue
      this.pending.delete(id)
      if (v.error) p.reject(new Error(v.error?.message || 'herdr error'))
      else p.resolve(v.result ?? null)
    }
  }

  async _ensure() {
    if (this.sock) return
    await this._connect()
  }

  async request(method, params = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this._ensure()
      const id = this.id()
      const line = JSON.stringify({ id, method, params }) + '\n'
      let timer = null
      const p = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`herdr request ${method} timed out after ${this.timeoutMs}ms`))
          // A wedged socket cannot be trusted for later requests either.
          try {
            this.sock?.destroy()
          } catch {}
          this.sock = null
        }, this.timeoutMs)
        this.pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          },
        })
      })
      const sock = this.sock
      sock.write(line)
      try {
        return await p
      } catch (e) {
        clearTimeout(timer)
        // Connection-level failure: retry once on a fresh socket.
        if (attempt === 1) throw e
        this.sock = null
      }
    }
    throw new Error('herdr request failed')
  }

  async paneList() {
    const r = await this.request('pane.list', { workspace_id: null })
    return (r?.panes ?? []).map(parsePane).filter(Boolean)
  }

  async paneGet(id) {
    const r = await this.request('pane.get', { pane_id: id })
    const p = r?.pane ? parsePane(r.pane) : null
    if (!p) throw new Error('herdr: no pane in reply')
    return p
  }

  async agentRead(target, source = 'visible', format = 'text') {
    const r = await this.request('agent.read', { target, source, format })
    return r?.read?.text ?? r?.text ?? null
  }

  async agentPrompt(target, text) {
    await this.request('agent.prompt', { target, text })
  }

  // Key presses, for an interrupt (Kimaki's abort/steer is `esc` in Pi's TUI).
  async agentSendKeys(target, keys) {
    await this.request('agent.send-keys', { target, keys })
  }

  close() {
    if (this.sock) this.sock.destroy()
    this.sock = null
  }
}

export function parsePane(v) {
  if (!v || typeof v !== 'object' || !v.pane_id) return null
  const s = (k) => (typeof v[k] === 'string' && v[k] ? v[k] : null)
  const agentSession = v.agent_session
  return {
    pane_id: v.pane_id,
    tab_id: s('tab_id') || '',
    workspace_id: s('workspace_id') || '',
    label: s('label') || null,
    agent: s('agent') ?? s('display_agent') ?? null,
    agent_status: s('agent_status') || 'unknown',
    cwd: s('cwd') || null,
    foreground_cwd: s('foreground_cwd') || null,
    agent_session:
      agentSession && agentSession.kind === 'path' && typeof agentSession.value === 'string'
        ? { kind: 'path', value: agentSession.value }
        : null,
    focused: !!v.focused,
  }
}

export function sameDir(a, b) {
  const norm = (p) => p.replace(/\/+$/, '')
  return norm(a) === norm(b)
}

export function workingDirs(pane) {
  const out = []
  for (const d of [pane.cwd, pane.foreground_cwd]) {
    if (d && !out.includes(d)) out.push(d)
  }
  return out
}

export function isPanel(pane) {
  return pane.label === PANEL_AGENT || pane.agent === PANEL_AGENT
}

// The home's firstmate pane: an agent pane whose working directory is the
// home itself, excluding crew chat's own panel. firstmate runs on Pi, so a Pi
// pane wins when another agent (Claude, OpenCode) also sits in the home; a
// non-Pi pane is still accepted when it is the only one, so a home moved to
// another harness keeps working.
export function findFirstmatePane(panes, homePath) {
  const inHome = panes.filter(
    (p) => !isPanel(p) && p.agent && workingDirs(p).some((d) => sameDir(d.trimEnd('/'), homePath)),
  )
  return inHome.find((p) => /^pi$/i.test(p.agent)) ?? inHome[0] ?? null
}

export function sessionPathOf(pane) {
  return pane?.agent_session?.kind === 'path' ? pane.agent_session.value : null
}
