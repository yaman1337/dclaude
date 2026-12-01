# Manual end-to-end checklist (real Discord)

`bun test` covers the daemon against a fake Discord port. This checklist covers what it can't: the real gateway, a real Claude Code process with the development channel loaded, and launchd.

## Before you start

- The bot is set up, `.env` is filled in, the MCP server and hooks are installed, and the launchd job is loaded, all as described in the README.
- Your Discord user ID is in `ALLOWED_USER_IDS`. A second Discord account that is **not** allowlisted is available for check 9.
- Keep the log open in its own terminal: `tail -f ~/.claude-discord-bridge/daemon.log`.
- Use a throwaway project directory, for example `mkdir -p /tmp/bridge-e2e-a /tmp/bridge-e2e-b`.

Write down any deviation next to the item that showed it.

## Checks

### 1. [ ] A post is created for each session
**Steps:** `cd /tmp/bridge-e2e-a && cc`, then accept the development-channel consent dialog.
**Expected:** Within a few seconds, the forum gets a new post named `bridge-e2e-a · HH:MM`. Its first message is `🟢 Session started in bridge-e2e-a`. The daemon log shows `session <id> joined (pid <pid>)`.

### 2. [ ] Two concurrent sessions are isolated
**Steps:** With session A still running, open a second terminal: `cd /tmp/bridge-e2e-b && cc`. Send a different prompt in each terminal (e.g. "say ALPHA" in A, "say BRAVO" in B). Then reply in B's post with "what did I just ask you to say?".
**Expected:** There are two separate posts. A's post shows only A's prompts and output, and B's post shows only B's. The Discord reply goes only to session B, and B's answer goes only to B's post.

### 3. [ ] A prompt typed in the terminal is mirrored
**Steps:** In session A, type `list the files in this directory` and press Enter.
**Expected:** A's post shows `**🧑 You**` followed by the prompt text, exactly once.

### 4. [ ] Assistant text and tool calls are mirrored
**Steps:** Continue from check 3 and let Claude run its tool (e.g. `ls` through Bash).
**Expected:** In order, the post shows: `🔧` `` `Bash` `` with the command in an `sh` code block, then `↳ result` with the output in a code block (or `↳ (no output)`), then `**🤖 Claude**` with Claude's answer text. Long assistant text is split into several messages of at most 2000 characters each, and code fences are reopened in each part.

### 5. [ ] A Discord reply is injected into the session and not posted twice
**Steps:** In A's post, as the allowlisted user, write `what is 2 + 2? answer in Discord`.
**Expected:** Claude Code in the terminal receives the message as a channel event and starts a turn. In the post, your own Discord message is the only copy of the prompt: the bot doesn't post a `**💬 You (Discord)**` echo of it. Claude's tool calls and text for that turn are mirrored as usual.

### 6. [ ] Claude answers through the reply tool
**Steps:** Same turn as check 5.
**Expected:** Claude calls the `discord-bridge` `reply` tool. The post shows `**🤖 Claude → you**` followed by the answer. The tool call is also mirrored as a `🔧` line, which is expected. The terminal shows the reply tool succeeding ("Sent to Discord.").

### 7. [ ] Long tool output is attached as a file
**Steps:** In session A, ask: `run: seq 1 2000`.
**Expected:** The `↳ result` message shows a code block with the first ~1500 characters, followed by `… truncated, full output attached`. A file named `tool-result-<id>.txt` is attached, containing the full output (all 2000 lines).

### 8. [ ] The Allow and Deny buttons resolve the permission prompt
The terminal and Discord race for every permission prompt, and the first answer wins. Do this check in a session that is **not** in a permission mode that auto-approves the tool.

**Steps (Allow):** Ask Claude to `create a file called hello.txt containing hi`. When the terminal shows the permission prompt, don't touch the terminal. Click **Allow** in the post.
**Expected:** The post shows `🔐 Permission needed: \`Write\`` (or `Edit`) with a description and an input preview, followed by the **Allow** / **Deny** buttons. After the click, the buttons disappear, the message gains the line `✅ Allowed by <your name>`, the terminal prompt closes, and the file is written.

