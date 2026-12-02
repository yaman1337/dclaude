# claude-discord-bridge

A Remote-Control-like Discord mirror for Claude Code. Every Claude Code session you start with `cc` gets its own post in a Discord forum channel. The post shows a live transcript of the session: your prompts, Claude's text, tool calls and tool results. You can reply in the post to send Claude a new prompt, and when Claude needs permission for a tool you can answer with **Allow** / **Deny** buttons. You don't have to be at the terminal for any of this.

Three pieces work together:

- **Daemon** (`src/daemon/`): one long-running process. It holds the only Discord gateway connection, tails each session's transcript and posts it to the forum.
- **Channel MCP server** (`src/channel/`): Claude Code starts one per session as a channel. It forwards Discord messages and permission verdicts into the session. It has no tools: Claude answers in its normal response, which is mirrored from the transcript.
- **Hooks** (`src/hooks/register.ts`): `SessionStart` / `SessionEnd` hooks that tell the daemon a session started (session id, transcript path, cwd) or ended.
- **Question hook** (`src/hooks/ask.ts`): a `PreToolUse` hook on `AskUserQuestion` that lets you answer Claude's multiple-choice questions from Discord.

## Requirements

- **Claude Code with channels support.** Channels are a research preview:
  - A custom channel like this one only loads with `--dangerously-load-development-channels server:discord-bridge`. The `bin/cc` launcher passes this flag for you.
  - Claude Code shows a consent dialog for the development channel **on every launch**. Accept it, or the session runs without the bridge.
  - Channels don't work in non-interactive mode (`claude -p`).
  - You must sign in with a claude.ai account. Channels aren't available when Claude Code runs through Amazon Bedrock or Google Vertex AI.
- **[Bun](https://bun.sh)** 1.2 or newer. The daemon, the hooks and the channel server all run on Bun.
- A Discord server you control, where you can add a bot.
- The launchd setup below only works on macOS. On other systems you can still run the daemon by hand.

## 1. Discord bot setup

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Open the **Bot** tab. Click **Reset Token** and copy the token. Discord shows it only once. It becomes `DISCORD_BOT_TOKEN`.
3. On the same **Bot** tab, find **Privileged Gateway Intents** and turn on **Message Content Intent**, then save. If you skip this, the bot still receives your thread messages but their text is empty, so your replies can't reach Claude.
4. Open **OAuth2 → URL Generator**:
   - Scopes: `bot`
   - Bot permissions:
     - View Channels
     - Send Messages
     - Send Messages in Threads
     - Create Posts (shown as **Create Public Threads** in some versions of the portal)
     - Read Message History
     - Attach Files
5. Open the generated URL and invite the bot to your server.
6. In your server, create a **Forum** channel, for example `#claude-sessions`, and make sure the bot can see it. Use a private server, or a forum only you (and people you trust) can see. See [Security](#security).
7. In Discord, turn on **User Settings → Advanced → Developer Mode**. Then:
   - Right-click the forum channel → **Copy Channel ID**. This is `FORUM_CHANNEL_ID`.
   - Right-click your own name (and anyone else who should be able to drive sessions) → **Copy User ID**. These go in `ALLOWED_USER_IDS`.

## 2. Configure `.env`

```sh
cp .env.example .env
```

Edit `.env`:

```sh
DISCORD_BOT_TOKEN=<your-bot-token>
FORUM_CHANNEL_ID=<your-forum-channel-id>
ALLOWED_USER_IDS=<your-discord-user-id>,<another-user-id>
BRIDGE_STATE_DIR=~/.claude-discord-bridge
```

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | yes | Bot token from step 1. |
| `FORUM_CHANNEL_ID` | yes | The forum channel that receives session posts. The daemon won't start if this channel is missing or isn't a forum. |
| `ALLOWED_USER_IDS` | yes | Comma-separated Discord user IDs. Only these users can send prompts or press permission buttons. You must list at least one. |
| `BRIDGE_STATE_DIR` | no | State directory. Default: `~/.claude-discord-bridge`. It holds the unix socket `bridge.sock`, `sessions.json` and, under launchd, `daemon.log`. |

`.env` is listed in `.gitignore`. Never commit it, and never paste the token anywhere else. If the token leaks, click **Reset Token** in the portal.

Only the daemon reads `.env`, because Bun loads `.env` from the directory it runs in. The hooks and the channel server run from your project directories and only read `BRIDGE_STATE_DIR` from their own environment. If you change `BRIDGE_STATE_DIR` from the default, you must also export it in the shell that runs `cc`.

## 3. Install

```sh
cd <path-to-this-repo>
bun install
```

Claude Code keeps its configuration in `~/.claude` by default (user settings are in `~/.claude/settings.json`, user-scope MCP servers are in `~/.claude.json`). **If `CLAUDE_CONFIG_DIR` is set, both files are in that directory instead** (`$CLAUDE_CONFIG_DIR/settings.json`, `$CLAUDE_CONFIG_DIR/.claude.json`). Edit the copies Claude Code actually reads.

### 3a. Register the channel MCP server (user scope)

The server must be named `discord-bridge`, because that name is what `bin/cc` loads.

With the CLI (run it from the repo directory):

```sh
claude mcp add discord-bridge -s user -e MCP_PROTOCOL_NEGOTIATION=legacy -- "$(which bun)" run "$PWD/src/channel/index.ts"
```

Or render `deploy/mcp-server.example.json` and merge its `mcpServers.discord-bridge` entry into the `mcpServers` object of your user config by hand:

```sh
sed -e "s|__BUN_PATH__|$(which bun)|g" -e "s|__REPO_DIR__|$PWD|g" \
  deploy/mcp-server.example.json > /tmp/discord-bridge-mcp.json
```

Run `claude mcp list` afterwards to check that `discord-bridge` is listed.

### 3b. Merge the hooks into `settings.json`

Render the hooks file with absolute paths:

```sh
sed -e "s|__BUN_PATH__|$(which bun)|g" -e "s|__REPO_DIR__|$PWD|g" \
  deploy/hooks.example.json > /tmp/discord-bridge-hooks.json
```

Then merge it into your user `settings.json`. **Add the hooks as extra entries. Don't replace what's already there.** Other plugins often have `SessionStart` / `SessionEnd` hooks of their own, and each event's array can hold any number of entries.

Before:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "some-other-plugin start" }
        ]
      }
    ]
  }
}
```

After:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "some-other-plugin start" }
        ]
      },
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/bun run /path/to/claude-discord-bridge/src/hooks/register.ts start",
            "timeout": 5
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/bun run /path/to/claude-discord-bridge/src/hooks/register.ts end",
            "timeout": 5
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/bun run /path/to/claude-discord-bridge/src/hooks/ask.ts",
            "timeout": 1500
          }
        ]
      }
    ]
  }
}
```

