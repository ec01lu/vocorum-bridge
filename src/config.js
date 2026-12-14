// Config loading and validation for the vocorum bridge.
//
// The bridge is configured by one JSON file. Paths under a home are resolved
// against that home; a leading "~" in a path is the current user's home.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const warnings = []
export function takeWarnings() {
  const out = warnings.slice()
  warnings.length = 0
  return out
}
function cfgWarning(message) {
  warnings.push(message)
}

export function expandHome(p) {
  if (typeof p !== 'string') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

export function defaultConfig() {
  return {
    hub: {
      tokenFile: '~/.vocorum/vocorum-bridge.env',
      guild: null,
      gatewayUrl: null,
      baseUrl: null,
      stateDir: null,
    },
    herdr: {
      socket: null,
      pollMs: 1000,
      reconcileMs: 30000,
    },
    // Where the footer's context percentage comes from. null uses
    // PI_CODING_AGENT_DIR, then ~/.pi/agent.
    pi: {
      agentDir: null,
    },
    homes: [],
  }
}

const HOME_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,90}$/

export function resolveHome(home, index = 0) {
  const where = `homes[${index}]`
  if (!home || typeof home !== 'object') throw new Error(`${where} is not an object`)
  const h = { ...home }
  if (typeof h.name !== 'string' || !HOME_NAME_RE.test(h.name)) {
    throw new Error(`${where}.name must be a lowercase channel name (a-z, 0-9, ., _, -), got ${JSON.stringify(h.name)}`)
  }
  if (typeof h.path !== 'string' || !h.path.trim()) {
    throw new Error(`${where}.path is required (the firstmate home's directory)`)
  }
  h.path = expandHome(h.path)
  if (!path.isAbsolute(h.path)) h.path = path.resolve(h.path)
  if (!fs.existsSync(h.path) || !fs.statSync(h.path).isDirectory()) {
    throw new Error(`${where}.path is not a directory: ${h.path}`)
  }
  if (h.projectsFile) h.projectsFile = path.resolve(h.path, expandHome(h.projectsFile))
  if (h.projectsDir) h.projectsDir = path.resolve(h.path, expandHome(h.projectsDir))
  h.firstmateChannel = h.firstmateChannel || 'firstmate'
  // The hub machine this home is. The category keeps the home's name, so
  // when they differ the hub cannot read the machine from the category alone;
  // this is the bridge's own record of it (and what it reports as).
  if (h.machine === undefined || h.machine === null || h.machine === '') h.machine = h.name
  if (typeof h.machine !== 'string' || !h.machine.trim() || h.machine.length > 64 || /[\x00-\x1f\x7f]/.test(h.machine)) {
    throw new Error(`${where}.machine must be a machine name of 1 to 64 characters, got ${JSON.stringify(h.machine)}`)
  }
  h.machine = h.machine.trim()
  if (typeof h.firstmateChannel !== 'string' || !HOME_NAME_RE.test(h.firstmateChannel)) {
    throw new Error(`${where}.firstmateChannel must be a lowercase channel name, got ${JSON.stringify(h.firstmateChannel)}`)
  }
  if (!Array.isArray(h.extraChannels)) h.extraChannels = []
  h.extraChannels = h.extraChannels.map((c, i) => {
    if (!c || typeof c.name !== 'string' || !HOME_NAME_RE.test(c.name)) {
      throw new Error(`${where}.extraChannels[${i}].name must be a lowercase channel name`)
    }
    if (c.folder !== undefined && c.folder !== null && typeof c.folder !== 'string') {
      throw new Error(`${where}.extraChannels[${i}].folder must be a path string`)
    }
    return { ...c, folder: c.folder ? path.resolve(expandHome(c.folder)) : null }
  })
  const seen = new Set()
  for (const c of h.extraChannels) {
    if (seen.has(c.name)) throw new Error(`${where}.extraChannels has a duplicate name: ${c.name}`)
    seen.add(c.name)
  }
  return h
}

export function loadConfig(file) {
  const f = expandHome(file)
  if (!fs.existsSync(f)) {
    throw new Error(`config not found: ${f}`)
  }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch (e) {
    throw new Error(`config is not valid JSON: ${f} (${e.message})`)
  }
  const cfg = { ...defaultConfig(), ...raw }
  cfg.hub = { ...defaultConfig().hub, ...(raw.hub || {}) }
  cfg.herdr = { ...defaultConfig().herdr, ...(raw.herdr || {}) }
  cfg.pi = { ...defaultConfig().pi, ...(raw.pi || {}) }
  cfg.hub.tokenFile = expandHome(cfg.hub.tokenFile)
  if (cfg.hub.stateDir) cfg.hub.stateDir = expandHome(cfg.hub.stateDir)
  if (cfg.herdr.socket) cfg.herdr.socket = expandHome(cfg.herdr.socket)
  if (cfg.pi.agentDir) cfg.pi.agentDir = expandHome(cfg.pi.agentDir)
  if (!Array.isArray(cfg.homes)) throw new Error('homes must be a list')
  if (cfg.homes.length === 0) cfg.warnings = ['no homes configured: the bridge will not create or mirror anything']
  cfg.homes = cfg.homes.map(resolveHome)
  const names = new Set()
  for (const h of cfg.homes) {
    if (names.has(h.name)) throw new Error(`two homes use the name ${h.name}; category names must be unique`)
    names.add(h.name)
    if (/^[a-z0-9][a-z0-9._-]*$/.test(h.firstmateChannel) === false) throw new Error(`bad firstmateChannel in home ${h.name}`)
    for (const c of h.extraChannels) {
      if (RESERVED_HOME_CHANNELS.has(c.name)) throw new Error(`home ${h.name}: extraChannels cannot use the reserved name ${c.name}`)
    }
  }
  return cfg
}

const RESERVED_HOME_CHANNELS = new Set(['firstmate', 'knowledge'])

// The bot login the hub's CLI mints (`vocorum bots add ... --out FILE`).
// vocorum always writes Kimaki-named variables regardless of the bot name,
// so read those names and expose them under bridge names.
export function loadBotEnv(tokenFile) {
  const f = expandHome(tokenFile)
  if (!fs.existsSync(f)) {
    throw new Error(`bot token file not found: ${f} (mint it with: vocorum bots add <name> --out ${f})`)
  }
  const text = fs.readFileSync(f, 'utf8')
  const env = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (!m) continue
    env[m[1]] = m[2].trim()
  }
  const token = (env.KIMAKI_BOT_TOKEN || '').trim()
  if (!token || !token.includes(':')) {
    throw new Error(`bot token file ${f} has no KIMAKI_BOT_TOKEN=clientId:secret (one key=value per line, Unix newlines)`)
  }
  try {
    const mode = fs.statSync(f).mode & 0o777
    if (mode & 0o077) {
      cfgWarning(`bot token file ${f} is mode ${mode.toString(8)}; it should be 0600`)
    }
  } catch {}
  const gatewayUrl = env.KIMAKI_GATEWAY_PROXY_URL || 'ws://127.0.0.1:47100'
  const baseUrl = gatewayUrl.replace(/^ws/, 'http')
  return {
    token,
    appId: env.KIMAKI_GATEWAY_APP_ID || null,
    gatewayUrl,
    baseUrl,
  }
}
