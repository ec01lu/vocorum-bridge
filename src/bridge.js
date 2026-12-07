// The bridge: connect the vocorum hub to a firstmate home's live Pi session.
//
// One category per home. One channel for the home's firstmate, one per
// project, one read-only "knowledge" channel, and a read-only thread per
// worker. Owner messages in the firstmate or project channels are delivered
// to firstmate through herdr `agent.prompt` (refused unless the input line is
// provably empty); firstmate's replies are read from its Pi session file and
// posted back to the channel the message came from, with `-# ┣` tool lines and
// a done footer so the hub's Overview reads busy/done.
//
// Routing is derived from the session file itself: every prompt the bridge
// types carries `[vocorum channel=<id> …]`, Pi records it as a user entry, and
// the next assistant turn belongs to that channel. That survives a bridge
// restart mid-answer and keeps two conversations apart.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { VocorumHub, ChannelType, StopFlag } from './hub.js'
import { HerdrClient, discoverSocket, findFirstmatePane, sessionPathOf, sameDir } from './herdr.js'
import { SessionReader, lastTurnInfo } from './session.js'
import { inputBox } from './draft.js'
import { homeChannelPlan } from './projects.js'
import { knowledgeView } from './knowledge.js'

const RECONCILE_EVERY = 30_000
const HERDR_RETRY_MS = 5_000
const MAX_MESSAGE_BYTES = 32_768
const SEEN_MAX = 2_000
const OUTBOX_MAX = 200
const OUTBOX_ATTEMPTS = 100
const LOG_EVERY_MS = 5 * 60_000
const PREFIX_RE = /\[vocorum channel=(\d+) /

// Anything a hub's markdown could mistake for structure is removed from a
// thread name before it goes into a prompt, so a thread cannot inject a second
// prefix line into firstmate's message.
export function safeLabel(name, max = 80) {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[[\]"`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...s].slice(0, max).join('') || 'thread'
}

// Cap what is typed into firstmate's composer, as crew chat caps a message at
// 32 KB. Returns the text to send and whether it was cut.
export function capText(text, max = MAX_MESSAGE_BYTES) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  if (buf.length <= max) return { text: String(text ?? ''), truncated: false }
  const cut = buf.subarray(0, max).toString('utf8')
  return { text: `${cut.trimEnd()}\n\n… (truncated at ${max} bytes)`, truncated: true }
}

export class Bridge {
  constructor(cfg, { log = () => {} } = {}) {
    this.cfg = cfg
    this.log = log
    this.stopFlag = new StopFlag()
    this.hub = null
    this.herdr = null
    this.guildId = null
    this.ownerId = null
    this.homes = new Map()
    this.lastReconcile = 0
    this.reconnectTimer = null
    this.reconnectDelay = 1000
    this.stopping = false
    this.polling = false
    this.herdrRetryAt = 0
    this.catchUpNeeded = false
    this.firstConnect = true
    this.seen = new Map()
    this.logTimes = new Map()
    this.outbox = []
    this.dirty = false
    this.saveTimer = null
    const stateDir = cfg.hub?.stateDir || path.join(os.homedir(), '.vocorum')
    this.stateDir = stateDir
    this.stateFile = path.join(stateDir, 'vocorum-bridge.state.json')
  }

  // ---- persisted state: delivery cursors and the outbox --------------------

  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (raw && typeof raw === 'object') {
        this.persisted = raw
        this.outbox = Array.isArray(raw.outbox) ? raw.outbox.filter((e) => e && e.channelId && typeof e.content === 'string') : []
        return Boolean(raw.homes && Object.keys(raw.homes).length)
      }
    } catch {
      /* first run, or an unreadable file: start empty rather than crash */
    }
    this.persisted = { homes: {} }
    return false
  }

  saveState() {
    if (this.stopping && !this.dirty) return
    const homes = {}
    for (const st of this.homes.values()) {
      homes[st.home.name] = { cursors: Object.fromEntries(st.cursors) }
    }
    const value = { version: 1, homes, outbox: this.outbox.slice(-OUTBOX_MAX) }
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
      const tmp = `${this.stateFile}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 })
      fs.renameSync(tmp, this.stateFile)
      this.dirty = false
    } catch (e) {
      this.logOnce('state-save', `could not save the bridge state: ${e.message}`)
    }
  }

  markDirty() {
    this.dirty = true
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      if (this.dirty) this.saveState()
    }, 1000)
    if (this.saveTimer.unref) this.saveTimer.unref()
  }

  // ---- lifecycle -----------------------------------------------------------

  async start() {
    this.hadState = this.loadState()
    await this.connectHubWaiting()
    await this.connectHerdr()
    await this.reconcile()
    // Discover the panes before the first message can arrive, so a message
    // sent right after start is delivered instead of refused.
    await this.poll()
    this.tick = setInterval(() => this.poll().catch((e) => this.log(`poll error: ${e.message}`)), this.cfg.herdr.pollMs || 1000)
  }

  // Both units start together at WSL boot, so the hub is often not listening
  // yet. Wait for it with backoff instead of exiting (systemd would only
  // restart the bridge later, logging a failure).
  async connectHubWaiting() {
    for (;;) {
      try {
        await this.connectHub()
        return
      } catch (e) {
        if (this.stopping) throw e
        await this.hub?.close().catch(() => {})
        this.logOnce('hub-start', `hub at ${this.cfg.botEnv.baseUrl} did not answer yet: ${e.message}`)
        await new Promise((r) => setTimeout(r, this.reconnectDelay))
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000)
      }
    }
  }

  async connectHub() {
    const { token, baseUrl, gatewayUrl, appId } = this.cfg.botEnv
    this.hub = new VocorumHub({ token, baseUrl, gatewayUrl, appId })
    this.hub.on('messageCreate', (m) => this.onMessage(m).catch((e) => this.log(`message error: ${e.message}`)))
    this.hub.on('close', (code, reason) => {
      this.log(`gateway closed ${code} ${reason}`)
      this.scheduleReconnect()
    })
    this.hub.on('error', (e) => this.log(`gateway error: ${e.message}`))
    await this.hub.connect()
    this.reconnectDelay = 1000
    this.log(`gateway connected (bot ${this.hub.userId})`)

    await this.discoverGuild()
    this.log(`guild ${this.guildId} owner ${this.ownerId}`)
    // Anything an owner sent while the bridge was down is fetched after the
    // layout is known (see catchUp), not left to the gateway's replay buffer.
    this.catchUpNeeded = true
    await this.reconcile()
    this.firstConnect = false
  }

  // The service must outlive a hub restart or a dropped socket. Reconnect with
  // backoff; the poll catches messages that landed in the gap.
  scheduleReconnect() {
    if (this.stopping || this.reconnectTimer) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(delay * 2, 30000)
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.stopping) return
      try {
        await this.connectHub()
      } catch (e) {
        this.log(`reconnect failed: ${e.message}`)
        this.scheduleReconnect()
      }
    }, delay)
  }

  async stop() {
    this.stopping = true
    this.stopFlag.stop()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    if (this.tick) clearInterval(this.tick)
    if (this.herdr) this.herdr.close()
    if (this.hub) await this.hub.close()
    if (this.dirty) this.saveState()
  }

  async discoverGuild() {
    // READY lists guilds without names; GUILD_CREATE follows with them. A bot
    // key sees only its own servers, so one guild is unambiguous even before
    // the name arrives.
    let guilds = await this.hub.getGuilds()
    for (let i = 0; i < 40 && guilds.length > 0 && guilds.every((g) => !g.name); i++) {
      await new Promise((r) => setTimeout(r, 50))
      guilds = await this.hub.getGuilds()
    }
    if (!guilds?.length) throw new Error('the bot is not in any server')
    const want = this.cfg.hub.guild
    let guild = null
    if (want) {
      guild = guilds.find((g) => g.name === want || g.id === want)
      if (!guild && guilds.length === 1) {
        guild = guilds[0]
        this.log(`server "${want}" not named yet; using the only server the bot sees (${guild.id})`)
      }
      if (!guild) throw new Error(`server "${want}" not found (the bot sees: ${guilds.map((g) => g.name || g.id).join(', ')})`)
    } else {
      guild = guilds[0]
    }
    this.guildId = guild.id
    const full = await this.hub.getGuild(this.guildId)
    this.ownerId = full?.owner_id ?? guild.owner_id ?? null
  }

  // Herdr may not be up yet (a cold WSL start, a herdr restart). That is not a
  // reason to crash or to give up: the poll retries discovery on its cadence.
  async connectHerdr() {
    const socket = discoverSocket(this.cfg)
    if (!socket) {
      this.herdr = null
      this.logOnce('herdr-wait', 'herdr socket not found yet; sends are disabled until it appears (checked every 5s)')
      return null
    }
    const client = new HerdrClient(socket, { timeoutMs: this.cfg.herdr.timeoutMs || 10_000 })
    try {
      await client.paneList()
    } catch (e) {
      client.close()
      this.herdr = null
      this.logOnce('herdr-connect', `herdr at ${socket} did not answer yet: ${e.message}`)
      return null
    }
    this.herdr = client
    this.log(`herdr connected at ${socket}`)
    return client
  }

  // ---- layout -------------------------------------------------------------

  async reconcile() {
    for (const home of this.cfg.homes) {
      await this.reconcileHome(home)
    }
    this.lastReconcile = Date.now()
    this.markDirty()
  }

  async reconcileHome(home) {
    let st = this.homes.get(home.name)
    if (!st) {
      const persisted = this.persisted?.homes?.[home.name]?.cursors ?? {}
      st = {
        home,
        channels: new Map(),
        categoryId: null,
        firstmateChannelId: null,
        knowledgeChannelId: null,
        firstmatePane: null,
        sessionPath: null,
        reader: null,
        turnQueue: [],
        currentChannelId: null,
        turn: null,
        turnText: '',
        knowledgeStamp: null,
        knowledgeMessageIds: {},
        knowledgeAdopted: false,
        workers: new Map(),
        workerThreads: new Set(),
        cursors: new Map(Object.entries(persisted)),
        skipped: [],
      }
      this.homes.set(home.name, st)
    }

    const existing = await this.hub.getChannels(this.guildId)
    const topLevel = existing.filter((c) => c.type !== ChannelType.PublicThread && c.type !== ChannelType.PrivateThread)
    let category = topLevel.find((c) => c.type === ChannelType.GuildCategory && c.name === home.name)
    if (!category) {
      category = await this.hub.createChannel(this.guildId, { name: home.name, type: ChannelType.GuildCategory })
      this.log(`created category ${home.name} (${category.id})`)
    }
    st.categoryId = category.id

    const plan = homeChannelPlan(home, home.path)
    st.skipped = plan.skipped
    for (const s of plan.skipped) this.logOnce(`skip-${home.name}-${s.line}`, `${home.name}: skipped project line "${s.line}": ${s.reason}`)
    const channelDefs = [{ name: home.firstmateChannel, kind: 'firstmate' }, ...plan.channels, { name: 'knowledge', kind: 'knowledge' }]

    for (const def of channelDefs) {
      let channel = topLevel.find((c) => c.type === ChannelType.GuildText && c.parent_id === category.id && c.name === def.name)
      let movedFrom = null
      if (!channel && def.moveExisting) {
        // game-dev is the exception: an existing channel that belongs to this
        // home but may live under another category.
        const elsewhere = topLevel.find((c) => c.type === ChannelType.GuildText && c.name === def.name && c.id !== category.id)
        if (elsewhere) {
          movedFrom = elsewhere.parent_id ?? null
          await this.hub.setChannelPositions(this.guildId, [{ id: elsewhere.id, parent_id: category.id }])
          channel = elsewhere
          this.log(`moved channel #${def.name} (${elsewhere.id}) into ${home.name}`)
        }
      }
      if (!channel) {
        channel = await this.hub.createChannel(this.guildId, {
          name: def.name,
          type: ChannelType.GuildText,
          parentId: category.id,
          topic: def.kind === 'project' && def.folder ? def.folder : null,
        })
        this.log(`created channel #${def.name} (${channel.id})`)
      }
      const info = {
        name: def.name,
        kind: def.kind,
        folder: def.folder ?? null,
        project: def.kind === 'project' ? def.name : null,
        movedFrom,
      }
      st.channels.set(channel.id, info)
      if (def.kind === 'firstmate') st.firstmateChannelId = channel.id
      if (def.kind === 'knowledge') {
        if (st.knowledgeChannelId && st.knowledgeChannelId !== channel.id) {
          // A recreated (or replaced) channel: the old message ids are gone, so
          // post the whole view again instead of PATCHing into nothing.
          st.knowledgeMessageIds = {}
          st.knowledgeStamp = null
          st.knowledgeAdopted = false
        }
        st.knowledgeChannelId = channel.id
      }
    }

    // Drop mappings for channels that no longer exist. Worker threads are not
    // in the guild's channel list, so they are kept until their thread is gone.
    const now = await this.hub.getChannels(this.guildId)
    for (const [id, info] of st.channels) {
      if (info.kind === 'worker') continue
      if (!now.some((c) => c.id === id)) st.channels.delete(id)
    }
    this.markDirty()
  }

  channelInfo(homeState, channelId) {
    return homeState.channels.get(channelId) ?? null
  }

  // A channel the bridge has not mapped yet, but whose parent it has: an
  // existing thread of a project channel (game-dev's threads), or a thread the
  // owner started there. It inherits the parent's kind and prefix and adds the
  // thread's name, so firstmate knows which thread it came from.
  async resolveChannel(homeState, channelId) {
    const known = homeState.channels.get(channelId)
    if (known) return known
    let ch
    try {
      ch = await this.hub.getChannel(channelId)
    } catch {
      return null
    }
    if (!ch?.parent_id) return null
    if (ch.type !== ChannelType.PublicThread && ch.type !== ChannelType.PrivateThread) return null
    const parent = homeState.channels.get(ch.parent_id)
    if (!parent) return null
    const info = { ...parent, name: parent.name, thread: safeLabel(ch.name) }
    homeState.channels.set(channelId, info)
    return info
  }

  // ---- polling ------------------------------------------------------------

  logOnce(key, message, ms = LOG_EVERY_MS) {
    const at = this.logTimes.get(key) ?? 0
    if (Date.now() - at < ms) return
    this.logTimes.set(key, Date.now())
    this.log(message)
  }

  async poll() {
    if (this.polling || this.stopping) return
    this.polling = true
    try {
      if (!this.herdr && Date.now() >= this.herdrRetryAt) {
        this.herdrRetryAt = Date.now() + HERDR_RETRY_MS
        await this.connectHerdr()
      }
      let panes = []
      if (this.herdr) {
        try {
          panes = await this.herdr.paneList()
        } catch (e) {
          this.log(`herdr pane list error: ${e.message}; rediscovering in ${HERDR_RETRY_MS}ms`)
          this.herdr.close()
          this.herdr = null
          this.herdrRetryAt = Date.now() + HERDR_RETRY_MS
        }
      }

      if (Date.now() - this.lastReconcile > RECONCILE_EVERY) {
        try {
          await this.reconcile()
        } catch (e) {
          this.log(`reconcile error: ${e.message}`)
        }
      }

      for (const st of this.homes.values()) {
        await this.pollHome(st, panes)
      }
      // Catch up only after the panes are known: a message fetched here is
      // delivered, and delivery needs the firstmate pane.
      if (this.catchUpNeeded && this.hub) {
        this.catchUpNeeded = false
        await this.catchUp()
      }
      await this.flushOutbox()
    } finally {
      this.polling = false
    }
  }

  async pollHome(st, panes) {
    const homePath = st.home.path

    // Firstmate pane: the Pi agent pane whose working directory is the home.
    const fm = findFirstmatePane(panes, homePath)
    st.firstmatePane = fm
    const sessionPath = fm ? sessionPathOf(fm) : null
    if (sessionPath && sessionPath !== st.sessionPath) {
      st.sessionPath = sessionPath
      st.reader = new SessionReader(sessionPath, { startAtEnd: true })
      st.turnQueue = []
      st.currentChannelId = null
      st.turn = null
      st.turnText = ''
      this.seedPendingTurn(st, sessionPath)
      this.log(`${st.home.name}: firstmate pane ${fm.pane_id} session ${sessionPath}`)
    } else if (!sessionPath && st.sessionPath) {
      st.sessionPath = null
      st.reader = null
    }

    if (st.reader) await this.mirror(st)
    if (st.knowledgeChannelId) await this.refreshKnowledge(st)
    await this.refreshWorkers(st, panes)
  }

  // A bridge restarted mid-turn has no user entry to read (the reader starts at
  // the end), so the session's own tail says whose turn is still open.
  seedPendingTurn(st, sessionPath) {
    const { last, lastUser } = lastTurnInfo(sessionPath)
    if (!last || !lastUser) return
    const inFlight = last.role === 'user' || (last.role === 'assistant' && (last.stopReason === 'toolUse' || last.stopReason == null))
    if (!inFlight) return
    st.turnQueue.unshift(this.channelFromPrompt(st, lastUser.text))
  }

  channelFromPrompt(st, text) {
    const m = PREFIX_RE.exec(String(text ?? ''))
    return m ? m[1] : st.firstmateChannelId
  }

  async broker(st, channelId) {
    const info = await this.resolveChannel(st, channelId)
    return info ? channelId : st.firstmateChannelId
  }

  ensureTurn(st) {
    if (st.currentChannelId) return
    st.currentChannelId = st.turnQueue.shift() ?? st.firstmateChannelId
    st.turn = { startedAt: Date.now(), steps: 0, channelId: st.currentChannelId }
  }

  async mirror(st) {
    const entries = st.reader.read()
    for (const e of entries) {
      if (e.type !== 'message') continue
      // A prompt Pi recorded is a turn's origin: the bridge's own deliveries
      // carry the channel id, a terminal prompt belongs to the home channel.
      if (e.role === 'user') {
        st.turnQueue.push(this.channelFromPrompt(st, e.text))
        continue
      }
      if (e.role !== 'assistant') continue
      this.ensureTurn(st)
      if (e.text && e.text.trim()) st.turnText = `${st.turnText}${st.turnText ? '\n\n' : ''}${e.text.trim()}`
      for (const tc of e.toolCalls) await this.step(st, tc)
      const done = e.toolCalls.length === 0 && (e.stopReason == null || e.stopReason !== 'toolUse')
      if (done) await this.finish(st, e)
    }
  }

  async step(st, tc) {
    const target = st.currentChannelId ?? st.firstmateChannelId
    if (!target) return
    if (!st.turn) st.turn = { startedAt: Date.now(), steps: 0, channelId: target }
    const line = `-# ┣ ${tc.name} \`${tc.summary}\``
    st.turn.steps++
    await this.post(st, target, line)
  }

  async finish(st, e) {
    const target = st.currentChannelId ?? st.firstmateChannelId
    const answer = st.turnText
    const hadTurn = Boolean(st.turn)
    const startedAt = st.turn?.startedAt ?? Date.now()
    st.turnText = ''
    st.currentChannelId = null
    st.turn = null
    if (!target) return
    if (!answer && !hadTurn) return
    // The footer always carries a percentage: the hub's session reader needs
    // one, and a failed turn still ends the run.
    const model = e.model ?? 'pi'
    const failed = e.stopReason === 'error' || e.stopReason === 'aborted'
    const footer = this.footer(st, startedAt, model, failed)
    await this.post(st, target, `${answer || '(no text)'}\n${footer}`)
  }

  footer(st, startedAt, model, failed) {
    const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
    const elapsed = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`
    return `-# *${st.home.name} ⋅ ${elapsed} ⋅ 100% ⋅ ${model}${failed ? ' ⋅ failed' : ''}*`
  }

  // ---- posting and the outbox --------------------------------------------

  async post(st, channelId, content) {
    const target = await this.broker(st, channelId)
    try {
      await this.hub.sendMessage(target, content)
      return true
    } catch (e) {
      this.queueOutbox(target, content, e)
      return false
    }
  }

  queueOutbox(channelId, content, error) {
    if (this.outbox.length >= OUTBOX_MAX) this.outbox.shift()
    if (this.outbox.length === 0) this.log(`hub did not take a post (${error?.message ?? error}); holding it to retry`)
    this.outbox.push({ channelId, content, attempts: 0, at: Date.now() })
    this.markDirty()
  }

  async flushOutbox() {
    if (this.outbox.length === 0 || !this.hub) return
    const pending = this.outbox.slice(0, 20)
    for (const item of pending) {
      try {
        await this.hub.sendMessage(item.channelId, item.content)
        const i = this.outbox.indexOf(item)
        if (i >= 0) this.outbox.splice(i, 1)
        this.log(`posted a held message to ${item.channelId}`)
      } catch (e) {
        item.attempts = (item.attempts ?? 0) + 1
        if (item.attempts > OUTBOX_ATTEMPTS) {
          const i = this.outbox.indexOf(item)
          if (i >= 0) this.outbox.splice(i, 1)
          this.log(`dropping a held message for ${item.channelId} after ${OUTBOX_ATTEMPTS} attempts: ${e.message}`)
        }
      }
    }
    this.markDirty()
  }

  // ---- message delivery ----------------------------------------------------

  markSeen(id) {
    if (!id) return false
    if (this.seen.has(id)) return true
    this.seen.set(id, Date.now())
    if (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.keys().next().value
      this.seen.delete(oldest)
    }
    return false
  }

  bumpCursor(st, channelId, id) {
    if (!channelId || !id) return
    const cur = st.cursors.get(channelId)
    if (!cur || newerId(id, cur)) {
      st.cursors.set(channelId, id)
      this.markDirty()
    }
  }

  async onMessage(m) {
    if (!m || !m.channel_id) return
    if (!this.ownerId) return
    if (this.markSeen(m.id)) return
    if (m.author?.bot) return
    if (m.author?.id !== this.ownerId) return

    let st = null
    let info = null
    for (const s of this.homes.values()) {
      const i = await this.resolveChannel(s, m.channel_id)
      if (i) {
        st = s
        info = i
        break
      }
    }
    if (!st || !info) return
    this.bumpCursor(st, m.channel_id, m.id)

    // Read-only surfaces: never delivered, and only the worker threads answer
    // the owner so they know where to ask.
    if (info.kind === 'knowledge') return
    if (info.kind === 'worker') {
      await this.post(st, m.channel_id, '-# worker threads are read-only here; ask firstmate in the project channel and it will relay to this worker.')
      return
    }

    const raw = String(m.content ?? '')
    if (!raw.trim()) return
    const capped = capText(raw)
    if (capped.truncated) this.logOnce(`cap-${m.id}`, `message ${m.id} was truncated to ${MAX_MESSAGE_BYTES} bytes before delivery`)

    if (!this.herdr || !st.firstmatePane) {
      await this.post(st, m.channel_id, 'firstmate is not running in herdr right now; this message was not sent. Try again once its pane is back.')
      return
    }

    const prefix = this.prefixFor(st, info, m.channel_id)
    const text = `${prefix}\n${capped.text}`

    // The draft check must fail safe: only a provably empty input line may be
    // typed into. An unrecognised screen (a modal, a half-drawn editor) is a
    // refusal, not a green light.
    let screen
    try {
      screen = await this.herdr.agentRead(st.firstmatePane.pane_id, 'visible', 'text')
    } catch (e) {
      await this.post(st, m.channel_id, `could not read firstmate's input line (${e.message}); not sent.`)
      return
    }
    const box = inputBox(screen)
    if (box.kind !== 'empty') {
      const why =
        box.kind === 'draft'
          ? "firstmate's input line already holds unsent text; finish or clear it in the pane, then send again."
          : "firstmate's input line could not be read as empty (a dialog may be open); the message was not sent."
      await this.post(st, m.channel_id, why)
      return
    }

    try {
      await this.herdr.agentPrompt(st.firstmatePane.pane_id, text)
    } catch (e) {
      await this.post(st, m.channel_id, `herdr did not take the message: ${e.message}`)
      return
    }
    this.log(`${st.home.name}: delivered owner message to ${m.channel_id}`)
  }

  prefixFor(st, info, channelId) {
    const where = info.thread ? `${info.name} thread "${info.thread}"` : info.name
    const head = `[vocorum channel=${channelId} #${where}`
    if (info.kind === 'firstmate') return `${head} · home ${st.home.name}]`
    if (info.kind === 'project') return `${head} · project ${info.project} · ${info.folder}]`
    return `${head} · folder ${info.folder ?? st.home.path}]`
  }

  // ---- catch-up after a reconnect or a bridge restart ---------------------

  async catchUp() {
    if (!this.guildId) return
    const first = this.firstConnect && !this.hadState
    for (const st of this.homes.values()) {
      for (const [id, info] of st.channels) {
        if (info.kind === 'worker') continue
        let messages
        try {
          messages = await this.hub.getMessages(id, { limit: 50 })
        } catch {
          continue
        }
        if (!Array.isArray(messages) || messages.length === 0) continue
        messages.sort((a, b) => (newerId(a.id, b.id) ? 1 : -1))
        const latest = messages.at(-1)?.id
        const cursor = st.cursors.get(id)
        if (!cursor) {
          // First run for this channel: history is not replayed as new words.
          if (latest) this.bumpCursor(st, id, latest)
          continue
        }
        for (const m of messages) {
          if (!newerId(m.id, cursor)) continue
          if (first) continue
          await this.onMessage(m)
        }
        if (latest) this.bumpCursor(st, id, latest)
      }
    }
  }

  // ---- knowledge view ------------------------------------------------------

  async refreshKnowledge(st) {
    const view = knowledgeView(st.home)
    if (st.knowledgeStamp === view.stamp && Object.keys(st.knowledgeMessageIds).length === view.items.length) return
    st.knowledgeStamp = view.stamp
    if (!st.knowledgeAdopted) await this.adoptKnowledge(st, view)
    for (const item of view.items) {
      const content = `${item.title}\n\`\`\`\n${item.body}\n\`\`\``
      const prevId = st.knowledgeMessageIds[item.id]
      try {
        if (prevId) {
          await this.hub.rest('PATCH', `/channels/${st.knowledgeChannelId}/messages/${prevId}`, { content })
        } else {
          const sent = await this.hub.sendMessage(st.knowledgeChannelId, content)
          st.knowledgeMessageIds[item.id] = sent.id
        }
      } catch (e) {
        this.log(`knowledge update error (${item.id}): ${e.message}`)
        if (prevId) {
          // The message is gone (channel recreated): post the view again.
          delete st.knowledgeMessageIds[item.id]
          st.knowledgeAdopted = false
          st.knowledgeStamp = null
        }
      }
    }
  }

  // On a restart the view's messages already exist: find them by their heading
  // and update those instead of posting a second copy. Any bot may have written
  // them: before `vocorum bots user` gave this bot its own user, the hub's one
  // shared bot user did, and its messages keep that author id. Matching only
  // this bot's current id would orphan them and post the view twice.
  async adoptKnowledge(st, view) {
    let messages = []
    try {
      messages = await this.hub.getMessages(st.knowledgeChannelId, { limit: 100 })
    } catch {
      return
    }
    st.knowledgeAdopted = true
    const ordered = [...(messages || [])].reverse()
    for (const item of view.items) {
      const hit = ordered.find((m) => m.author?.bot === true && typeof m.content === 'string' && m.content.startsWith(`${item.title}\n`))
      if (hit) st.knowledgeMessageIds[item.id] = hit.id
    }
  }

  // ---- workers -------------------------------------------------------------

  async refreshWorkers(st, panes) {
    const summary = readHomeSummary(st.home.path)
    if (!summary) return
    const byPane = new Map(panes.map((p) => [p.pane_id, p]))

    for (const w of summary.workers) {
      const channelId = await this.workerChannel(st, w, byPane)
      if (!channelId) continue
      let prev = st.workers.get(w.id)
      let threadId = prev?.threadId ?? null
      if (!threadId) {
        threadId = await this.findOrCreateThread(channelId, `worker:${w.id}`)
      }
      if (!threadId) continue
      if (!prev) {
        // A restart must not repost the same line: adopt the thread's last one.
        prev = { lastLine: await this.lastThreadLine(threadId) }
      }
      const stateLine = workerLine(w)
      if (prev.lastLine !== stateLine) {
        const sent = await this.post(st, threadId, stateLine)
        if (sent === true) prev.lastLine = stateLine
      }
      st.workers.set(w.id, { ...w, threadId, lastLine: prev.lastLine })
      st.workerThreads.add(threadId)
      // Register the thread as a read-only worker surface for good.
      st.channels.set(threadId, { name: `worker:${w.id}`, kind: 'worker' })
    }
    // A worker that left keeps its thread read-only, not writable.
    for (const [id, prev] of st.workers) {
      if (!summary.workers.some((w) => w.id === id)) {
        st.workers.delete(id)
        if (prev.threadId) {
          st.workerThreads.add(prev.threadId)
          st.channels.set(prev.threadId, { name: `worker:${id}`, kind: 'worker' })
        }
      }
    }
  }

  async lastThreadLine(threadId) {
    try {
      const messages = await this.hub.getMessages(threadId, { limit: 1 })
      return messages?.[0]?.content ?? null
    } catch {
      return null
    }
  }

  async workerChannel(st, w, byPane) {
    // Prefer the repo/project named in the summary.
    if (w.repo) {
      for (const [id, info] of st.channels) {
        if (info.name === w.repo && info.kind === 'project') return id
      }
    }
    // Else the worker pane's working directory.
    if (w.pane) {
      const pane = byPane.get(w.pane) ?? byPane.get(w.pane.split(':').slice(-2).join(':'))
      if (pane) {
        const dirs = [pane.cwd, pane.foreground_cwd].filter(Boolean)
        for (const [id, info] of st.channels) {
          if (info.folder && dirs.some((d) => sameDir(String(d).replace(/\/+$/, ''), info.folder))) return id
        }
        // A worktree path often contains the project name.
        for (const d of dirs) {
          for (const [id, info] of st.channels) {
            if (info.project && String(d).includes(`/${info.project}`)) return id
          }
        }
      }
    }
    return st.firstmateChannelId
  }

  async findOrCreateThread(channelId, name) {
    try {
      const threads = await this.hub.listThreads(this.guildId, channelId)
      const existing = (threads || []).find((t) => t.name === name)
      if (existing) return existing.id
      const thread = await this.hub.rest('POST', `/channels/${channelId}/threads`, { name })
      return thread.id
    } catch (e) {
      this.log(`thread create error (${name}): ${e.message}`)
      return null
    }
  }
}

