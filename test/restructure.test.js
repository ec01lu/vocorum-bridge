// The restructure's safety rules, as pure planning plus one script check.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_REMOVE, planRestructure } from '../src/restructure.js'

const cat = (id, name) => ({ id, name, type: 4, parent_id: null })
const text = (id, name, parent = null) => ({ id, name, type: 0, parent_id: parent })

function cfgWith(names) {
  return {
    hub: {},
    homes: names.map((name) => ({
      name,
      path: '/tmp/home',
      firstmateChannel: 'firstmate',
      projectsFile: '/nonexistent/projects.md',
      projectsDir: '/tmp/home/projects',
      extraChannels: [],
    })),
  }
}

test('zero homes refuses and names nothing for deletion', () => {
  const plan = planRestructure({ hub: {}, homes: [] }, [text('1', 'general'), cat('2', 'Work')], {})
  assert.equal(plan.ok, false)
  assert.match(plan.reasons[0], /no homes are configured/)
  assert.equal(plan.delete.length, 0)
})

test('a near-miss home name refuses instead of deleting the real category', () => {
  const channels = [cat('2', 'firstmate-home'), text('3', 'alpha', '2'), text('4', 'general')]
  const plan = planRestructure(cfgWith(['firstmate-homee']), channels, { remove: ['general'] })
  assert.equal(plan.ok, false)
  assert.ok(plan.reasons.some((r) => /near miss/.test(r)))
  assert.equal(plan.delete.length, 0)
})

test('only the named old channels are planned for deletion', () => {
  const channels = [
    cat('1', 'firstmate-home'),
    text('2', 'firstmate', '1'),
    text('3', 'knowledge', '1'),
    text('4', 'general'),
    text('5', 'Kimaki voice old-machine'),
    text('6', 'a-new-channel'),
  ]
  const plan = planRestructure(cfgWith(['firstmate-home']), channels, { remove: ['general', 'Kimaki voice old-machine'], force: true })
  assert.equal(plan.ok, true, plan.reasons.join('; '))
  assert.deepEqual(plan.delete.map((d) => d.name).sort(), ['Kimaki voice old-machine', 'general'].sort())
  assert.ok(plan.unexpected.some((u) => u.name === 'a-new-channel'), 'the newcomer is reported, never deleted')
})

test('an unexpected channel refuses unless it is named or --force keeps it', () => {
  const channels = [cat('1', 'firstmate-home'), text('2', 'firstmate', '1'), text('3', 'knowledge', '1'), text('4', 'surprise')]
  const refused = planRestructure(cfgWith(['firstmate-home']), channels, { remove: [] })
  assert.equal(refused.ok, false)
  assert.ok(refused.reasons.some((r) => /does not account for/.test(r)))
  const forced = planRestructure(cfgWith(['firstmate-home']), channels, { remove: [], force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.delete.length, 0)
})

test('a --remove name that does not exist refuses the whole run', () => {
  const channels = [cat('1', 'firstmate-home'), text('2', 'firstmate', '1'), text('3', 'knowledge', '1'), text('4', 'general')]
  const plan = planRestructure(cfgWith(['firstmate-home']), channels, { remove: ['general', 'genral'] })
  assert.equal(plan.ok, false)
  assert.ok(plan.reasons.some((r) => /genral/.test(r)))
})

test('a category is deleted after the channels inside it', () => {
  const channels = [cat('1', 'firstmate-home'), text('2', 'firstmate', '1'), text('3', 'knowledge', '1'), cat('10', 'Kimaki old-machine'), text('11', 'kimaki', '10')]
  const plan = planRestructure(cfgWith(['firstmate-home']), channels, { remove: ['kimaki', 'Kimaki old-machine'] })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.delete.map((d) => d.name), ['kimaki', 'Kimaki old-machine'])
})

test('the default removal list is the old layout without game-dev', () => {
  assert.ok(DEFAULT_REMOVE.includes('general'))
  assert.ok(DEFAULT_REMOVE.includes('kimaki'))
  assert.ok(!DEFAULT_REMOVE.includes('game-dev'))
})

test('stop.sh refuses to signal a pid that is not this bridge', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-stop-'))
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.copyFileSync(new URL('../bin/stop.sh', import.meta.url), path.join(bin, 'stop.sh'))
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' })
  try {
    fs.writeFileSync(path.join(root, '.vocorum-bridge.pid'), `${sleeper.pid}\n`)
    let failed = false
    try {
      execFileSync('/bin/bash', [path.join(bin, 'stop.sh')], { env: { ...process.env, HOME: root }, stdio: 'pipe' })
    } catch (e) {
      failed = true
      assert.match(String(e.stderr), /refusing to signal/)
    }
    assert.equal(failed, true, 'stop.sh exits non-zero')
    assert.doesNotThrow(() => process.kill(sleeper.pid, 0), 'the unrelated process is still alive')
  } finally {
    try {
      sleeper.kill('SIGKILL')
    } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  }
})
