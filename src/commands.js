// The seven commands a firstmate home can honour, with Kimaki's definitions
// and reply strings.
//
// Kimaki registers ~25 commands (`src/slash-commands.ts`), most of them about
// OpenCode concepts a Pi session does not have (agents, model variants, forks,
// worktrees, MCP, OAuth logins). Those are listed as impossible in the parity
// plan instead of being faked. The seven below have a real firstmate meaning:
//
//   /abort /queue /clear-queue /btw /context-usage /session-id /verbosity
//
// The hub is Discord-compatible: commands are guild-scoped, and using one
// sends INTERACTION_CREATE to this bot.
import { asSubtext, formatDuration, formatError, truncate } from './render.js'
import { btwThreadName, formatCleared, formatEcho } from './queue.js'

const STRING = 3
const INTEGER = 4

export const COMMANDS = [
  { name: 'abort', description: 'Stop the current run and clear the queue', type: 1 },
  {
    name: 'queue',
    description: 'Send a message after the current run finishes',
    type: 1,
    options: [{ type: STRING, name: 'message', description: 'The message to queue', required: true }],
  },
  {
    name: 'clear-queue',
    description: 'Remove queued messages',
    type: 1,
    options: [{ type: INTEGER, name: 'position', description: 'Only this position (1 = next)', required: false, min_value: 1 }],
  },
  {
    name: 'btw',
    description: 'Ask something without polluting or blocking the current session',
    type: 1,
    options: [{ type: STRING, name: 'prompt', description: 'The message to send in the forked session', required: true }],
  },
  { name: 'context-usage', description: 'Show token usage, context window percentage and whether the session is working', type: 1 },
  { name: 'session-id', description: 'Show the session ID of this thread and how to open it', type: 1 },
  { name: 'verbosity', description: 'Set what the bot shows in this channel', type: 1 },
]

const VERBOSITY_TEXT = {
  tools: 'Text, edits and tools with side effects. Hides reads and searches.',
  text: 'Text, file edits and errors. Hides the other tools.',
}

const VERBOSITY_PREFIX = 'verbosity:'

// Kimaki's select menu (preference-commands.ts verbosityMenu).
function verbosityMenu(channelId, current) {
  return {
    content: `**Verbosity**\nCurrent: \`${current}\``,
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: `${VERBOSITY_PREFIX}${channelId}`,
            placeholder: 'Select verbosity',
            options: [
              { label: 'Text and tools', value: 'tools', description: VERBOSITY_TEXT.tools, ...(current === 'tools' && { default: true }) },
              { label: 'Text only', value: 'text', description: VERBOSITY_TEXT.text, ...(current === 'text' && { default: true }) },
            ],
          },
        ],
      },
    ],
  }
}

function option(interaction, name) {
  const list = Array.isArray(interaction.data?.options) ? interaction.data.options : []
  for (const o of list) {
    if (o.name === name) return o.value ?? null
    if (Array.isArray(o.options)) {
      const inner = o.options.find((x) => x.name === name)
      if (inner) return inner.value ?? null
    }
  }
  return null
}

function ephemeral(content) {
  return { content, flags: 64 }
}

// The command's conversation: a thread under one of this bridge's channels.
// Kimaki replies the same sentence when a command is used outside a session
// thread (interaction-context.ts sessionTarget).
async function requireThread(bridge, interaction) {
  const target = await bridge.commandTarget(interaction)
  if (!target) {
    await bridge.hub.respondInteraction(interaction, ephemeral('This channel is not configured with a project directory'))
    return null
  }
  if (target.error) {
    await bridge.hub.respondInteraction(interaction, ephemeral(target.error))
    return null
  }
  return target
}

