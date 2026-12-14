// A small vocorum/Discord-twin client: the gateway over a WebSocket and the
// REST API over fetch. Modeled on the spike in the vocorum-pi-engine report
// (option C), which the report proved against a throwaway hub.
import WebSocket from 'ws'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'

export const INTENTS = 1 | 512 | 32768 // Guilds, GuildMessages, MessageContent

export const ChannelType = {
  GuildText: 0,
  GuildCategory: 4,
  PublicThread: 11,
  PrivateThread: 12,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Discord's nonce: the sender's own id for a message, at most 25 characters.
// With enforce_nonce the hub writes it once: a retry after a lost answer finds
// the receipt instead of posting a second copy. Random, so it also survives a
// bridge restart.
export function newNonce() {
  return randomBytes(12).toString('base64url')
}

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
    // Set once /hub/hello names send-once: only then does a post carry a nonce.
    this.sendOnce = false
  }

  async rest(method, path, body, { root = false, headers: extra = {} } = {}) {
    const headers = { authorization: `Bot ${this.token}`, ...extra }
    const init = { method, headers }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(`${this.baseUrl}${root ? '' : '/api/v10'}${path}`, init)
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

  // A machine's own route (the bot protocol): /hub/* sits at the root, not
  // under Discord's /api/v10.
  async restHub(method, path, body, headers) {
    return this.rest(method, path, body, { root: true, headers })
  }

  // Announce what this bot implements for the current gateway connection.
  // An older hub has no such route (or knows none of the features) and the
  // bridge keeps working without them.
  async hello(features) {
    return this.restHub('POST', '/hub/hello', { features })
  }

  // Answer for one person message the hub is holding for this machine
  // (delivery-v1). The same answer again is accepted, a different one is not.
  async ackDelivery(id, body) {
    return this.restHub('POST', `/hub/delivery/${encodeURIComponent(id)}/ack`, body)
  }

  // A complete activity set for this machine (activity-v1), under the epoch a
  // hello gave.
  async reportActivity(body) {
    return this.restHub('PUT', '/hub/activity', body)
  }

  // A job card in a thread (jobs): created by the first PUT, changed by each
  // later one. With a run_id and `at` the owner may ask for it to stop.
  async putJob(thread, id, body) {
    return this.restHub('PUT', `/hub/jobs/${encodeURIComponent(thread)}/${encodeURIComponent(id)}`, body)
  }

  // A Briefing page in a thread (workspace-briefing): the hub checks the JSON,
  // draws it, and with `show` posts one card that asks the person to look. A
  // version of the same item id replaces the last. The hello does not list this
  // feature; a hub without it answers 400 "x-ws-kind must be one of ...".
  async publishBriefing(thread, item, briefing, { show = true } = {}) {
    return this.restHub('PUT', `/hub/workspace/${encodeURIComponent(thread)}/items/${encodeURIComponent(item)}`, briefing, {
      'x-ws-kind': 'briefing',
      ...(show ? { 'x-ws-show': '1' } : {}),
    })
  }

  // What a page's Send asked: the answers behind a `ws:<item>:<v>:<action>` click.
  async workspaceAction(thread, action) {
    return this.restHub('GET', `/hub/workspace/${encodeURIComponent(thread)}/actions/${encodeURIComponent(action)}`)
  }

  // Close an item and remove its files.
  async closeWorkspaceItem(thread, item) {
    return this.restHub('DELETE', `/hub/workspace/${encodeURIComponent(thread)}/items/${encodeURIComponent(item)}`)
  }

  // A thread's one-line role and routine mark (thread-names): `role_line` null
  // clears it. A person may set the line from a device too, so the bridge reads
  // it first before it sets one on a thread it did not just make.
  async setThreadMeta(thread, body) {
    return this.restHub('PUT', `/hub/threads/${encodeURIComponent(thread)}/meta`, body)
  }

  async getThreadMeta(thread) {
    return this.restHub('GET', `/hub/threads/meta?thread=${encodeURIComponent(thread)}`)
  }

  // The machine's unfinished jobs in every thread, for a bot that restarted.
  async listJobs() {
    return this.restHub('GET', '/hub/jobs')
  }

  // Stop requests the hub holds for this machine (job-cancel-hook): the wake
  // event carries no authority, this read does.
  async jobCancellations() {
    return this.restHub('GET', '/hub/jobs/cancellations')
  }

  // The machine's queue report for one thread (delivery): the whole list on
  // every change, under a seq that only grows.
  async reportQueue(thread, body) {
    return this.restHub('PUT', `/hub/queues/${encodeURIComponent(thread)}`, body)
  }

  // Every thread that has a list or a sleep, at connect: the machine's other
  // lists are empty from then.
  async sweepQueues(threads) {
    return this.restHub('PUT', '/hub/queues', { threads })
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
            } else if (p.t === 'MESSAGE_DELETE') {
              this.emit('messageDelete', d)
            } else if (p.t === 'INTERACTION_CREATE') {
              this.emit('interactionCreate', d)
            } else if (p.t === 'JOB_CANCEL_REQUESTED') {
              this.emit('jobCancelRequested', d)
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

  // Kimaki's bot lines never parse mentions or ping; the flags carry whether
  // the line notifies (footer, error) or is silent (text, tools, banner).
  async sendMessage(channelId, content, { replyTo = null, components = null, flags = 0, nonce } = {}) {
    const body = { content, allowed_mentions: { parse: [], replied_user: false } }
    // undefined means "decide from the negotiated feature"; an explicit null
    // keeps an outbox entry that was made before hello without one.
    const effective = nonce === undefined ? (this.sendOnce ? newNonce() : null) : nonce
    if (effective) {
      body.nonce = effective
      body.enforce_nonce = true
    }
    if (replyTo) body.message_reference = { message_id: replyTo, fail_if_not_exists: false }
    if (components) body.components = components
    if (flags) body.flags = flags
    return this.rest('POST', `/channels/${channelId}/messages`, body)
  }

  async editMessage(channelId, messageId, content) {
    return this.rest('PATCH', `/channels/${channelId}/messages/${messageId}`, { content })
  }

  async createThread(channelId, name) {
    return this.rest('POST', `/channels/${channelId}/threads`, { name })
  }

  async addThreadMember(channelId, userId) {
    return this.rest('PUT', `/channels/${channelId}/thread-members/${userId}`)
  }

  // Guild-scoped application commands. Bulk overwrite is idempotent: the hub
  // replaces this bot's list, so a restart never leaves a stale command.
  async putGuildCommands(guildId, commands) {
    const appId = this.appId || this.userId
    return this.rest('PUT', `/applications/${appId}/guilds/${guildId}/commands`, commands)
  }

  // Acknowledge an interaction with a channel message (type 4). `reply` is a
  // string or Kimaki's `{ content, flags, components }`; the hub validates the
  // fields, so the object is spread into `data`, never passed as `content`.
  async respondInteraction(interaction, reply) {
    if (!interaction?.id || !interaction?.token) return null
    const value = typeof reply === 'string' ? { content: reply } : { ...(reply ?? {}) }
    const data = { allowed_mentions: { parse: [], replied_user: false }, ...value }
    return this.rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 4, data })
  }

  // A button the hub clicked for a person (a queue action) is answered with a
  // deferred update (type 6): nothing is drawn, `data.outcome` is the answer.
  async deferInteraction(interaction, data = null) {
    if (!interaction?.id || !interaction?.token) return null
    return this.rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 6, ...(data ? { data } : {}) })
  }

  // A component interaction answers by updating the message that holds it (type 7).
  async updateInteractionMessage(interaction, reply) {
    if (!interaction?.id || !interaction?.token) return null
    const value = typeof reply === 'string' ? { content: reply } : { ...(reply ?? {}) }
    const data = { allowed_mentions: { parse: [], replied_user: false }, ...value }
    return this.rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 7, data })
  }

  // Attachment bytes, straight from the hub (the URL is a plain download).
  async fetchAttachment(url) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`attachment ${url}: ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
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
