#!/usr/bin/env bash
# A real-herdr check of the bridge's Herdr client, in an isolated Herdr lab
# session and with a stand-in model: no fleet session, no real firstmate, no
# captain credentials, no paid model.
#
#   test/lab/run-lab.sh
#
# It needs the firstmate lab helpers, from the firstmate bin directory:
#   fm-herdr-lab.sh  an isolated named Herdr session, never `default`
#   fm-lab-home.sh   a throwaway lab home
# Set FM_LAB_BIN, or put it in config/lab.env (gitignored), to find them.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
if [ -f "$ROOT/config/lab.env" ]; then . "$ROOT/config/lab.env"; fi
FM_LAB_BIN="${FM_LAB_BIN:-$HOME/firstmate/bin}"
LAB_HOME_HELPER="$FM_LAB_BIN/fm-lab-home.sh"
HERDR_LAB_HELPER="$FM_LAB_BIN/fm-herdr-lab.sh"

for f in "$LAB_HOME_HELPER" "$HERDR_LAB_HELPER"; do
  [ -x "$f" ] || { echo "missing lab helper: $f" >&2; exit 1; }
done

FM_HOME=$(mktemp -d "${TMPDIR:-/tmp}/vcb-lab-home-XXXX")
export FM_HOME
HERDR_LAB_SESSION=$("$HERDR_LAB_HELPER" name vocorum-bridge) || exit 1
export HERDR_LAB_SESSION HERDR_LAB_HELPER
FAKE_MODEL_PID=""

cleanup() {
  rc=$?
  [ -n "$FAKE_MODEL_PID" ] && kill "$FAKE_MODEL_PID" 2>/dev/null
  # Only the two helpers own their servers; the herdr teardown refuses the
  # default session and re-checks the fleet-state tripwire by itself.
  "$LAB_HOME_HELPER" teardown "$FM_HOME" >/dev/null 2>&1
  "$HERDR_LAB_HELPER" teardown "$HERDR_LAB_SESSION" >/dev/null 2>&1
  exit $rc
}
trap cleanup EXIT INT TERM

# Before the lab session exists: the bridge must start, build its layout and
# keep looking, with a real (missing) Herdr socket path.
echo "== bridge starts while herdr is down"
node "$ROOT/test/lab/herdr-down-start.mjs" "$FM_HOME/not-yet.sock" || exit 1

echo "== lab session $HERDR_LAB_SESSION"
"$HERDR_LAB_HELPER" provision "$HERDR_LAB_SESSION" >/dev/null || exit 1

LAB_HOME="$FM_HOME/lab-home"
AGENT_DIR="$FM_HOME/pi-agent"
SESSIONS="$FM_HOME/sessions"
mkdir -p "$LAB_HOME" "$AGENT_DIR" "$SESSIONS"

# A stand-in OpenAI-compatible model on loopback: the same one the vocorum Pi
# engine report used, so nothing leaves the machine and nothing costs money.
PORT=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
node - "$PORT" > "$FM_HOME/fake-model.log" 2>&1 <<'EOF' &
const port = Number(process.argv[2])
const http = require('node:http')
http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {}
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: json.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    chunk({ role: 'assistant', content: 'Lab answer from the stand-in model.' })
    chunk({}, 'stop')
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: json.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
}).listen(port, '127.0.0.1')
EOF
FAKE_MODEL_PID=$!
sleep 0.5

cat > "$AGENT_DIR/fake-provider.ts" <<'EOF'
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerProvider("fake", {
    baseUrl: process.env.FAKE_MODEL_URL ?? "http://127.0.0.1:9/v1",
    apiKey: "FAKE_MODEL_KEY",
    api: "openai-completions",
    models: [{ id: "echo", name: "echo", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16000, maxTokens: 1000 }],
  });
}
EOF

"$HERDR_LAB_HELPER" run "$HERDR_LAB_SESSION" workspace create --cwd "$LAB_HOME" --label vcb-lab --no-focus >/dev/null 2>&1
PANE=$("$HERDR_LAB_HELPER" run "$HERDR_LAB_SESSION" pane list 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);const ps=v.result?.panes??v.panes??[];console.log(ps[0]?.pane_id??"")})')
[ -n "$PANE" ] || { echo "no pane in the lab workspace" >&2; exit 1; }
echo "== pane $PANE"

# Pi with the stand-in provider, herdr's own state extension (so herdr reports
# the Pi session file), a throwaway agent dir and session dir, no captain config,
# no skills, no MCP, no context files.
HERDR_STATE_EXT="${PI_HERDR_EXT:-$HOME/.pi/agent/extensions/herdr-agent-state.ts}"
CMD="env PI_CODING_AGENT_DIR='$AGENT_DIR' FAKE_MODEL_URL='http://127.0.0.1:$PORT/v1' pi -e '$AGENT_DIR/fake-provider.ts' -e '$HERDR_STATE_EXT' --provider fake --model fake/echo --no-extensions --no-skills --no-mcp --no-prompt-templates --no-context-files --session-dir '$SESSIONS' --theme default"
"$HERDR_LAB_HELPER" run "$HERDR_LAB_SESSION" pane run "$PANE" "$CMD" >/dev/null 2>&1

for _ in $(seq 1 60); do
  AGENTS=$("$HERDR_LAB_HELPER" run "$HERDR_LAB_SESSION" agent list 2>/dev/null)
  echo "$AGENTS" | grep -q '"agent_session"' && break
  sleep 1
done
echo "== agents $AGENTS"

SOCK=$("$HERDR_LAB_HELPER" run "$HERDR_LAB_SESSION" status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).server.socket))')
[ -n "$SOCK" ] || { echo "no herdr socket for the lab session" >&2; exit 1; }

node "$ROOT/test/lab/herdr-lab.mjs" "$SOCK" "$PANE" "$LAB_HOME" "$SESSIONS"
