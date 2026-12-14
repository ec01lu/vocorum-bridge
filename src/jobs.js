// Live jobs: the running turn and each worker as cards the hub draws in the
// thread, and the hub's safe stop for the turn.
//
// A hub that offers `jobs` stores what is PUT to /hub/jobs/{thread}/{id} and
// stops by itself calling a job stalled when its reports stop. With
// `job-cancel` and `job-cancel-hook` the owner can also ask for the run to
// stop: the hub saves the request and wakes the bot, the bot reads
// GET /hub/jobs/cancellations, stops the work and says so on the next PUT.
// A request, a read or a timeout never stops anything by itself: only the
// registered handler does, and only after it ran does the job say `cancelled`.
import { randomUUID } from 'node:crypto'

export const JOB_HEARTBEAT_MS = 15_000
const STALE_AFTER_S = 60
const RETRY_MS = 10_000
const FINAL_ATTEMPTS = 5
const HANDLED_MAX = 200

// A hub job id is 1 to 64 of A-Z a-z 0-9 _ . : -
export function jobIdOf(...parts) {
  return parts
    .join('-')
    .replace(/[^A-Za-z0-9_.:-]+/g, '_')
    .slice(0, 64) || 'job'
}

const ended = (state) => state === 'done' || state === 'failed'

export class JobReporter {
  constructor(hub, { log = () => {}, now = Date.now } = {}) {
    this.hub = hub
    this.log = log
    this.now = now
    this.jobs = false
    this.cancel = false
    this.records = new Map()
    this.chain = Promise.resolve()
    this.lastAt = 0
    this.finished = new Set()
    this.handled = new Set()
    this.inflight = new Set()
    this.reading = null
    this.again = false
    this.reconcileDue = false
    this.warned = new Set()
  }

  // What the hub answered at hello for this connection.
  enable({ jobs, cancel }) {
    this.jobs = Boolean(jobs)
    this.cancel = Boolean(jobs && cancel)
    this.reconcileDue = this.jobs
  }

  disable() {
    this.jobs = false
    this.cancel = false
  }

  // `at` only grows, between runs too: the hub fences stale reports with it.
  nextAt() {
    this.lastAt = Math.max(this.now(), this.lastAt + 1)
    return this.lastAt
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.log(message)
  }

  // desired: [{key, thread, id, label, detail?, state, runId?, run?, cancellable?}]
  sync(desired) {
    if (!this.jobs) return Promise.resolve()
    this.chain = this.chain.catch(() => {}).then(() => this.apply(desired))
    return this.chain
  }

  async apply(desired) {
    const want = new Map(desired.map((d) => [d.key, d]))
    // A job that is no longer wanted, or a new run under an old key, ended.
    for (const [key, rec] of [...this.records]) {
      const d = want.get(key)
      if (d && (d.runId ?? null) === rec.runId) continue
      if (this.now() < rec.retryAt) continue
      await this.end(rec, rec.run?.outcome ?? { state: 'done' })
    }
    const now = this.now()
    for (const d of desired) {
      if (d.runId && this.finished.has(d.runId)) continue
      let rec = this.records.get(d.key)
      if (!rec) {
        rec = { key: d.key, thread: d.thread, id: d.id, runId: d.runId ?? null, run: d.run ?? null, ctx: d.ctx ?? null, cancellable: Boolean(d.cancellable), label: null, detail: null, state: null, sentAt: 0, retryAt: 0, skip: false, ended: false, attempts: 0 }
        this.records.set(d.key, rec)
      }
      if (rec.skip || now < rec.retryAt) continue
      const changed = rec.label !== d.label || rec.detail !== (d.detail ?? null) || rec.state !== d.state
      if (!changed && now - rec.sentAt < JOB_HEARTBEAT_MS) continue
      await this.put(rec, { label: d.label, detail: d.detail ?? null, state: d.state })
    }
  }