If you have `jq`, this does the same append. Back up the file first:

```sh
SETTINGS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
cp "$SETTINGS" "$SETTINGS.bak"
jq -s '.[0] as $s | .[1].hooks as $h
  | $s | .hooks.SessionStart = ((.hooks.SessionStart // []) + $h.SessionStart)
       | .hooks.SessionEnd   = ((.hooks.SessionEnd   // []) + $h.SessionEnd)
       | .hooks.PreToolUse   = ((.hooks.PreToolUse   // []) + $h.PreToolUse)' \
  "$SETTINGS.bak" /tmp/discord-bridge-hooks.json > "$SETTINGS"
```

The session hook script always exits 0 and gives up after 500 ms. If the daemon isn't running, sessions start as usual with no delay.

The `AskUserQuestion` hook (`src/hooks/ask.ts`) prints nothing unless the question was answered in Discord, so Claude Code shows its usual terminal dialog whenever the daemon is down or you're at the terminal. It waits at most 20 minutes (`BRIDGE_ASK_WAIT_MS`); keep the hook's `timeout` above that.

### 3c. The `cc` launcher

`bin/cc` runs `claude --dangerously-load-development-channels server:discord-bridge "$@"` with `MCP_PROTOCOL_NEGOTIATION=legacy` exported. Any extra arguments are passed through, so `cc --resume` and `cc --model ...` work.

Make it available as `cc`:

```sh
# in ~/.zshrc or ~/.bashrc
alias cc="<path-to-this-repo>/bin/cc"
```

`cc` is also the name of the system C compiler. An interactive alias only affects your shell, but if you symlink `bin/cc` into a directory early on your `PATH` instead, build tools that call `cc` will break. If that's a risk on your machine, use a different alias name.

Each time you run `cc`, Claude Code shows the development-channel consent dialog. Accept it.

## 4. Running the daemon

### Manually

```sh
cd <path-to-this-repo>
bun run daemon
```

Logs go to stderr. Press Ctrl-C to stop it. The daemon saves its state before it exits.

### With launchd (macOS)

