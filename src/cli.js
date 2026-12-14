#!/usr/bin/env node
// vocorum-bridge entry point: `start` (default) runs the service,
// `restructure` applies the one-time hub restructure, `doctor` prints what the
// bridge sees.
import { loadConfig, loadBotEnv, takeWarnings } from './config.js'
import { Bridge } from './bridge.js'
import { restructure, DEFAULT_REMOVE } from './restructure.js'
import { discoverSocket } from './herdr.js'

const argv = process.argv.slice(2)
const command = argv[0] === undefined || argv[0].startsWith('-') ? 'start' : argv[0]

function flag(name, short) {
  const i = argv.indexOf(name)
  if (i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) return argv[i + 1]
  const j = argv.indexOf(short)
  if (j >= 0 && argv[j + 1] !== undefined && !argv[j + 1].startsWith('-')) return argv[j + 1]
  return null
}

const configPath = flag('--config', '-c') || process.env.VOCORUM_BRIDGE_CONFIG || 'config/config.json'

function load() {
  const cfg = loadConfig(configPath)
  cfg.botEnv = loadBotEnv(cfg.hub.tokenFile)
  return cfg
}

async function main() {
  const log = (...a) => console.error('[vocorum-bridge]', ...a)
  const cfg = load()
  for (const w of [...(cfg.warnings || []), ...takeWarnings()]) log(`warning: ${w}`)

  if (command === 'restructure') {
    const dryRun = argv.includes('--dry-run')
    const backupDir = flag('--backup-dir', null)
    const confirm = argv.includes('--yes')
    const force = argv.includes('--force')
    const remove = []
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--remove' && argv[i + 1]) remove.push(...String(argv[i + 1]).split(','))
      if (argv[i].startsWith('--remove=')) remove.push(...argv[i].slice('--remove='.length).split(','))
    }
    const result = await restructure(cfg, {
      dryRun,
      backupDir,
      confirm,
      force,
      remove: remove.length ? remove.map((s) => s.trim()).filter(Boolean) : DEFAULT_REMOVE,
      log,
    })
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) process.exitCode = 1
    return
  }

  if (command === 'doctor') {
    await doctor(cfg, log)
    return
  }

  if (command !== 'start') {
    console.error(`unknown command: ${command}`)
    process.exit(2)
  }

  const bridge = new Bridge(cfg, { log })
  const stop = async () => {
    log('stopping')
    await bridge.stop()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  await bridge.start()
  log('bridge running')
}

async function doctor(cfg, log) {
  log(`config: ${configPath}`)
  log(`bot token: ${cfg.botEnv.token.split(':')[0].slice(0, 8)}… (client id only)`)
  log(`homes: ${cfg.homes.map((h) => `${h.name} (machine ${h.machine}, ${h.path})`).join(', ') || '(none)'}`)
  const socket = discoverSocket(cfg)
  log(`herdr socket: ${socket ?? 'not found (sends are disabled until it appears; the bridge retries)'}`)
  try {
    const bridge = new Bridge(cfg, { log })
    await bridge.connectHub()
    log(`hub ok: guild ${bridge.guildId} owner ${bridge.ownerId}`)
    const herdr = await bridge.connectHerdr()
    if (herdr) {
      const panes = await herdr.paneList()
      for (const home of cfg.homes) {
        const pane = panes.find((p) => p.agent && [p.cwd, p.foreground_cwd].filter(Boolean).some((d) => String(d).replace(/\/+$/, '') === home.path.replace(/\/+$/, '')))
        log(`  ${home.name}: firstmate pane ${pane ? `${pane.pane_id} (${pane.agent})` : 'NOT FOUND'}`)
      }
      herdr.close()
    }
    const channels = await bridge.hub.getChannels(bridge.guildId)
    for (const c of channels) {
      log(`  ${c.type === 4 ? 'CAT ' : c.type === 2 ? 'VOICE' : c.type === 11 || c.type === 12 ? 'THREAD' : 'TEXT '} ${c.name} (${c.id}) parent=${c.parent_id ?? '-'}`)
    }
    await bridge.stop()
  } catch (e) {
    log(`error: ${e.message}`)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error('[vocorum-bridge]', e.message || e)
  if (e?.stack && process.env.VOCORUM_BRIDGE_DEBUG) console.error(e.stack)
  process.exit(1)
})