  body(rec, { label, detail, state, error, extra = {} }) {
    const body = { label, state, stale_after_s: STALE_AFTER_S, at: this.nextAt(), ...extra }
    if (detail !== undefined) body.detail = detail
    if (error) body.error = String(error).slice(0, 500)
    if (rec.runId && this.cancel) {
      body.run_id = rec.runId
      body.cancellable = rec.cancellable && !ended(state)
    }
    return body
  }

  async put(rec, fields) {
    const body = this.body(rec, fields)
    try {
      await this.hub.putJob(rec.thread, rec.id, body)
    } catch (e) {
      this.failed(rec, e)
      return false
    }
    rec.label = fields.label
    rec.detail = fields.detail ?? null
    rec.state = fields.state
    rec.sentAt = this.now()
    rec.retryAt = 0
    return true
  }

  failed(rec, e) {
    // Not this machine's thread, or a card the hub will not take: asking again
    // changes nothing for this run.
    if (e.status === 400 || e.status === 403 || e.status === 404) {
      rec.skip = true
      this.warnOnce(`job-${rec.key}`, `the hub did not take the job ${rec.id} in ${rec.thread} (${e.message})`)
      return
    }
    rec.retryAt = this.now() + RETRY_MS
    this.warnOnce(`job-retry-${rec.key}`, `could not report the job ${rec.id} (${e.message}); will retry`)
  }

  // The final report of a run: done, or failed with why.
  async end(rec, outcome, extra = {}) {
    if (rec.runId) {
      this.finished.add(rec.runId)
      if (this.finished.size > HANDLED_MAX) this.finished.delete(this.finished.values().next().value)
    }
    if (rec.skip || !rec.label) {
      this.records.delete(rec.key)
      return true
    }
    // A stop that was carried out says so in every try of its last report, also a retry the poll makes.
    const body = this.body(rec, { label: rec.label, state: outcome.state, error: outcome.error, extra: { ...rec.cancelAnswer, ...extra } })
    try {
      await this.hub.putJob(rec.thread, rec.id, body)
    } catch (e) {
      rec.attempts += 1
      if (e.status === 409 || e.status === 400 || e.status === 403 || e.status === 404 || rec.attempts >= FINAL_ATTEMPTS) {
        this.records.delete(rec.key)
        this.warnOnce(`job-end-${rec.key}`, `could not close the job ${rec.id} (${e.message})`)
        return false
      }
      rec.retryAt = this.now() + RETRY_MS
      return false
    }
    this.records.delete(rec.key)
    return true
  }

  // ---- the hub's unfinished jobs, after a (re)start ------------------------

  // A job the hub still shows as running that nothing here is working on any
  // more (the bridge restarted and the run is gone) is closed, not left to go
  // stalled for good. One pass per hello.
  async reconcile() {
    if (!this.jobs || !this.reconcileDue) return
    this.reconcileDue = false
    let open = []
    try {
      open = (await this.hub.listJobs())?.jobs ?? []
    } catch (e) {
      this.reconcileDue = true
      this.warnOnce('jobs-list', `could not list the open jobs (${e.message}); will try again`)
      return
    }
    for (const job of open) {
      if (!job || ended(job.state) || typeof job.thread_id !== 'string' || typeof job.id !== 'string') continue
      const live = [...this.records.values()].some((r) => r.thread === job.thread_id && r.id === job.id && r.runId === (job.run_id ?? null))
      if (live) continue
      const body = { label: job.label, state: 'failed', error: 'The bridge restarted; this run is not tracked any more', at: this.nextAt() }
      if (job.run_id) body.run_id = job.run_id
      await this.hub.putJob(job.thread_id, job.id, body).catch((e) => this.warnOnce(`job-orphan-${job.id}`, `could not close the stale job ${job.id} (${e.message})`))
    }
  }

  // ---- safe stop ---------------------------------------------------------

