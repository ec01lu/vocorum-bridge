// The bridge: connect the vocorum hub to a firstmate home's live Pi session.
//
// One category per home, one channel per project. A message in a channel opens
// a thread named after it and the answer is written there, exactly as Kimaki
// does with one OpenCode session per thread; the home keeps its single live
// firstmate session, and turns are serialised through it. Replies are read
// from the session file and posted as Kimaki's lines: one message per step,
// `-# ┣ shell _…_` tool lines, the done footer, the banner, errors, compaction.
// Owner messages are typed into the firstmate pane (herdr `agent.prompt`) only
// when the input line is provably empty; a busy turn is interrupted with `esc`
// (a steer), and a message ending in `queue`/`q` waits in a real queue whose
// acks, edits and deliveries are Kimaki's.
//
// Routing is derived from the session file itself: every prompt the bridge
// types carries `[vocorum channel=<id> …]`, Pi records it as a user entry, and
// the next assistant turn belongs to that conversation. That survives a bridge
// restart mid-answer and keeps two threads apart.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { VocorumHub, ChannelType, StopFlag, newNonce } from './hub.js'
import { HerdrClient, discoverSocket, findFirstmatePane, sessionPathOf, sameDir } from './herdr.js'
import { SessionReader, lastTurnInfo, sessionIdOf } from './session.js'
import { inputBox } from './draft.js'
import { homeChannelPlan } from './projects.js'
import { knowledgeView } from './knowledge.js'
import {
  asSubtext,
  formatBanner,
  formatCompacted,
  formatError,
  formatFooter,
  formatModelSwitched,
  formatSubagentFinished,
  formatToolFailed,
  formatToolLine,
  isToolVisible,
  piToolCall,
  splitText,
} from './render.js'
import {
  MERGED_ACK,
  QUEUED_ACK,
  QUEUED_SENT,
  REMOVED_FROM_QUEUE,
  formatCleared,
  formatEcho,
  mergedOf,
  newItemId,
  partOf,
  queueAck,
  queueReport,
  stripQueueSuffix,
  threadNameFor,
} from './queue.js'
import { COMMANDS, handleInteraction } from './commands.js'
import { contextLimitOf } from './models.js'
import { JobReporter, jobIdOf, newRunId } from './jobs.js'
import { answerTurn, buildBriefing, readDecisions } from './briefing.js'

const HERDR_RETRY_MS = 5_000
// What the bridge implements of the hub's bot protocol. Only what is here is
// announced; the hub answers with the ones it knows, so an older hub simply
// answers fewer (or has no /hub/hello at all) and the bridge keeps working.
const HELLO_FEATURES = ['send-once', 'delivery-v1', 'activity-v1', 'delivery', 'jobs', 'job-cancel', 'job-cancel-hook']
const MAX_MESSAGE_BYTES = 32_768
const MAX_ATTACHMENT_OVER = 20 * 1024 * 1024
const SEEN_MAX = 2_000
const OUTBOX_MAX = 200
const OUTBOX_ATTEMPTS = 100
const OUTBOX_MAX_AGE_MS = 24 * 60 * 60_000
const LOG_EVERY_MS = 5 * 60_000
const TYPING_REFRESH_MS = 6_500
// Kimaki's message flags: bot lines are silent, a footer or an error notifies.
const SILENT_FLAGS = 4 | 4096
const NOTIFY_FLAGS = 4
const PREFIX_RE = /\[vocorum channel=(\d+) /
const INTERRUPT_SETTLE_MS = 400
const PROMPT_SEEN_MS = 30_000
// Delivery receipts: one per message the hub asked about. Kept across restarts
// (a re-given message must not be delivered twice), oldest answered ones first out.
const DELIVERY_RECEIPTS_MAX = 500
const ACK_RETRY_MS = 10_000
const ACK_ATTEMPTS_MAX = 20
// The activity lease is 35 s on the hub: a complete set every 10 s, and a
// fresh hello when the hub says the epoch is gone.
const ACTIVITY_REPORT_MS = 10_000
const ACTIVITY_RENEW_MS = 5_000
// The queue the hub shows (delivery): a report that failed is tried again on
// this cadence, and a sleep (the firstmate pane is away) is announced for this
// long and renewed while it lasts.
const QUEUE_RETRY_MS = 10_000
const QUEUE_SLEEP_MS = 60_000
const QUEUE_RECENT_MAX = 100
// The Briefing page of a needs-decision call is one Workspace item per thread;
// a new call is its next version.
const BRIEFING_ITEM = 'status'
// A stop request: after the escape key, how long to wait for the pane to
// leave `working` before saying the run did not stop.
const STOP_WAIT_MS = 6_000
const STOP_POLL_MS = 250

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

// Kimaki's permission gate (src/ingress.ts memberCanUseKimaki), on the role ids
// a message or interaction carries and the guild's role table.
//   a role named "no-kimaki" always denies
//   another bot needs a role named "kimaki"
//   otherwise: guild owner, Administrator, Manage Server, or a role "kimaki"
export function memberMayDrive({ ownerId, userId, isBot = false, roleIds = [], roles = new Map() }) {
  const named = (roleIds ?? []).map((id) => roles.get(id)?.name?.toLowerCase()).filter(Boolean)
  if (named.includes('no-kimaki')) return false
  if (isBot) return named.includes('kimaki')
  if (ownerId && userId === ownerId) return true
  for (const id of roleIds ?? []) {
    const role = roles.get(id)
    if (!role) continue
    const bits = BigInt(role.permissions || '0')
    if (bits & 8n || bits & 32n) return true
  }
  return named.includes('kimaki')
}

function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  if (Number.isFinite(usage.totalTokens)) return Number(usage.totalTokens)
  return ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite']
    .map((k) => Number(usage[k] ?? 0))
    .reduce((a, b) => a + b, 0)
}

function isRoleArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

export class Bridge {
  constructor(cfg, { log = () => {} } = {}) {
    this.cfg = cfg
    this.log = log
    this.stopFlag = new StopFlag()
    this.hub = null
    this.hubCaps = { features: new Set(), activityEpoch: null }
    this.herdr = null
    this.guildId = null
    this.ownerId = null
    this.roles = new Map()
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
    this.plainTakes = new Map()
    this.inFlight = new Set()
    this.logTimes = new Map()
    this.outbox = []
    this.deliveryReceipts = new Map()
    this.lastAckFlush = 0
    this.activityTimer = null
    this.activitySeq = 0
    this.activityRenewing = false
    this.activityChain = Promise.resolve()
    this.jobs = new JobReporter(null, { log: (m) => this.log(m) })
    // null: not known yet, 'yes' or 'no' as this connection's hub showed.
    this.briefingState = null
    // A Briefing Send being typed, by page version, so a second one waits for it.
    this.briefingSends = new Map()
    this.stopReadsReady = false
    this.stopReadPending = false
    // Thread metadata: the same probe (null, 'yes', 'no'), and what was set per thread.
    this.metaState = null
    this.metaSet = new Map()
    this.dirty = false
    this.saveTimer = null
    this.commandsRegistered = false
    const stateDir = cfg.hub?.stateDir || path.join(os.homedir(), '.vocorum')
    this.stateDir = stateDir
    this.stateFile = path.join(stateDir, 'vocorum-bridge.state.json')
    this.attachmentsDir = path.join(stateDir, 'attachments')
  }

  // ---- persisted state: delivery cursors and the outbox --------------------

  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (raw && typeof raw === 'object') {
        this.persisted = raw
        this.outbox = Array.isArray(raw.outbox) ? raw.outbox.filter((e) => e && e.channelId && typeof e.content === 'string') : []
        this.deliveryReceipts = new Map(Object.entries(raw.delivery ?? {}).filter(([, r]) => r && typeof r === 'object' && typeof r.messageId === 'string'))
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
      homes[st.home.name] = {
        cursors: Object.fromEntries(st.cursors),
        // The queue, the session read position and what each thread already
        // showed must survive a restart: Kimaki keeps its queue in OpenCode and
        // replays nothing, the bridge has only this file.
        queues: Object.fromEntries([...st.queues].filter(([, q]) => q.length).map(([id, q]) => [id, q])),
        verbosity: Object.fromEntries(st.verbosity),
        mergeAuto: Object.fromEntries(st.mergeAuto ?? []),
        bannered: [...st.bannered],
        session: st.sessionPath ? { path: st.sessionPath, offset: st.reader?.offset ?? 0, ino: st.reader?.ino ?? null } : null,
        // The conversation a run belongs to, so a resumed reader routes the
        // answer of a turn that was already open to the thread that asked.
        currentChannelId: st.currentChannelId ?? null,
        lastChannelId: st.lastChannelId ?? null,
        // The run's id at the hub, so a restart mid-turn goes on with the same card.
        jobRun: st.jobRun ? { runId: st.jobRun.runId, channelId: st.jobRun.channelId } : null,
        question: st.question ?? null,
        // Prompts held for their turn: promised to the person (a Briefing's
        // Send is acknowledged once it is held), so a restart keeps them.
        pending: st.pending.length ? st.pending : undefined,
      }
    }
    const value = {
      version: 3,
      homes,
      outbox: this.outbox.slice(-OUTBOX_MAX),
      delivery: Object.fromEntries([...this.deliveryReceipts].slice(-DELIVERY_RECEIPTS_MAX)),
    }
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
    this.hub.on('messageUpdate', (m) => this.onMessageUpdate(m).catch((e) => this.log(`message update error: ${e.message}`)))
    this.hub.on('messageDelete', (m) => this.onMessageDelete(m).catch((e) => this.log(`message delete error: ${e.message}`)))
    this.hub.on('interactionCreate', (i) => this.onInteraction(i).catch((e) => this.log(`interaction error: ${e.message}`)))
    this.hub.on('close', (code, reason) => {
      this.log(`gateway closed ${code} ${reason}`)
      this.stopActivity()
      this.scheduleReconnect()
    })
    this.hub.on('error', (e) => this.log(`gateway error: ${e.message}`))
    this.hub.on('jobCancelRequested', () => this.readStopRequests())
    this.jobs.hub = this.hub
    await this.hub.connect()
    this.reconnectDelay = 1000
    this.log(`gateway connected (bot ${this.hub.userId})`)

