// The newer hub's bot protocol, piece by piece, against a small stand-in hub:
// the /hub/hello opt-in, send-once nonces, delivery acknowledgements,
// activity reports and the machine mapping. The real routes are also exercised
// against a throwaway hub built from the hub checkout (see README).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../src/bridge.js'
import { VocorumHub } from '../src/hub.js'
import { loadConfig } from '../src/config.js'
import { screen } from './helpers/fake-herdr.js'

const requests = []
const messages = new Map()
let messageCount = 0
let server
let baseUrl

before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      requests.push({ method: req.method, url: req.url, body })
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(value === undefined ? '' : JSON.stringify(value))
      }
      if (req.url === '/hub/hello' && req.method === 'POST') {
        const known = ['send-once', 'delivery-v1', 'activity-v1'].filter((f) => body.features.includes(f))
        return send(200, { features: known, limits: { message: null }, activityEpoch: known.includes('activity-v1') ? 'epoch-1' : undefined })
      }
      if (req.url === '/hub/activity' && req.method === 'PUT') return send(200, { seq: body.seq })
      if (/^\/api\/v10\/channels\/\d+\/messages$/.test(req.url) && req.method === 'POST') {
        const key = body.enforce_nonce === true && body.nonce ? String(body.nonce) : null
        if (key && messages.has(key)) return send(200, { id: messages.get(key), duplicate: true })
        const id = `message-${++messageCount}`
        if (key) messages.set(key, id)
        return send(200, { id, content: body.content })
      }
      return send(404, { message: 'Not found' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
})

function makeBridge(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-features-'))
  const cfg = { hub: { stateDir: root }, herdr: { pollMs: 1000 }, homes: [], ...overrides }
  return new Bridge(cfg, { log: () => {} })
}

function homeState(overrides = {}) {
  return {
    home: { name: 'h', path: '/tmp/home' },
    channels: new Map([['222', { name: 'project', kind: 'project', thread: 'a thread', parentId: '111' }]]),
    cursors: new Map(),
    pending: [],
    queues: new Map(),
    verbosity: new Map(),
    typingAt: new Map(),
    bannered: new Set(),
    workers: new Map(),
    lastConversationByChannel: new Map(),
    firstmatePane: { pane_id: 'p1', agent_status: 'idle' },
    sessionId: 'sess-1',
    turn: null,
    currentChannelId: null,
    lastChannelId: null,
    awaiting: null,
    waiting: null,
    ...overrides,
  }
}

function herdrStub() {
  return {
    prompts: [],
    async agentRead() {
      return screen()
    },
    async agentPrompt(pane, text) {
      this.prompts.push({ pane, text })
    },
    async agentSendKeys() {},
  }
}

function gatedHerdr() {
  const herdr = herdrStub()
  let release
  const gate = new Promise((r) => {
    release = r
  })
  herdr.agentPrompt = async (pane, text) => {
    herdr.prompts.push({ pane, text })
    await gate
  }
  return { herdr, release: () => release() }
}