async function abortCommand(bridge, interaction, target) {
  const { st, channelId } = target
  try {
    const result = await bridge.abortConversation(st, channelId)
    const count = result.cleared.length
    const note = count > 0 ? `, cleared ${count} queued message${count > 1 ? 's' : ''}` : ''
    await bridge.hub.respondInteraction(interaction, formatCleared({ status: `Request **aborted**${note}`, texts: result.cleared }))
  } catch (e) {
    await bridge.hub.respondInteraction(interaction, formatError(e.message))
  }
}

async function queueCommand(bridge, interaction, target) {
  const { st, channelId } = target
  const text = String(option(interaction, 'message') ?? '').trim()
  if (!text) {
    await bridge.hub.respondInteraction(interaction, ephemeral('Pass a message to queue'))
    return
  }
  const username = interaction.member?.user?.username ?? interaction.user?.username ?? 'user'
  // The visible reply stands in for the user message: the ack points at it.
  const echo = formatEcho({ username, text })
  await bridge.hub.respondInteraction(interaction, echo)
  // The echo itself, not whatever message is newest by now.
  const recent = (await bridge.hub.getMessages(channelId, { limit: 10 })) ?? []
  const replyId = recent.find((m) => m.author?.bot && m.content === echo)?.id ?? null
  // On an idle thread Kimaki runs the prompt at once, with no queue acks.
  if (!bridge.isBusy(st) && bridge.queueOf(st, channelId).length === 0) {
    const info = await bridge.resolveChannel(st, channelId)
    if (info) await bridge.deliver(st, info, channelId, text, [], replyId)
    return
  }
  // `command`: the hub lists it as what the person asked, not as the bot's echo.
  await bridge.enqueue(st, channelId, { text, messageId: replyId, ackReplyTo: replyId, command: username })
}

async function clearQueueCommand(bridge, interaction, target) {
  const { st, channelId } = target
  const position = option(interaction, 'position')
  const result = await bridge.clearQueue(st, channelId, position ? Number(position) : null)
  const count = result.cleared.length
  const status = count === 0 ? 'No queued messages' : `Cleared ${count} queued message${count > 1 ? 's' : ''}`
  await bridge.hub.respondInteraction(interaction, formatCleared({ status, texts: result.cleared }))
}

// A firstmate home has one live session, so `btw` cannot fork context. It opens
// its own thread, says where the context comes from, and answers there.
async function btwCommand(bridge, interaction, target) {
  const { st, info, channelId } = target
  const text = String(option(interaction, 'prompt') ?? '').trim()
  if (!text) {
    await bridge.hub.respondInteraction(interaction, ephemeral('Pass a message for the side thread'))
    return
  }
  const username = interaction.member?.user?.username ?? interaction.user?.username ?? 'user'
  const forked = await bridge.forkConversation(st, info, channelId, {
    text,
    username,
    name: btwThreadName(text),
    messageId: interaction.id,
    report: false,
  })
  if (!forked.threadId) {
    await bridge.hub.respondInteraction(interaction, formatError(`could not start the btw thread: ${forked.reason.replace(/^could not start a thread: /, '')}`))
    return
  }
  await bridge.hub.respondInteraction(interaction, asSubtext(`Session forked! Continue in <#${forked.threadId}>`))
}

async function contextUsageCommand(bridge, interaction, target) {
  const { st, channelId } = target
  const usage = st.lastUsage
  const busy = bridge.isBusy(st)
  const now = Date.now()
  const ago = (at) => formatDuration(Math.max(0, now - at))
  const lines = []
  if (!usage || !usage.tokens) {
    lines.push('Token usage not available for this session yet')
  } else {
    const limit = bridge.contextLimitFor(usage.model)
    const total = usage.tokens.toLocaleString('en-US')
    lines.push(
      limit
        ? `**Context usage:** ${Math.round((usage.tokens / limit) * 100)}%, ${total} / ${limit.toLocaleString('en-US')} tokens`
        : `**Context usage:** ${total} tokens (context limit unavailable)`,
    )
    if (usage.model) lines.push(`**Model:** ${usage.model.providerID}/${usage.model.id}`)
  }
  lines.push(
    busy
      ? `**Status:** running for ${ago(st.turn?.startedAt ?? usage?.at ?? now)}`
      : `**Status:** idle${usage?.at ? ` for ${ago(usage.at)}` : ''}`,
  )
  if (busy && st.lastActivityAt) lines.push(`**Last activity:** ${ago(st.lastActivityAt)} ago, ${st.lastActivity || 'a step'}`)
  await bridge.hub.respondInteraction(interaction, lines.join('\n'))
}