    await this.discoverGuild()
    this.log(`guild ${this.guildId} owner ${this.ownerId}`)
    // Anything an owner sent while the bridge was down is fetched after the
    // layout is known (see catchUp), not left to the gateway's replay buffer.
    this.catchUpNeeded = true
    await this.reconcile()
    await this.primePanes()
    await this.sayHello()
    await this.registerCommands()
    this.firstConnect = false
  }

  // Opt in to the newer bot protocol, after the layout is known: a hello makes
  // the hub give owed messages again at once, and those need their channels
  // mapped. The answer is the contract: only features it names are used.
  async sayHello() {
    this.hubCaps = { features: new Set(), activityEpoch: null }
    if (this.hub) this.hub.sendOnce = false
    this.stopActivity()
    this.jobs.disable()
    // A hub with no hello is older than the Briefing page too; one with a hello
    // says so only by accepting the first page (docs/briefing.md).
    this.briefingState = 'no'
    this.metaState = 'no'
    let answer
    try {
      answer = await this.hub.hello(HELLO_FEATURES)
    } catch (e) {
      // A hub from before the bot protocol, or one that refuses the route:
      // every bridge feature stays available, only the extras are off.
      this.logOnce('hub-hello', `the hub did not take /hub/hello (${e.message}); running without the newer bot protocol`)
      return
    }
    const features = Array.isArray(answer?.features) ? answer.features.filter((f) => typeof f === 'string') : []
    this.hubCaps.features = new Set(features)
    this.hubCaps.activityEpoch = typeof answer?.activityEpoch === 'string' ? answer.activityEpoch : null
    if (this.hub) this.hub.sendOnce = this.hubCaps.features.has('send-once')
    // The hello lists neither the Briefing page nor the thread role line (the
    // hub names them in its client state, which a bot cannot read): a hub that
    // answered hello is asked once, and a refusal turns each off for this
    // connection.
    this.briefingState = null
    this.metaState = null
    const known = HELLO_FEATURES.filter((f) => this.hubCaps.features.has(f))
    this.log(`hub hello: ${known.join(', ') || 'none of the bridge features'}`)
    // A message re-given at the hello may carry an answer that was never sent.
    this.flushDeliveryAcks().catch(() => {})
    if (this.hubCaps.features.has('activity-v1') && this.hubCaps.activityEpoch) this.startActivity()
    // The hub keeps the last queue it was told; this connection says every
    // list again, so what a restart lost is gone from the app too.
    // Live jobs: the run and the workers as cards; with both stop features the
    // owner's stop on a run is read here and mapped to /abort.
    this.jobs.enable({ jobs: this.hubCaps.features.has('jobs'), cancel: this.hubCaps.features.has('job-cancel') && this.hubCaps.features.has('job-cancel-hook') })
    // A stop asked for while the bridge was down is read once the run's card is
    // registered (the next syncJobs): read now, it would find no run to stop.
    this.stopReadsReady = false
    this.readStopRequests()
    if (this.hubCaps.features.has('delivery')) await this.sweepQueues().catch((e) => this.logOnce('queue-sweep', `could not report the queue at connect (${e.message}); will report as it changes`))
  }

  // ---- activity -----------------------------------------------------------
  //
  // A complete set for the machine every 10 s: what is running, what has
  // running workers and what waits for an answer. The hub keeps a 35 s lease,
  // so an omitted thread is idle and a stopped bridge fades out by itself.

  startActivity() {
    this.stopActivity()
    this.activitySeq = 0
    this.reportActivity().catch(() => {})
    this.activityTimer = setInterval(() => {
      this.reportActivity().catch(() => {})
    }, ACTIVITY_REPORT_MS)
    this.activityTimer.unref?.()
  }

  stopActivity() {
    if (this.activityTimer) clearInterval(this.activityTimer)
    this.activityTimer = null
  }

  // The threads this machine is executing for, from the bridge's real turn
  // state: the open turn, a question it waits on, and running workers.
  activityThreads() {
    const entries = new Map()
    const put = (id, patch) => {
      if (!id) return
      const cur = entries.get(id) ?? { running: false, workers: false, waiting: false }
      entries.set(id, { ...cur, ...patch })
    }
    for (const st of this.homes.values()) {
      const waiting = this.isWaiting(st)
      const activeId = st.turn?.channelId ?? st.currentChannelId ?? st.awaiting?.channelId ?? null
      if (activeId) {
        const startedAt = this.runStartedAt(st)
        put(activeId, { running: true, waiting, ...(startedAt && { startedAt }) })
      } else if (waiting && st.waiting?.channelId) {
        put(st.waiting.channelId, { waiting: true })
      }
      for (const w of st.workers.values()) {
        put(st.lastConversationByChannel.get(w.channelId) ?? w.channelId, { workers: true })
      }
    }
    return [...entries].map(([id, state]) => ({ id, ...state }))
  }

  // When the run began, if known: the turn's own start, or the prompt Pi
  // recorded for the run in progress (before its first answer step, and after
  // a restart that found the turn already open). Never a guess before Pi
  // recorded the prompt.
  runStartedAt(st) {
    const at = Math.round(Number(st.turn?.startedAt ?? (st.currentChannelId ? st.lastPromptAt : null)))
    return Number.isSafeInteger(at) && at > 0 ? at : null
  }

  async reportActivity() {
    const epoch = this.hubCaps.activityEpoch
    if (!this.hub || !epoch || !this.hubCaps.features.has('activity-v1')) return
    // seq is taken now, the sends go one at a time: an older set can never
    // arrive after a newer one.
    const body = { epoch, seq: ++this.activitySeq, threads: this.activityThreads() }
    this.activityChain = this.activityChain
      .catch(() => {})
      .then(() => this.hub.reportActivity(body))
      .catch((e) => this.activityFailed(e, body.epoch))
    return this.activityChain
  }

  // A change worth telling now: the 10 s renewal would leave the app stale.
  activityChanged() {
    if (!this.activityTimer) return
    this.reportActivity().catch(() => {})
  }

  activityFailed(e, epoch) {
    // A report queued under an epoch that is already gone says nothing.
    if (epoch !== this.hubCaps.activityEpoch) return
    // 409: the epoch was retired (a lease ran out, or the hub restarted):
    // a fresh hello is the only way back, and it brings a new epoch.
    if (e.status === 409) {
      this.stopActivity()
      this.logOnce('activity-rehello', `activity report refused (${e.message}); announcing again`)
      if (!this.activityRenewing) {
        this.activityRenewing = true
        const timer = setTimeout(() => {
          this.activityRenewing = false
          this.sayHello().catch(() => {})
        }, ACTIVITY_RENEW_MS)
        timer.unref?.()
      }
      return
    }
    this.logOnce('activity-error', `activity report failed (${e.message}); will retry`)
  }

  // Guild-scoped commands, registered once per connection. A failure is not
  // fatal: messages, steering and the queue keep working without them.
  async registerCommands() {
    try {
      await this.hub.putGuildCommands(this.guildId, COMMANDS)
      this.commandsRegistered = true
    } catch (e) {
      this.commandsRegistered = false
      this.log(`could not register slash commands: ${e.message}`)
    }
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
    this.stopActivity()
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
    this.roles = new Map((full?.roles ?? []).map((r) => [r.id, { name: r.name, permissions: r.permissions }]))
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
      const saved = this.persisted?.homes?.[home.name] ?? {}
      st = {
        home,
        channels: new Map(),
        categoryId: null,
        firstmateChannelId: null,
        knowledgeChannelId: null,
        firstmatePane: null,
        sessionPath: null,
        reader: null,
        savedSession: saved.session ?? null,
        currentChannelId: saved.currentChannelId ?? null,
        lastChannelId: saved.lastChannelId ?? null,
        savedJobRun: saved.jobRun && typeof saved.jobRun.runId === 'string' ? saved.jobRun : null,
        jobRun: null,
        runGen: 0,
        turn: null,
        awaiting: null,
        pending: Array.isArray(saved.pending) ? saved.pending.filter((p) => p && typeof p.channelId === 'string' && typeof p.text === 'string') : [],
        bannered: new Set(Array.isArray(saved.bannered) ? saved.bannered : []),
        pendingTools: new Map(),
        // The queue survives a restart: an acked item is a promise.
        queues: new Map(Object.entries(saved.queues ?? {}).filter(([, q]) => Array.isArray(q) && q.length)),
        typingAt: new Map(),
        verbosity: new Map(Object.entries(saved.verbosity ?? {})),
        // Threads whose queued messages merge into one by themselves.
        mergeAuto: new Map(Object.entries(saved.mergeAuto ?? {}).filter(([, v]) => typeof v === 'boolean')),
        lastUsage: null,
        lastActivityAt: null,
        lastActivity: null,
        waiting: null,
        question: saved.question ?? null,
        sessionId: null,
        knowledgeStamp: null,
        knowledgeMessageIds: {},
        knowledgeAdopted: false,
        knowledgeRetryAt: 0,
        knowledgeAttempts: 0,
        workers: new Map(),
        lastConversationByChannel: new Map(),
        workerThreads: new Set(),
        cursors: new Map(Object.entries(saved.cursors ?? {})),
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
    // The hub reads a category's machine from its name. The mapping says which
    // machine this home really is, so a mismatch is worth one clear line: the
    // first message in a channel of that category has nobody to acknowledge it.
    if (home.machine && home.machine.toLowerCase() !== home.name.toLowerCase()) {
      this.logOnce(
        `machine-${home.name}`,
        `${home.name}: the category is named after the home, but the hub machine is ${home.machine}; the hub needs a machine alias for that name, or first messages in its channels get no delivery receipt`,
      )
    }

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
          topic: def.kind === 'project' && def.folder ? def.folder : def.folder ?? null,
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

    // Adopt the conversations that already exist (threads the owner started,
    // and one per worker below), so a restart keeps routing to them.
    for (const [id, info] of [...st.channels]) {
      if (info.kind !== 'firstmate' && info.kind !== 'project' && !(info.kind === 'extra' || info.folder)) continue
      let threads = []
      try {
        threads = await this.hub.listThreads(this.guildId, id)
      } catch {
        threads = []
      }
      for (const t of threads ?? []) {
        if (!st.channels.has(t.id)) st.channels.set(t.id, { ...info, thread: safeLabel(t.name), parentId: id })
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

  // A channel the bridge has not mapped yet, but whose parent it has: a thread
  // of a project channel. It inherits the parent's kind and prefix and adds the
  // thread's name, so firstmate knows which conversation it came from.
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
    const info = { ...parent, name: parent.name, thread: safeLabel(ch.name), parentId: ch.parent_id }
    homeState.channels.set(channelId, info)
    return info
  }

  // The project channel a conversation belongs to (the verbosity key).
  parentChannelId(homeState, channelId) {
    return homeState.channels.get(channelId)?.parentId ?? channelId
  }

  contextLimitFor(model) {
    return contextLimitOf(model, this.cfg)
  }

  verbosityOf(homeState, channelId) {
    const key = this.parentChannelId(homeState, channelId)
    return homeState.verbosity.get(key) ?? 'tools'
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
      const panes = await this.scanPanes()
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
      await this.flushDeliveryAcks()
      this.polled = true
      await this.flushQueueReports()
      await this.syncJobs()
    } finally {
      this.polling = false
    }
  }

  // Herdr and its panes, rediscovered when it is away: the panes every home's
  // delivery and run state depend on.
  async scanPanes() {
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

    if (Date.now() - this.lastReconcile > (this.cfg.herdr.reconcileMs || 30_000)) {
      try {
        await this.reconcile()
      } catch (e) {
        this.log(`reconcile error: ${e.message}`)
      }
    }
    return panes
  }

  // Before a hello: the hub gives the messages owed to this machine again the
  // moment it answers, and taking one needs herdr and the firstmate pane. The
  // panes are read (and each home's session attached) first, so a message sent
  // while the bridge was down is delivered instead of refused as "not running".
  async primePanes() {
    while (this.polling && !this.stopping) await new Promise((r) => setTimeout(r, 25))
    if (this.stopping) return
    this.polling = true
    try {
      const panes = await this.scanPanes()
      for (const st of this.homes.values()) await this.pollHome(st, panes)
    } catch (e) {
      this.log(`pane scan before hello failed: ${e.message}`)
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
      // A restarted bridge resumes where it stopped reading: an answer Pi wrote
      // while it was down is posted, in the thread that asked. A session file
      // the bridge has not read before starts at its end, so old history is not
      // replayed as new words; its open turn is adopted from the tail.
      const saved = st.savedSession
      const resume = saved && saved.path === sessionPath && Number.isFinite(saved.offset) && saved.offset > 0
      st.reader = new SessionReader(sessionPath, resume ? { startAtEnd: false, startAt: saved.offset } : { startAtEnd: true })
      st.turn = null
      st.sessionId = sessionIdOf(sessionPath)
      // The tail decides whether a turn is still open, on a fresh attach and on
      // a resume: a saved "turn open" is cleared when its last answer is final.
      this.seedPendingTurn(st, sessionPath)
      this.log(`${st.home.name}: firstmate pane ${fm.pane_id} session ${sessionPath}${resume ? ` (resumed at byte ${saved.offset})` : ''}`)
    } else if (!sessionPath && st.sessionPath) {
      st.sessionPath = null
      st.reader = null
      st.sessionId = null
    }

    if (st.reader) await this.mirror(st)
    if (st.awaiting && Date.now() - st.awaiting.at > PROMPT_SEEN_MS && st.firstmatePane?.agent_status !== 'working') {
      this.log(`${st.home.name}: no session entry for the prompt to ${st.awaiting.channelId}; releasing it`)
      st.awaiting = null
    }
    if (st.knowledgeChannelId) await this.refreshKnowledge(st)
    await this.refreshWorkers(st, panes)
    await this.refreshWaiting(st)
    if (!this.isBusy(st) && !this.isWaiting(st)) await this.pumpPending(st)
    if (!this.isBusy(st) && !this.isWaiting(st)) await this.flushQueues(st)
    await this.pulseTypingIfBusy(st)
  }

  // Kimaki's `waiting` is a question the owner must answer (a permission or a
  // form card). firstmate has no such card: it blocks in its pane or reports
  // `blocked`/`needs-decision` in a status line. Either way the hub should show
  // `waiting`, not `busy`, and the thread should carry Kimaki's question line.
  async refreshWaiting(st) {
    const blocked = st.firstmatePane?.agent_status === 'blocked'
    const hold = readHomeHold(st.home.path)
    const statusKey = hold?.key ?? null
    const key = blocked ? `pane:${st.firstmatePane?.pane_id ?? 'blocked'}` : statusKey
    if (!key) {
      if (st.waiting || st.question) {
        st.waiting = null
        // The call is over: its page is closed unless it was answered, and the
        // same words later are a new call, not this one still standing.
        await this.closeCall(st)
        st.question = null
        this.markDirty()
        this.activityChanged()
      }
      return
    }
    if (st.waiting?.key === key) return
    if (st.question?.key === key) {
      // The same call after a restart: waiting again, nothing to post.
      st.waiting = { key, channelId: st.question.channelId }
      this.activityChanged()
      return
    }
    const channelId = st.currentChannelId ?? st.lastChannelId ?? st.firstmateChannelId
    // A needs-decision call is the hub's Briefing page when the hub has one:
    // answered in place, sent back as one turn. Where it cannot be (an older
    // hub, a channel that is not a thread, a page the hub refuses) the plain
    // Question line below says the same thing.
    if (!blocked && hold?.state === 'needs-decision') {
      const call = await this.publishCall(st, channelId, hold)
      if (call) {
        st.waiting = { key, channelId }
        this.activityChanged()
        st.question = { key, channelId, messageId: null, at: Date.now(), briefing: call }
        this.markDirty()
        return
      }
    }
    // A different call that is not a page: the page of the one it replaces
    // would keep a Send nobody reads.
    await this.closeCall(st)
    const who = this.ownerId ? ` <@${this.ownerId}>` : ''
    const reason = key.startsWith('pane:')
      ? 'firstmate is waiting for an answer in its pane'
      : key.replace(/^status:/, '').trim()
    const text = `-# **Question:** ${reason}${who}`
    const sent = await this.post(st, channelId, text, { notify: true })
    st.waiting = { key, channelId }
    this.activityChanged()
    st.question = { key, channelId, messageId: typeof sent === 'string' ? sent : null, at: Date.now() }
    this.markDirty()
  }

  // ---- thread metadata (role line, routine) -----------------------------------
  //
  // A thread keeps one line saying what it is for under its name, and a routine
  // can be marked. The bridge says it once per thread: what firstmate does there.

  // A conversation thread's line, from the channel it belongs to.
  roleLineOf(st, info) {
    if (info.kind === 'firstmate') return `Firstmate for the ${st.home.name} home`
    if (info.kind === 'project') return `Firstmate on the ${info.project ?? info.name} project`
    return `Firstmate in ${info.folder ? path.basename(info.folder) : info.name}`
  }

  // Fire and forget: a thread's line must never hold up a message. `fresh` is a
  // thread this bridge has just made, with nothing a person could have set yet;
  // any other is read first, so a line set from a device is kept.
  describeThread(threadId, roleLine, { fresh = false, routine } = {}) {
    if (!this.hub || this.metaState === 'no' || !threadId || !roleLine) return
    const want = JSON.stringify([roleLine, routine ?? null])
    if (this.metaSet.get(threadId) === want) return
    this.metaSet.set(threadId, want)
    if (this.metaSet.size > 2000) this.metaSet.delete(this.metaSet.keys().next().value)
    this.sendThreadMeta(threadId, roleLine, { fresh, routine }).catch((e) => this.log(`thread metadata error: ${e.message}`))
  }

  async sendThreadMeta(threadId, roleLine, { fresh, routine }) {
    try {
      if (!fresh) {
        const now = (await this.hub.getThreadMeta(threadId))?.threads?.[0]
        if (now?.role_line) {
          // A line a person set stays. The routine mark is a separate field: it
          // is still said, unless the thread is marked already.
          if (routine === undefined || now.lifecycle === 'routine') return
          await this.hub.setThreadMeta(threadId, { routine })
          this.metaState = 'yes'
          return
        }
      }
      await this.hub.setThreadMeta(threadId, { role_line: roleLine, ...(routine === undefined ? {} : { routine }) })
      this.metaState = 'yes'
    } catch (e) {
      // A hub before this route answers 404 "Not found"; a thread of its own
      // that the hub does not know, or another machine's, answers with its own
      // reason and the rest of the threads are still fine.
      if (e.status === 404 && !/unknown thread/i.test(e.message)) {
        this.metaState = 'no'
        this.logOnce('meta-unsupported', 'the hub has no thread role lines; threads keep their names only')
      } else if (e.status === 400 || e.status === 403 || e.status === 404) {
        this.logOnce(`meta-${threadId}`, `the hub did not take the role line of ${threadId} (${e.message})`)
      } else {
        // Not known to have been set: let the next use try again.
        this.metaSet.delete(threadId)
        this.logOnce('meta-failed', `could not set a thread role line (${e.message})`)
      }
    }
  }

  // ---- needs-decision as a Briefing (workspace-briefing) --------------------

  // Publish the call as the thread's Briefing page. Null means "say it as the
  // Question line": no Briefing here, or the hub did not take this one.
  async publishCall(st, channelId, hold) {
    if (!this.hub || this.briefingState === 'no' || !channelId) return null
    const info = await this.resolveChannel(st, channelId)
    if (!info?.thread) return null
    const decisions = readDecisions(st.home.path, hold.task)
    const briefing = buildBriefing({ task: hold.task, body: hold.body, decisions, at: hold.at })
    try {
      const page = await this.hub.publishBriefing(channelId, BRIEFING_ITEM, briefing)
      this.briefingState = 'yes'
      return { item: BRIEFING_ITEM, v: Number(page?.v) || null, task: hold.task, id: briefing.id, decisions: decisions.length, answered: false }
    } catch (e) {
      // "x-ws-kind must be one of html, doc, site": a hub before the Briefing.
      // 404 "Not found": no such workspace route at all.
      if ((e.status === 400 && /x-ws-kind/i.test(e.message)) || (e.status === 404 && !/unknown thread/i.test(e.message))) {
        this.briefingState = 'no'
        this.logOnce('briefing-unsupported', 'the hub has no Briefing page; needs-decision calls stay as the Question line')
      } else {
        this.logOnce('briefing-failed', `could not publish the Briefing (${e.message}); using the Question line`)
      }
      return null
    }
  }

  // The decision is gone (answered elsewhere, or the status moved on): a page
  // nobody answered is closed so it does not wait for an answer that no longer
  // matters. One that was answered stays, as the record.
  async closeCall(st) {
    const call = st.question?.briefing
    if (!call || call.answered) return
    st.question.briefing = null
    this.markDirty()
    await this.hub?.closeWorkspaceItem(st.question.channelId, call.item).catch((e) => this.logOnce('briefing-close', `could not close the Briefing (${e.message})`))
  }

  // A page's Send, clicked to this bot as `ws:<item>:<v>:<action>`: read what it
  // asked and type it as one turn into the firstmate session, in the thread the
  // page is in. Acknowledged only once the turn is typed (or held for its turn),
  // so the hub keeps the answers only when firstmate has them and a refused one
  // can be sent again.
  async workspaceAction(interaction) {
    const [, item, , action] = String(interaction.data?.custom_id ?? '').split(':')
    const target = await this.commandTarget(interaction)
    if (!target || target.error) return
    const { st, info, channelId } = target
    const call = st.question?.briefing
    // Not a page this bridge published: leave it alone.
    if (!call || call.item !== item || !action) return
    let asked
    try {
      asked = await this.hub.workspaceAction(channelId, action)
    } catch (e) {
      this.log(`could not read a page's answers (${e.message})`)
      return
    }
    if (asked?.name !== 'briefing' || asked.item !== item) return
    if (call.v && asked.v !== call.v) return
    const text = answerTurn({ task: call.task, data: asked.data })
    const key = `${channelId}:${item}:${asked.v}`
    // Another Send of this page is being typed: wait for it, then see whether it took.
    while (this.briefingSends.has(key)) await this.briefingSends.get(key).catch(() => {})
    // One Send per page version: typed once, then only acknowledged. The mark
    // is saved before the hub is told, so a Send the hub gives again after a
    // restart (its click was never acknowledged) is not typed a second time.
    if (!call.answered) {
      const typing = (async () => {
        const d = await this.deliver(st, info, channelId, text, [])
        // deliver already said why in the thread; the page stays unsent.
        if (d.ok === false && !d.held) return
        call.answered = true
        this.markDirty()
        this.saveState()
      })()
      this.briefingSends.set(key, typing)
      try {
        await typing
      } finally {
        this.briefingSends.delete(key)
      }
    }
    if (!call.answered) return
    await this.hub.deferInteraction(interaction).catch((e) => this.log(`could not answer a page's Send: ${e.message}`))
  }

  // A bridge restarted mid-turn has no user entry to read (the reader starts at
  // the end), so the session's own tail says whose turn is still open.
  seedPendingTurn(st, sessionPath) {
    const { lastUser, lastAfterUser } = lastTurnInfo(sessionPath)
    // Open while the prompt has no final assistant answer. A trailing tool
    // result still belongs to its turn (session.js lastAfterUser).
    const final =
      !lastUser ||
      (lastAfterUser?.role === 'assistant' &&
        (lastAfterUser.stopReason === 'stop' || lastAfterUser.stopReason === 'error' || lastAfterUser.stopReason === 'aborted'))
    if (final) {
      // Whatever a previous process saved mid-turn is finished now.
      st.currentChannelId = null
      return
    }
    const channel = this.channelFromPrompt(st, lastUser.text)
    st.currentChannelId = channel
    st.lastChannelId = channel
    // The run began when Pi recorded its prompt, not when this process looked.
    st.lastPromptAt = Number(lastUser.timestamp) || st.lastPromptAt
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
    if (st.turn) return
    if (!st.currentChannelId) st.currentChannelId = st.lastChannelId ?? st.firstmateChannelId
    st.turn = { channelId: st.currentChannelId, startedAt: null, usage: 0, model: null, texted: false, lastKind: null }
  }

  // An open turn, or a pane still working before the first entry appears.
  isBusy(st) {
    // A stop being confirmed: what waits stays put until the pane has said whether the run ended.
    if (st.turn || st.currentChannelId || st.awaiting || st.jobHold) return true
    const status = st.firstmatePane?.agent_status
    return status === 'working'
  }

  // Kimaki stops typing while the agent waits for the user (thread-reducer.ts
  // isTyping): a blocked pane or a reported hold is not busy-typing.
  isWaiting(st) {
    return Boolean(st.waiting) || st.firstmatePane?.agent_status === 'blocked'
  }

  async mirror(st) {
    const entries = st.reader.read()
    if (entries.length) this.markDirty()
    for (const e of entries) {
      if (e.type === 'model_change') {
        const target = st.currentChannelId ?? st.lastChannelId ?? st.firstmateChannelId
        if (target) await this.post(st, target, formatModelSwitched({ name: e.modelId ?? 'another model' }))
        continue
      }
      if (e.type === 'compaction') {
        const target = st.currentChannelId ?? st.lastChannelId ?? st.firstmateChannelId
        if (target) {
          await this.post(st, target, formatCompacted({ tokens: null, percent: null }))
        }
        continue
      }
      if (e.type === 'message' && e.role === 'user') {
        // Every prompt is its own turn (Kimaki's execution). A prompt recorded
        // while the previous turn was still open means that turn was
        // interrupted: it closes silently, with no footer, and the next
        // assistant entries belong to this prompt's conversation.
        if (st.turn && st.jobRun) {
          st.jobRun.outcome ??= { state: 'failed', error: 'Interrupted by a new message' }
          st.runGen = (st.runGen ?? 0) + 1
        }
        st.currentChannelId = this.channelFromPrompt(st, e.text)
        st.lastChannelId = st.currentChannelId
        if (st.awaiting?.channelId === st.currentChannelId) st.awaiting = null
        st.turn = null
        st.lastPromptAt = Number(e.timestamp) || Date.now()
        // The clock starts here, not at the next 10 s report.
        this.activityChanged()
        continue
      }
      if (e.type !== 'message' || e.role !== 'assistant') {
        // Tool failures are the only thing read from results.
        if (e.type === 'message' && e.role === 'toolResult') await this.toolResult(st, e)
        continue
      }
      this.ensureTurn(st)
      const target = st.turn.channelId
      if (!target) continue
      if (!st.turn.startedAt) st.turn.startedAt = st.lastPromptAt ?? Number(e.timestamp) ?? Date.now()
      if (e.model) st.turn.model = { providerID: e.provider ?? null, id: e.model, variant: null }
      if (e.thinkingLevel) st.turn.thinking = e.thinkingLevel
      const tokens = usageTokens(e.usage)
      if (tokens > 0) st.turn.usage = tokens
      if (tokens > 0 && st.turn.model) {
        st.lastUsage = { tokens, model: st.turn.model, at: Number(e.timestamp) || Date.now(), sessionId: st.sessionId }
      }
      st.lastActivityAt = Number(e.timestamp) || Date.now()
      st.lastActivity = e.toolCalls[0] ? piToolCall(e.toolCalls[0]).name : e.text?.trim() ? 'the answer' : 'a step'
      // Kimaki's banner opens the first step of a new conversation.
      if (st.turn.model && !st.bannered.has(target)) {
        st.bannered.add(target)
        this.markDirty()
        await this.post(st, target, formatBanner({ model: st.turn.model, agent: 'pi' }))
      }
      if (e.text && e.text.trim()) {
        for (const piece of splitText(e.text)) await this.post(st, target, piece)
        st.turn.texted = true
        st.turn.lastKind = 'text'
        await this.pulseTyping(st, target, true)
      }
      for (const tc of e.toolCalls) await this.step(st, tc)
      const done = e.toolCalls.length === 0 && e.stopReason !== 'toolUse'
      if (done) await this.finish(st, e)
    }
  }

  async step(st, tc) {
    this.ensureTurn(st)
    const target = st.turn?.channelId
    if (!target) return
    const call = piToolCall(tc)
    st.pendingTools.set(tc.id || `${tc.name}:${Date.now()}`, { call })
    // Verbosity hides reads and searches, but a failed one still gets its line.
    if (!isToolVisible(call, this.verbosityOf(st, target))) return
    // A tool block after text starts with a blank line (thread-reducer.ts toolLine).
    const text = st.turn.lastKind === 'text' ? `\n${formatToolLine(call)}` : formatToolLine(call)
    await this.post(st, target, text)
    st.turn.lastKind = 'tool'
    await this.pulseTyping(st, target, true)
  }

  async toolResult(st, e) {
    if (!e.isError) return
    const target = st.turn?.channelId ?? st.lastChannelId ?? st.firstmateChannelId
    if (!target) return
    const known = st.pendingTools.get(e.toolCallId)
    const name = known?.call?.name ?? e.toolName ?? 'tool'
    // An interrupted call is not a failure to show (thread-reducer.ts:678).
    if (/aborted|interrupted/i.test(String(e.text ?? ''))) return
    await this.post(st, target, formatToolFailed({ name, message: e.text }))
    if (st.turn) st.turn.lastKind = 'tool'
  }

  async finish(st, e) {
    const turn = st.turn
    const target = turn?.channelId ?? st.lastChannelId ?? st.firstmateChannelId
    // How the run ended, for its job card; a later prompt is a new run.
    if (st.jobRun) {
      st.jobRun.outcome ??=
        e.stopReason === 'aborted'
          ? { state: 'failed', error: 'Stopped' }
          : e.stopReason === 'error'
            ? { state: 'failed', error: String(e.errorMessage || 'The run ended with an error').slice(0, 500) }
            : { state: 'done' }
    }
    st.runGen = (st.runGen ?? 0) + 1
    st.currentChannelId = null
    st.turn = null
    st.pendingTools.clear()
    this.markDirty()
    this.activityChanged()
    if (!target) return
    const stop = e.stopReason
    if (stop === 'aborted') {
      await this.pumpPending(st)
      await this.deliverNextQueued(st, target)
      return
    }
    if (stop === 'error') {
      await this.post(st, target, formatError(e.errorMessage || 'the run ended with an error'), { notify: true })
      await this.pumpPending(st)
      await this.deliverNextQueued(st, target)
      return
    }
    // A turn that ran no model and posted nothing has nothing to summarise.
    if (!turn?.model || turn.lastKind === null) {
      await this.pumpPending(st)
      await this.deliverNextQueued(st, target)
      return
    }
    const info = await this.resolveChannel(st, target)
    const folder = info?.folder ?? st.home.path
    const projectDirectory = info?.kind === 'project' ? info.folder : null
    const duration = Math.max(0, (Number(e.timestamp) || Date.now()) - (turn.startedAt || Number(e.timestamp) || Date.now()))
    const limit = contextLimitOf(turn.model, this.cfg)
    const footer = formatFooter({
      directory: folder,
      projectDirectory,
      branch: await this.branchOf(folder),
      defaultBranch: await this.defaultBranchOf(folder),
      durationMs: duration,
      contextTokens: turn.usage,
      contextLimit: limit,
      model: turn.model,
      agent: null,
      defaultAgent: null,
    })
    await this.post(st, target, footer, { notify: true })
    await this.pumpPending(st)
    await this.deliverNextQueued(st, target)
  }

  // git branch of the conversation's folder, read when the footer is posted.
  async branchOf(directory) {
    return new Promise((resolve) => {
      execFile('git', ['branch', '--show-current'], { cwd: directory, timeout: 5000 }, (err, stdout) => {
        resolve(err ? null : String(stdout ?? '').trim() || null)
      })
    })
  }

  async defaultBranchOf(directory) {
    const cached = this.defaultBranches?.get(directory)
    if (cached) return cached
    this.defaultBranches ??= new Map()
    const read = (args) =>
      new Promise((resolve) => {
        execFile('git', args, { cwd: directory, timeout: 5000 }, (err, stdout) => resolve(err ? '' : String(stdout ?? '').trim()))
      })
    const remoteHead = await read(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    let value = remoteHead ? remoteHead.replace(/^origin\//, '') : (await read(['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'])).split('\n')[0] || null
    this.defaultBranches.set(directory, value)
    return value
  }

  // ---- typing --------------------------------------------------------------

  // Kimaki pulses typing every 7s while a thread is busy (effects.ts). The hub
  // turns a typing event into the busy state and the typing dots.
  async pulseTyping(st, channelId, force = false) {
    if (!this.hub || !channelId) return
    const last = st.typingAt.get(channelId) ?? 0
    if (!force && Date.now() - last < TYPING_REFRESH_MS - 500) return
    st.typingAt.set(channelId, Date.now())
    try {
      await this.hub.typing(channelId)
    } catch {
      /* the next pulse retries */
    }
  }

  async pulseTypingIfBusy(st) {
    if (!this.isBusy(st) || this.isWaiting(st)) return
    const target = st.currentChannelId ?? st.lastChannelId ?? st.firstmateChannelId
    if (target) await this.pulseTyping(st, target, false)
  }

  // ---- posting and the outbox --------------------------------------------

  async post(st, channelId, content, { replyTo = null, notify = false } = {}) {
    const target = await this.broker(st, channelId)
    const flags = notify ? NOTIFY_FLAGS : SILENT_FLAGS
    // One nonce per logical post, only where the hub offered send-once: the
    // outbox keeps it, so a retry after a lost answer is the same send and the
    // hub writes it once. An older hub gets the plain body.
    const nonce = this.hubCaps.features.has('send-once') ? newNonce() : null
    try {
      const sent = await this.hub.sendMessage(target, content, { replyTo, flags, nonce })
      return sent?.id ?? true
    } catch (e) {
      this.queueOutbox(target, content, e, { nonce, flags, replyTo })
      return false
    }
  }

  async editPost(st, channelId, messageId, content) {
    const target = await this.broker(st, channelId)
    try {
      await this.hub.editMessage(target, messageId, content)
      return true
    } catch (e) {
      this.logOnce(`edit-${messageId}`, `could not edit a message in ${target}: ${e.message}`)
      return false
    }
  }

  queueOutbox(channelId, content, error, { nonce = null, flags = SILENT_FLAGS, replyTo = null } = {}) {
    if (this.outbox.length >= OUTBOX_MAX) this.outbox.shift()
    if (this.outbox.length === 0) this.log(`hub did not take a post (${error?.message ?? error}); holding it to retry`)
    this.outbox.push({ channelId, content, nonce, flags, ...(replyTo && { replyTo }), attempts: 0, at: Date.now() })
    this.markDirty()
  }

  async flushOutbox() {
    if (this.outbox.length === 0 || !this.hub) return
    const pending = this.outbox.slice(0, 20)
    for (const item of pending) {
      try {
        await this.hub.sendMessage(item.channelId, item.content, { replyTo: item.replyTo ?? null, nonce: item.nonce ?? null, flags: item.flags ?? SILENT_FLAGS })
        const i = this.outbox.indexOf(item)
        if (i >= 0) this.outbox.splice(i, 1)
        this.log(`posted a held message to ${item.channelId}`)
      } catch (e) {
        // A hub that is away (no answer, a 5xx, a rate limit) is waited out, so
        // a reply is not lost to a long outage; one that refuses the post
        // itself is asked a few more times, then the post is dropped.
        const refused = e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429
        if (refused) item.attempts = (item.attempts ?? 0) + 1
        const expired = Date.now() - (item.at ?? Date.now()) > OUTBOX_MAX_AGE_MS
        if (item.attempts > OUTBOX_ATTEMPTS || expired) {
          const i = this.outbox.indexOf(item)
          if (i >= 0) this.outbox.splice(i, 1)
          this.log(`dropping a held message for ${item.channelId} (${expired ? 'held for a day' : `refused ${OUTBOX_ATTEMPTS} times`}): ${e.message}`)
        }
      }
    }
    this.markDirty()
  }

  // ---- permission ----------------------------------------------------------

  mayDrive(m) {
    if (!m?.author) return false
    return memberMayDrive({
      ownerId: this.ownerId,
      userId: m.author.id,
      isBot: Boolean(m.author.bot),
      roleIds: isRoleArray(m.member?.roles) ? m.member.roles : [],
      roles: this.roles,
    })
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

  obligationOf(m) {
    return m?.obligation && typeof m.obligation === 'object' && m.obligation.id ? m.obligation : null
  }

  // A prompt the hub is still waiting on, held in memory for its turn.
  heldObligation(id) {
    for (const st of this.homes.values()) {
      for (const item of st.pending) {
        if (item.obligation && String(item.obligation.id) === id) return item.obligation
      }
    }
    return null
  }

  // A copy of the message still waiting for its turn, held or queued.
  waitsForTurn(messageId) {
    for (const st of this.homes.values()) {
      if (st.pending.some((item) => item.messageId === messageId)) return true
      if (this.queuedItemFor(st, messageId)) return true
    }
    return false
  }

  receiptForMessage(id) {
    for (const receipt of this.deliveryReceipts.values()) {
      if (receipt.messageId === id) return receipt
    }
    return null
  }

  // A newer revision replaces every waiting copy of the same message, so the
  // prompt runs once and no stale revision is typed first. A queued copy was
  // already answered accepted when it was queued; its ack line is withdrawn.
  async dropWaitingCopies(messageId) {
    if (!messageId) return
    for (const st of this.homes.values()) {
      st.pending = st.pending.filter((item) => item.messageId !== messageId)
      for (let hit = this.queuedItemFor(st, messageId); hit; hit = this.queuedItemFor(st, messageId)) {
        await this.takeQueued(st, hit)
      }
    }
    this.markDirty()
  }

  async onMessage(m) {
    const obligation = this.obligationOf(m)
    const key = obligation ? String(obligation.id) : null
    if (obligation) {
      const revision = Number(obligation.revision)
      const prev = this.deliveryReceipts.get(key)
      // Already answered (or being answered): take nothing again, only make
      // sure the saved answer reached the hub.
      if (prev && prev.revision >= revision) {
        if (!prev.acked) await this.sendAck(key, prev)
        return
      }
      const held = this.heldObligation(key)
      if (held && Number(held.revision) >= revision) return
      // A take for this obligation is still running: answer nothing, the
      // running take settles it.
      if (this.inFlight.has(key)) return
    }
    let result
    if (obligation) {
      this.inFlight.add(key)
      try {
        const prior = this.receiptForMessage(m.id)
        if (this.waitsForTurn(m.id)) {
          // A newer revision is a fenced replacement: a copy still waiting (held
          // or queued) is replaced, and the message is taken again once.
          await this.dropWaitingCopies(m.id)
          this.seen.delete(m.id)
        } else if (prior && (this.deliveryReceipts.has(key) || this.heldObligation(key))) {
          // Already typed: the message is taken, so the new revision gets the
          // answer saved then, and the prompt is not typed a second time.
          result = { outcome: prior.outcome, reason: prior.reason, sessionId: prior.sessionId }
        }
        result ??= await this.takeMessage(m)
      } finally {
        this.inFlight.delete(key)
      }
    } else {
      // Kept as a promise: a copy that arrives with an obligation while this
      // take still runs, or after it, is answered with how it went.
      const take = this.takeMessage(m)
      this.plainTakes.set(m.id, take)
      if (this.plainTakes.size > SEEN_MAX) this.plainTakes.delete(this.plainTakes.keys().next().value)
      result = await take
    }
    // Not a final state: forget the mark so a re-give or catchUp retries.
    if (result.outcome === 'retry') this.seen.delete(m.id)
    if (obligation) await this.settleObligation(m, obligation, result)
  }

  // One person's message. Returns what the bridge did with it, so an
  // obligation (the hub is waiting for an answer) can be settled with the
  // same outcome.
  async takeMessage(m) {
    if (!m || !m.channel_id) return { outcome: 'ignored' }
    if (!this.ownerId) return { outcome: 'retry', reason: 'the bridge is not connected to a server yet' }
    if (this.markSeen(m.id)) {
      const prev = this.receiptForMessage(m.id)
      if (prev) return { outcome: prev.outcome, reason: prev.reason, sessionId: prev.sessionId }
      // Taken with no obligation: the answer is how that take went, and
      // accepted when the bridge has it (docs/delivery.md, "The bot").
      const earlier = await this.plainTakes.get(m.id)
      if (earlier && earlier.outcome !== 'accepted' && earlier.outcome !== 'held' && earlier.outcome !== 'retry') {
        return { outcome: earlier.outcome, reason: earlier.reason, sessionId: earlier.sessionId }
      }
      return { outcome: 'accepted', sessionId: earlier?.sessionId ?? null }
    }
    if (m.author?.bot) return { outcome: 'ignored' }
    if (m.type !== undefined && m.type !== 0 && m.type !== 19) return { outcome: 'ignored' }
    if (!this.mayDrive(m)) return { outcome: 'undelivered', reason: 'you are not allowed to drive this agent' }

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
    if (!st || !info) return { outcome: 'retry', reason: 'no home owns that channel' }
    this.bumpCursor(st, m.channel_id, m.id)

    // Read-only surfaces: never delivered, and only the worker threads answer
    // the owner so they know where to ask.
    if (info.kind === 'knowledge') return { outcome: 'undelivered', reason: '#knowledge is read-only' }
    if (info.kind === 'worker') {
      await this.post(st, m.channel_id, asSubtext('worker threads are read-only here; ask firstmate in the project channel and it will relay to this worker.'))
      return { outcome: 'undelivered', reason: 'worker threads are read-only' }
    }

    const raw = String(m.content ?? '').trim()
    const attachments = Array.isArray(m.attachments) ? m.attachments : []
    if (!raw && attachments.length === 0) return { outcome: 'undelivered', reason: 'the message was empty' }

    // Attachments are saved and the model gets their local paths, like Kimaki's
    // `<dataDir>/attachments/<messageId>/` files.
    let files = []
    try {
      files = await this.saveAttachments(m, attachments)
    } catch (e) {
      await this.post(st, m.channel_id, formatError(e.message))
      return { outcome: 'undelivered', reason: e.message }
    }

    // Kimaki: in a channel every message starts a thread; `queue`/`q` there is
    // a plain prompt. In a thread the suffix decides.
    // A hub that offers it sends the person's choice with the message: queue
    // (wait behind the running turn) or fork (a thread of its own). Without one
    // the Kimaki rule decides, a message ending in `queue` or `q`.
    const inThread = Boolean(info.thread)
    const delivery = inThread && (m.delivery === 'queue' || m.delivery === 'fork') ? m.delivery : null
    // The suffix is the person's way of asking, never part of the prompt (or the
    // thread name): it is cut whichever way the message was queued.
    const stripped = stripQueueSuffix(raw)
    const parsed = delivery
      ? { text: stripped.text || raw, queue: delivery === 'queue' }
      : inThread
        ? stripped
        : { text: stripped.text || raw, queue: false }
    if (!parsed.text && files.length === 0) return { outcome: 'undelivered', reason: 'the message had no text' }

    // Check the pane before opening a thread: a refusal belongs under the
    // owner's own message, and no empty thread should be left behind.
    if (!inThread) {
      const check = await this.checkComposer(st)
      if (!check.ok) {
        await this.post(st, m.channel_id, formatError(check.error), { replyTo: m.id })
        return { outcome: 'undelivered', reason: check.error }
      }
    }

    const conversationId = inThread ? m.channel_id : await this.startThread(st, info, m, parsed.text || 'Kimaki session')
    if (!conversationId) return { outcome: 'undelivered', reason: 'a thread for the message could not be started' }
    const conversationInfo = st.channels.get(conversationId) ?? info
    const sessionId = st.sessionId ?? null
    const obligation = this.obligationOf(m)

    if (delivery === 'fork') {
      const forked = await this.forkConversation(st, conversationInfo, conversationId, {
        text: parsed.text,
        files,
        messageId: m.id,
        username: m.author?.username,
        obligation,
      })
      if (!forked.threadId) return { outcome: 'undelivered', reason: forked.reason, sessionId }
      // The hub answers the message's own state from this: the fork's thread.
      this.recordLeft(st, conversationId, { id: `fork-${m.id}`, messageId: m.id, outcome: 'delivered', thread: forked.threadId })
      this.queueChanged(st, conversationId)
      if (forked.d.held) return { outcome: 'held', sessionId }
      return forked.d.ok ? { outcome: 'accepted', sessionId } : { outcome: 'undelivered', reason: forked.d.reason, sessionId }
    }

    if (parsed.queue) {
      // Kimaki only acks a prompt that waits: on an idle thread the queue item
      // runs at once, exactly like a plain prompt (queue.ts enqueueInput).
      if (!this.isBusy(st) && this.queueOf(st, conversationId).length === 0) {
        const d = await this.deliver(st, conversationInfo, conversationId, parsed.text, files, m.id, obligation)
        if (d.held) return { outcome: 'held', sessionId }
        if (delivery && d.ok) {
          this.recordLeft(st, conversationId, { id: `q-${m.id}`, messageId: m.id, outcome: 'delivered' })
          this.queueChanged(st, conversationId)
        }
        return d.ok ? { outcome: 'accepted', sessionId } : { outcome: 'undelivered', reason: d.reason, sessionId }
      }
      await this.enqueue(st, conversationId, {
        text: parsed.text,
        messageId: m.id,
        files,
        ackReplyTo: m.id,
      })
      return { outcome: 'accepted', sessionId }
    }

    const d = await this.deliver(st, conversationInfo, conversationId, parsed.text, files, m.id, obligation)
    if (d.held) return { outcome: 'held', sessionId }
    return d.ok ? { outcome: 'accepted', sessionId } : { outcome: 'undelivered', reason: d.reason, sessionId }
  }

  // ---- delivery acknowledgements -----------------------------------------

  // The hub asked this bot to answer for a person's message. One answer per
  // revision: saved before it is sent, so a restart answers again instead of
  // delivering twice, and a lost reply is retried with the saved receipt.
  async settleObligation(m, obligation, result) {
    const revision = Number(obligation.revision)
    if (!Number.isSafeInteger(revision) || revision < 0) return
    // Merely held for its turn, or not in a final state yet: nothing is
    // answered. pumpPending settles a held prompt once it is typed.
    if (result.outcome === 'held' || result.outcome === 'retry') return
    const key = String(obligation.id)
    const prev = this.deliveryReceipts.get(key)
    if (prev && prev.revision > revision) return
    if (prev && prev.revision === revision) {
      if (!prev.acked) await this.sendAck(key, prev)
      return
    }
    const outcome = result.outcome === 'accepted' ? 'accepted' : 'undelivered'
    const receipt = {
      messageId: m.id,
      threadId: m.channel_id,
      sessionId: result.sessionId ?? null,
      revision,
      outcome,
      reason: outcome === 'undelivered' ? this.reasonText(result.reason || 'the bridge did not take this message') : null,
      acked: false,
      attempts: 0,
      at: Date.now(),
    }
    this.deliveryReceipts.set(key, receipt)
    this.trimReceipts()
    this.markDirty()
    // The receipt must survive a restart before the hub is told: otherwise a
    // message delivered just before a crash is delivered again after it.
    this.saveState()
    await this.sendAck(key, receipt)
  }

  // The author reads it: one line, and never half of a secret.
  reasonText(reason) {
    const text = String(reason ?? '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return text ? [...text].slice(0, 1000).join('') : null
  }

  async sendAck(key, receipt) {
    if (!this.hub || receipt.acked) return
    const body = {
      messageId: receipt.messageId,
      threadId: receipt.threadId,
      sessionId: receipt.sessionId ?? null,
      revision: receipt.revision,
      outcome: receipt.outcome,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    }
    try {
      await this.hub.ackDelivery(key, body)
      receipt.acked = true
      receipt.attempts = 0
      this.markDirty()
    } catch (e) {
      // 409: answered already, or this revision is not current. 404: gone, or
      // another machine's. Neither gets better by asking again.
      if (e.status === 409 || e.status === 404) {
        receipt.acked = true
        this.markDirty()
        return
      }
      receipt.attempts = (receipt.attempts ?? 0) + 1
      this.markDirty()
      this.logOnce(`ack-${key}`, `could not acknowledge a message (${e.message}); will retry`)
    }
  }

  async flushDeliveryAcks() {
    if (!this.hub || this.deliveryReceipts.size === 0) return
    if (Date.now() - this.lastAckFlush < ACK_RETRY_MS) return
    this.lastAckFlush = Date.now()
    for (const [key, receipt] of this.deliveryReceipts) {
      if (receipt.acked) continue
      if ((receipt.attempts ?? 0) >= ACK_ATTEMPTS_MAX) continue
      await this.sendAck(key, receipt)
    }
  }

  trimReceipts() {
    if (this.deliveryReceipts.size <= DELIVERY_RECEIPTS_MAX) return
    for (const [key, receipt] of this.deliveryReceipts) {
      if (this.deliveryReceipts.size <= DELIVERY_RECEIPTS_MAX) break
      if (receipt.acked) this.deliveryReceipts.delete(key)
    }
  }

  // The thread a channel message opens, named after the message (sessions.ts:466).
  async startThread(st, info, m, nameSeed) {
    const name = threadNameFor(nameSeed, 80)
    try {
      const thread = await this.hub.createThreadFromMessage(m.channel_id, m.id, name).catch(() => this.hub.createThread(m.channel_id, name))
      if (!thread?.id) return null
      st.channels.set(thread.id, { ...info, thread: safeLabel(thread.name ?? name), parentId: m.channel_id })
      if (this.ownerId) await this.hub.addThreadMember(thread.id, this.ownerId).catch(() => undefined)
      this.describeThread(thread.id, this.roleLineOf(st, info), { fresh: true })
      return thread.id
    } catch (e) {
      this.log(`thread create error: ${e.message}`)
      await this.post(st, m.channel_id, formatError(`could not start a thread: ${e.message}`))
      return null
    }
  }

  async saveAttachments(m, attachments) {
    if (!attachments.length) return []
    const saved = []
    const dir = path.join(this.attachmentsDir, String(m.id))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const [index, a] of attachments.entries()) {
      const name = path.basename(String(a.filename ?? a.name ?? `attachment-${index}`)) || `attachment-${index}`
      if (Number(a.size ?? 0) > MAX_ATTACHMENT_OVER) {
        saved.push({ name, path: null, tooBig: true })
        continue
      }
      try {
        const bytes = await this.hub.fetchAttachment(a.url)
        const file = path.join(dir, `${index}-${name}`)
        fs.writeFileSync(file, bytes, { mode: 0o600 })
        saved.push({ name, path: file })
      } catch (e) {
        throw new Error(`could not download attachment ${name}: ${e.message}`)
      }
    }
    return saved
  }

  // The composer may only be typed into when it is provably empty: an
  // unrecognised screen (a modal, a half-drawn editor) is a refusal, never a
  // green light. Kimaki has no such check because OpenCode takes an API prompt.
  async checkComposer(st) {
    if (!this.herdr || !st.firstmatePane) {
      return { ok: false, error: 'firstmate is not running in herdr right now; this message was not sent. Try again once its pane is back.' }
    }
    let screen
    try {
      screen = await this.herdr.agentRead(st.firstmatePane.pane_id, 'visible', 'text')
    } catch (e) {
      return { ok: false, error: `could not read firstmate's input line (${e.message}); not sent.` }
    }
    const box = inputBox(screen)
    if (box.kind === 'draft') return { ok: false, error: "firstmate's input line already holds unsent text; finish or clear it in the pane, then send again." }
    if (box.kind !== 'empty') return { ok: false, error: "firstmate's input line could not be read as empty (a dialog may be open); the message was not sent." }
    return { ok: true }
  }

  // One prompt into the live session.
  //
  // Kimaki's model is one session per thread: a message in the running thread
  // steers it (interrupt, then prompt), while a message in another thread runs
  // its own session side by side. A firstmate home has one live session, so a
  // prompt for another conversation waits its turn instead of interrupting and
  // stealing the current answer; the accepted ⚠ row. Nothing is ever dropped.
  async deliver(st, info, conversationId, text, files = [], messageId = null, obligation = null, messageChannelId = null) {
    const capped = capText(text)
    if (capped.truncated) this.logOnce(`cap-${messageId ?? conversationId}`, `a message was truncated to ${MAX_MESSAGE_BYTES} bytes before delivery`)

    const running = this.isBusy(st) ? (st.currentChannelId ?? st.awaiting?.channelId ?? null) : null
    if (running && running !== conversationId) {
      // messageChannelId: where the message lives, when that is not the thread it runs in (a fork); the receipt names it.
      st.pending.push({ channelId: conversationId, text: capped.text, files, messageId, obligation, messageChannelId })
      this.markDirty()
      this.log(`${st.home.name}: holding a prompt for ${conversationId} until ${running} finishes`)
      return { ok: true, held: true }
    }

    const priorAwaiting = st.awaiting
    st.awaiting = { channelId: conversationId, at: Date.now() }

    const ready = await this.checkComposer(st)
    if (!ready.ok) {
      st.awaiting = priorAwaiting
      await this.post(st, conversationId, formatError(ready.error))
      return { ok: false, reason: ready.error }
    }

    // The same conversation while it runs: a steer, exactly like Kimaki.
    if (running && running === conversationId) {
      try {
        await this.herdr.agentSendKeys(st.firstmatePane.pane_id, ['esc'])
        await new Promise((r) => setTimeout(r, INTERRUPT_SETTLE_MS))
      } catch (e) {
        this.log(`could not interrupt firstmate: ${e.message}`)
      }
      // The interrupt may have opened or closed a dialog: check again, fail safe.
      const after = await this.checkComposer(st)
      if (!after.ok) {
        st.awaiting = priorAwaiting
        await this.post(st, conversationId, formatError(after.error))
        return { ok: false, reason: after.error }
      }
    }

    const filesLine = files.length
      ? `\nFiles: ${files.map((f) => (f.path ? `${f.path}${f.tooBig ? ' (too big to attach; read it yourself)' : ''}` : `${f.name} (too big to attach)`)).join(', ')}`
      : ''
    const body = `${capped.text}${filesLine}`
    const prefix = this.prefixFor(st, info, conversationId)
    try {
      await this.herdr.agentPrompt(st.firstmatePane.pane_id, `${prefix}\n${body}`)
    } catch (e) {
      st.awaiting = priorAwaiting
      await this.post(st, conversationId, formatError(`herdr did not take the message: ${e.message}`))
      return { ok: false, reason: `herdr did not take the message: ${e.message}` }
    }
    this.log(`${st.home.name}: delivered a message to ${conversationId}`)
    // A thread adopted from before (a restart) gets its role line the first time it is used.
    if (info.thread) this.describeThread(conversationId, this.roleLineOf(st, info))
    const parent = info.parentId ?? (info.thread ? null : conversationId)
    if (parent && parent !== conversationId) st.lastConversationByChannel.set(parent, conversationId)
    st.lastChannelId = conversationId
    await this.pulseTyping(st, conversationId, true)
    this.activityChanged()
    return { ok: true }
  }

  prefixFor(st, info, channelId) {
    const where = info.thread ? `${info.name} thread "${info.thread}"` : info.name
    const head = `[vocorum channel=${channelId} #${where}`
    if (info.kind === 'firstmate') return `${head} · home ${st.home.name}]`
    if (info.kind === 'project') return `${head} · project ${info.project} · ${info.folder}]`
    return `${head} · folder ${info.folder ?? st.home.path}]`
  }

  // ---- the queue -----------------------------------------------------------

  queueOf(st, channelId) {
    let q = st.queues.get(channelId)
    if (!q) {
      q = []
      st.queues.set(channelId, q)
    }
    return q
  }

  // Kimaki's queue ack: a reply to the message with its position, and the
  // "Queued message sent" reply when it starts.
  async enqueue(st, channelId, { text, messageId, files = [], ackReplyTo = null, command = null }) {
    const q = this.queueOf(st, channelId)
    const item = { id: newItemId(q, messageId ?? 'q'), text, messageId, files, ackId: null, at: Date.now(), ...(command && { command }) }
    // A thread that merges by itself folds a new message into the one before it.
    const joins = this.qs(st).mergeAuto.get(channelId) === true && q.length > 0 && !q.at(-1).undelivered
    q.push(item)
    const ack = queueAck({ position: joins ? q.length - 1 : q.length })
    const posted = await this.post(st, channelId, ack, { replyTo: ackReplyTo })
    item.ackId = typeof posted === 'string' ? posted : null
    const at = q.indexOf(item)
    if (joins && at > 0 && !q[at - 1].undelivered) {
      const before = q[at - 1]
      q.splice(at - 1, 2, mergedOf(before, item, before.parts ? before.id : newItemId(q, 'merged')))
    }
    this.markDirty()
    this.queueChanged(st, channelId)
    return item
  }

  // The prompt of a queued item, with the message it replies to.
  queuedParts(item) {
    return item.parts?.length ? item.parts : [item]
  }

  async deliverNextQueued(st, channelId) {
    const q = this.queueOf(st, channelId)
    // An item the last try could not type waits for its retry button.
    const item = q.find((candidate) => !candidate.undelivered)
    if (!item) return
    if (this.isBusy(st) || this.isWaiting(st)) return
    const at = q.indexOf(item)
    q.splice(at, 1)
    this.markDirty()
    const parts = this.queuedParts(item)
    const replyTo = item.messageId ?? parts[0]?.messageId ?? null
    for (const part of parts) {
      if (part.ackId) await this.editPost(st, channelId, part.ackId, QUEUED_ACK)
    }
    // A prompt without a Discord message keeps its echo; otherwise the reply marks the start.
    await this.post(st, channelId, QUEUED_SENT, { replyTo })
    const info = await this.resolveChannel(st, channelId)
    if (!info) {
      this.recordItemLeft(st, channelId, item, 'dropped')
      this.queueChanged(st, channelId)
      return
    }
    const d = await this.deliver(st, info, channelId, item.text, item.files, replyTo)
    if (d.ok === false && !d.held && !this.reportsQueue()) {
      this.recordItemLeft(st, channelId, item, 'dropped')
    } else if (d.ok === false && !d.held) {
      // Kept, not lost: the hub shows it as undelivered and a retry can send it.
      item.undelivered = this.reasonText(d.reason)?.slice(0, 80) || 'not delivered'
      q.splice(Math.min(at, q.length), 0, item)
      this.markDirty()
    } else {
      this.recordItemLeft(st, channelId, item, 'delivered')
    }
    this.queueChanged(st, channelId)
  }

  // Held cross-thread prompts, typed one at a time as the session goes idle.
  async pumpPending(st) {
    if (!st.pending.length) return
    if (this.isBusy(st) || this.isWaiting(st)) return
    const next = st.pending.shift()
    this.markDirty()
    const info = await this.resolveChannel(st, next.channelId)
    if (!info) {
      if (next.obligation) {
        await this.settleObligation(
          { id: next.messageId, channel_id: next.messageChannelId ?? next.channelId },
          next.obligation,
          { outcome: 'undelivered', reason: 'the thread for this prompt is no longer available', sessionId: st.sessionId ?? null },
        )
      }
      return
    }
    const d = await this.deliver(st, info, next.channelId, next.text, next.files, next.messageId, next.obligation ?? null, next.messageChannelId ?? null)
    // Held again by a turn that started meanwhile: it is back in pending.
    if (d.held || !next.obligation) return
    await this.settleObligation(
      { id: next.messageId, channel_id: next.messageChannelId ?? next.channelId },
      next.obligation,
      d.ok ? { outcome: 'accepted', sessionId: st.sessionId ?? null } : { outcome: 'undelivered', reason: d.reason, sessionId: st.sessionId ?? null },
    )
  }

  async flushQueues(st) {
    for (const [channelId, q] of st.queues) {
      if (q.length === 0) continue
      if (this.isBusy(st)) return
      if (!q.some((item) => !item.undelivered)) continue
      const info = await this.resolveChannel(st, channelId)
      if (!info) continue
      await this.deliverNextQueued(st, channelId)
      return
    }
  }

  // ---- queue edits, deletes and /clear-queue ------------------------------

  // The queued item that holds a Discord message, whole or as a part of a
  // merged item.
  queuedItemFor(st, messageId) {
    for (const [channelId, q] of st.queues) {
      for (const candidate of q) {
        if (candidate.messageId === messageId) return { channelId, item: candidate, queue: q, part: null }
        const part = candidate.parts?.find((p) => p.messageId === messageId)
        if (part) return { channelId, item: candidate, queue: q, part }
      }
    }
    return null
  }

  // One message leaves a queued item: the item itself, or just its part of a
  // merged item (the rest keeps its place).
  async takeQueued(st, hit) {
    const { channelId, item, queue, part } = hit
    if (part && item.parts.length > 1) {
      item.parts = item.parts.filter((p) => p !== part)
      item.text = item.parts.map((p) => p.text).join('\n\n')
      item.files = item.parts.flatMap((p) => p.files ?? [])
      this.recordLeft(st, channelId, { id: part.id, messageId: part.messageId, outcome: 'removed' })
      if (part.ackId) await this.editPost(st, channelId, part.ackId, REMOVED_FROM_QUEUE)
      if (item.parts.length === 1) {
        // One message left is no merge: it is a plain item again, linked to its message.
        const [only] = item.parts
        const single = { id: only.id, text: only.text, messageId: only.messageId, files: only.files ?? [], ackId: only.ackId, at: only.at, ...(only.command && { command: only.command }) }
        const at = queue.indexOf(item)
        if (at >= 0) queue.splice(at, 1, single)
        if (only.ackId) await this.editPost(st, channelId, only.ackId, queueAck({ position: at + 1 }))
      }
    } else {
      queue.splice(queue.indexOf(item), 1)
      this.recordItemLeft(st, channelId, item, 'removed')
      for (const p of this.queuedParts(item)) {
        if (p.ackId) await this.editPost(st, channelId, p.ackId, REMOVED_FROM_QUEUE)
      }
    }
    this.markDirty()
    this.queueChanged(st, channelId)
  }

  async onMessageDelete(m) {
    if (!m?.id) return
    for (const st of this.homes.values()) {
      const hit = this.queuedItemFor(st, m.id)
      if (!hit) continue
      await this.takeQueued(st, hit)
      return
    }
  }

  // Kimaki re-queues an edited prompt at the end (ingress.ts MessageUpdate).
  async onMessageUpdate(m) {
    if (!m?.id || m.author?.bot) return
    if (m.content === undefined) return
    for (const st of this.homes.values()) {
      const hit = this.queuedItemFor(st, m.id)
      if (!hit) continue
      if (!this.mayDrive(m)) return
      const oldFiles = (hit.part ?? hit.item).files
      await this.takeQueued(st, hit)
      const text = stripQueueSuffix(String(m.content ?? '')).text
      if (!text) return
      let files = oldFiles
      try {
        files = await this.saveAttachments(m, Array.isArray(m.attachments) ? m.attachments : [])
      } catch {
        /* keep the old files */
      }
      await this.enqueue(st, hit.channelId, { text, messageId: m.id, files, ackReplyTo: m.id })
      return
    }
  }

  async clearQueue(st, channelId, position = null) {
    const q = this.queueOf(st, channelId)
    const targets = position ? q.slice(position - 1, position) : q.slice()
    for (const item of targets) q.splice(q.indexOf(item), 1)
    for (const item of targets) {
      this.recordItemLeft(st, channelId, item, 'removed')
      for (const part of this.queuedParts(item)) {
        if (part.ackId) await this.editPost(st, channelId, part.ackId, REMOVED_FROM_QUEUE)
      }
    }
    this.markDirty()
    this.queueChanged(st, channelId)
    return { cleared: targets.map((item) => item.text) }
  }

  // /abort: stop the run, drop the queue and cancel pending UI, like prompt.ts abort.
  async abortConversation(st, channelId) {
    await this.stopRun(st, channelId)
    return this.dropWaiting(st, channelId)
  }

  // The run itself: the escape key and the run state reset. Nothing waiting is
  // touched, so a stop that turns out not to have stopped the run costs nothing.
  async stopRun(st, channelId) {
    if ((st.currentChannelId ?? st.awaiting?.channelId) === channelId) {
      if (!this.herdr || !st.firstmatePane) throw new Error('firstmate is not running in herdr right now')
      try {
        await this.herdr.agentSendKeys(st.firstmatePane.pane_id, ['esc'])
      } catch (e) {
        throw new Error(`could not stop the run: ${e.message}`)
      }
      st.turn = null
      st.currentChannelId = null
      st.awaiting = null
      if (st.jobRun) st.jobRun.outcome ??= { state: 'failed', error: 'Stopped' }
      st.runGen = (st.runGen ?? 0) + 1
    }
  }

  // What waits behind the run: prompts held for their turn and the queue.
  async dropWaiting(st, channelId) {
    const held = st.pending.filter((p) => p.channelId === channelId)
    st.pending = st.pending.filter((p) => p.channelId !== channelId)
    for (const item of held) {
      if (!item.obligation) continue
      await this.settleObligation(
        { id: item.messageId, channel_id: item.messageChannelId ?? item.channelId },
        item.obligation,
        { outcome: 'undelivered', reason: 'the prompt was aborted before it ran', sessionId: st.sessionId ?? null },
      )
    }
    const cleared = await this.clearQueue(st, channelId)
    return { cleared: [...held.map((p) => p.text), ...cleared.cleared] }
  }

  // ---- live jobs and the safe stop (jobs, job-cancel) -----------------------
  //
  // The open turn is one job card in its thread, with the run's id and a
  // stop; each running worker is a card without one. The hub marks a card
  // stalled by itself when the reports stop, and a refused or missing feature
  // leaves all of this off.

  // The run the open turn belongs to, kept across polls: a new run starts when
  // the conversation changes or the last one ended (finish and an interrupt
  // bump runGen). Only a conversation thread gets a card.
  jobRunOf(st) {
    // A stop is being confirmed: the run is held as it was until the hub has
    // its answer, so a run that did not stop is never closed meanwhile.
    if (st.jobHold && st.jobRun) return st.jobRun
    const active = st.turn?.channelId ?? st.currentChannelId ?? st.awaiting?.channelId ?? null
    if (st.jobRun && (!active || st.jobRun.channelId !== active || st.jobRun.gen !== (st.runGen ?? 0))) st.jobRun = null
    if (!st.jobRun && active && st.channels.get(active)?.thread) {
      const saved = st.savedJobRun
      st.jobRun = { runId: saved && saved.channelId === active ? saved.runId : newRunId(), channelId: active, gen: st.runGen ?? 0, outcome: null }
    }
    st.savedJobRun = null
    return st.jobRun
  }

  desiredJobs() {
    const out = []
    for (const st of this.homes.values()) {
      const run = this.jobRunOf(st)
      if (run) {
        out.push({
          key: `turn:${st.home.name}`,
          thread: run.channelId,
          id: 'turn',
          label: 'Firstmate is working',
          detail: st.lastActivity ? `Last step: ${st.lastActivity}` : null,
          state: 'running',
          runId: run.runId,
          run,
          cancellable: true,
          ctx: st,
        })
      }
      for (const w of st.workers.values()) {
        const thread = st.lastConversationByChannel.get(w.channelId) ?? w.threadId
        if (!thread) continue
        out.push({
          key: `worker:${st.home.name}:${w.id}`,
          thread,
          id: jobIdOf('worker', w.id),
          label: [w.title ?? w.id, w.kind ? `(${w.kind})` : null].filter(Boolean).join(' '),
          detail: [w.state, w.since ? `since ${w.since}` : null].filter(Boolean).join(' '),
          // A held or paused worker is not making progress: the hub shows it as stalled.
          state: w.state === 'paused' || w.state === 'blocked' ? 'stalled' : 'running',
        })
      }
    }
    return out
  }

  async syncJobs() {
    if (!this.jobs.jobs) return
    // A thread the bridge has not met yet (it was running before a restart) is
    // looked up first: only a conversation thread gets a card.
    for (const st of this.homes.values()) {
      const active = st.turn?.channelId ?? st.currentChannelId ?? st.awaiting?.channelId ?? null
      if (active && !st.channels.has(active)) await this.resolveChannel(st, active)
    }
    await this.jobs.sync(this.desiredJobs())
    await this.jobs.reconcile()
    // The run is registered now: stop requests that came in before (at the
    // hello, or while the bridge was down) can be matched to it.
    // Not awaited: a stop waits for the pane, and the poll must go on meanwhile.
    if (!this.stopReadsReady || this.stopReadPending) {
      this.stopReadsReady = true
      this.stopReadPending = false
      this.readStopRequests()
    }
  }

  readStopRequests() {
    if (!this.stopReadsReady) {
      this.stopReadPending = true
      return Promise.resolve()
    }
    return this.jobs.readCancellations((rec) => this.stopJobRun(rec), (rec) => { if (rec.ctx) rec.ctx.jobHold = false }).catch((e) => this.log(`stop request error: ${e.message}`))
  }

  // The owner's stop on a run is /abort: the run is stopped, the queue cleared.
  // It counts as stopped only once the pane has left `working`; a request, a
  // read or a timeout never confirms it.
  async stopJobRun(rec) {
    const st = rec.ctx
    if (!st) return { ok: false, error: 'This run is not active in the bridge' }
    // The run's state is reset at once; if the pane does not stop, the run is
    // still going: its card must say so, not be closed, and its queue stays.
    const before = { turn: st.turn, currentChannelId: st.currentChannelId, awaiting: st.awaiting, jobRun: st.jobRun, runGen: st.runGen }
    st.jobHold = true
    try {
      await this.stopRun(st, rec.thread)
    } catch (e) {
      return { ok: false, error: e.message }
    }
    const until = Date.now() + (this.stopWaitMs ?? STOP_WAIT_MS)
    for (;;) {
      let panes = null
      try {
        panes = await this.herdr?.paneList()
      } catch {
        panes = null
      }
      const pane = panes ? findFirstmatePane(panes, st.home.path) : null
      if (pane && pane.agent_status !== 'working') {
        // The run is over: now, like /abort, what waited behind it goes.
        await this.dropWaiting(st, rec.thread)
        return { ok: true }
      }
      if (Date.now() >= until) break
      await new Promise((r) => setTimeout(r, STOP_POLL_MS))
    }
    Object.assign(st, before)
    if (st.jobRun) st.jobRun.outcome = null
    return { ok: false, error: 'firstmate was still working when the wait ended' }
  }

  // ---- the queue the hub shows (delivery) -----------------------------------
  //
  // A hub that offers `delivery` draws this bridge's queue and sends the
  // person's choices back: a message sent as queue or fork, and the queue's own
  // buttons (`queue:<action>:<id>`). The bridge keeps holding the queue itself;
  // it only says what the list is, how each item left, and when it sleeps. The
  // `. queue` suffix keeps working beside it, and with a hub that has none of
  // this nothing here runs.

  qs(st) {
    if (!st.mergeAuto) st.mergeAuto = new Map()
    if (!st.qs) {
      st.qs = { left: new Map(), sig: new Map(), reported: new Set(), dirty: new Set(), retryAt: new Map(), recent: new Map(), sleepUntil: new Map() }
    }
    st.qs.mergeAuto = st.mergeAuto
    return st.qs
  }

  reportsQueue() {
    return Boolean(this.hub && this.hubCaps.features.has('delivery'))
  }

  // A clock in milliseconds that never repeats serves every thread across
  // restarts (the hub only needs seq to grow).
  nextQueueSeq() {
    this.queueSeq = Math.max(Date.now(), (this.queueSeq ?? 0) + 1)
    return this.queueSeq
  }

  // How an item went, for the next report.
  recordLeft(st, channelId, entry) {
    if (!this.reportsQueue()) return
    const qs = this.qs(st)
    const list = qs.left.get(channelId) ?? []
    list.push(entry)
    if (list.length > 200) list.splice(0, list.length - 200)
    qs.left.set(channelId, list)
    qs.recent.set(entry.id, entry.outcome)
    if (qs.recent.size > QUEUE_RECENT_MAX) qs.recent.delete(qs.recent.keys().next().value)
  }

  recordItemLeft(st, channelId, item, outcome) {
    // A command's message is the bot's own echo: the hub has no message of the person to mark.
    this.recordLeft(st, channelId, { id: item.id, ...(item.messageId && !item.command && { messageId: item.messageId }), outcome })
    for (const part of item.parts ?? []) {
      this.recordLeft(st, channelId, {
        id: part.id,
        ...(part.messageId && !part.command && { messageId: part.messageId }),
        outcome,
        ...(outcome === 'delivered' && { mergedInto: item.id }),
      })
    }
  }

  queueChanged(st, channelId) {
    if (!this.reportsQueue()) return
    this.qs(st).dirty.add(channelId)
    this.flushQueueReports().catch(() => {})
  }

  // While the firstmate pane is away the queue cannot move: the hub shows the
  // wait as a sleep (until a time, with a reason) instead of a stuck list.
  queueSleepReason(st, q) {
    if (!q.length || !this.polled) return null
    return !this.herdr || !st.firstmatePane ? 'firstmate is not running in herdr right now' : null
  }

  queueSignature(st, channelId, q) {
    return JSON.stringify([
      q.map((item) => [item.id, item.undelivered ?? null, (item.parts ?? []).map((p) => p.id)]),
      this.queueSleepReason(st, q),
      st.mergeAuto.get(channelId) ?? null,
    ])
  }

  flushQueueReports() {
    if (!this.reportsQueue()) return Promise.resolve()
    this.queueChain = (this.queueChain ?? Promise.resolve()).catch(() => {}).then(() => this.sendQueueReports())
    return this.queueChain
  }

  async sendQueueReports() {
    for (const st of this.homes.values()) {
      const qs = this.qs(st)
      for (const [channelId, q] of st.queues) {
        if (!q.length && !qs.reported.has(channelId) && !qs.left.get(channelId)?.length) continue
        const until = qs.sleepUntil.get(channelId)
        const renew = this.queueSleepReason(st, q) && until && until - Date.now() < 15_000
        if (renew || qs.sig.get(channelId) !== this.queueSignature(st, channelId, q)) qs.dirty.add(channelId)
      }
      for (const channelId of [...qs.dirty]) {
        if ((qs.retryAt.get(channelId) ?? 0) > Date.now()) continue
        await this.reportQueueOf(st, channelId)
      }
    }
  }

  queueSleepOf(st, channelId, q) {
    const reason = this.queueSleepReason(st, q)
    if (!reason) return null
    const qs = this.qs(st)
    const prior = qs.sleepUntil.get(channelId)
    return { until: prior && prior - Date.now() > 15_000 ? prior : Date.now() + QUEUE_SLEEP_MS, reason }
  }

  async reportQueueOf(st, channelId) {
    const qs = this.qs(st)
    const q = this.queueOf(st, channelId)
    // A copy: an outcome recorded while the report is on its way must not be
    // counted as sent (the list it came from is the one recordLeft goes on filling).
    const left = [...(qs.left.get(channelId) ?? [])]
    const sentItems = q.length
    qs.dirty.delete(channelId)
    // Nothing to say: no list, no outcome, nothing reported before, no setting.
    if (!q.length && !left.length && !qs.reported.has(channelId) && !st.mergeAuto.has(channelId)) return
    const sleep = this.queueSleepOf(st, channelId, q)
    const sig = this.queueSignature(st, channelId, q)
    const body = queueReport({ seq: this.nextQueueSeq(), items: q, left, sleep, mergeAuto: st.mergeAuto.get(channelId) })
    try {
      await this.hub.reportQueue(channelId, body)
    } catch (e) {
      if (e.status === 404 || e.status === 403 || e.status === 400) {
        // Not a thread of this machine, or a list the hub will not take: asking
        // again changes nothing until the list changes.
        this.logOnce(`queue-${channelId}`, `the hub did not take the queue of ${channelId} (${e.message})`)
        this.forgetLeft(qs, channelId, left)
        qs.sig.set(channelId, sig)
        return
      }
      qs.dirty.add(channelId)
      qs.retryAt.set(channelId, Date.now() + (e.status === 409 ? 1_000 : QUEUE_RETRY_MS))
      this.logOnce(`queue-${channelId}`, `could not report the queue of ${channelId} (${e.message}); will retry`)
      return
    }
    qs.retryAt.delete(channelId)
    this.forgetLeft(qs, channelId, left)
    qs.sig.set(channelId, sig)
    if (sleep) qs.sleepUntil.set(channelId, sleep.until)
    else qs.sleepUntil.delete(channelId)
    // What the hub holds is the list as sent; a change since is a later report.
    if (sentItems) qs.reported.add(channelId)
    else qs.reported.delete(channelId)
  }

  // The outcomes the hub has now are forgotten; those recorded since stay.
  forgetLeft(qs, channelId, sent) {
    const rest = (qs.left.get(channelId) ?? []).filter((entry) => !sent.includes(entry))
    if (rest.length) qs.left.set(channelId, rest)
    else qs.left.delete(channelId)
  }

  // At connect, every thread that has a list: the hub forgets what it was told
  // before, so a queue a restart lost leaves the app too. An outcome that has
  // not reached the hub yet goes with it, also for a thread with no list left.
  async sweepQueues() {
    this.queueChain = (this.queueChain ?? Promise.resolve()).catch(() => {}).then(async () => {
      const entries = []
      for (const st of this.homes.values()) {
        const qs = this.qs(st)
        qs.sig.clear()
        qs.reported.clear()
        qs.dirty.clear()
        qs.sleepUntil.clear()
        const threads = new Set([...st.queues.keys(), ...qs.left.keys()])
        for (const channelId of threads) {
          const q = st.queues.get(channelId) ?? []
          const left = [...(qs.left.get(channelId) ?? [])]
          if (!q.length && !left.length && !st.mergeAuto.has(channelId)) continue
          const sleep = this.queueSleepOf(st, channelId, q)
          entries.push({ st, channelId, q, left, sleep, report: queueReport({ seq: this.nextQueueSeq(), items: q, left, sleep, mergeAuto: st.mergeAuto.get(channelId) }) })
        }
      }
      const res = await this.hub.sweepQueues(entries.map((e) => ({ thread: e.channelId, ...e.report })))
      const refused = new Set((res?.refused ?? []).map((r) => String(r.thread)))
      for (const r of res?.refused ?? []) this.logOnce(`queue-${r.thread}`, `the hub did not take the queue of ${r.thread} (${r.message})`)
      for (const e of entries) {
        const qs = this.qs(e.st)
        this.forgetLeft(qs, e.channelId, e.left)
        qs.sig.set(e.channelId, this.queueSignature(e.st, e.channelId, e.q))
        if (refused.has(e.channelId)) continue
        if (e.q.length) qs.reported.add(e.channelId)
        if (e.sleep) qs.sleepUntil.set(e.channelId, e.sleep.until)
      }
    })
    return this.queueChain
  }

  // A button the hub clicked for a person on the list: queue:<action>:<item>.
  // The answer is a deferred update; `outcome` says when nothing was done.
  async queueAction(interaction) {
    const [, action, ...rest] = String(interaction.data?.custom_id ?? '').split(':')
    const id = rest.join(':')
    const reply = (outcome) => this.hub.deferInteraction(interaction, outcome ? { outcome } : null).catch((e) => this.log(`could not answer a queue action: ${e.message}`))
    const target = await this.commandTarget(interaction)
    if (!target || target.error || !this.reportsQueue()) return reply('gone')
    const { st, channelId } = target
    const q = this.queueOf(st, channelId)
    const qs = this.qs(st)
    const edits = []
    let outcome = null

    if (action === 'merge') {
      if (id === 'auto-on' || id === 'auto-off') {
        st.mergeAuto.set(channelId, id === 'auto-on')
      } else if (id === 'all') {
        const eligible = q.filter((item) => !item.undelivered)
        if (eligible.length > 1) {
          const merged = eligible.slice(1).reduce((acc, item) => mergedOf(acc, item, acc.parts ? acc.id : newItemId(q, 'merged')), eligible[0])
          q.splice(q.indexOf(eligible[0]), 1, merged)
          for (const item of eligible.slice(1)) q.splice(q.indexOf(item), 1)
          for (const part of merged.parts) if (part.ackId) edits.push([part.ackId, MERGED_ACK])
        }
      } else {
        outcome = 'gone'
      }
    } else if (action === 'remove' || action === 'first' || action === 'retry') {
      const item = q.find((candidate) => candidate.id === id)
      if (!item) {
        // It left since the app drew the list: started, or already gone.
        outcome = qs.recent.get(id) === 'delivered' ? 'started' : 'gone'
      } else if (action === 'remove') {
        q.splice(q.indexOf(item), 1)
        this.recordItemLeft(st, channelId, item, 'removed')
        for (const part of this.queuedParts(item)) if (part.ackId) edits.push([part.ackId, REMOVED_FROM_QUEUE])
      } else if (action === 'first') {
        q.splice(q.indexOf(item), 1)
        q.unshift(item)
      } else {
        item.undelivered = null
      }
    } else {
      outcome = 'gone'
    }

    await reply(outcome)
    this.markDirty()
    this.queueChanged(st, channelId)
    for (const [messageId, text] of edits) await this.editPost(st, channelId, messageId, text)
    // A retried or reordered item may be ready now.
    if (!outcome && action !== 'remove') this.flushQueues(st).catch((e) => this.log(`queue flush error: ${e.message}`))
  }

  // A message sent as fork, and /btw: a thread of its own under the same
  // channel. The firstmate session is one, so the prompt waits for its turn
  // like any prompt of another conversation, and is never an interrupt.
  async forkConversation(st, info, channelId, { text, files = [], messageId = null, username = 'user', obligation = null, name = null, report = true }) {
    const parentId = info.parentId ?? channelId
    const threadName = name ?? threadNameFor(text, 80)
    let thread
    try {
      thread = await this.hub.createThread(parentId, threadName)
    } catch (e) {
      const reason = `could not start a thread: ${e.message}`
      if (report) await this.post(st, channelId, formatError(reason))
      return { threadId: null, reason }
    }
    const forkInfo = { ...info, thread: safeLabel(threadName), parentId }
    st.channels.set(thread.id, forkInfo)
    if (this.ownerId) await this.hub.addThreadMember(thread.id, this.ownerId).catch(() => undefined)
    this.describeThread(thread.id, this.roleLineOf(st, info), { fresh: true })
    await this.post(st, thread.id, `${asSubtext(`Reusing context from <#${channelId}>`)}\n-# » **${username}:** ${text}`)
    // The message stays in the thread it was sent in; only its prompt runs in the fork.
    const d = await this.deliver(st, forkInfo, thread.id, text, files, messageId, obligation, channelId)
    return { threadId: thread.id, d }
  }

  // ---- interactions --------------------------------------------------------

  async onInteraction(interaction) {
    // Type 2 is an application command, type 3 a button or select menu.
    if (!interaction || (interaction.type !== 2 && interaction.type !== 3)) return
    await handleInteraction(this, interaction)
  }

  // Where a command runs: the conversation thread of one of this bridge's channels.
  async commandTarget(interaction) {
    for (const st of this.homes.values()) {
      const info = await this.resolveChannel(st, interaction.channel_id)
      if (!info) continue
      if (info.kind === 'knowledge' || info.kind === 'worker') return { st, info, error: 'Use this command in a session thread' }
      if (!info.thread) return { st, info, error: 'Use this command in a session thread' }
      return { st, info, channelId: interaction.channel_id }
    }
    return null
  }

  interactionMayDrive(interaction) {
    return memberMayDrive({
      ownerId: this.ownerId,
      userId: interaction.member?.user?.id ?? interaction.user?.id ?? null,
      isBot: Boolean((interaction.member?.user ?? interaction.user)?.bot),
      roleIds: isRoleArray(interaction.member?.roles) ? interaction.member.roles : [],
      roles: this.roles,
    })
  }

  // ---- catch-up after a reconnect or a bridge restart ---------------------

  async catchUp() {
    if (!this.guildId) return
    const first = this.firstConnect && !this.hadState
    for (const st of this.homes.values()) {
      for (const [id, info] of st.channels) {
        if (info.kind === 'worker' || info.kind === 'knowledge') continue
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
    // A refused view (a message this bot may not edit, a deleted channel) must
    // not be retried on every poll: back off, then post instead of editing.
    if (Date.now() < st.knowledgeRetryAt) return
    const view = knowledgeView(st.home)
    if (st.knowledgeStamp === view.stamp && Object.keys(st.knowledgeMessageIds).length === view.items.length) return
    st.knowledgeStamp = view.stamp
    if (!st.knowledgeAdopted) await this.adoptKnowledge(st, view)
    let failed = false
    for (const item of view.items) {
      const content = `${item.title}\n\`\`\`\n${item.body}\n\`\`\``
      const prevId = st.knowledgeMessageIds[item.id]
      try {
        if (prevId) {
          await this.hub.editMessage(st.knowledgeChannelId, prevId, content)
        } else {
          const sent = await this.hub.sendMessage(st.knowledgeChannelId, content, { flags: SILENT_FLAGS })
          st.knowledgeMessageIds[item.id] = sent.id
        }
      } catch (e) {
        failed = true
        this.logOnce(`knowledge-${item.id}`, `knowledge update error (${item.id}): ${e.message}`)
        // The message is gone or is not this bot's to edit: post a fresh one
        // instead of retrying the refused request forever.
        if (prevId) delete st.knowledgeMessageIds[item.id]
      }
    }
    if (failed) {
      st.knowledgeAttempts = Math.min((st.knowledgeAttempts ?? 0) + 1, 8)
      st.knowledgeRetryAt = Date.now() + Math.min(5_000 * 2 ** (st.knowledgeAttempts - 1), 300_000)
    } else {
      st.knowledgeAttempts = 0
      st.knowledgeRetryAt = 0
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
      // Only a message this bot may edit: another bot's message answers 403.
      const hit = ordered.find(
        (m) =>
          m.author?.bot === true &&
          (!this.hub.userId || m.author?.id === this.hub.userId) &&
          typeof m.content === 'string' &&
          m.content.startsWith(`${item.title}\n`),
      )
      if (hit) st.knowledgeMessageIds[item.id] = hit.id
    }
  }

  // ---- workers -------------------------------------------------------------

  async refreshWorkers(st, panes) {
    const firstScan = st.workersReady !== true
    st.workersReady = true
    const summary = readHomeSummary(st.home.path)
    if (!summary) return
    const byPane = new Map(panes.map((p) => [p.pane_id, p]))

    for (const w of summary.workers) {
      const channelId = await this.workerChannel(st, w, byPane)
      if (!channelId) continue
      let prev = st.workers.get(w.id)
      let threadId = prev?.threadId ?? null
      if (!threadId) {
        threadId = await this.findOrCreateThread(channelId, w.title ? threadNameFor(w.title, 80) : `worker:${w.id}`)
      }
      if (!threadId) continue
      this.describeThread(threadId, workerRoleLine(w), { routine: isRoutineKind(w.kind) ? true : undefined })
      if (!prev) {
        // A restart must not repost the same line: adopt what is already running.
        prev = { lastLine: await this.lastThreadLine(threadId), started: firstScan }
        if (!firstScan) {
          // Kimaki shows a subagent starting in the conversation it works for;
          // the last conversation thread of the project is that place here.
          prev.started = true
          const where = st.lastConversationByChannel.get(channelId) ?? channelId
          await this.post(st, where, formatToolLine({ name: 'subagent', input: { agent: w.title ?? w.id, description: w.kind ?? 'worker' } }))
        }
      }
      const stateLine = workerLine(w)
      if (prev.lastLine !== stateLine) {
        const sent = await this.post(st, threadId, stateLine)
        if (sent) prev.lastLine = stateLine
      }
      st.workers.set(w.id, { ...w, threadId, channelId, lastLine: prev.lastLine, started: prev.started })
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
        // Kimaki's background subagent closes with one line in the conversation.
        if (prev.channelId) {
          const where = st.lastConversationByChannel.get(prev.channelId) ?? prev.channelId
          await this.post(st, where, formatSubagentFinished({ agent: prev.title ?? id, description: prev.kind ?? 'worker' }))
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
        if (info.name === w.repo && info.kind === 'project' && !info.thread) return id
      }
    }
    // Else the worker pane's working directory.
    if (w.pane) {
      const pane = byPane.get(w.pane) ?? byPane.get(w.pane.split(':').slice(-2).join(':'))
      if (pane) {
        const dirs = [pane.cwd, pane.foreground_cwd].filter(Boolean)
        for (const [id, info] of st.channels) {
          if (info.folder && !info.thread && dirs.some((d) => sameDir(String(d).replace(/\/+$/, ''), info.folder))) return id
        }
        // A worktree path often contains the project name.
        for (const d of dirs) {
          for (const [id, info] of st.channels) {
            if (info.project && !info.thread && String(d).includes(`/${info.project}`)) return id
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
      if (existing) {
        if (this.ownerId) await this.hub.addThreadMember(existing.id, this.ownerId).catch(() => undefined)
        return existing.id
      }
      const thread = await this.hub.createThread(channelId, name)
      // The owner only sees a thread of which they are a member (sessions.ts adds them too).
      if (this.ownerId) await this.hub.addThreadMember(thread.id, this.ownerId).catch(() => undefined)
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

// The newest firstmate status line of a home that needs the captain. A task
// status is a file of `state` lines; only a fresh `blocked`/`needs-decision`
// hold is a question, and it reads as one in the thread. `key` is the line the
// Question shows, `task` the status file's name (the report's folder), `at`
// when the hold was written when its line says so.
export function readHomeHold(homePath, { now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const dir = path.join(homePath, 'state')
  let files = []
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.status'))
      .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
  } catch {
    return null
  }
  files.sort((a, b) => b.at - a.at)
  for (const { f, at } of files.slice(0, 5)) {
    if (now - at > maxAgeMs) continue
    let text = ''
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8')
    } catch {
      continue
    }
    const line = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1)
    if (!line) continue
    const hold = /^(blocked|needs-decision)\b((?:\s*\[[^\]]*\])*)\s*:?\s*(.*)$/i.exec(line)
    if (!hold) return null
    const body = hold[3].trim()
    const stamp = /\[at=(\d{9,13})\]/.exec(hold[2])
    const seconds = stamp ? Number(stamp[1]) : null
    return {
      state: hold[1].toLowerCase(),
      task: f.replace(/\.status$/, ''),
      body: body.slice(0, 600),
      at: seconds ? (seconds < 1e11 ? seconds * 1000 : seconds) : null,
      key: `status: the home needs a decision${body ? `: ${body.slice(0, 200)}` : ''}`,
    }
  }
  return null
}

export function readHomeStatus(homePath, opts) {
  return readHomeHold(homePath, opts)?.key ?? null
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

// A worker thread's line, and whether the worker is a scheduled routine.
function workerRoleLine(w) {
  const what = [w.title ?? w.id, w.kind ? `(${w.kind})` : null].filter(Boolean).join(' ')
  return `Worker ${what}`.slice(0, 300)
}

function isRoutineKind(kind) {
  return /routine|schedul|cron|wake/i.test(String(kind ?? ''))
}

export function workerLine(w) {
  const parts = [w.state]
  if (w.title) parts.push(w.title)
  if (w.kind) parts.push(`(${w.kind})`)
  return `-# ⚙ ${parts.join(' · ')}`
}
