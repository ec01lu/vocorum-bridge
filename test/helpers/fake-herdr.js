// A stand-in herdr for tests: the same newline-delimited JSON-RPC wire, on a
// Unix socket, with a scriptable pane list, agent screens and prompts.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export function fakePane({ paneId, cwd, agent = 'pi', sessionPath = null, status = 'idle', label = null }) {
  return {
    pane_id: paneId,
    tab_id: 'w1:t1',
    workspace_id: 'w1',
    label,
    agent,
    display_agent: agent,
    agent_status: status,
    cwd,
    foreground_cwd: null,
    agent_session: sessionPath ? { kind: 'path', value: sessionPath } : null,
  }
}

export async function startFakeHerdr({ dir = null, socket: fixedSocket = null } = {}) {
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'vcb-herdr-'))
  const socket = fixedSocket || path.join(root, 'herdr.sock')
  const panes = []
  const screens = new Map()
  const prompts = []
  const keys = []
  const requests = []
  const connections = new Set()
  const held = []
  let failPaneList = false
  let holdPrompts = false
  const server = net.createServer((sock) => {
    connections.add(sock)
    sock.on('close', () => connections.delete(sock))
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        let req
        try {
          req = JSON.parse(line)
        } catch {
          continue
        }
        requests.push(req)
        const reply = handle(req, sock)
        if (reply && reply.__hold) continue
        if (reply && reply.__error) {
          sock.write(JSON.stringify({ id: req.id, error: { message: reply.__error } }) + '\n')
          continue
        }
        if (reply === undefined) {
          sock.write(JSON.stringify({ id: req.id, error: { message: `unknown method ${req.method}` } }) + '\n')
        } else {
          sock.write(JSON.stringify({ id: req.id, result: reply }) + '\n')
        }
      }
    })
    sock.on('error', () => {})
  })

  function handle(req, sock) {
    const p = req.params || {}
    const target = p.target || p.pane_id
    if (req.method === 'pane.list') {
      if (failPaneList) return { __error: 'pane.list failed on purpose' }
      return { panes }
    }
    if (req.method === 'pane.get') {
      const pane = panes.find((x) => x.pane_id === target)
      return pane ? { pane } : undefined
    }
    if (req.method === 'agent.read') {
      const text = screens.get(target)
      if (text === undefined) return { read: { text: '' } }
      return { read: { text } }
    }
    if (req.method === 'agent.send-keys') {
      keys.push({ target, keys: Array.isArray(p.keys) ? p.keys : [p.keys].filter(Boolean) })
      return {}
    }
    if (req.method === 'agent.prompt') {
      prompts.push({ target, text: p.text })
      if (holdPrompts) {
        held.push({ sock, id: req.id })
        return { __hold: true }
      }
      return {}
    }
    return undefined
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  return {
    root,
    socket,
    panes,
    screens,
    prompts,
    keys,
    requests,
    setScreen(paneId, text) {
      screens.set(paneId, text)
    },
    addPane(pane) {
      panes.push(pane)
      return pane
    },
    failPaneList(on) {
      failPaneList = on
    },
    // Hold agent.prompt replies until releasePrompts(), for a wedged herdr.
    holdPrompts(on) {
      holdPrompts = on
    },
    releasePrompts() {
      holdPrompts = false
      for (const h of held.splice(0)) {
        try {
          h.sock.write(JSON.stringify({ id: h.id, result: {} }) + '\n')
        } catch {}
      }
    },
    // Drop every live connection, as a herdr restart does.
    dropConnections() {
      for (const sock of connections) {
        try {
          sock.destroy()
        } catch {}
      }
      connections.clear()
    },
    async stop() {
      for (const sock of connections) {
        try {
          sock.destroy()
        } catch {}
      }
      connections.clear()
      await new Promise((resolve) => server.close(resolve))
      try {
        fs.rmSync(socket, { force: true })
      } catch {}
      if (!fixedSocket) fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

// A Pi-shaped screen: the two rules and an empty input line, or a half-typed
// draft between them, exactly as crew chat's input_box reads it.
export function screen({ draft = '' } = {}) {
  const width = 60
  const top = `╭${'─'.repeat(width)}╮`
  const bottom = `╰${'─'.repeat(width)}╯`
  const rows = draft ? draft.split('\n').map((l) => `│ > ${l}`) : []
  return ['  a chat history line', '  another line', top, ...rows, bottom].join('\n')
}
