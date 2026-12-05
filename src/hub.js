// A small vocorum/Discord-twin client: the gateway over a WebSocket and the
// REST API over fetch. Modeled on the spike in the vocorum-pi-engine report
// (option C), which the report proved against a throwaway hub.
import WebSocket from 'ws'
import { EventEmitter } from 'node:events'

export const INTENTS = 1 | 512 | 32768 // Guilds, GuildMessages, MessageContent

export const ChannelType = {
  GuildText: 0,
  GuildCategory: 4,
  PublicThread: 11,
  PrivateThread: 12,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// How long a heartbeat may go unanswered before the socket is treated as dead.
const ACK_DEADLINE_MS = 10_000

export class VocorumHub extends EventEmitter {
  constructor({ token, baseUrl, gatewayUrl, appId }) {
    super()
    this.token = token
    this.baseUrl = baseUrl
    this.gatewayUrl = gatewayUrl
    this.appId = appId
    this.ws = null
    this.seq = null
    this.heartbeat = null
    this.userId = null
    this.guilds = []
    this.acked = false
    this.ackTimer = null
    this.closed = false
  }

  async rest(method, path, body) {
    const headers = { authorization: `Bot ${this.token}` }
    const init = { method, headers }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(`${this.baseUrl}/api/v10${path}`, init)
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!res.ok) {
      const err = new Error(`vocorum REST ${method} ${path}: ${res.status} ${json?.message || text}`)
      err.status = res.status
      err.body = json
      throw err
    }
    return json
  }

  async gatewayBot() {
    return this.rest('GET', '/gateway/bot')
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.closed = false
      ;(async () => {
        let url
        try {
          const info = await this.gatewayBot()
          url = info.url || this.gatewayUrl
        } catch (e) {
          reject(e)
          return
        }
        const ws = new WebSocket(`${url}/?v=10&encoding=json`)
        this.ws = ws
        let resolved = false
        ws.on('open', () => {
          // Identify is sent after Hello (op 10).
        })
        ws.on('message', (raw) => {
          let p
          try {
            p = JSON.parse(String(raw))
          } catch {
            return
          }
          if (p.s != null) this.seq = p.s
          if (p.op === 11) {
            // Heartbeat ACK: the connection is alive.
            this.acked = true
            if (this.ackTimer) clearTimeout(this.ackTimer)
            this.ackTimer = null
          } else if (p.op === 10) {
            const interval = p.d?.heartbeat_interval ?? 45000
            const beat = () => {
              if (this.ws?.readyState !== WebSocket.OPEN) return
              this.acked = false
              this.ws.send(JSON.stringify({ op: 1, d: this.seq }))
              // A hub answers a heartbeat promptly. No ACK within the short
              // deadline means the socket is dead even when TCP has not said so
              // (a hub that was killed, a dropped link): drop it so the bridge
              // can reconnect instead of holding a silent connection.
              if (this.ackTimer) clearTimeout(this.ackTimer)
              this.ackTimer = setTimeout(() => {
                if (this.acked) return
                this.emit('error', new Error('vocorum gateway: heartbeat timed out'))
                try {
                  this.ws.terminate()
                } catch {}
              }, Math.min(interval, ACK_DEADLINE_MS))
            }
            beat()
            this.heartbeat = setInterval(beat, interval)
            ws.send(
              JSON.stringify({
                op: 2,
                d: {
                  token: this.token,
                  intents: INTENTS,
                  properties: { os: 'linux', browser: 'vocorum-bridge', device: 'vocorum-bridge' },
                },
              }),
            )
          } else if (p.op === 0) {
            const d = p.d
            if (p.t === 'READY') {
              this.userId = d?.user?.id ?? null
              // A bot key sees only its own guilds, and the REST route that would
              // list them is out of scope; READY is where the gateway names them.
              this.guilds = (d?.guilds || []).map((g) => ({ id: g.id, name: g.name, owner_id: g.owner_id ?? null }))
              if (!resolved) {
                resolved = true
                resolve()
              }
              this.emit('ready', d)
            } else if (p.t === 'GUILD_CREATE') {
              const g = { id: d?.id, name: d?.name, owner_id: d?.owner_id ?? null }
              if (g.id) {
                const i = this.guilds.findIndex((x) => x.id === g.id)
                if (i >= 0) this.guilds[i] = { ...this.guilds[i], ...g }
                else this.guilds.push(g)
              }
              this.emit('guildCreate', d)
            } else if (p.t === 'MESSAGE_CREATE') {
              this.emit('messageCreate', d)
            } else if (p.t === 'MESSAGE_UPDATE') {
              this.emit('messageUpdate', d)
            }
          } else if (p.op === 9) {
            // Invalid session; report and stop.
            this.emit('error', new Error('vocorum gateway: invalid session'))
          }
        })
        ws.on('error', (e) => {
          if (!resolved) {
            resolved = true
            reject(e)
          }
          this.emit('error', e)
        })
        ws.on('close', (code, reason) => {
          if (this.heartbeat) clearInterval(this.heartbeat)
          this.heartbeat = null
          if (this.ackTimer) clearTimeout(this.ackTimer)
          this.ackTimer = null
          if (!resolved) {
            resolved = true
            reject(new Error(`vocorum gateway closed before READY (${code})`))
          }
          this.emit('close', code, String(reason))
        })
      })().catch(reject)
    })
  }

  async close() {
    this.closed = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
  }

  // ---- read helpers -------------------------------------------------------

  async getGuilds() {
    // READY/GUILD_CREATE first: /users/@me/guilds is outside a bot's REST scope.
    if (this.guilds.length) return this.guilds
    return this.rest('GET', '/users/@me/guilds')
  }

  async getGuild(id) {
    return this.rest('GET', `/guilds/${id}`)
  }

  async getChannels(guildId) {
    return this.rest('GET', `/guilds/${guildId}/channels`)
  }

  async getChannel(id) {
    return this.rest('GET', `/channels/${id}`)
  }

  async getMessages(channelId, { limit = 100, after } = {}) {
    const q = new URLSearchParams()
    q.set('limit', String(limit))
    if (after) q.set('after', after)
    return this.rest('GET', `/channels/${channelId}/messages?${q.toString()}`)
  }

  async listThreads(guildId, channelId = null) {
    // Active threads are listed per guild; a channel's own GET list is not a
    // route the hub serves (only POST, to start one).
    const r = await this.rest('GET', `/guilds/${guildId}/threads/active`)
    const threads = r?.threads ?? []
    return channelId ? threads.filter((t) => t.parent_id === channelId) : threads
  }

  async typing(channelId) {
    await this.rest('POST', `/channels/${channelId}/typing`, {})
  }

  // ---- write helpers (used only within the bridge's own category) ---------

  async sendMessage(channelId, content) {
    return this.rest('POST', `/channels/${channelId}/messages`, { content })
  }

  async createChannel(guildId, { name, type = ChannelType.GuildText, parentId = null, topic = null, position = 0 }) {
    return this.rest('POST', `/guilds/${guildId}/channels`, {
      name,
      type,
      parent_id: parentId,
      topic,
      position,
    })
  }

  async setChannelPositions(guildId, entries) {
    // Discord's "Modify Guild Channel Positions": the only route that moves a
    // channel between categories (parent_id).
    await this.rest('PATCH', `/guilds/${guildId}/channels`, entries)
  }

  async deleteChannel(id) {
    return this.rest('DELETE', `/channels/${id}`)
  }

  async createThreadFromMessage(channelId, messageId, name) {
    return this.rest('POST', `/channels/${channelId}/messages/${messageId}/threads`, { name })
  }
}

// Reconnect the gateway with backoff until it succeeds. Returns never unless
// `stopped` resolves.
export async function connectWithBackoff(hub, stopped, log) {
  let delay = 1000
  for (;;) {
    try {
      await hub.connect()
      return
    } catch (e) {
      if (await stopped.race(0)) return
      log(`gateway connect failed: ${e.message}; retrying in ${delay}ms`)
      await sleep(delay)
      delay = Math.min(delay * 2, 30000)
    }
  }
}

// A tiny "is the promise resolved?" helper for stopping loops.
export class StopFlag {
  constructor() {
    this.p = new Promise((r) => (this._r = r))
  }
  stop() {
    this._r()
  }
  async race(ms) {
    let timer
    const t = new Promise((r) => {
      timer = setTimeout(() => r(false), ms)
    })
    const won = await Promise.race([this.p.then(() => true), t])
    clearTimeout(timer)
    return won
  }
}
