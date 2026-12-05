// A throwaway vocorum hub for integration tests: its own VOCORUM_DIR, a random
// loopback port and a scrubbed start, never the live hub's state or port.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const VOCORUM_BIN =
  process.env.VOCORUM_BIN || path.join(os.homedir(), 'apps', 'vocorum', 'bin', 'vocorum.js')

// The hub's CLI is either an installed `vocorum` on PATH or the checkout's own
// bin/vocorum.js, run through this node: a CI job builds the hub without
// installing it, and sets VOCORUM_BIN to that file.
function vocorumCmd(args) {
  return fs.existsSync(VOCORUM_BIN) ? [process.execPath, [VOCORUM_BIN, ...args]] : ['vocorum', args]
}

function vocorumSync(args, opts) {
  return execFileSync(...vocorumCmd(args), opts)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Every throwaway hub is stopped on the way out, even when a test fails or the
// runner is interrupted: a hub left behind holds a temp state dir and a port.
// The tracked pids are the launcher child and whatever hub.pid names (vocorum
// setup and `start` both daemonise dist/hub.mjs, a different pid).
const owned = new Set()
const pidFiles = new Set()
function killOwned() {
  for (const file of pidFiles) {
    try {
      const pid = Number(fs.readFileSync(file, 'utf8').trim())
      if (pid) owned.add(pid)
    } catch {}
  }
  for (const pid of owned) {
    if (!isRunning(pid)) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  owned.clear()
}
process.once('exit', killOwned)

// State dirs this helper made are removed when the run passes, so repeated runs
// leave nothing behind; after a failure they stay, for the logs inside.
const madeDirs = new Set()
process.once('exit', (code) => {
  if (code !== 0) {
    for (const dir of madeDirs) console.error(`kept throwaway hub state: ${dir}`)
    return
  }
  for (const dir of madeDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch {}
  }
})

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function scrubbedEnv(dir) {
  const env = {
    HOME: process.env.HOME,
    USER: process.env.USER,
    LANG: 'C.UTF-8',
    PATH: process.env.PATH,
    VOCORUM_DIR: dir,
    CHECKPOINT_DISABLE: '1',
  }
  return env
}

export function makeHome(root, name = 'firstmate-home') {
  const home = path.join(root, name)
  fs.mkdirSync(path.join(home, 'data'), { recursive: true })
  fs.mkdirSync(path.join(home, 'state'), { recursive: true })
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'lab-skill'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'data', 'projects.md'),
    [
      '- alpha [local-only] - first test project (added 2026-01-01)',
      '- beta [no-mistakes-prod-only] - second test project (added 2026-01-02)',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(path.join(home, 'data', 'captain.md'), '# Captain\n\n- Prefers short answers.\n')
  fs.writeFileSync(path.join(home, 'data', 'learnings.md'), '# Learnings\n\n- Check the hub first.\n')
  fs.writeFileSync(
    path.join(home, '.agents', 'skills', 'lab-skill', 'SKILL.md'),
    '---\nname: lab-skill\ndescription: A test skill.\n---\n\nBody.\n',
  )
  for (const p of ['alpha', 'beta']) {
    fs.mkdirSync(path.join(home, 'projects', p), { recursive: true })
  }
  return home
}

export async function startThrowawayHub({ dir = null } = {}) {
  const madeHere = !dir
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-hub-'))
  if (madeHere) madeDirs.add(root)
  const port = await freePort()
  vocorumSync(['setup', '--open', '--port', String(port), '--no-service', '--yes', '--json'], {
    env: { ...process.env, VOCORUM_DIR: root },
    stdio: 'pipe',
    timeout: 120_000,
  })
  // vocorum setup starts the hub itself (as a detached dist/hub.mjs that
  // writes hub.pid); only start one here when it did not.
  const portUp = async () => {
    try {
      const r = await fetch(`http://localhost:${port}/client/auth/status`, { signal: AbortSignal.timeout(500) })
      return r.ok
    } catch {
      return false
    }
  }
  const pidFile = path.join(root, 'hub.pid')
  pidFiles.add(pidFile)
  const serverPid = () => {
    try {
      return Number(fs.readFileSync(pidFile, 'utf8').trim()) || null
    } catch {
      return null
    }
  }
  const launch = () => {
    const child = spawn(process.execPath, [VOCORUM_BIN, 'start'], {
      env: scrubbedEnv(root),
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    if (child.pid) owned.add(child.pid)
  }
  if (!(await portUp())) launch()
  // localOpen only applies to Host: localhost:<port>, and undici always sends
  // the URL's host, so the owner's client (and the readiness probe) use
  // http://localhost. The bot REST client uses loopback, as the bridge does.
  const base = `http://localhost:${port}`
  const api = `http://localhost:${port}`
  let up = false
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${api}/client/auth/status`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) {
        up = true
        break
      }
    } catch {
      /* not up yet */
    }
    await sleep(250)
  }
  if (!up) {
    const pid = serverPid()
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    throw new Error(`throwaway hub did not come up on ${port} (log ${path.join(root, 'hub.log')})`)
  }
  const envFile = (name) => path.join(root, `${name}.env`)
  return {
    root,
    port,
    api,
    base,
    config: JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')),
    async mintBot(name = 'vocorum-bridge', guild = this.config.guildName) {
      const minted = spawnSync(...vocorumCmd(['bots', 'add', name, '--guild', guild, '--out', envFile(name)]), {
        env: { ...process.env, VOCORUM_DIR: root },
        encoding: 'utf8',
        timeout: 60_000,
      })
      if (minted.status !== 0) throw new Error(`bots add failed: ${minted.stderr || minted.stdout}`)
      const mintLog = minted.stderr
      const text = fs.readFileSync(envFile(name), 'utf8')
      const env = Object.fromEntries(
        text
          .split('\n')
          .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
          .filter(Boolean)
          .map((m) => [m[1], m[2]]),
      )
      const bot = { name, file: envFile(name), secret: env.KIMAKI_BOT_TOKEN, env }
      // The hub picks the new bot up asynchronously, so its token can be
      // refused for a moment: wait for it instead of racing the first request.
      for (let i = 0; i < 100; i++) {
        const res = await fetch(`${api}/api/v10/users/@me`, {
          headers: { authorization: `Bot ${bot.secret}` },
          signal: AbortSignal.timeout(5000),
        }).catch(() => null)
        if (!res || res.status !== 401) break
        await sleep(100)
      }
      const probe = await fetch(`${api}/api/v10/users/@me`, {
        headers: { authorization: `Bot ${bot.secret}` },
        signal: AbortSignal.timeout(5000),
      }).catch((e) => ({ status: `fetch failed: ${e.message}` }))
      if (probe.status !== 200) {
        const hubLog = fs.existsSync(path.join(root, 'hub.log')) ? fs.readFileSync(path.join(root, 'hub.log'), 'utf8') : ''
        throw new Error(`the hub never accepted ${name}'s token (${probe.status}); bots add said: ${mintLog}; hub log tail:\n${hubLog.split('\n').slice(-15).join('\n')}`)
      }
      return bot
    },
    owner() {
      return new OwnerClient(api, port)
    },
    bot(secret) {
      return new BotClient(api, secret, this.config.guildId)
    },
    // Give a bot its own hub user (the live `vocorum bots user`), so its name
    // stops being the hub's shared bot name.
    botUser(machine, name) {
      vocorumSync(['bots', 'user', machine, name], {
        env: { ...process.env, VOCORUM_DIR: root },
        stdio: 'pipe',
        timeout: 60_000,
      })
    },
    async stop() {
      // The hub the setup started is tracked by hub.pid; a hub this helper
      // started is tracked too. Only a state dir under the OS temp dir is ever
      // killed, never the live hub.
      owned.add(serverPid())
      if (!root.startsWith(os.tmpdir() + path.sep)) {
        throw new Error(`refusing to stop a hub whose state is not under ${os.tmpdir()}: ${root}`)
      }
      const pids = [...owned].filter((pid) => pid && isRunning(pid))
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {}
      }
      for (let i = 0; i < 80; i++) {
        if (!pids.some(isRunning)) break
        await sleep(100)
      }
      for (const pid of pids) {
        if (!isRunning(pid)) continue
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
      owned.clear()
    },
    // Stop and start the same hub again, on the same state and port, as a
    // restart (or a crash and supervisor restart) would.
    async restart() {
      await this.stop()
      for (let i = 0; i < 100; i++) {
        if (!(await portUp())) break
        await sleep(100)
      }
      launch()
      for (let i = 0; i < 120; i++) {
        try {
          const r = await fetch(`${api}/client/auth/status`, { signal: AbortSignal.timeout(1000) })
          if (r.ok) {
            // The new daemon's pid is in hub.pid a moment after it answers.
            for (let j = 0; j < 20 && !serverPid(); j++) await sleep(50)
            owned.add(serverPid())
            return
          }
        } catch {
          /* not up yet */
        }
        await sleep(250)
      }
      throw new Error('hub did not come back after restart')
    },
  }
}

// The owner's own client, signed in the way a browser on this computer signs
// in when the hub is open (`POST /client/auth/local`). Loopback only.
export class OwnerClient {
  constructor(api, port) {
    this.api = api
    this.port = port
    this.cookie = null
  }

  get origin() {
    return `http://localhost:${this.port}`
  }

  async req(method, p, body, retries = 0) {
    const headers = { origin: this.origin }
    if (this.cookie) headers.cookie = this.cookie
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`${this.api}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    // A throwaway hub on a loaded CI runner can answer 500 for a moment
    // (SQLite busy); one short retry is enough and keeps the test about the bridge.
    if (res.status >= 500 && retries < 2) {
      await sleep(300)
      return this.req(method, p, body, retries + 1)
    }
    if (!res.ok) throw new Error(`owner ${method} ${p}: ${res.status} ${json?.error || text}`)
    return json
  }

  async signIn() {
    const res = await fetch(`${this.api}/client/auth/local`, {
      method: 'POST',
      headers: { origin: this.origin },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`owner sign-in failed: ${res.status}`)
    const cookie = res.headers.getSetCookie?.() ?? []
    const raw = cookie.map((c) => c.split(';')[0]).join('; ')
    if (!raw) throw new Error('owner sign-in returned no cookie')
    this.cookie = raw
    return res.json()
  }

  state() {
    return this.req('GET', '/client/state')
  }

  async channels() {
    const s = await this.state()
    return s.channels
  }

  send(channelId, content) {
    return this.req('POST', `/client/channels/${channelId}/messages`, { content })
  }

  messages(channelId, limit = 50) {
    return this.req('GET', `/client/channels/${channelId}/messages?limit=${limit}`)
  }
}

// A bot's REST client (the bridge's own token), for seeding a hub layout.
export class BotClient {
  constructor(api, secret, guildId = null) {
    this.api = api
    this.secret = secret
    this.guildId = guildId
  }

  async req(method, p, body) {
    const headers = { authorization: `Bot ${this.secret}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`${this.api}/api/v10${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!res.ok) throw new Error(`bot ${method} ${p}: ${res.status} ${json?.message || text}`)
    return json
  }

  guilds() {
    return Promise.resolve(this.guildId ? [{ id: this.guildId }] : [])
  }

  async channels(guildId) {
    return this.req('GET', `/guilds/${guildId}/channels`)
  }

  getMessages(channelId, limit = 100) {
    return this.req('GET', `/channels/${channelId}/messages?limit=${limit}`)
  }

  createChannel(guildId, { name, type = 0, parentId = null, topic = null }) {
    return this.req('POST', `/guilds/${guildId}/channels`, { name, type, parent_id: parentId, topic })
  }

  moveChannels(guildId, entries) {
    return this.req('PATCH', `/guilds/${guildId}/channels`, entries)
  }

  createThread(channelId, name) {
    return this.req('POST', `/channels/${channelId}/threads`, { name })
  }

  async threads(channelId) {
    const r = await this.req('GET', `/guilds/${this.guildId}/threads/active`)
    return (r.threads ?? []).filter((t) => t.parent_id === channelId)
  }

  deleteChannel(id) {
    return this.req('DELETE', `/channels/${id}`)
  }
}
