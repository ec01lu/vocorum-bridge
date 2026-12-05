import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandHome, loadConfig, loadBotEnv, defaultConfig } from '../src/config.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-cfg-'))

test('expandHome expands ~ and ~/ only', () => {
  assert.equal(expandHome('~'), os.homedir())
  assert.equal(expandHome('~/x'), path.join(os.homedir(), 'x'))
  assert.equal(expandHome('/abs/x'), '/abs/x')
  assert.equal(expandHome('rel/x'), 'rel/x')
  assert.equal(expandHome(undefined), undefined)
})

test('defaultConfig still names the bridge bot env file', () => {
  const d = defaultConfig()
  assert.match(d.hub.tokenFile, /vocorum-bridge\.env$/)
  assert.deepEqual(d.homes, [])
})

test('loadConfig resolves home paths and extra channels, and fills channel defaults', () => {
  const dir = tmp()
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      hub: { guild: 'Home' },
      homes: [
        {
          name: 'lab',
          path: dir,
          projectsFile: 'data/projects.md',
          projectsDir: 'projects',
          extraChannels: [{ name: 'game-dev', folder: '~/game-dev', project: false, moveExisting: true }],
        },
      ],
    }),
  )
  const cfg = loadConfig(file)
  assert.equal(cfg.hub.guild, 'Home')
  assert.match(cfg.hub.tokenFile, /vocorum-bridge\.env$/)
  assert.equal(cfg.homes[0].path, dir)
  assert.equal(cfg.homes[0].projectsFile, path.join(dir, 'data/projects.md'))
  assert.equal(cfg.homes[0].projectsDir, path.join(dir, 'projects'))
  assert.equal(cfg.homes[0].firstmateChannel, 'firstmate')
  assert.equal(cfg.homes[0].extraChannels[0].folder, path.join(os.homedir(), 'game-dev'))
  assert.equal(cfg.homes[0].extraChannels[0].moveExisting, true)
})

test('loadConfig refuses a missing or invalid file with a clear message', () => {
  assert.throws(() => loadConfig('/nonexistent/config.json'), /config not found/)
  const dir = tmp()
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, '{not json')
  assert.throws(() => loadConfig(file), /not valid JSON/)
})

test('loadBotEnv reads the Kimaki-named env vocorum mints, and refuses a bad file', () => {
  const dir = tmp()
  const good = path.join(dir, 'good.env')
  fs.writeFileSync(
    good,
    [
      'KIMAKI_BOT_TOKEN=abc:def',
      'KIMAKI_GATEWAY_APP_ID=42',
      'KIMAKI_GATEWAY_PROXY_URL=ws://127.0.0.1:47100',
      'KIMAKI_WEBSITE_URL=http://127.0.0.1:9',
      '',
    ].join('\n'),
  )
  const env = loadBotEnv(good)
  assert.equal(env.token, 'abc:def')
  assert.equal(env.baseUrl, 'http://127.0.0.1:47100')
  assert.equal(env.gatewayUrl, 'ws://127.0.0.1:47100')
  assert.equal(env.appId, '42')

  const bad = path.join(dir, 'bad.env')
  fs.writeFileSync(bad, 'KIMAKI_GATEWAY_APP_ID=42\n')
  assert.throws(() => loadBotEnv(bad), /no KIMAKI_BOT_TOKEN/)
  assert.throws(() => loadBotEnv(path.join(dir, 'missing.env')), /mint it with/)
})

test('a home without a usable path is a config error, not a crash later', () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true })
  const write = (homes) => {
    const file = path.join(dir, 'c.json')
    fs.writeFileSync(file, JSON.stringify({ hub: {}, homes }))
    return file
  }
  assert.throws(() => loadConfig(write([{ name: 'lab' }])), /path is required/)
  assert.throws(() => loadConfig(write([{ name: 'lab', path: path.join(dir, 'nope') }])), /not a directory/)
  assert.throws(() => loadConfig(write([{ name: 'Lab', path: path.join(dir, 'home') }])), /lowercase channel name/)
  assert.throws(() => loadConfig(write([{ name: 'lab', path: path.join(dir, 'home'), extraChannels: [{ name: 'knowledge' }] }])), /reserved name/)
  const ok = loadConfig(write([{ name: 'lab', path: path.join(dir, 'home') }]))
  assert.equal(ok.homes[0].firstmateChannel, 'firstmate')
  assert.throws(() => loadConfig(write([{ name: 'lab', path: path.join(dir, 'home') }, { name: 'lab', path: path.join(dir, 'home') }])), /must be unique/)
  assert.deepEqual(loadConfig(write([])).warnings, ['no homes configured: the bridge will not create or mirror anything'])
})

test('a CRLF bot env file with a trailing space is read', () => {
  const dir = tmp()
  const f = path.join(dir, 'e.env')
  fs.writeFileSync(f, 'KIMAKI_BOT_TOKEN=abc:def \r\nKIMAKI_GATEWAY_PROXY_URL=ws://127.0.0.1:5\r\n')
  const env = loadBotEnv(f)
  assert.equal(env.token, 'abc:def')
  assert.equal(env.baseUrl, 'http://127.0.0.1:5')
})