test('hello is a machine route at the root, not a Discord one, and answers the features the hub knows', async () => {
  requests.length = 0
  const hub = new VocorumHub({ token: '1:secret', baseUrl })
  const answer = await hub.hello(['send-once', 'delivery-v1', 'activity-v1', 'not-a-feature'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/hub/hello')
  assert.deepEqual(requests[0].body, { features: ['send-once', 'delivery-v1', 'activity-v1', 'not-a-feature'] })
  assert.deepEqual(answer.features, ['send-once', 'delivery-v1', 'activity-v1'])
  assert.equal(answer.activityEpoch, 'epoch-1')
})

test('the bridge keeps only the features the hub names, and none when the route is missing', async () => {
  const bridge = makeBridge()
  bridge.hub = { hello: async () => ({ features: ['delivery-v1'], limits: { message: null } }) }
  await bridge.sayHello()
  assert.deepEqual([...bridge.hubCaps.features], ['delivery-v1'])
  assert.equal(bridge.hubCaps.activityEpoch, null)

  bridge.hub = {
    hello: async () => {
      const e = new Error('vocorum REST POST /hub/hello: 404 Not found')
      e.status = 404
      throw e
    },
  }
  await assert.doesNotReject(() => bridge.sayHello())
  assert.equal(bridge.hubCaps.features.size, 0)
})

test('every send carries a nonce with enforce_nonce, and the same nonce posts once', async () => {
  requests.length = 0
  const hub = new VocorumHub({ token: '1:secret', baseUrl })
  hub.sendOnce = true
  const first = await hub.sendMessage('123', 'hello')
  const second = await hub.sendMessage('123', 'hello again')
  assert.notEqual(first.id, second.id)
  assert.equal(requests[0].body.enforce_nonce, true)
  assert.match(requests[0].body.nonce, /^[A-Za-z0-9_-]{1,25}$/)
  assert.notEqual(requests[0].body.nonce, requests[1].body.nonce)

  const once = await hub.sendMessage('123', 'retry me', { nonce: 'a-fixed-nonce' })
  const again = await hub.sendMessage('123', 'retry me', { nonce: 'a-fixed-nonce' })
  assert.equal(once.id, again.id)
  assert.equal(again.duplicate, true)
})

test('an older hub gets a plain body, with no nonce and no enforce_nonce', async () => {
  requests.length = 0
  const hub = new VocorumHub({ token: '1:secret', baseUrl })
  await hub.sendMessage('123', 'hello')
  assert.equal(requests[0].body.content, 'hello')
  assert.equal(requests[0].body.nonce, undefined)
  assert.equal(requests[0].body.enforce_nonce, undefined)
})

test('the bridge sends a nonce only after the hub names send-once', async () => {
  requests.length = 0
  const bridge = makeBridge()
  bridge.hub = new VocorumHub({ token: '1:secret', baseUrl })
  bridge.broker = async () => '123'
  bridge.hub.hello = async () => ({ features: [] })
  await bridge.sayHello()
  await bridge.post({}, '123', 'before hello')
  assert.equal(requests.at(-1).body.nonce, undefined)
  assert.equal(requests.at(-1).body.enforce_nonce, undefined)

  bridge.hub.hello = async () => ({ features: ['send-once'] })
  await bridge.sayHello()
  await bridge.post({}, '123', 'after hello')
  assert.match(requests.at(-1).body.nonce, /^[A-Za-z0-9_-]{1,25}$/)
  assert.equal(requests.at(-1).body.enforce_nonce, true)
})

test('a post held in the outbox retries with its first nonce', async () => {
  const bridge = makeBridge()
  bridge.hubCaps = { features: new Set(['send-once']), activityEpoch: null }
  const nonces = []
  let fail = true
  bridge.hub = {
    sendMessage: async (_channel, _content, { nonce }) => {
      nonces.push(nonce)
      if (fail) {
        fail = false
        throw new Error('the answer was lost')
      }
      return { id: 'm1' }
    },
  }
  bridge.broker = async () => '123'
  await bridge.post({}, '123', 'hello')
  assert.equal(bridge.outbox.length, 1)
  assert.equal(nonces.length, 1)
  await bridge.flushOutbox()
  assert.equal(bridge.outbox.length, 0)
  assert.deepEqual(nonces, [nonces[0], nonces[0]])
})

test('an outbox entry made before hello retries without a nonce', async () => {
  const bridge = makeBridge()
  const options = []
  let fail = true
  bridge.hub = {
    sendMessage: async (_channel, _content, opts) => {
      options.push(opts)
      if (fail) {
        fail = false
        throw new Error('the answer was lost')
      }
      return { id: 'm1' }
    },
  }
  bridge.broker = async () => '123'
  await bridge.post({}, '123', 'hello')
  assert.equal(bridge.outbox[0].nonce, null)
  await bridge.flushOutbox()
  assert.deepEqual(options.map((o) => o.nonce), [null, null])
})

test('a reply held in the outbox keeps its reply link, and survives a long hub outage', async () => {
  const bridge = makeBridge()
  const sent = []
  let up = false
  bridge.hub = {
    sendMessage: async (_channel, _content, opts) => {
      sent.push(opts)
      if (!up) throw new Error('fetch failed')
      return { id: 'm1' }
    },
  }
  bridge.broker = async () => '123'
  await bridge.post({}, '123', 'Queued at position 1', { replyTo: '555' })
  assert.equal(sent[0].replyTo, '555')
  // Several minutes of polls with the hub away: nothing is dropped for being slow.
  for (let i = 0; i < 150; i++) await bridge.flushOutbox()
  assert.equal(bridge.outbox.length, 1, 'still held')
  up = true
  await bridge.flushOutbox()
  assert.equal(bridge.outbox.length, 0)
  assert.equal(sent.at(-1).replyTo, '555', 'the reply link survived the retry')

  // A hub that refuses the post for good (a message it will not take) is not asked for ever.
  let refused = 0
  bridge.hub.sendMessage = async () => {
    refused += 1
    const e = new Error('400 bad request')
    e.status = 400
    throw e
  }
  bridge.outbox.push({ channelId: '123', content: 'no', nonce: null, flags: 4, attempts: 0, at: Date.now() })
  for (let i = 0; i < 150; i++) await bridge.flushOutbox()
  assert.equal(bridge.outbox.length, 0)
  assert.ok(refused <= 101)
})

test('homes[].machine maps a home to the hub machine, defaulting to the category name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-machine-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const file = path.join(root, 'config.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      homes: [
        { name: 'firstmate', path: home },
        { name: 'devmate-test', path: home, machine: 'vocorum-bridge' },
      ],
    }),
  )
  const cfg = loadConfig(file)
  assert.equal(cfg.homes[0].name, 'firstmate')
  assert.equal(cfg.homes[0].machine, 'firstmate')
  assert.equal(cfg.homes[1].name, 'devmate-test')
  assert.equal(cfg.homes[1].machine, 'vocorum-bridge')
})

