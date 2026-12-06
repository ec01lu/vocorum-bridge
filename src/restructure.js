// One-time hub restructure: build the bridge's category, move the game-dev
// channel into it (history intact), and remove the named pre-bridge channels
// and categories.
//
// Safety rules, learned the hard way:
//   - `--dry-run` is read-only: it reads the layout and prints the plan, and
//     never reconciles, creates, moves or deletes anything;
//   - only channels named in --remove (default: the old layout's names) are
//     ever deleted; a name that does not exist refuses the whole run, so a typo
//     cannot delete the wrong thing;
//   - a home whose category name is a near miss of an existing category
//     refuses the run (the typo case), and zero homes refuse it;
//   - any other channel or category in the server is reported and refuses the
//     run unless --force is given, and is never deleted;
//   - the backup goes first, into a folder that must be new.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { Bridge } from './bridge.js'
import { ChannelType } from './hub.js'
import { homeChannelPlan } from './projects.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The channel and category names the hub had before the bridge. Only these are
// deleted by default; everything else must be named with --remove.
export const OLD_LAYOUT = [
  'general',
  'kimaki',
  'herdr-board',
  'report-hub',
  'game-dev',
  'test',
]

export const DEFAULT_REMOVE = OLD_LAYOUT.filter((n) => n !== 'game-dev')

const TYPE_LABEL = {
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildCategory]: 'category',
  2: 'voice',
  [ChannelType.PublicThread]: 'thread',
  [ChannelType.PrivateThread]: 'thread',
}

function label(c) {
  return `#${c.name} (${TYPE_LABEL[c.type] ?? c.type} ${c.id})`
}

function nearMiss(a, b) {
  if (a === b) return false
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  if (x === y) return true
  if (Math.abs(x.length - y.length) > 2) return false
  // Edit distance, capped: enough to catch one or two wrong letters.
  const dp = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)])
  for (let j = 0; j <= y.length; j++) dp[0][j] = j
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
    }
  }
  return dp[x.length][y.length] <= 2
}

// Read-only plan from a channel snapshot. Returns { ok, reasons, create, move,
// delete, keep, expected }.
export function planRestructure(cfg, channels, { remove = DEFAULT_REMOVE, force = false } = {}) {
  const reasons = []
  const create = []
  const move = []
  const keep = []
  if (!Array.isArray(cfg.homes) || cfg.homes.length === 0) {
    reasons.push('no homes are configured: there is no category to keep, so nothing may be deleted')
  }
  const topLevel = channels.filter((c) => c.type !== ChannelType.PublicThread && c.type !== ChannelType.PrivateThread)
  const categories = topLevel.filter((c) => c.type === ChannelType.GuildCategory)
  const owned = new Set()
  const ownedNames = new Set()

  for (const home of cfg.homes || []) {
    const exact = categories.find((c) => c.name === home.name)
    if (!exact) {
      const near = categories.find((c) => nearMiss(c.name, home.name))
      if (near) {
        reasons.push(
          `home "${home.name}" has no category, but category "${near.name}" (${near.id}) is a near miss: refusing in case of a typo`,
        )
        continue
      }
      create.push({ kind: 'category', name: home.name })
    } else {
      owned.add(exact.id)
      ownedNames.add(exact.name)
      keep.push({ kind: 'category', name: exact.name, id: exact.id })
    }
    const defs = [
      { name: home.firstmateChannel || 'firstmate', kind: 'firstmate' },
      ...homeChannelPlanFor(home),
      { name: 'knowledge', kind: 'knowledge' },
    ]
    for (const def of defs) {
      const under = topLevel.find((c) => c.type === ChannelType.GuildText && c.parent_id === exact?.id && c.name === def.name)
      if (under) {
        owned.add(under.id)
        ownedNames.add(under.name)
        keep.push({ kind: 'channel', name: under.name, id: under.id })
        continue
      }
      const elsewhere = topLevel.find((c) => c.type === ChannelType.GuildText && c.name === def.name)
      if (def.moveExisting && elsewhere) {
        move.push({ name: def.name, id: elsewhere.id, to: home.name })
        owned.add(elsewhere.id)
        ownedNames.add(elsewhere.name)
      } else {
        create.push({ kind: 'channel', name: def.name, in: home.name })
      }
    }
  }

  if (reasons.length) {
    // A refused plan names nothing for deletion: nothing can be run against it.
    return { ok: false, reasons, create: [], move: [], delete: [], keep: [], unexpected: [] }
  }

  // Only named old channels may go, and every name must exist.
  const removeList = [...new Set(remove)]
  const toRemove = []
  for (const name of removeList) {
    const hits = topLevel.filter((c) => c.name === name && !owned.has(c.id))
    if (hits.length === 0) {
      reasons.push(`--remove names "${name}", but no such channel or category exists that the bridge does not own`)
      continue
    }
    for (const h of hits) {
      toRemove.push(h)
      owned.add(h.id)
    }
  }
  // Children before parents.
  toRemove.sort((a, b) => (a.type === ChannelType.GuildCategory ? 1 : 0) - (b.type === ChannelType.GuildCategory ? 1 : 0))

  const leftovers = topLevel.filter((c) => !owned.has(c.id))
  if (leftovers.length && !force) {
    reasons.push(
      `the server has channels the plan does not account for: ${leftovers.map((c) => c.name).join(', ')} (name them in --remove, or pass --force to keep them). Nothing was deleted.`,
    )
  }
  for (const c of leftovers) keep.push({ kind: 'kept-as-is', name: c.name, id: c.id })

  return {
    ok: reasons.length === 0,
    reasons,
    create,
    move,
    delete: toRemove.map((c) => ({ name: c.name, id: c.id, type: c.type })),
    keep,
    unexpected: leftovers.map((c) => ({ name: c.name, id: c.id })),
  }
}