`deploy/com.claude-discord-bridge.daemon.plist` runs the daemon at login and restarts it if it exits. Run these commands from the repo directory to render it into `~/Library/LaunchAgents` and load it:

```sh
mkdir -p -m 700 ~/.claude-discord-bridge
sed -e "s|__BUN_PATH__|$(which bun)|g" -e "s|__REPO_DIR__|$PWD|g" -e "s|__HOME__|$HOME|g" \
  deploy/com.claude-discord-bridge.daemon.plist \
  > ~/Library/LaunchAgents/com.claude-discord-bridge.daemon.plist

launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.claude-discord-bridge.daemon.plist
```

Under launchd, the daemon reads the token from `<repo>/.env`, because the plist sets the repo as its working directory. The plist also sets `BRIDGE_STATE_DIR` to `~/.claude-discord-bridge`.

- **Logs:** `~/.claude-discord-bridge/daemon.log`. Both stdout and stderr go there.
- **Restart** (for example, after a `git pull` or a `.env` change):

  ```sh
  launchctl kickstart -k gui/$(id -u)/com.claude-discord-bridge.daemon
  ```

- **Uninstall:**

  ```sh
  launchctl bootout gui/$(id -u)/com.claude-discord-bridge.daemon
  rm ~/Library/LaunchAgents/com.claude-discord-bridge.daemon.plist
  ```

Only one daemon can run per state directory. Stop the launchd job before you run `bun run daemon` by hand.

## 5. Using it

1. Make sure the daemon is running.
2. In a terminal, run `cc` in a project directory and accept the consent dialog.
3. A new forum post named `<project-dir> · HH:MM` appears, starting with `🟢 Session started in <project-dir>`.
4. Work in the terminal as usual. The post mirrors the session:
   - your prompts appear as **🧑 You**
   - Claude's text appears as **🤖 Claude**
   - tool calls appear with 🔧
   - tool results appear as `↳ result`. Results longer than 1500 characters are cut short, and the full output is attached as `tool-result-<id>.txt`.
