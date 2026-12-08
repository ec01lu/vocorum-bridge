// The context window of the model Pi ran, for the done footer's percentage.
//
// Kimaki reads it from OpenCode's model catalog (`model.list`), which a Pi
// session does not have. Pi keeps the same fact in its model store
// (`models-store.json`), plus `models.json` for custom providers. A missing
// entry means "no percentage", never a guessed one: the footer then shows no
// percent, exactly as Kimaki omits it when OpenCode reports no limit.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let cache = { at: 0, dir: null, limits: new Map() }

function agentDir(cfg) {
  return cfg?.pi?.agentDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function load(dir) {
  if (cache.dir === dir && Date.now() - cache.at < 60_000) return cache.limits
  const limits = new Map()
  const store = readJson(path.join(dir, 'models-store.json'))
  if (store && typeof store === 'object') {
    for (const [provider, entry] of Object.entries(store)) {
      for (const model of entry?.models ?? []) {
        if (typeof model?.id === 'string' && Number.isFinite(model.contextWindow)) {
          limits.set(`${provider}/${model.id}`, Number(model.contextWindow))
          if (!limits.has(`*/${model.id}`)) limits.set(`*/${model.id}`, Number(model.contextWindow))
        }
      }
    }
  }
  const custom = readJson(path.join(dir, 'models.json'))
  if (custom?.providers && typeof custom.providers === 'object') {
    for (const [provider, entry] of Object.entries(custom.providers)) {
      for (const model of entry?.models ?? []) {
        if (typeof model?.id === 'string' && Number.isFinite(model.contextWindow)) {
          limits.set(`${provider}/${model.id}`, Number(model.contextWindow))
          if (!limits.has(`*/${model.id}`)) limits.set(`*/${model.id}`, Number(model.contextWindow))
        }
      }
    }
  }
  cache = { at: Date.now(), dir, limits }
  return limits
}

export function contextLimitOf(model, cfg) {
  if (!model?.id) return null
  const limits = load(agentDir(cfg))
  return limits.get(`${model.providerID}/${model.id}`) ?? limits.get(`*/${model.id}`) ?? null
}