  // Read what was asked and answer each request: stop the registered run,
  // then say what happened. `stop(rec)` returns {ok, error}.
  readCancellations(stop, release = () => {}) {
    if (!this.cancel) return Promise.resolve()
    if (this.reading) {
      // Another wake while a read is in flight: read once more after it.
      this.again = true
      return this.reading
    }
    this.reading = (async () => {
      do {
        this.again = false
        let pending
        try {
          pending = (await this.hub.jobCancellations())?.jobs ?? []
        } catch (e) {
          this.warnOnce('job-cancellations', `could not read the stop requests (${e.message})`)
          return
        }
        for (const job of pending) await this.cancelOne(job, stop, release)
      } while (this.again)
    })().finally(() => {
      this.reading = null
    })
    return this.reading
  }

  async cancelOne(job, stop, release) {
    const cancelId = job?.cancel?.id
    if (!cancelId || job.cancel.state !== 'requested' || typeof job.id !== 'string' || typeof job.thread_id !== 'string') return
    if (this.handled.has(cancelId) || this.inflight.has(cancelId)) return
    this.inflight.add(cancelId)
    let rec = null
    try {
      // Thread, job and run must all match the run registered here.
      rec = [...this.records.values()].find((r) => r.thread === job.thread_id && r.id === job.id && r.runId && r.runId === job.run_id && !r.skip)
      // The run was stopped for this very request and only its report did not
      // get through: say it again, never stop the run a second time.
      if (rec?.cancelAnswer?.cancel_id === cancelId) {
        await this.chained(async () => {
          const done = await this.end(rec, { state: 'failed', error: 'Stopped' })
          if (done) this.remember(cancelId)
        })
        return
      }
      if (!rec || !rec.cancellable) {
        await this.answer(job, cancelId, { result: 'failed', error: 'This run is not active in the bridge', state: job.state === 'stalled' ? 'stalled' : 'running' })
        return
      }
      let outcome
      try {
        outcome = await stop(rec)
      } catch (e) {
        outcome = { ok: false, error: e.message }
      }
      if (outcome?.ok) {
        if (rec.run) rec.run.outcome = { state: 'failed', error: 'Stopped' }
        rec.cancelAnswer = { cancel_id: cancelId, cancel_result: 'cancelled' }
        await this.chained(async () => {
          // The answer is the card's last report: this run is over.
          const done = await this.end(rec, { state: 'failed', error: 'Stopped' }, { cancel_id: cancelId, cancel_result: 'cancelled' })
          if (done) this.remember(cancelId)
        })
      } else {
        await this.answer(job, cancelId, { result: 'failed', error: outcome?.error || 'The run could not be stopped', state: rec.state === 'stalled' ? 'stalled' : 'running', rec })
      }
    } finally {
      this.inflight.delete(cancelId)
      if (rec) release(rec)
    }
  }

  chained(fn) {
    this.chain = this.chain.catch(() => {}).then(fn)
    return this.chain
  }

  remember(cancelId) {
    this.handled.add(cancelId)
    if (this.handled.size > HANDLED_MAX) this.handled.delete(this.handled.values().next().value)
  }

  // A refusal: the run keeps its actual state, and the app reads the error.
  async answer(job, cancelId, { result, error, state, rec = null }) {
    await this.chained(async () => {
      const body = {
        label: rec?.label ?? job.label,
        state,
        stale_after_s: STALE_AFTER_S,
        at: this.nextAt(),
        run_id: job.run_id,
        cancellable: Boolean(rec),
        cancel_id: cancelId,
        cancel_result: result,
        cancel_error: String(error).slice(0, 500),
      }
      try {
        await this.hub.putJob(job.thread_id, job.id, body)
        this.remember(cancelId)
      } catch (e) {
        if (e.status === 409 || e.status === 404) this.remember(cancelId)
        else this.warnOnce(`job-answer-${cancelId}`, `could not answer a stop request (${e.message}); will retry`)
      }
    })
  }
}

export function newRunId() {
  return randomUUID()
}