async function sessionIdCommand(bridge, interaction, target) {
  const { st, channelId } = target
  const sessionId = st.sessionId ?? st.sessionPath ?? 'unknown'
  const attach = `pi --session ${JSON.stringify(st.sessionPath ?? sessionId)}`
  const content = [
    `**Session ID:** \`${sessionId}\``,
    `**Thread ID:** \`${channelId}\``,
    '**Attach command:**',
    '```bash',
    attach,
    '```',
  ].join('\n')
  await bridge.hub.respondInteraction(interaction, ephemeral(truncate(content, 1900)))
}

async function verbosityCommand(bridge, interaction, target) {
  const { st, channelId } = target
  const key = bridge.parentChannelId(st, channelId)
  const current = bridge.verbosityOf(st, channelId)
  await bridge.hub.respondInteraction(interaction, verbosityMenu(key, current))
}

// The menu answers in place, like Kimaki's handleVerbositySelect.
async function verbositySelected(bridge, interaction, st, channelId) {
  const level = String((interaction.data?.values ?? [])[0] ?? '')
  if (!VERBOSITY_TEXT[level]) return
  const customId = String(interaction.data?.custom_id ?? '')
  const key = bridge.parentChannelId(st, channelId)
  if (customId.slice(VERBOSITY_PREFIX.length) !== key) {
    await bridge.hub.updateInteractionMessage(interaction, ephemeral('Run /verbosity in the target channel').content)
    return
  }
  const now = bridge.verbosityOf(st, channelId)
  if (now === level) {
    await bridge.hub.updateInteractionMessage(interaction, `Verbosity is already \`${level}\` for this channel.`)
    return
  }
  st.verbosity.set(key, level)
  bridge.markDirty()
  await bridge.hub.updateInteractionMessage(
    interaction,
    `Verbosity set to \`${level}\` for this channel.\n${VERBOSITY_TEXT[level]}\nApplies immediately, including active sessions.`,
  )
}

const HANDLERS = {
  abort: abortCommand,
  queue: queueCommand,
  'clear-queue': clearQueueCommand,
  btw: btwCommand,
  'context-usage': contextUsageCommand,
  'session-id': sessionIdCommand,
  verbosity: verbosityCommand,
}

export async function handleInteraction(bridge, interaction) {
  // Same gate as a message: owner, Administrator, Manage Server or the Kimaki role.
  if (!bridge.interactionMayDrive(interaction)) return
  // Component interactions (Kimaki's select menus and buttons).
  if (interaction.type === 3) {
    const customId = String(interaction.data?.custom_id ?? '')
    // The hub's queue buttons: remove, first, retry, merge.
    if (customId.startsWith('queue:')) {
      await bridge.queueAction(interaction)
      return
    }
    // A Workspace page's Send (the Briefing of a needs-decision call).
    if (customId.startsWith('ws:')) {
      await bridge.workspaceAction(interaction)
      return
    }
    if (!customId.startsWith(VERBOSITY_PREFIX)) return
    const target = await requireThread(bridge, interaction)
    if (!target) return
    await verbositySelected(bridge, interaction, target.st, target.channelId)
    return
  }
  const name = interaction.data?.name
  const run = HANDLERS[name]
  if (!run) return
  const target = await requireThread(bridge, interaction)
  if (!target) return
  await run(bridge, interaction, target)
}