**Steps (Deny):** Ask for a second file and click **Deny** this time.
**Expected:** The buttons disappear, the message gains `❌ Denied by <your name>`, the terminal prompt closes, and Claude reports that the tool use was denied.

**Steps (terminal answers first):** Ask for a third file. Answer the prompt **in the terminal**, then click a button in Discord.
**Expected:** The terminal answer takes effect immediately. The Discord buttons are **not** removed when you answer in the terminal. Clicking one afterwards still labels the message `✅`/`❌` and sends a verdict, but Claude Code has already applied the terminal answer and should ignore it, so record what actually happens. Clicking a button on a message that was already answered from Discord gives an ephemeral "This request was already answered."

### 9. [ ] A user who isn't allowlisted is ignored
**Steps:** Use the second, non-allowlisted account to write a message in A's post. While a permission prompt is open, click one of its buttons with that account too.
**Expected:** The message is not injected: nothing happens in the terminal, and the daemon log shows `ignoring message from non-allowlisted user <id> in thread <id>`. The button click gets an ephemeral "You're not allowed to answer this." and the prompt stays open.

### 10. [ ] After a daemon restart, the session reconnects and catches up exactly once
**Steps:**
1. Keep session A running and idle.
2. Run `launchctl bootout gui/$(id -u)/com.claude-discord-bridge.daemon` (this stops the daemon).
3. In session A, give a prompt that produces output (e.g. `say DOWNTIME-MARKER and run: date`) and wait for the turn to finish.
4. Run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.claude-discord-bridge.daemon.plist`.
5. Once the reconnect from step 4 has shown up, run `launchctl kickstart -k gui/$(id -u)/com.claude-discord-bridge.daemon` while the session is idle.

**Expected:** Within about 10 seconds of the daemon coming back (the channel server reconnects with backoff of up to 10 seconds), A's existing post, not a new one, shows `🟢 Bridge reconnected`. Then the DOWNTIME-MARKER prompt, tool call and output from step 3 appear **exactly once**: nothing is missing and nothing is posted twice. A message sent from the post afterwards reaches the session. Messages written in Discord while the daemon was down are **not** delivered, and that's expected. After step 5, the post gets another `🟢 Bridge reconnected` and nothing is reposted.

### 11. [ ] The session works normally while the daemon is stopped
**Steps:** Stop the daemon (`launchctl bootout …`). Start a new session with `cc` in `/tmp/bridge-e2e-b`, and in the already-running session A, give a prompt that needs a tool permission.
**Expected:** `cc` starts without any noticeable delay (the hook gives up after 500 ms), and both sessions work normally in the terminal. Permission prompts can be answered in the terminal. If Claude tries the `reply` tool, it gets an error saying the daemon isn't reachable, and the session continues. No post is created for the new session, even after the daemon is restarted. That's a known limitation: its hook never reached the daemon.

### 12. [ ] `/clear` in a session
**Steps:** With the daemon running, type `/clear` in session A.
**Expected:** Claude Code starts a new session id in the same process. A's old post gets `🔴 Session ended`. A new post is created for the cleared session, starting with `🟢 Session started in bridge-e2e-a`, and later prompts are mirrored there. A Discord reply in the old post gets `⚠️ This session isn't connected; message not delivered.`

### 13. [ ] Ending a session posts the 🔴 note
**Steps:** Exit session B (`/exit` or Ctrl-D twice).
**Expected:** The last lines of the transcript are still mirrored, then B's post gets `🔴 Session ended`. Any permission buttons still open in that post change to `⌛ Expired`. If the process is killed instead of exiting cleanly (e.g. `kill -9`), the post gets `🔌 Session disconnected`.

### 14. [ ] Resuming reuses the post
**Steps:** In `/tmp/bridge-e2e-b`, run `cc --resume` and pick the session from check 13.
**Expected:** The existing post for that session gets `🟢 Session resumed` instead of a new post being created, and new activity is mirrored there. If Claude Code gives the resumed session a new session id, you get a new post instead. Write down which one happened.
