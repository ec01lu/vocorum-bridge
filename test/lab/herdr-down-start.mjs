// The real-Herdr "not up yet" case: the bridge starts against a Herdr socket
// that does not exist, must not crash or exit, and must keep looking. Run by
// test/lab/run-lab.sh before the lab Herdr session is provisioned.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bridge } from '../../src/bridge.js'
import { startThrowawayHub, makeHome } from '../helpers/hub.js'

const socketPath = process.argv[2]
if (!socketPath) {
  console.error('usage: herdr-down-start.mjs <missing-socket-path>')
  process.exit(2)
}
if (fs.existsSync(socketPath)) {
  console.error(`FAIL ${socketPath} already exists; this check needs a socket that is not up`)
  process.exit(1)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-lab-down-'))
const hub = await startThrowawayHub()
let bridge
try {
  const bot = await hub.mintBot('vocorum-bridge')
  const home = makeHome(root)
  const logs = []
  const cfg = {
    hub: { tokenFile: bot.file, guild: 'Home', stateDir: hub.root },
    herdr: { socket: socketPath, pollMs: 100, timeoutMs: 1000 },
    botEnv: {
      token: bot.secret,
      appId: bot.env.KIMAKI_GATEWAY_APP_ID,
      baseUrl: hub.api,
      gatewayUrl: hub.api.replace(/^http/, 'ws'),
    },
    homes: [
      {
        name: 'firstmate-home',
        path: home,
        firstmateChannel: 'firstmate',
        projectsFile: path.join(home, 'data', 'projects.md'),
        projectsDir: path.join(home, 'projects'),
        extraChannels: [],
      },
    ],
  }
  bridge = new Bridge(cfg, { log: (...a) => logs.push(a.join(' ')) })
  await bridge.start()
  assert.ok(logs.some((l) => /herdr socket not found yet/.test(l)), `expected a waiting line, got ${logs.join(' | ')}`)
  assert.equal(bridge.herdr, null)
  const channels = await bridge.hub.getChannels(bridge.guildId)
  assert.ok(channels.some((c) => c.name === 'alpha'), 'the layout was built without herdr')
  console.log('ok   the bridge starts and builds the layout while herdr is down')
  console.log('HERDR-DOWN START PASSED')
} finally {
  if (bridge) await bridge.stop().catch(() => {})
  await hub.stop().catch(() => {})
  fs.rmSync(root, { recursive: true, force: true })
}
