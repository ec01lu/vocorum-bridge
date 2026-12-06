import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { homeChannelPlan, homeChannels, parseProjectsDetailed, parseProjectsMd, validChannelName } from '../src/projects.js'

test('parseProjectsMd reads the home format: name, tags, description, added date', () => {
  const text = [
    '# Projects',
    '',
    '- alpha [no-mistakes-prod-only] - a small web game (added 2026-11-14)',
    '- beta [local-only] - a picture book (added 2026-11-16)',
    '- plain - no tags here',
    'not a project line',
    '- ',
    '',
  ].join('\n')
  const projects = parseProjectsMd(text)
  assert.deepEqual(
    projects.map((p) => p.name),
    ['alpha', 'beta', 'plain'],
  )
  assert.deepEqual(projects[0].tags, ['no-mistakes-prod-only'])
  assert.equal(projects[0].description, 'a small web game')
  assert.deepEqual(projects[1].tags, ['local-only'])
  assert.equal(projects[2].description, 'no tags here')
})

test('homeChannels maps projects to project channels and config extras to extra channels', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-proj-'))
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'projects.md'), '- alpha [local-only] - one (added 2026-01-01)\n- beta - two\n')
  const home = {
    name: 'lab',
    path: dir,
    projectsFile: path.join(dir, 'data', 'projects.md'),
    projectsDir: path.join(dir, 'projects'),
    extraChannels: [{ name: 'game-dev', folder: '/home/x/game-dev', project: false, moveExisting: true }],
  }
  const channels = homeChannels(home, dir)
  assert.deepEqual(
    channels.map((c) => c.kind),
    ['project', 'project', 'extra'],
  )
  assert.equal(channels[0].folder, path.join(dir, 'projects', 'alpha'))
  assert.equal(channels[0].project, 'alpha')
  assert.equal(channels[1].tags.length, 0)
  assert.equal(channels[2].project, null)
  assert.equal(channels[2].moveExisting, true)
})

test('homeChannels falls back to an empty list when projects.md is absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-proj-'))
  assert.deepEqual(homeChannels({ name: 'lab', path: dir, extraChannels: [] }, dir), [])
})

test('names that would be a bad channel or path are skipped and reported', () => {
  const text = [
    '- good-name [local-only] - fine',
    '- firstmate - reserved',
    '- knowledge - reserved',
    '- bad/name - slash',
    '- .. - escape',
    '- Upper - uppercase',
    '  - indented - not a project',
    '- good-name - duplicate',
  ].join('\n')
  const { projects, skipped } = parseProjectsDetailed(text)
  assert.deepEqual(projects.map((p) => p.name), ['good-name'])
  assert.equal(skipped.length, 6)
  assert.ok(skipped.some((s) => /reserved name firstmate/.test(s.reason)))
  assert.ok(skipped.some((s) => /duplicate good-name/.test(s.reason)))
  assert.ok(skipped.some((s) => /invalid name/.test(s.reason)))
})

test('validChannelName accepts only a simple lowercase segment', () => {
  assert.equal(validChannelName('my-project'), true)
  assert.equal(validChannelName('a.b_c-1'), true)
  assert.equal(validChannelName('../escape'), false)
  assert.equal(validChannelName('a/b'), false)
  assert.equal(validChannelName('firstmate'), false)
  assert.equal(validChannelName(''), false)
  assert.equal(validChannelName('x'.repeat(200)), false)
})

test('homeChannelPlan does not create duplicate or reserved channels', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-proj-'))
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'projects.md'), '- firstmate - reserved\n- knowledge - reserved\n- alpha - one\n- alpha - dup\n')
  const plan = homeChannelPlan({ name: 'lab', path: dir, extraChannels: [{ name: 'alpha' }, { name: 'game-dev', project: false, folder: '/x' }] }, dir)
  assert.deepEqual(plan.channels.map((c) => c.name), ['alpha', 'game-dev'])
  assert.ok(plan.skipped.length >= 3)
})