test('an obligation is answered once, with the outcome the bridge took', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.hub = {
    ackDelivery: async (key, body) => {
      acks.push({ key, body })
      return { id: key, revision: body.revision, state: body.outcome }
    },
  }
  const m = { id: '111', channel_id: '222' }
  await bridge.settleObligation(m, { id: 'ob-1', revision: 2 }, { outcome: 'accepted', sessionId: 'sess-1' })
  assert.equal(acks.length, 1)
  assert.equal(acks[0].key, 'ob-1')
  assert.deepEqual(acks[0].body, {
    messageId: '111',
    threadId: '222',
    sessionId: 'sess-1',
    revision: 2,
    outcome: 'accepted',
  })
  // The hub gives the same revision again: the saved answer is enough.
  await bridge.settleObligation(m, { id: 'ob-1', revision: 2 }, { outcome: 'accepted' })
  assert.equal(acks.length, 1)
})

test('a refused message is answered undelivered, in one line, and a lost answer is retried', async () => {
  const bridge = makeBridge()
  const acks = []
  let fail = true
  bridge.hub = {
    ackDelivery: async (key, body) => {
      if (fail) {
        fail = false
        throw new Error('hub unreachable')
      }
      acks.push({ key, body })
      return { id: key, revision: body.revision, state: 'failed' }
    },
  }
  const m = { id: '111', channel_id: '222' }
  await bridge.settleObligation(m, { id: 'ob-2', revision: 1 }, { outcome: 'undelivered', reason: 'firstmate\nis   blocked' })
  const receipt = bridge.deliveryReceipts.get('ob-2')
  assert.equal(receipt.acked, false)
  assert.equal(receipt.reason, 'firstmate is blocked')
  assert.equal(acks.length, 0)
  bridge.lastAckFlush = 0
  await bridge.flushDeliveryAcks()
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'undelivered')
  assert.equal(acks[0].body.reason, 'firstmate is blocked')
})

test('a receipt survives a restart, so a re-given message is not delivered twice', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-receipts-'))
  const cfg = { hub: { stateDir: root }, herdr: {}, homes: [] }
  const first = new Bridge(cfg, { log: () => {} })
  first.hub = { ackDelivery: async (key, body) => ({ id: key, revision: body.revision, state: 'accepted' }) }
  await first.settleObligation({ id: '111', channel_id: '222' }, { id: 'ob-3', revision: 1 }, { outcome: 'accepted' })
  first.saveState()

  const second = new Bridge(cfg, { log: () => {} })
  assert.equal(second.loadState(), false) // no homes saved, but receipts are
  assert.equal(second.deliveryReceipts.get('ob-3')?.acked, true)
})

test('a person message in a read-only channel is settled as undelivered', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.hub = {
    ackDelivery: async (key, body) => {
      acks.push({ key, body })
      return { id: key, revision: body.revision, state: 'failed' }
    },
  }
  bridge.homes.set('h', homeState({ channels: new Map([['222', { name: 'knowledge', kind: 'knowledge' }]]) }))
  await bridge.onMessage({
    id: '111',
    channel_id: '222',
    author: { id: '999', bot: false },
    type: 0,
    content: 'hello',
    obligation: { id: 'ob-4', revision: 1 },
  })
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'undelivered')
  assert.match(acks[0].body.reason, /read-only/)
})