5. Reply in the post to send Claude a prompt. Claude gets it as a channel message and answers in its normal response, which is mirrored like everything else.
6. When Claude asks you a multiple-choice question (`AskUserQuestion`) and your latest prompt came from Discord, the question is asked in the post: buttons for each option (a menu for multi-select), **Answer in terminal** to hand it back, or type your own answer in the thread. Claude Code then skips its terminal dialog. If your latest prompt was typed in the terminal, the question appears only in the terminal, as usual. While the question waits on Discord, the terminal shows the hook running and has no dialog.
7. When Claude asks for permission to use a tool, the post gets a `🔐 Permission needed: <tool>` message with **Allow** / **Deny** buttons. The terminal prompt is still there too, and whichever answer arrives first is the one that counts. Once a button is used, the message is labelled `✅ Allowed by <name>` or `❌ Denied by <name>`. If the session ends first, it's labelled `⌛ Expired`. If you answer in the terminal, the buttons are not removed. A later click still adds the `✅`/`❌` label and sends a verdict, but Claude Code has already applied your terminal answer and should ignore it.
8. Subagents: each tool call a subagent makes appears as a grey `↳ 🤖 <description> · <tool>` line, and when it finishes the post gets `✅ <agent> finished · <description> · <duration>` followed by its report. The status line counts running subagents and stays up until they finish.
9. Slash commands (registered in the forum's server when the daemon starts):
   - `/skill name:<skill> args:<text>` inside a session's post asks Claude to run one of that session's skills or custom commands. The name autocompletes from the skills Claude Code listed for that session.
   - `/status` inside a post shows what that session is doing; `/sessions` lists every live session with a link to its post.
   - `/usage` shows your plan's 5-hour and 7-day limits with reset times, plus the current session's model, context and cost. It reads what Claude Code gives the status line, so your status line script must save its stdin JSON to `~/.claude-discord-bridge/status/<session_id>.json`:
     ```sh
     input=$(cat)
     sid=$(printf '%s' "$input" | jq -r '.session_id // empty')
     [ -n "$sid" ] && { d="$HOME/.claude-discord-bridge/status"; mkdir -p "$d" && printf '%s' "$input" > "$d/$sid.json.tmp" && mv -f "$d/$sid.json.tmp" "$d/$sid.json"; } 2>/dev/null
     ```
   - Built-in CLI commands such as `/compact`, `/clear` or `/model` can't be run from Discord: Claude Code doesn't process slash commands in channel messages.
10. When the session ends, the post gets `🔴 Session ended`. If the session's channel connection drops without a clean end, it gets `🔌 Session disconnected` instead.

Other status messages:

- `🟢 Session resumed`: `cc --resume` / `cc --continue` reuses the post for that session.
- `🟢 Bridge reconnected`: the daemon restarted while this session was running.
- `⚠️ This session isn't connected; message not delivered.`: you replied in a post whose session isn't connected. This notice is posted at most once a minute per post.

## Architecture

```
  terminal: cc  ──►  claude (Claude Code process, pid P)
                       │                         │
       SessionStart /  │                         │ spawns (stdio MCP)
       SessionEnd hook │                         ▼
                       ▼               channel MCP server  (src/channel)
          src/hooks/register.ts          - capabilities: claude/channel,
          {session_id, transcript_path,    claude/channel/permission
           cwd, claude_pid: P}           - no tools
                       │                 - channel_hello {claude_pid: P}
                       │                         │  (reconnects with backoff,
                       │                         │   buffers while daemon down)
                       ▼                         ▼
        ┌──────────── unix socket: $BRIDGE_STATE_DIR/bridge.sock ───────────┐
        │                (state dir 0700, socket 0600, NDJSON)              │
        │                                                                   │
        │  daemon (src/daemon)                                              │
        │   registry: hook(P) + channel_hello(P)  ──►  session joined       │
        │   tailer:   transcript .jsonl ─► parse ─► render ─► send queue    │
        │             (per-post rate limit, 2000-char chunks, retries)      │
        │   sessions.json: session→post map, live hooks, transcript offsets │
        └──────────────────────────────┬────────────────────────────────────┘
                                       │ one gateway connection (discord.js)
                                       ▼
                    Discord forum channel ── one post (thread) per session
```

- **Session registration and PID join.** The `SessionStart` hook sends `hook_session_start` with the session id, transcript path, cwd and the Claude Code process id, which it finds by walking up `ps` parents. The channel server sends `channel_hello` with the same Claude pid. The daemon pairs the two by pid, and a session goes live only when both have arrived. That's why plain `claude` sessions get no post: their hook fires, but no channel ever says hello. (`CLAUDE_BRIDGE_PID` overrides pid discovery if the parent walk picks the wrong process.)
- **Transcript mirror.** When a session goes live, the daemon creates a forum post and tails the session's transcript JSONL. Each line is parsed into prompt, assistant text, tool call and tool result events, then rendered as Discord markdown. Rendering neutralises `@everyone`, `@here` and user mentions. Rendered messages go through a per-post send queue. The queue allows 4 messages per 5 seconds per post, merges consecutive text messages up to 2000 characters, and retries on rate limits.
- **Discord → session.** A message in a post from an allowlisted user is sent to that session's channel server. The channel server passes it to Claude Code as a `notifications/claude/channel` event.
- **Echo suppression.** Claude Code writes injected prompts to the transcript as `<channel …>` messages, so the tailer sees each Discord prompt again. The daemon remembers what it injected, and for 60 seconds it skips a matching transcript prompt instead of reposting it. Your Discord message appears in the post only once, as the message you wrote.
- **Permission relay.** Claude Code sends `notifications/claude/channel/permission_request` to the channel server, which forwards it to the daemon. The daemon waits for the post's queue to drain so the prompt appears after the tool call it refers to. Then it posts `🔐 Permission needed` with Allow/Deny buttons. A click from an allowlisted user becomes a `permission_verdict`, which the channel server passes back to Claude Code as `notifications/claude/channel/permission`. The terminal prompt stays open the whole time.
- **Restart recovery.** The daemon keeps `$BRIDGE_STATE_DIR/sessions.json` (written atomically, mode 0600). It holds the session → post mapping, the hook registrations of live sessions and each session's transcript byte offset. On startup, the daemon drops entries whose Claude pid is no longer running. When a surviving session's channel server reconnects, the daemon reuses its post, posts `🟢 Bridge reconnected`, and resumes tailing from the saved offset. Lines written while the daemon was down are posted once.

## Security

- **The allowlist is the only gate.** Anyone whose Discord user ID is in `ALLOWED_USER_IDS` can send prompts to an agent that has shell access on your machine, and can approve its tool use. Only list IDs you would trust with your terminal.
- **Full transcripts are posted to Discord.** That includes code, file contents, command output and anything secret that shows up in them (keys in `.env` files Claude reads, tokens in command output, and so on). Discord stores all of it.
- **Keep the server private.** Use a server, or at least a forum channel, that only you and your allowlisted users can see. Everyone who can read the forum can read every session.
- Messages and button clicks from users who aren't allowlisted are ignored and logged. Button clicks get an ephemeral "You're not allowed to answer this."
- The local socket sits in a `0700` state directory, so only your user account can talk to the daemon.

## Limitations

- **You can't interrupt from Discord.** Discord has nothing equivalent to pressing Esc. A message sent while Claude is busy waits until the next turn.
- **Sessions must be started with `cc`.** A plain `claude` session doesn't load the channel. Its hook still registers with the daemon, but no channel server joins, so no post is created.
- **Start the daemon before your sessions.** A session started while the daemon was down never reached the daemon through its hook, so it gets no post even after the daemon comes up. Sessions that were already registered survive a daemon restart.
- **Messages sent while the daemon is down are lost.** The daemon doesn't replay Discord history on startup.
- **The transcript format isn't documented.** The mirror parses Claude Code's transcript JSONL, so a Claude Code update could break or degrade it.
- **Research-preview flags may change.** `--dangerously-load-development-channels`, the channel capabilities and the consent dialog are all part of a research preview.
- **Discord limits apply.** Messages are split at 2000 characters, with code fences reopened in each part. Each post is rate-limited, so a very chatty session can fall behind the terminal for a while.

## Troubleshooting

**No post appears when I start a session.**
1. Is the daemon running? Check `~/.claude-discord-bridge/daemon.log` (launchd) or the terminal running `bun run daemon`. You should see `connected to Discord; forum …` and `listening on …/bridge.sock`.
2. Are the hooks merged into the `settings.json` Claude Code actually reads? Check `CLAUDE_CONFIG_DIR`. Are both `__BUN_PATH__` and `__REPO_DIR__` replaced with absolute paths?
3. Did you start the session with `cc` and accept the consent dialog?
4. Is `discord-bridge` in `claude mcp list`, at user scope?
5. Look for `session … joined (pid …)` in the daemon log. If it's missing, run with hook debugging on:

   ```sh
   BRIDGE_DEBUG=1 cc --debug
   ```

   With `BRIDGE_DEBUG` set, the hook writes its errors (for example, a failed socket connect) to stderr. To log the channel server to a file, set `BRIDGE_CHANNEL_LOG=/tmp/discord-bridge-channel.log` in the environment `cc` runs in. Without it, the channel server logs to stderr, which Claude Code shows in its MCP debug output.

**The bot sees my messages as empty / my replies have no text.**
Turn on **Message Content Intent** under **Bot → Privileged Gateway Intents** in the Developer Portal, then restart the daemon.

**My replies in Discord don't reach Claude.**
- Is your user ID in `ALLOWED_USER_IDS`? The daemon log shows `ignoring message from non-allowlisted user …`.
- If the bot answers `⚠️ This session isn't connected; message not delivered.`, the session ended, was started without `cc`, or its channel hasn't reconnected yet.
- If Claude is in the middle of a turn, the message waits until the next turn.

**Permission buttons never show up.**
- The session must be started with `cc`. Only a loaded channel receives permission requests.
- The request waits (up to 10 seconds) for the post's queue to drain before the buttons are posted, so they can lag behind the terminal.
- If the buttons say `⌛ Expired`, the session ended or disconnected before anyone answered.
- Clicks from users who aren't allowlisted are rejected.

**`daemon already running: …/bridge.sock is accepting connections`.**
Another daemon is using the same state directory, usually the launchd job. Use that one, or stop it (`launchctl bootout gui/$(id -u)/com.claude-discord-bridge.daemon`) before you start another. If the message says `refusing to replace non-socket file`, a regular file is sitting at the socket path. Remove it.

**The daemon exits at startup with `FORUM_CHANNEL_ID … was not found` or `… is not a forum channel`.**
Copy the ID of the forum channel itself, not of a post inside it. Also check that the bot was invited with View Channels access to that forum.

**`Missing required environment variable …` / `ALLOWED_USER_IDS must list at least one Discord user id`.**
The daemon didn't find `.env`. Run it from the repo directory, or check `WorkingDirectory` in the rendered plist.

## Development

```sh
bun test           # unit tests and an in-process end-to-end seam test (no Discord)
bunx tsc --noEmit  # typecheck
```

For the checks against real Discord, see [`docs/e2e-checklist.md`](docs/e2e-checklist.md).