// Snowflake ids are ordered as numbers; compare as BigInt when both are plain
// digits so differing lengths never sort backwards.
function newerId(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) return BigInt(sa) > BigInt(sb)
  return sa > sb
}

// ---- home summary (schema fm-secondmate-home-summary.v1) -------------------

export function readHomeSummary(homePath) {
  const file = path.join(homePath, 'state', 'home-summary.json')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let v
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!v || typeof v !== 'object') return null
  if (typeof v.schema !== 'string' || !v.schema.startsWith('fm-secondmate-home-summary')) return null
  const str = (o, k) => (o && typeof o[k] === 'string' && o[k] ? o[k] : null)
  const endpoints = Array.isArray(v.endpoints) ? v.endpoints : []
  const paneOf = (e) => {
    const t = str(e?.endpoint, 'target')
    if (!t) return null
    const parts = t.split(':')
    // "tab:pane" or "session:tab:pane" both end in the pane id.
    return parts.length >= 2 ? parts.slice(-2).join(':') : t
  }
  const stateOf = (s) => (s == null || s === 'unknown' ? null : s)
  const sinceOf = (o) => {
    for (const k of ['state_since', 'since', 'started_at', 'updated_at']) {
      const s = str(o, k)
      if (s) return s
    }
    return null
  }
  const workers = []
  const children = Array.isArray(v.active_children) ? v.active_children : []
  for (const c of children) {
    if (!c || typeof c !== 'object') continue
    const id = str(c, 'id')
    if (!id) continue
    const e = endpoints.find((x) => str(x, 'id') === id)
    workers.push({
      id,
      kind: str(c, 'kind'),
      state: stateOf(str(e, 'state')) ?? stateOf(str(c, 'state')) ?? 'starting',
      pane: e ? paneOf(e) : null,
      since: sinceOf(c) ?? (e ? sinceOf(e) : null),
      title: str(c, 'name'),
      repo: str(c, 'repo'),
    })
  }
  for (const e of endpoints) {
    if (!e || typeof e !== 'object') continue
    const id = str(e, 'id')
    if (!id || workers.some((w) => w.id === id)) continue
    if (e.endpoint?.exists === false) continue
    workers.push({
      id,
      kind: str(e, 'kind'),
      state: stateOf(str(e, 'state')) ?? 'starting',
      pane: paneOf(e),
      since: sinceOf(e),
      title: str(e, 'name'),
      repo: str(e, 'repo'),
    })
  }
  const inProgress = (s) => ['starting', 'working', 'validating', 'paused', 'blocked'].includes(s)
  return { workers: workers.filter((w) => inProgress(w.state)) }
}

export function workerLine(w) {
  const parts = [w.state]
  if (w.title) parts.push(w.title)
  if (w.kind) parts.push(`(${w.kind})`)
  return `-# ⚙ ${parts.join(' · ')}`
}