test('activity is a complete set from the real turn state: running, waiting and workers', () => {
  const bridge = makeBridge()
  bridge.homes.set('busy', {
    home: { name: 'busy' },
    turn: { channelId: '333', startedAt: 1764500000000 },
    currentChannelId: '333',
    awaiting: null,
    waiting: null,
    firstmatePane: { agent_status: 'working' },
    workers: new Map(),
    lastConversationByChannel: new Map(),
  })
  bridge.homes.set('blocked', {
    home: { name: 'blocked' },
    turn: null,
    currentChannelId: null,
    awaiting: null,
    waiting: { channelId: '444' },
    firstmatePane: { agent_status: 'blocked' },
    workers: new Map(),
    lastConversationByChannel: new Map(),
  })
  bridge.homes.set('workers', {
    home: { name: 'workers' },
    turn: null,
    currentChannelId: null,
    awaiting: null,
    waiting: null,
    firstmatePane: { agent_status: 'idle' },
    workers: new Map([['w1', { channelId: '555' }]]),
    lastConversationByChannel: new Map([['555', '666']]),
  })
  const threads = bridge.activityThreads()
  assert.deepEqual(threads, [
    { id: '333', running: true, workers: false, waiting: false, startedAt: 1764500000000 },
    { id: '444', running: false, workers: false, waiting: true },
    { id: '666', running: false, workers: true, waiting: false },
  ])
})

test('activity reports carry the hello epoch and a rising seq, and stop without one', async () => {
  const bridge = makeBridge()
  const reports = []
  bridge.hub = {
    reportActivity: async (body) => {
      reports.push(body)
      return { seq: body.seq }
    },
  }
  bridge.hubCaps = { features: new Set(['activity-v1']), activityEpoch: 'epoch-1' }
  await bridge.reportActivity()
  await bridge.reportActivity()
  assert.equal(reports.length, 2)
  assert.equal(reports[0].epoch, 'epoch-1')
  assert.deepEqual([reports[0].seq, reports[1].seq], [1, 2])
  assert.deepEqual(reports[0].threads, [])

  // An older hub: no activity feature, or no epoch, means no report at all.
  bridge.hubCaps = { features: new Set(), activityEpoch: null }
  await bridge.reportActivity()
  assert.equal(reports.length, 2)
})

test('a re-given message with a saved receipt is answered again, not delivered twice', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-regive-'))
  const cfg = { hub: { stateDir: root }, herdr: {}, homes: [] }
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-1', revision: 1 } }

  const first = new Bridge(cfg, { log: () => {} })
  first.ownerId = '999'
  first.herdr = herdrStub()
  first.hub = { typing: async () => {}, ackDelivery: async () => { throw new Error('hub unreachable') } }
  first.homes.set('h', homeState())
  await first.onMessage(m)
  assert.equal(first.herdr.prompts.length, 1)
  assert.equal(first.deliveryReceipts.get('ob-1')?.acked, false)

  // Restart: the seen set is gone, the receipt was saved before the ack.
  const second = new Bridge(cfg, { log: () => {} })
  assert.equal(second.loadState(), true)
  const acks = []
  second.ownerId = '999'
  second.herdr = herdrStub()
  second.hub = { typing: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  second.homes.set('h', homeState())
  await second.onMessage(m)
  assert.equal(second.herdr.prompts.length, 0, 'the saved receipt keeps it from being typed twice')
  assert.equal(acks.length, 1)
  assert.equal(acks[0].key, 'ob-1')
  assert.equal(acks[0].body.outcome, 'accepted')
})

test('an already-taken message reports its recorded outcome, not a blanket accepted', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = { typing: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  bridge.homes.set('h', homeState({ channels: new Map([['222', { name: 'knowledge', kind: 'knowledge' }]]) }))
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-old', revision: 1 } }
  await bridge.onMessage(m)
  assert.equal(acks[0].body.outcome, 'undelivered')
  // The same message under a new obligation: the first answer is the record.
  await bridge.onMessage({ ...m, obligation: { id: 'ob-new', revision: 1 } })
  assert.equal(acks.length, 2)
  assert.equal(acks[1].body.outcome, 'undelivered')
})

