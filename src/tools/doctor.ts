import { ApplicationFlagsBitField, ChannelType, Client, GatewayIntentBits, PermissionFlagsBits } from "discord.js";
import { loadConfig, type Config } from "../shared/config.ts";
import { SLASH_COMMANDS } from "../daemon/port.ts";

/**
 * Checks the Discord side of the setup without starting the bridge: the token,
 * the Message Content intent, the forum channel, the bot's permissions in it,
 * the allowlisted users and the slash commands. Never prints the token.
 */

const REQUIRED_PERMISSIONS: [string, bigint][] = [
  ["View Channels", PermissionFlagsBits.ViewChannel],
  ["Send Messages", PermissionFlagsBits.SendMessages],
  ["Send Messages in Threads", PermissionFlagsBits.SendMessagesInThreads],
  ["Create Posts", PermissionFlagsBits.CreatePublicThreads],
  ["Read Message History", PermissionFlagsBits.ReadMessageHistory],
  ["Attach Files", PermissionFlagsBits.AttachFiles],
];

let failures = 0;
const ok = (msg: string) => console.log(`  ✓ ${msg}`);
const warn = (msg: string) => console.log(`  ! ${msg}`);
const fail = (msg: string) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};

async function check(config: Config): Promise<void> {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  try {
    try {
      await client.login(config.token);
    } catch (err) {
      fail(`DISCORD_BOT_TOKEN was rejected by Discord (${err instanceof Error ? err.message : String(err)}). Reset the token in the Developer Portal → Bot and paste the new one.`);
      return;
    }
    await new Promise<void>((resolve) => (client.isReady() ? resolve() : client.once("clientReady", () => resolve())));
    ok(`token works; the bot is ${client.user?.tag}`);

    const app = await client.application?.fetch();
    const flags = new ApplicationFlagsBitField(app?.flags ?? 0);
    if (flags.any(["GatewayMessageContent", "GatewayMessageContentLimited"])) {
      ok("Message Content Intent is on");
    } else {
      fail("Message Content Intent is off: Developer Portal → Bot → Privileged Gateway Intents → Message Content Intent → Save");
    }

    const channel = await client.channels.fetch(config.forumChannelId).catch(() => null);
    if (!channel) {
      fail(`FORUM_CHANNEL_ID ${config.forumChannelId} was not found. Either the ID is wrong or the bot can't see the channel (invite the bot, and check the forum's permissions).`);
      return;
    }
    if (channel.type !== ChannelType.GuildForum) {
      fail(`FORUM_CHANNEL_ID points to a ${ChannelType[channel.type]} channel, not a Forum. Copy the ID of the forum itself, not of a post in it.`);
      return;
    }
    ok(`forum channel #${channel.name} in server "${channel.guild.name}"`);

    const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
    const perms = channel.permissionsFor(me);
    const missing = REQUIRED_PERMISSIONS.filter(([, bit]) => !perms.has(bit)).map(([name]) => name);
    if (missing.length === 0) ok("the bot has every permission it needs in the forum");
    else fail(`the bot is missing these permissions in #${channel.name}: ${missing.join(", ")}`);

    for (const id of config.allowedUserIds) {
      const member = await channel.guild.members.fetch(id).catch(() => null);
      if (!member) {
        fail(`allowlisted user ${id} is not a member of "${channel.guild.name}" (or the ID is wrong: right-click your name → Copy User ID)`);
        continue;
      }
      if (channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) ok(`allowlisted user ${member.user.tag} can see the forum`);
      else fail(`allowlisted user ${member.user.tag} can't see #${channel.name}`);
    }

    const everyone = channel.permissionsFor(channel.guild.roles.everyone);
    if (everyone.has(PermissionFlagsBits.ViewChannel)) {
      warn(`everyone in "${channel.guild.name}" can read #${channel.name}, and with it every mirrored session. Make the forum private if other people are in this server.`);
    }

    try {
      const commands = await channel.guild.commands.fetch();
      const names = new Set(commands.map((c) => c.name));
      const absent = SLASH_COMMANDS.map((c) => c.name).filter((n) => !names.has(n));
      if (absent.length === 0) ok("slash commands are registered");
      else warn(`slash commands not registered yet (${absent.join(", ")}). The daemon registers them when it starts.`);
    } catch {
      fail("can't manage slash commands: re-invite the bot with both the `bot` and `applications.commands` scopes");
    }
  } finally {
    await client.destroy();
  }
}

async function main(): Promise<void> {
  console.log("Discord");
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    fail(`${err instanceof Error ? err.message : String(err)} (fill in .env in the repo directory; see .env.example)`);
    process.exit(1);
  }
  await check(config);
  console.log(failures === 0 ? "\nAll Discord checks passed." : `\n${failures} problem${failures === 1 ? "" : "s"} found.`);
  process.exit(failures === 0 ? 0 : 1);
}

if (import.meta.main) void main();
