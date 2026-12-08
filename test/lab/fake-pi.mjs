#!/usr/bin/env node
// A stand-in Pi for side-by-side drift tests: a real bridge process, a real
// scratch hub, and a fake Herdr pane whose "Pi session file" is written by this
// script instead of a paid model.
//
//   node test/lab/fake-pi.mjs --config /tmp/vcb-lab/bridge.json \
//     --home /tmp/vcb-lab/home --session /tmp/vcb-lab/session.jsonl \
//     --reply 'It is clean.' --tool 'bash:pnpm test'
//
// Every prompt the bridge types is recorded in the session file as a user entry,
// then answered with one assistant step that calls a tool and one that ends the
// turn, in real Pi's JSON shape (usage, model, stopReason, timestamps). So a
// tester can drive the hub and compare what Kimaki + OpenCode would post with
// what the bridge posts, without an OpenCode server or a model key.
import fs from 'node:fs'
import path from 'node:path'
import { Bridge } from '../../src/bridge.js'
import { loadConfig, loadBotEnv } from '../../src/config.js'
import { startFakeHerdr, fakePane, screen } from '../helpers/fake-herdr.js'

const argv = process.argv.slice(2)
function flag(name, fallback = null) {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
function list(name) {
  const out = []
  for (let i = 0; i < argv.length; i++) if (argv[i] === name && argv[i + 1] !== undefined) out.push(argv[i + 1])
  return out
}

const configPath = flag('--config')
const home = flag('--home')
const sessionFile = flag('--session')
const reply = flag('--reply', 'Done.')
const tools = list('--tool') // "bash:command" or "edit:path"
const model = flag('--model', 'claude-sonnet-5-5')
const provider = flag('--provider', 'anthropic')
const contextWindow = Number(flag('--context', '200000'))
const agentDir = flag('--agent-dir', path.join(path.dirname(sessionFile ?? '.'), 'pi-agent'))
if (!configPath || !home || !sessionFile) {
  console.error('usage: node test/lab/fake-pi.mjs --config <bridge.json> --home <dir> --session <file.jsonl> [--reply text] [--tool bash:cmd]')
  process.exit(2)
}

const line = (v) => JSON.stringify(v) + '\n'
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(path.dirname(sessionFile), { recursive: true })
fs.writeFileSync(sessionFile, line({ type: 'session', version: 3, id: `fake-${Date.now()}`, cwd: home }) + line({ type: 'model_change', provider, modelId: model }))
fs.mkdirSync(agentDir, { recursive: true })
fs.writeFileSync(path.join(agentDir, 'models-store.json'), JSON.stringify({ [provider]: { models: [{ id: model, contextWindow }] } }))

const fake = await startFakeHerdr()
const paneId = 'default:w1:p1'
fake.addPane(fakePane({ paneId, cwd: home, sessionPath: sessionFile }))
fake.setScreen(paneId, screen())

const cfg = { ...loadConfig(configPath) }
cfg.botEnv = loadBotEnv(cfg.hub.tokenFile)
cfg.herdr = { ...cfg.herdr, socket: fake.socket, pollMs: 200 }
cfg.pi = { ...(cfg.pi ?? {}), agentDir }
if (!cfg.homes.length) cfg.homes = [{ name: 'firstmate', path: home, firstmateChannel: 'firstmate', projectsFile: 'data/projects.md', projectsDir: 'projects', extraChannels: [] }]

let seq = 0
function assistant({ text = '', stopReason = 'stop', tool = null, usage = 1200 }) {
  const content = []
  if (text) content.push({ type: 'text', text })
  if (tool) content.push({ type: 'toolCall', id: tool.id, name: tool.name, arguments: tool.arguments })
  fs.appendFileSync(
    sessionFile,
    line({
      type: 'message',
      id: `a${++seq}`,
      timestamp: Date.now(),
      message: {
        role: 'assistant',
        model,
        provider,
        stopReason,
        thinkingLevel: 'high',
        timestamp: Date.now(),
        usage: { input: usage, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: usage },
        content,
      },
    }),
  )
}

function answer(prompt) {
  fs.appendFileSync(
    sessionFile,
    line({ type: 'message', id: `u${++seq}`, timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() } }),
  )
  let toolIndex = 0
  for (const spec of tools) {
    const [kind, ...rest] = spec.split(':')
    const value = rest.join(':')
    const id = `t${++toolIndex}-${seq}`
    const tool = kind === 'edit'
      ? { id, name: 'edit', arguments: { path: value, edits: [{ oldText: 'a\nb', newText: 'a\nB' }] } }
      : { id, name: 'bash', arguments: { command: value } }
    assistant({ text: toolIndex === 1 && tools.length > 0 ? 'Checking.' : '', stopReason: 'toolUse', tool })
    fs.appendFileSync(
      sessionFile,
      line({ type: 'message', id: `r${++seq}`, timestamp: Date.now(), message: { role: 'toolResult', toolCallId: id, toolName: tool.name, isError: false, content: [{ type: 'text', text: 'ok' }], timestamp: Date.now() } }),
    )
  }
  assistant({ text: reply })
}

const bridge = new Bridge(cfg, { log: (...a) => console.error('[fake-pi]', ...a) })
await bridge.start()
console.error(`[fake-pi] herdr ${fake.socket}`)
console.error(`[fake-pi] session ${sessionFile}`)
console.error('[fake-pi] send a message in the hub now; each prompt is answered with the same reply')

let seen = 0
const timer = setInterval(() => {
  while (seen < fake.prompts.length) {
    const p = fake.prompts[seen++]
    console.error(`[fake-pi] prompt ${JSON.stringify(p.text.split('\n').slice(0, 1).join(''))}`)
    answer(p.text)
  }
}, 300)

async function stop() {
  clearInterval(timer)
  await bridge.stop().catch(() => {})
  await fake.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