test('a held prompt is not acknowledged until it is typed', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = { typing: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  const st = homeState({ turn: { channelId: '333', startedAt: 1 }, currentChannelId: '333' })
  bridge.homes.set('h', st)
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-held', revision: 1 } }

  await bridge.onMessage(m)
  assert.equal(acks.length, 0, 'a merely held prompt is not answered yet')
  assert.equal(st.pending.length, 1)
  assert.equal(st.pending[0].obligation.id, 'ob-held')

  st.turn = null
  st.currentChannelId = null
  await bridge.pumpPending(st)
  assert.equal(bridge.herdr.prompts.length, 1)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'accepted')
  assert.equal(acks[0].body.revision, 1)
})

test('a newer revision replaces the waiting copy of the same message', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    editMessage: async () => {},
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ turn: { channelId: '333', startedAt: 1 }, currentChannelId: '333' })
  bridge.homes.set('h', st)
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0 }
  await bridge.onMessage({ ...m, content: 'first', obligation: { id: 'ob-1', revision: 1 } })
  assert.equal(st.pending.length, 1)
  await bridge.onMessage({ ...m, content: 'second', obligation: { id: 'ob-1', revision: 2 } })
  assert.equal(st.pending.length, 1, 'only the newer revision waits')
  assert.equal(st.pending[0].obligation.revision, 2)
  assert.equal(st.pending[0].text, 'second')

  st.turn = null
  st.currentChannelId = null
  await bridge.pumpPending(st)
  assert.equal(bridge.herdr.prompts.length, 1)
  assert.match(bridge.herdr.prompts[0].text, /second$/)
})

test('a pending prompt whose thread is gone answers undelivered instead of vanishing', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    getChannel: async () => { throw new Error('Unknown Channel') },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ channels: new Map() })
  st.pending.push({ channelId: '999', text: 'hello', files: [], messageId: '111', obligation: { id: 'ob-2', revision: 1 } })
  bridge.homes.set('h', st)
  await bridge.pumpPending(st)
  assert.equal(st.pending.length, 0)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'undelivered')
  assert.match(acks[0].body.reason, /no longer available/)
})

test('aborting a held prompt answers its obligation undelivered', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.hub = { ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  const st = homeState()
  st.pending.push({ channelId: '222', text: 'hello', files: [], messageId: '111', obligation: { id: 'ob-3', revision: 1 } })
  bridge.homes.set('h', st)
  const out = await bridge.abortConversation(st, '222')
  assert.deepEqual(out.cleared, ['hello'])
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'undelivered')
  assert.match(acks[0].body.reason, /aborted/)
})

test('a newer revision leaves the queued copy of the same message where it is, and is answered with the saved outcome', async () => {
  const bridge = makeBridge()
  const edits = []
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    editMessage: async (channelId, id, content) => { edits.push({ channelId, id, content }) },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ turn: { channelId: '333' }, currentChannelId: '333' })
  st.queues.set('222', [{ id: 'q1', text: 'first', messageId: '111', files: [], ackId: 'ack-1' }])
  bridge.homes.set('h', st)
  bridge.deliveryReceipts.set('ob-1', { messageId: '111', threadId: '222', sessionId: 'sess-1', revision: 1, outcome: 'accepted', acked: true })
  await bridge.onMessage({ id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'second', obligation: { id: 'ob-1', revision: 2 } })
  assert.deepEqual(st.queues.get('222').map((i) => i.id), ['q1'])
  assert.deepEqual(edits, [])
  assert.equal(bridge.herdr.prompts.length, 0)
  assert.deepEqual(acks.map((a) => [a.body.revision, a.body.outcome]), [[2, 'accepted']])
})

test('an obligation copy of a message already queued keeps the queue order and its ack, and is answered accepted', async () => {
  const bridge = makeBridge()
  const edits = []
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    editMessage: async (channelId, id, content) => { edits.push({ channelId, id, content }) },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ turn: { channelId: '333' }, currentChannelId: '333' })
  st.queues.set('222', [
    { id: 'qa', text: 'a', messageId: '110', files: [], ackId: 'ack-a' },
    { id: 'qm', text: 'm', messageId: '111', files: [], ackId: 'ack-m' },
    { id: 'qb', text: 'b', messageId: '112', files: [], ackId: 'ack-b' },
  ])
  bridge.homes.set('h', st)
  // The plain gateway take of the message queued it and was answered accepted.
  bridge.markSeen('111')
  bridge.plainTakes.set('111', Promise.resolve({ outcome: 'accepted', sessionId: 'sess-1' }))
  await bridge.onMessage({ id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'm', obligation: { id: 'ob-1', revision: 0 } })
  assert.deepEqual(st.queues.get('222').map((i) => i.id), ['qa', 'qm', 'qb'])
  assert.deepEqual(edits, [])
  assert.deepEqual(acks.map((a) => [a.body.messageId, a.body.revision, a.body.outcome]), [['111', 0, 'accepted']])
})