function homeChannelPlanFor(home) {
  // The same channel list reconcile will create, from the home's projects.md.
  return homeChannelPlan(home, home.path).channels
}

export async function restructure(cfg, { dryRun = false, backupDir = null, log = () => {}, confirm = false, remove = DEFAULT_REMOVE, force = false } = {}) {
  if (!dryRun && !confirm) {
    throw new Error('refusing to delete channels without --yes (run with --dry-run first)')
  }
  if (!dryRun && !backupDir) {
    throw new Error('refusing to restructure without a backup: pass --backup-dir DIR (or --dry-run)')
  }
  if (backupDir && fs.existsSync(backupDir) && fs.readdirSync(backupDir).length > 0) {
    throw new Error(`backup folder ${backupDir} is not empty; give a new folder so this run's backup is unambiguous`)
  }

  const bridge = new Bridge(cfg, { log })
  await bridge.connectHub()
  try {
    const channels = await bridge.hub.getChannels(bridge.guildId)
    const plan = planRestructure(cfg, channels, { remove, force })
    log(`plan for server ${bridge.guildId}:`)
    for (const c of plan.create) log(`  create ${c.kind} ${c.name}${c.in ? ` in ${c.in}` : ''}`)
    for (const m of plan.move) log(`  move #${m.name} (${m.id}) into ${m.to}`)
    for (const d of plan.delete) log(`  delete ${label({ ...d, type: d.type })}`)
    for (const u of plan.unexpected) log(`  keep (unexpected, not deleted) #${u.name} (${u.id})`)
    for (const r of plan.reasons) log(`  REFUSED: ${r}`)
    if (!plan.ok) {
      return { ok: false, reasons: plan.reasons, plan }
    }
    if (dryRun) {
      log('dry run: nothing was created, moved or deleted')
      return { ok: true, dryRun: true, plan }
    }

    log(`backing up the hub to ${backupDir} (vocorum backup)`)
    const env = { ...process.env }
    if (cfg.hub.stateDir) env.VOCORUM_DIR = cfg.hub.stateDir
    const out = execFileSync('vocorum', ['backup', backupDir, '--json'], { encoding: 'utf8', env })
    let backupPath = backupDir
    try {
      backupPath = JSON.parse(out).backup ?? backupDir
    } catch {}
    log(`backup done: ${backupPath}`)

    await bridge.reconcile()
    log(`category reconciled: ${cfg.homes.map((h) => h.name).join(', ')}`)

    // Delete only the ids the plan named, and only while the name still matches.
    const results = []
    const afterReconcile = await bridge.hub.getChannels(bridge.guildId)
    for (const planned of plan.delete) {
      const current = afterReconcile.find((c) => c.id === planned.id)
      if (!current) {
        results.push({ ...planned, deleted: true, reason: 'already gone' })
        continue
      }
      if (current.name !== planned.name) {
        results.push({ ...planned, deleted: false, reason: 'name changed since the plan; not deleted' })
        log(`REFUSED to delete ${planned.id}: it is now #${current.name}`)
        continue
      }
      try {
        await bridge.hub.deleteChannel(planned.id)
        log(`deleted ${label(current)}`)
        results.push({ ...planned, deleted: true })
      } catch (e) {
        results.push({ ...planned, deleted: false, reason: e.message })
        log(`REFUSED/FAILED to delete ${label(current)}: ${e.message}`)
      }
      await sleep(50)
    }

    const after = await bridge.hub.getChannels(bridge.guildId)
    log('layout after restructure:')
    for (const c of after) {
      const parent = c.parent_id ? after.find((p) => p.id === c.parent_id)?.name ?? c.parent_id : null
      log(`  ${TYPE_LABEL[c.type] ?? c.type} ${c.name}${parent ? ` in ${parent}` : ''} (${c.id})`)
    }
    const failed = results.filter((r) => !r.deleted)
    if (failed.length) log(`WARNING: ${failed.length} planned deletion(s) did not happen; see above`)
    return {
      ok: failed.length === 0,
      backup: backupPath,
      kept: plan.keep,
      moved: plan.move,
      deleted: results,
      layout: after.map((c) => ({ id: c.id, name: c.name, type: c.type, parent_id: c.parent_id ?? null })),
    }
  } finally {
    await bridge.stop()
  }
}
