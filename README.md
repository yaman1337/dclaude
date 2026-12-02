# claude-discord-bridge

Drive your Claude Code sessions from Discord, like Remote Control.

Every Claude Code session you start with the launcher gets its own post in a Discord forum channel. The post mirrors the session as it happens, and you can take over from your phone:

- **Live mirror.** Your prompts, Claude's replies, tool calls (`📄 Read`, `💻 Bash`, `✏️ Edit` …) and short results, with long output attached as a file.
- **Reply to steer.** Write in the post and the message goes to Claude as your next prompt. Claude answers in the session as usual, and the answer shows up in the post.
- **Permission prompts.** When Claude needs permission for a tool, the post gets **Allow** / **Deny** buttons.
- **Questions.** Claude's multiple-choice questions (`AskUserQuestion`) become buttons or a menu.
- **Progress.** A `✻ Pondering… (1m 12s · Bash)` line plus the typing indicator while Claude works, and a line for each tool a subagent calls.
- **Slash commands.** `/usage` (plan limits), `/status`, `/sessions` and `/skill` (run one of the session's skills).

The terminal keeps working as normal; Discord is a second window onto the same session.

> [!WARNING]
> Everything the session shows goes to Discord: code, file contents, command output and any secrets in them. Anyone you allowlist can run commands on your computer through Claude. Use a private server. See [Security](#security).

## Contents

- [Requirements](#requirements)
- [Set it up with Claude Code](#set-it-up-with-claude-code)
- [Setup, step by step](#setup-step-by-step)
- [Using it](#using-it)
- [Updating and uninstalling](#updating-and-uninstalling)
- [Security](#security)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [How it works](#how-it-works)
- [Development](#development)

## Requirements

- **macOS** for the one-command install. Linux works with a manual daemon step ([below](#linux)). Windows isn't supported.
- **[Claude Code](https://docs.claude.com/en/docs/claude-code)**, signed in with a claude.ai account (Pro, Max, Team or Enterprise). Channels are a research preview and don't work through Amazon Bedrock, Google Vertex AI or `claude -p`. Tested with Claude Code 2.1.333.
- **[Bun](https://bun.sh)** 1.2 or newer: `curl -fsSL https://bun.sh/install | bash`
- **[jq](https://jqlang.org)**: `brew install jq`
- **git** and a **Discord account**.

## Set it up with Claude Code

Claude can do most of this for you. Clone the repo, start Claude Code inside it, and paste this prompt:

```sh
git clone <this-repo-url> claude-discord-bridge
cd claude-discord-bridge
claude
```

```text
Set up this Discord bridge for me by following README.md.
Walk me through the Discord steps (server, private forum channel, bot,
invite, IDs) one at a time and wait for me to confirm each one.
Don't ask me for the bot token: I'll paste it into .env myself.
Then fill in the rest of .env, run scripts/setup.sh, fix anything it
reports, and tell me how to start my first session.
```

The Discord part has to be clicked through by you, because Claude can't log in to Discord for you. Everything on your computer is handled by `scripts/setup.sh`, and `bun run doctor` checks your Discord setup and says exactly what's wrong.

## Setup, step by step

About 10 minutes. Steps 1–5 happen in Discord, and steps 6–8 in your terminal.

### Step 1. Create a Discord server

You need a server where you're the owner or an admin. A new one, just for this, is best.

1. In Discord, click **+** (*Add a Server*) at the bottom of the server list.
2. Choose **Create My Own** → **For me and my friends**.
3. Name it (e.g. `claude`) and click **Create**.

### Step 2. Create a private forum channel

The bridge posts each session as a post in a **Forum** channel.

1. Next to **TEXT CHANNELS** (or any category), click **+** (*Create Channel*).
2. Choose **Forum** and name it `claude-sessions`.
   - If **Forum** isn't offered, turn on Community for the server: **Server Settings → Enable Community**, then try again.
3. Turn on **Private Channel** if anyone besides you is in the server, then click **Create Channel**.

### Step 3. Create the bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Name it (e.g. `claude-bridge`), accept the terms and click **Create**.
2. Open the **Bot** tab.
3. Click **Reset Token**, confirm, and copy the token. **Discord shows it only once.** Keep it somewhere safe for step 6, and never share it or paste it into a chat.
4. On the same page, under **Privileged Gateway Intents**, turn on **Message Content Intent** and click **Save Changes**. Without it, your Discord replies arrive empty.
5. Optional but recommended: stop strangers from adding your bot to their servers.
   - Open the **Installation** tab and set **Install Link** to **None**. Save.
   - Back on the **Bot** tab, turn off **Public Bot** and save.

### Step 4. Invite the bot to your server

1. In the Developer Portal, open **OAuth2** and scroll down to **OAuth2 URL Generator**.
2. Under **Scopes**, tick **`bot`** and **`applications.commands`**.
3. Under **Bot Permissions**, tick:
   - View Channels
   - Send Messages
   - Send Messages in Threads
   - Create Public Threads (shown as *Create Posts* in some versions)
   - Read Message History
   - Attach Files
4. Make sure **Integration Type** is **Guild Install**, then copy the **Generated URL** at the bottom.
5. Open the URL in your browser, pick your server from step 1, click **Continue** and then **Authorize**.
6. If you made the forum private in step 2, let the bot in: right-click `#claude-sessions` → **Edit Channel → Permissions → Add members or roles**, pick the bot and click **Done**.

### Step 5. Copy the IDs

1. In Discord, open **User Settings → Advanced** and turn on **Developer Mode**.
2. Right-click the `#claude-sessions` forum → **Copy Channel ID**. Save it as the forum channel ID.
3. Click your own avatar or name → **Copy User ID**. Save it as your user ID. Do the same for anyone else you trust to drive your sessions (they must be in the server too).

### Step 6. Get the code and fill in `.env`

```sh
git clone <this-repo-url> claude-discord-bridge
cd claude-discord-bridge
cp .env.example .env
```

Open `.env` in an editor and fill it in:

```sh
DISCORD_BOT_TOKEN=<the bot token from step 3>
FORUM_CHANNEL_ID=<the forum channel ID from step 5>
ALLOWED_USER_IDS=<your user ID>           # several IDs: comma-separated, no spaces
BRIDGE_STATE_DIR=~/.claude-discord-bridge
```

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | yes | The bot's token. Anyone with it controls the bot. |
| `FORUM_CHANNEL_ID` | yes | The forum that gets one post per session. |
| `ALLOWED_USER_IDS` | yes | Discord user IDs allowed to send prompts, press buttons and use the slash commands. Everyone else is ignored. |
| `BRIDGE_STATE_DIR` | no | Where the daemon keeps its socket, state and log. Default `~/.claude-discord-bridge`. If you change it, also export it in the shell where you start sessions. |

`.env` is in `.gitignore`, so it never gets committed.

### Step 7. Run the setup script

```sh
scripts/setup.sh
```

It does everything on your computer and is safe to run again:

1. Installs the dependencies (`bun install`).
2. Checks `.env`, then runs the **Discord doctor**: your token, the Message Content intent, the forum, the bot's permissions, your user IDs and the slash commands. Each problem is printed with how to fix it. You can run this check on its own anytime with `bun run doctor`.
3. Registers the `discord-bridge` MCP server (the "channel") in your Claude Code user config.
4. Adds three hooks to your Claude Code `settings.json`, after backing it up: `SessionStart`, `SessionEnd` and `PreToolUse` for `AskUserQuestion`. Your existing hooks are kept.
5. Adds the status line tap that feeds `/usage`. If you already have a status line, it is wrapped and still shows exactly what it did; if not, you get a small one (`Opus · ctx 18% · 5h 42%`). Skip this with `--no-statusline`.
6. Installs and starts the daemon as a launchd agent, so it runs at login and restarts if it crashes. Skip this with `--no-daemon`.

**Using a separate Claude Code profile?** If you start Claude with `CLAUDE_CONFIG_DIR` set (for example a work profile in `~/.claude-work`), run setup with the same value so it edits that profile:

```sh
CLAUDE_CONFIG_DIR=~/.claude-work scripts/setup.sh
```

### Step 8. Start a session

Sessions only connect to Discord when started through `bin/cc`, which loads the channel. Add an alias to `~/.zshrc` (or `~/.bashrc`):

```sh
alias ccd="/absolute/path/to/claude-discord-bridge/bin/cc"
# with a separate profile:
# alias ccd='CLAUDE_CONFIG_DIR=~/.claude-work /absolute/path/to/claude-discord-bridge/bin/cc'
```

Open a new terminal, go to any project and run:

```sh
ccd            # also works: ccd --resume, ccd --continue, ccd --model opus
```

Claude Code asks you to confirm the **development channel** `server:discord-bridge`. Choose to load it; it asks on every launch while channels are a research preview. A post called `<project> · HH:MM` appears in `#claude-sessions`. Send a prompt in the terminal or in the post, and you're set.

<a id="linux"></a>
**Linux:** setup can't install launchd there, so run `scripts/setup.sh --no-daemon` and then either keep `bun run daemon` running in a terminal, or use this systemd user unit (untested), saved as `~/.config/systemd/user/claude-discord-bridge.service`:

```ini
[Unit]
Description=claude-discord-bridge daemon

[Service]
WorkingDirectory=/absolute/path/to/claude-discord-bridge
ExecStart=/absolute/path/to/bun run src/daemon/index.ts
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now claude-discord-bridge
```

## Using it

### What the post shows

| In the post | Meaning |
|---|---|
| `🟢 Session started in project` | A new session. On a long resumed session, only the last 3 prompts are posted (`⏪ Earlier history not shown`). |
| **🧑 You** / **💬 You (Discord)** | A prompt you typed in the terminal / in Discord. |
| **🤖 Claude** | Claude's reply. Tables are reformatted so they read well on a phone. |
| `💻 Bash`, `📄 Read`, `✏️ Edit` … | Tool calls, with a short result (`↳ 42 lines`). Long output is attached as a file. |
| `-# ↳ 🤖 description · tool` | A tool call made by a subagent; `✅ agent finished` follows with its report. |
| `✻ Pondering… (1m 12s · Bash)` | Claude is working. It disappears when the turn ends; long turns leave `✻ Pondered for 3m 5s`. |
| `🔐 Permission needed` | Press **Allow** or **Deny**. The terminal prompt stays open too, and whichever answer comes first wins. |
| `🗳️ question` | Claude asked you something: pick an option, type your own answer in the post, or press **Answer in terminal**. |
| `🔁 Switched to session` | You ran `/resume` or `/clear` inside the session; the same post continues. |
| `🔴 Session ended` / `🔌 Session disconnected` | Claude Code exited. |

Claude's questions are only sent to Discord when your latest prompt came from Discord. If you're typing in the terminal, they stay in the terminal.

Deleting a post doesn't touch the session. If the session is still running, the bridge opens a new post and carries on.

### Slash commands

Type `/` in Discord and pick the bridge's commands from the menu. Only you see the replies.

| Command | Where | What it does |
|---|---|---|
| `/usage` | anywhere | Plan limits (5-hour and 7-day, with reset times), and inside a post that session's model, context and cost. |
| `/status` | in a post | What that session is doing right now. |
| `/sessions` | anywhere | Every live session, with links to the posts. |
| `/skill name args` | in a post | Asks Claude to run one of that session's skills or custom commands; `name` autocompletes. |

Claude Code's built-in commands (`/compact`, `/clear`, `/model` …) can't be run from Discord, because Claude Code doesn't accept slash commands in channel messages. Type those in the terminal.

## Updating and uninstalling

**Update:**

```sh
git pull && scripts/setup.sh
```

The script restarts the daemon. Running sessions reconnect on their own; to pick up changes to the channel or hooks, restart a session with `ccd --continue`.

**Uninstall:**

```sh
scripts/setup.sh --uninstall
```

This removes the MCP server, the hooks, the launchd agent and the status line tap (your previous status line comes back). `settings.json` is backed up first. It leaves `.env` and `~/.claude-discord-bridge`, so delete those yourself if you want them gone. Then delete the bot in the Developer Portal.

## Security

- **The allowlist is the only gate.** Anyone in `ALLOWED_USER_IDS` can prompt an agent that has shell access to your computer and approve its tool use. Only list people you'd hand your unlocked laptop to. Everyone else is ignored: their messages are dropped, and their button clicks and commands are refused.
- **Everything is posted to Discord.** That includes code, file contents, command output and any secrets in them (keys in files Claude reads, tokens printed by commands). Discord stores it all. Keep the forum private: anyone who can read it can read every session. `bun run doctor` warns when the forum is visible to `@everyone`.
- **Guard the bot token.** It lives only in `.env` (mode 600). If it leaks, click **Reset Token** in the Developer Portal and update `.env`.
- **Nothing goes through your Claude account.** The bot, the daemon and the socket all run on your computer. Someone else signed in to the same Claude account doesn't get access to your sessions or your Discord bridge.
- **Local access.** The daemon's socket and state are readable only by your user account (`0700` directory, `0600` socket).

## Limitations

- **You can't interrupt from Discord.** There's no equivalent of pressing Esc. A message sent while Claude is busy waits for the next turn.
- **Built-in slash commands only work in the terminal.** See [Slash commands](#slash-commands).
- **Only sessions started with `ccd` (`bin/cc`) are bridged.** A plain `claude` session has no channel, so it gets no post.
- **Start the daemon before your sessions.** A session started while the daemon was down never registered, so it gets no post until you restart it. Sessions already registered survive a daemon restart.
- **The consent prompt appears on every launch.** That's how Claude Code's research-preview channels work.
- **It depends on undocumented formats.** The mirror reads Claude Code's transcript files, so a Claude Code update can break or degrade it.
- **Discord limits apply.** Long messages are split at 2000 characters, and a very chatty session can fall a few seconds behind the terminal.

## Troubleshooting

Start with:

```sh
bun run doctor                                 # checks the Discord side
tail -f ~/.claude-discord-bridge/daemon.log    # the daemon's log
```

**No post appears when I start a session.**
1. Is the daemon running? The log should show `connected to Discord` and `listening on …/bridge.sock`. Restart it with `launchctl kickstart -k gui/$(id -u)/com.claude-discord-bridge.daemon`.
2. Did you start with `ccd`, and did you accept the development channel prompt?
3. Was setup run for the Claude Code profile you're using? Check `claude mcp list` (with the same `CLAUDE_CONFIG_DIR`) for `discord-bridge`.
4. The log should show `session … joined`. If it doesn't, start with `BRIDGE_DEBUG=1 ccd --debug` to see hook errors.

**My replies in Discord don't reach Claude.**
- `⚠️ This session isn't connected`: the session ended, or wasn't started with `ccd`.
- The log says `ignoring message from non-allowlisted user`: add your ID to `ALLOWED_USER_IDS` and restart the daemon.
- Replies arrive empty: turn on **Message Content Intent** (step 3) and restart the daemon.
- Claude is mid-turn: the message waits for the next turn.

**The slash commands don't show up.**
Re-invite the bot with the `applications.commands` scope (step 4), restart the daemon, then restart the Discord app.

**`/usage` says there's no data yet.**
It needs the status line tap (setup step 5) and a session that has drawn its status line at least once.

**`daemon already running`.**
Another daemon, usually the launchd one, is using the same state directory. Use it, or stop it with `launchctl bootout gui/$(id -u)/com.claude-discord-bridge.daemon`.

**The `AskUserQuestion` dialog doesn't appear in the terminal.**
While a question is waiting in Discord, the terminal shows the hook running. Answer it in the post, or press **Answer in terminal** there to get the normal dialog back.

## How it works

```
  terminal: ccd ──► claude (Claude Code, pid P)
                     │                          │ starts (stdio MCP)
     SessionStart /  │                          ▼
     SessionEnd /    │              channel server (src/channel)
     AskUserQuestion │                claude/channel + claude/channel/permission
     hooks           │                no tools; reconnects if the daemon restarts
                     ▼                          │
      ┌──────── unix socket  ~/.claude-discord-bridge/bridge.sock ────────┐
      │  daemon (src/daemon)                                              │
      │   pairs hook + channel by Claude's pid  ─►  session goes live     │
      │   tails the transcript .jsonl ─► render ─► rate-limited queue     │
      │   watches subagent transcripts and the status line snapshots      │
      └──────────────────────────────┬────────────────────────────────────┘
                                     │ one Discord gateway connection
                                     ▼
                   Discord forum ── one post per session
```

- **Hooks** (`src/hooks/register.ts`) tell the daemon when a session starts or ends, and where its transcript is. The **channel server** (`src/channel/`) is an MCP server Claude Code starts for each session; it delivers your Discord messages as prompts and relays permission requests. The daemon pairs the two by the Claude Code process id.
- **Mirror.** The daemon tails the session's transcript file and renders each line for Discord. It doesn't need Claude to cooperate: whatever the terminal shows, the post shows.
- **Questions** (`src/hooks/ask.ts`) are a `PreToolUse` hook: when you answer in Discord, it hands the answer to Claude Code, which then skips its terminal dialog. If the daemon is down or you're at the terminal, it does nothing.
- **Restarts.** The daemon saves `sessions.json` (the session → post mapping and how far each transcript was read) and resumes where it left off.

## Development

```sh
bun test           # unit tests and an end-to-end test against a fake Discord
bunx tsc --noEmit  # typecheck
bun run doctor     # check a real Discord setup
```

[`docs/e2e-checklist.md`](docs/e2e-checklist.md) has the manual checks against real Discord.