test('after a restart, an obligation copy of a message still in the persisted queue does not queue it again', async () => {
  const bridge = makeBridge()
  const edits = []
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    sendMessage: async () => ({ id: 'new-ack' }),
    reportQueue: async () => {},
    editMessage: async (channelId, id, content) => { edits.push({ channelId, id, content }) },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ turn: { channelId: '333' }, currentChannelId: '333' })
  st.queues.set('222', [
    { id: 'qa', text: 'a', messageId: '110', files: [], ackId: 'ack-a' },
    { id: 'qm', text: 'm', messageId: '111', files: [], ackId: 'ack-m' },
  ])
  bridge.homes.set('h', st)
  assert.equal(bridge.seen.has('111'), false)
  assert.equal(bridge.plainTakes.has('111'), false)
  await bridge.onMessage({ id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'm', obligation: { id: 'ob-1', revision: 0 } })
  assert.deepEqual(st.queues.get('222').map((i) => i.id), ['qa', 'qm'])
  assert.deepEqual(edits, [])
  assert.equal(bridge.herdr.prompts.length, 0)
  assert.deepEqual(acks.map((a) => [a.body.messageId, a.body.revision, a.body.outcome]), [['111', 0, 'accepted']])
})

test('an obligation copy that arrives while the first plain take ends in a retry is not answered', async () => {
  const bridge = makeBridge()
  const acks = []
  let release
  const gate = new Promise((r) => {
    release = r
  })
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    getChannel: async () => {
      await gate
      throw new Error('temporary failure')
    },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  bridge.homes.set('h', homeState({ channels: new Map() }))
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello' }
  const first = bridge.onMessage(m)
  await new Promise((r) => setImmediate(r))
  const second = bridge.onMessage({ ...m, obligation: { id: 'ob-1', revision: 1 } })
  await new Promise((r) => setImmediate(r))
  release()
  await Promise.all([first, second])
  assert.equal(acks.length, 0, 'a retry is no answer: the hub gives the message again')
  assert.equal(bridge.deliveryReceipts.size, 0)
  assert.equal(bridge.herdr.prompts.length, 0)
  assert.equal(bridge.seen.has('111'), false)
})

test('a second copy of a message answers nothing while the first take runs', async () => {
  const bridge = makeBridge()
  const acks = []
  const { herdr, release } = gatedHerdr()
  bridge.ownerId = '999'
  bridge.herdr = herdr
  bridge.hub = { typing: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  bridge.homes.set('h', homeState())
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-1', revision: 1 } }
  const first = bridge.onMessage(m)
  await new Promise((r) => setImmediate(r))
  await bridge.onMessage({ ...m })
  assert.equal(acks.length, 0, 'no answer while the take is in flight')
  release()
  await first
  assert.equal(herdr.prompts.length, 1)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'accepted')
})

test('a message taken before the bridge is ready is retried, not answered undelivered', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.herdr = herdrStub()
  bridge.hub = { typing: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  bridge.homes.set('h', homeState())
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-1', revision: 1 } }
  await bridge.onMessage(m)
  assert.equal(acks.length, 0)
  assert.equal(bridge.deliveryReceipts.size, 0)
  assert.equal(bridge.seen.has('111'), false)

  bridge.ownerId = '999'
  await bridge.onMessage(m)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'accepted')
})

test('a message for a channel that cannot be resolved yet is retried, not answered', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = {
    typing: async () => {},
    getChannel: async () => { throw new Error('temporary failure') },
    ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } },
  }
  const st = homeState({ channels: new Map() })
  bridge.homes.set('h', st)
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello', obligation: { id: 'ob-1', revision: 1 } }
  await bridge.onMessage(m)
  assert.equal(acks.length, 0)
  assert.equal(bridge.deliveryReceipts.size, 0)
  assert.equal(bridge.seen.has('111'), false)

  st.channels.set('222', { name: 'project', kind: 'project', thread: 'a thread', parentId: '111' })
  await bridge.onMessage(m)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'accepted')
})

