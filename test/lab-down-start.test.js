// The first step of the real-herdr lab (test/lab/run-lab.sh) needs no herdr at
// all: the bridge starts against a socket that does not exist. Run it here, so
// a break in that script shows without the lab (which `npm test` does not run).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

test('the lab step "bridge starts while herdr is down" passes against a missing socket', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-lab-sock-'))
  try {
    const script = fileURLToPath(new URL('./lab/herdr-down-start.mjs', import.meta.url))
    const run = spawnSync(process.execPath, [script, path.join(dir, 'not-yet.sock')], { encoding: 'utf8', timeout: 120_000, env: process.env })
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, /HERDR-DOWN START PASSED/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
