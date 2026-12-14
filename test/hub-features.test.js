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

const requests = []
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