test('a newer revision of a message that was already typed is answered, not typed again', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = { typing: async () => {}, editMessage: async () => {}, ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  bridge.homes.set('h', homeState())
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello' }
  await bridge.onMessage({ ...m, obligation: { id: 'ob-1', revision: 1 } })
  assert.equal(bridge.herdr.prompts.length, 1)
  // A fenced reassignment back to this machine: same id, revision + 1.
  await bridge.onMessage({ ...m, obligation: { id: 'ob-1', revision: 2 } })
  assert.equal(bridge.herdr.prompts.length, 1, 'the prompt is typed once')
  assert.deepEqual(acks.map((a) => [a.body.revision, a.body.outcome]), [[1, 'accepted'], [2, 'accepted']])
  // Another message, a later revision that skips one.
  const st = homeState({ queues: new Map() })
  bridge.homes.set('h', st)
  await bridge.onMessage({ ...m, id: '112', obligation: { id: 'ob-2', revision: 1 } })
  const typed = bridge.herdr.prompts.length
  await bridge.onMessage({ ...m, id: '112', obligation: { id: 'ob-2', revision: 3 } })
  assert.equal(bridge.herdr.prompts.length, typed)
  assert.deepEqual(acks.at(-1).body, { messageId: '112', threadId: '222', sessionId: 'sess-1', revision: 3, outcome: 'accepted' })
})

test('a message taken with no obligation and later given with one is answered with how it went', async () => {
  const bridge = makeBridge()
  const acks = []
  bridge.ownerId = '999'
  bridge.herdr = herdrStub()
  bridge.hub = { typing: async () => {}, post: async () => {}, sendMessage: async () => ({ id: 'e1' }), ackDelivery: async (key, body) => { acks.push({ key, body }); return { id: key } } }
  bridge.homes.set('h', homeState())
  const m = { id: '111', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'hello' }
  await bridge.onMessage(m)
  assert.equal(bridge.herdr.prompts.length, 1)
  await bridge.onMessage({ ...m, obligation: { id: 'ob-1', revision: 1 } })
  assert.equal(bridge.herdr.prompts.length, 1, 'typed once')
  assert.equal(acks.length, 1)
  assert.equal(acks[0].body.outcome, 'accepted')

  // A plain take that was refused stays refused when the obligation arrives.
  bridge.herdr.agentRead = async () => screen({ draft: 'half a thought' })
  const n = { ...m, id: '113' }
  await bridge.onMessage(n)
  assert.equal(bridge.herdr.prompts.length, 1)
  await bridge.onMessage({ ...n, obligation: { id: 'ob-2', revision: 1 } })
  assert.equal(acks.at(-1).body.outcome, 'undelivered')
  assert.match(acks.at(-1).body.reason, /unsent text/)
})

test('the `. queue` suffix is not typed or used in a thread name, however the message was queued', async () => {
  const bridge = makeBridge()
  bridge.ownerId = '999'
  bridge.metaState = 'no'
  bridge.herdr = herdrStub()
  const names = []
  bridge.hub = {
    typing: async () => {},
    sendMessage: async () => ({ id: 'p1' }),
    reportQueue: async () => {},
    createThreadFromMessage: async (_channel, _id, name) => {
      names.push(name)
      return { id: '333', name }
    },
    addThreadMember: async () => {},
  }
  bridge.broker = async (_st, id) => id
  const st = homeState({ channels: new Map([['222', { name: 'project', kind: 'project', thread: 'a thread', parentId: '111' }], ['111', { name: 'project', kind: 'project' }]]), turn: { channelId: '222' }, currentChannelId: '222' })
  bridge.homes.set('h', st)
  // The app's own Queue choice, in a thread that is running: the text is the person's, without the suffix.
  await bridge.onMessage({ id: '10', channel_id: '222', author: { id: '999', bot: false }, type: 0, content: 'do it. queue', delivery: 'queue' })
  assert.equal(st.queues.get('222')[0].text, 'do it')
  // A channel message that ends the same way opens a thread named, and typed, without it.
  st.turn = null
  st.currentChannelId = null
  await bridge.onMessage({ id: '11', channel_id: '111', author: { id: '999', bot: false }, type: 0, content: 'channel task. queue' })
  assert.deepEqual(names, ['channel task'])
  assert.match(bridge.herdr.prompts.at(-1).text, /\nchannel task$/)
})
