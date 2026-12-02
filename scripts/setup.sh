#!/usr/bin/env bash
# Installs the bridge for the current user: dependencies, the channel MCP
# server, the hooks, the /usage status line tap and, on macOS, the launchd
# daemon. Safe to run again after a `git pull` or a change to .env.
#
#   scripts/setup.sh                 install or update
#   scripts/setup.sh --uninstall     remove everything this script added
#
# Options: --no-daemon  --no-statusline  --skip-discord-check
#
# Uses the Claude Code config in $CLAUDE_CONFIG_DIR when it is set, else ~/.claude.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS="$CONFIG_DIR/settings.json"
STATE_DIR="${BRIDGE_STATE_DIR:-$HOME/.claude-discord-bridge}"
STATE_DIR="${STATE_DIR/#\~/$HOME}"
LABEL="com.claude-discord-bridge.daemon"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
MCP_NAME="discord-bridge"

uninstall=0 daemon=1 statusline=1 discord_check=1
for arg in "$@"; do
  case "$arg" in
    --uninstall) uninstall=1 ;;
    --no-daemon) daemon=0 ;;
    --no-statusline) statusline=0 ;;
    --skip-discord-check) discord_check=0 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
note() { printf '  · %s\n' "$*"; }
die() { printf '  ✗ %s\n' "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is not installed. $2"; }
need bun "Install it from https://bun.sh"
need claude "Install Claude Code: https://docs.claude.com/en/docs/claude-code"
need jq "Install it with 'brew install jq' (macOS) or your package manager"
BUN="$(command -v bun)"

backup_settings() {
  mkdir -p "$CONFIG_DIR"
  [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
  local bak="$SETTINGS.bak.$(date +%Y%m%d%H%M%S)"
  cp "$SETTINGS" "$bak"
  note "backed up settings.json to $bak"
}

# Removes this repo's hook entries; with --argjson add, appends the given ones.
write_hooks() {
  local add="$1" tmp
  tmp="$(mktemp)"
  jq --arg repo "$REPO/src/hooks/" --argjson add "$add" '
    def strip: map(.hooks |= map(select((.command // "") | contains($repo) | not)))
               | map(select((.hooks | length) > 0));
    reduce ("SessionStart", "SessionEnd", "PreToolUse") as $e (.;
      .hooks[$e] = (((.hooks[$e] // []) | strip) + ($add.hooks[$e] // []))
      | if (.hooks[$e] | length) == 0 then del(.hooks[$e]) else . end)
    | if (.hooks | length) == 0 then del(.hooks) else . end' "$SETTINGS" > "$tmp"
  mv "$tmp" "$SETTINGS"
}

if [ "$uninstall" = 1 ]; then
  step "Removing the bridge from $CONFIG_DIR"
  claude mcp remove "$MCP_NAME" -s user >/dev/null 2>&1 && ok "removed MCP server $MCP_NAME" || note "MCP server $MCP_NAME was not installed"
  if [ -f "$SETTINGS" ]; then
    backup_settings
    write_hooks '{}'
    ok "removed the bridge hooks"
    prev="$STATE_DIR/statusline.prev.json"
    if [ -f "$prev" ]; then
      tmp="$(mktemp)"
      jq --slurpfile p "$prev" 'if $p[0] == null then del(.statusLine) else .statusLine = $p[0] end' "$SETTINGS" > "$tmp" && mv "$tmp" "$SETTINGS"
      rm -f "$prev"
      ok "restored your previous status line"
    fi
  fi
  if [ "$daemon" = 1 ] && [ -f "$PLIST" ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    ok "stopped and removed the launchd daemon"
  fi
  note "left $STATE_DIR and .env in place; delete them yourself if you want them gone"
  exit 0
fi

step "1. Dependencies"
(cd "$REPO" && bun install --silent)
ok "bun install"

step "2. .env"
if [ ! -f "$REPO/.env" ]; then
  cp "$REPO/.env.example" "$REPO/.env"
  chmod 600 "$REPO/.env"
  die "created $REPO/.env from the example. Fill in DISCORD_BOT_TOKEN, FORUM_CHANNEL_ID and ALLOWED_USER_IDS, then run this again."
fi
if grep -Eq '^(DISCORD_BOT_TOKEN|FORUM_CHANNEL_ID|ALLOWED_USER_IDS)=(your-|$)' "$REPO/.env"; then
  die "$REPO/.env still has placeholder values. Fill them in, then run this again."
fi
chmod 600 "$REPO/.env"
ok ".env is filled in"

if [ "$discord_check" = 1 ]; then
  step "3. Discord"
  (cd "$REPO" && bun run src/tools/doctor.ts) || die "fix the Discord problems above, then run this again"
fi

step "4. Channel MCP server (user scope, in $CONFIG_DIR)"
claude mcp remove "$MCP_NAME" -s user >/dev/null 2>&1 || true
claude mcp add "$MCP_NAME" -s user -e MCP_PROTOCOL_NEGOTIATION=legacy -- "$BUN" run "$REPO/src/channel/index.ts" >/dev/null
ok "registered $MCP_NAME"

step "5. Hooks (in $SETTINGS)"
backup_settings
hooks="$(sed -e "s|__BUN_PATH__|$BUN|g" -e "s|__REPO_DIR__|$REPO|g" "$REPO/deploy/hooks.example.json")"
write_hooks "$hooks"
ok "SessionStart, SessionEnd and PreToolUse(AskUserQuestion) hooks installed"

if [ "$statusline" = 1 ]; then
  step "6. Status line tap for /usage"
  current="$(jq -r '.statusLine.command // ""' "$SETTINGS")"
  if [[ "$current" == *"$REPO/bin/statusline"* ]]; then
    ok "already installed"
  else
    mkdir -p -m 700 "$STATE_DIR"
    jq '.statusLine // null' "$SETTINGS" > "$STATE_DIR/statusline.prev.json"
    tmp="$(mktemp)"
    jq --arg tap "$REPO/bin/statusline" --arg current "$current" '
      .statusLine = ((.statusLine // {}) + {
        type: "command",
        command: (($tap | @sh) + (if $current == "" then "" else " " + ($current | @sh) end))
      })' "$SETTINGS" > "$tmp" && mv "$tmp" "$SETTINGS"
    if [ -n "$current" ]; then ok "wrapped your existing status line; it still shows exactly what it did"
    else ok "installed a small status line (model · context · 5-hour usage)"; fi
  fi
fi

step "7. Daemon"
if [ "$daemon" = 0 ]; then
  note "skipped; start it yourself with: cd $REPO && bun run daemon"
elif [ "$(uname)" = "Darwin" ]; then
  mkdir -p -m 700 "$STATE_DIR"
  mkdir -p "$(dirname "$PLIST")"
  sed -e "s|__BUN_PATH__|$BUN|g" -e "s|__REPO_DIR__|$REPO|g" -e "s|__HOME__|$HOME|g" \
    "$REPO/deploy/$LABEL.plist" > "$PLIST"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  for _ in $(seq 1 30); do [ -S "$STATE_DIR/bridge.sock" ] && break; sleep 0.5; done
  if [ -S "$STATE_DIR/bridge.sock" ]; then ok "launchd daemon running (log: $STATE_DIR/daemon.log)"
  else die "the daemon did not start; see $STATE_DIR/daemon.log"; fi
else
  note "not macOS: start the daemon with 'cd $REPO && bun run daemon', or see the README for a systemd unit"
fi

step "Done"
cat <<EOF
  Add a launcher alias to your shell config (~/.zshrc or ~/.bashrc):

      alias ccd="$REPO/bin/cc"

  Then open a new terminal, cd into a project and run: ccd
  Accept the "development channel" prompt, and a post appears in your forum.
EOF
