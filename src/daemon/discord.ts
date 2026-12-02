import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  HTTPError,
  MessageFlags,
  RateLimitError,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ForumChannel,
  type Interaction,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  ApplicationCommandOptionType,
  type Message,
  type MessageCreateOptions,
  type ThreadChannel,
} from "discord.js";
import type { Config } from "../shared/config.ts";
import {
  ThreadGoneError,
  type ButtonEvent,
  type ButtonSpec,
  type ButtonStyleName,
  type SelectSpec,
  type DiscordPort,
  type SendPayload,
  type ThreadMessageEvent,
  SLASH_COMMANDS,
  type AutocompleteEvent,
  type CommandEvent,
} from "./port.ts";
import type { Payload } from "./sendQueue.ts";

const DEFAULT_RETRY_AFTER_MS = 1000;
const UNKNOWN_CHANNEL = 10003;

const STYLES: Record<ButtonStyleName, ButtonStyle> = {
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
  secondary: ButtonStyle.Secondary,
};

export class DiscordRateLimitError extends Error {
  constructor(
    readonly retryAfter: number,
    override readonly cause: unknown,
  ) {
    super(`Discord rate limited; retry after ${retryAfter}ms`);
    this.name = "DiscordRateLimitError";
  }
}

function retryAfterFromRaw(raw: unknown): number | undefined {
  if (typeof raw !== "object" || raw === null || !("retry_after" in raw)) return undefined;
  const value = (raw as { retry_after: unknown }).retry_after;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
}

function wrapError(error: unknown, threadId?: string): unknown {
  if (threadId !== undefined && error instanceof DiscordAPIError && error.code === UNKNOWN_CHANNEL) {
    return new ThreadGoneError(threadId, error);
  }
  if (error instanceof RateLimitError) return new DiscordRateLimitError(error.retryAfter, error);
  if (error instanceof DiscordAPIError && error.status === 429) {
    return new DiscordRateLimitError(retryAfterFromRaw(error.rawError) ?? DEFAULT_RETRY_AFTER_MS, error);
  }
  if (error instanceof HTTPError && error.status === 429) return new DiscordRateLimitError(DEFAULT_RETRY_AFTER_MS, error);
  return error;
}

async function wrapped<T>(fn: () => Promise<T>, threadId?: string): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw wrapError(error, threadId);
  }
}

function toAttachments(files: Payload["files"]): AttachmentBuilder[] {
  return (files ?? []).map(
    (f) => new AttachmentBuilder(typeof f.data === "string" ? Buffer.from(f.data) : Buffer.from(f.data), { name: f.name }),
  );
}

function toButtonRow(buttons: ButtonSpec[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    buttons.map((b) =>
      new ButtonBuilder().setCustomId(b.customId).setLabel(clip(b.label, BUTTON_LABEL_LIMIT)).setStyle(STYLES[b.style]),
    ),
  );
}

const BUTTON_LABEL_LIMIT = 80;
const SELECT_TEXT_LIMIT = 100;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function toSelectRow(spec: SelectSpec): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(spec.customId)
    .setPlaceholder(clip(spec.placeholder, SELECT_TEXT_LIMIT))
    .setMinValues(spec.minValues)
    .setMaxValues(spec.maxValues)
    .addOptions(
      spec.options.map((o) => ({
        label: clip(o.label, SELECT_TEXT_LIMIT),
        value: o.value,
        ...(o.description ? { description: clip(o.description, SELECT_TEXT_LIMIT) } : {}),
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

function toMessageOptions(payload: SendPayload): MessageCreateOptions {
  const options: MessageCreateOptions = { allowedMentions: { parse: [] } };
  if (payload.content !== undefined && payload.content.length > 0) options.content = payload.content;
  if (payload.files && payload.files.length > 0) options.files = toAttachments(payload.files);
  const rows: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[] = [];
  if (payload.select) rows.push(toSelectRow(payload.select));
  if (payload.buttons && payload.buttons.length > 0) rows.push(toButtonRow(payload.buttons));
  if (rows.length > 0) options.components = rows;
  return options;
}

export class DiscordJsPort implements DiscordPort {
  private readonly client: Client;
  private readonly messageCallbacks: ((e: ThreadMessageEvent) => void)[] = [];
  private readonly buttonCallbacks: ((e: ButtonEvent) => void)[] = [];
  private readonly deleteCallbacks: ((threadId: string) => void)[] = [];
  private readonly commandCallbacks: ((e: CommandEvent) => void)[] = [];
  private readonly autocompleteCallbacks: ((e: AutocompleteEvent) => void)[] = [];
  private forum: ForumChannel | null = null;

  constructor(private readonly config: Config) {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      rest: {
        rejectOnRateLimit: (data) => data.method.toUpperCase() === "POST" && data.route.endsWith("/messages"),
      },
    });
    this.client.on(Events.MessageCreate, (message) => this.handleMessage(message));
    this.client.on(Events.InteractionCreate, (interaction) => this.handleInteraction(interaction));
    this.client.on(Events.ThreadDelete, (thread) => {
      if (thread.parentId !== this.config.forumChannelId) return;
      for (const cb of this.deleteCallbacks) cb(thread.id);
    });
  }

  async start(): Promise<void> {
    await this.client.login(this.config.token);
    const channel = await this.client.channels.fetch(this.config.forumChannelId).catch(() => null);
    if (!channel) {
      await this.client.destroy();
      throw new Error(`FORUM_CHANNEL_ID ${this.config.forumChannelId} was not found or is not visible to the bot`);
    }
    if (channel.type !== ChannelType.GuildForum) {
      await this.client.destroy();
      throw new Error(
        `FORUM_CHANNEL_ID ${this.config.forumChannelId} is not a forum channel (type ${ChannelType[channel.type]})`,
      );
    }
    this.forum = channel;
    await this.registerCommands(channel.guildId);
  }

  private async registerCommands(guildId: string): Promise<void> {
    try {
      await this.client.application?.commands.set(
        SLASH_COMMANDS.map((c) => ({
          name: c.name,
          description: c.description,
          options: c.options.map((o) => ({
            name: o.name,
            description: o.description,
            type: ApplicationCommandOptionType.String as const,
            required: o.required,
            autocomplete: o.autocomplete,
          })),
        })),
        guildId,
      );
    } catch (err) {
      console.error(
        `${new Date().toISOString()} could not register slash commands (re-invite the bot with the applications.commands scope): ${String(err)}`,
      );
    }
  }

  onCommand(cb: (e: CommandEvent) => void): void {
    this.commandCallbacks.push(cb);
  }

  onAutocomplete(cb: (e: AutocompleteEvent) => void): void {
    this.autocompleteCallbacks.push(cb);
  }

  async stop(): Promise<void> {
    this.forum = null;
    await this.client.destroy();
  }

  onThreadMessage(cb: (e: ThreadMessageEvent) => void): void {
    this.messageCallbacks.push(cb);
  }

  onButton(cb: (e: ButtonEvent) => void): void {
    this.buttonCallbacks.push(cb);
  }

  onThreadDelete(cb: (threadId: string) => void): void {
    this.deleteCallbacks.push(cb);
  }

  async sendTyping(threadId: string): Promise<void> {
    const thread = await this.thread(threadId);
    await wrapped(() => thread.sendTyping(), threadId);
  }

  async editMessage(threadId: string, messageId: string, content: string): Promise<void> {
    const thread = await this.thread(threadId);
    await wrapped(() => thread.messages.edit(messageId, { content, allowedMentions: { parse: [] } }), threadId);
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const thread = await this.thread(threadId);
    await wrapped(() => thread.messages.delete(messageId), threadId);
  }

  async createPost(title: string, first: Payload): Promise<{ threadId: string }> {
    const forum = this.forum;
    if (!forum) throw new Error("DiscordJsPort is not started");
    const thread = await wrapped(() => forum.threads.create({ name: title, message: toMessageOptions(first) }));
    return { threadId: thread.id };
  }

  async send(threadId: string, payload: SendPayload): Promise<{ messageId: string }> {
    const thread = await this.thread(threadId);
    const message = await wrapped(() => thread.send(toMessageOptions(payload)), threadId);
    return { messageId: message.id };
  }

  async editButtonsResolved(threadId: string, messageId: string, label: string): Promise<void> {
    const thread = await this.thread(threadId);
    await wrapped(async () => {
      const message = await thread.messages.fetch(messageId);
      const content = message.content.length > 0 ? `${message.content}\n${label}` : label;
      await message.edit({ content, components: [], allowedMentions: { parse: [] } });
    });
  }

  async archive(threadId: string): Promise<void> {
    try {
      const thread = await this.thread(threadId);
      await thread.setArchived(true);
    } catch {}
  }

  private async thread(threadId: string): Promise<ThreadChannel> {
    const channel = await wrapped(() => this.client.channels.fetch(threadId), threadId);
    if (!channel || !channel.isThread()) throw new Error(`Channel ${threadId} is not a thread`);
    return channel;
  }

  private handleMessage(message: Message): void {
    if (message.author.bot || message.webhookId || message.system) return;
    if (message.id === message.channelId) return;
    const channel = message.channel;
    if (!channel.isThread() || channel.parentId !== this.config.forumChannelId) return;
    const event: ThreadMessageEvent = {
      threadId: channel.id,
      parentId: channel.parentId,
      userId: message.author.id,
      userName: message.member?.displayName ?? message.author.displayName,
      text: message.content,
      messageId: message.id,
    };
    for (const cb of this.messageCallbacks) cb(event);
  }

  private handleInteraction(interaction: Interaction): void {
    if (interaction.isChatInputCommand()) {
      this.handleCommand(interaction);
      return;
    }
    if (interaction.isAutocomplete()) {
      this.handleAutocomplete(interaction);
      return;
    }
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) return;
    if (!interaction.customId.startsWith("perm:") && !interaction.customId.startsWith("ask:")) return;
    const event: ButtonEvent = {
      threadId: interaction.channelId,
      messageId: interaction.message.id,
      userId: interaction.user.id,
      userName: interaction.user.displayName,
      customId: interaction.customId,
      ...(interaction.isStringSelectMenu() ? { values: [...interaction.values] } : {}),
      ack: (text, ephemeral) => this.ack(interaction, text, ephemeral),
    };
    for (const cb of this.buttonCallbacks) cb(event);
  }

  private handleCommand(interaction: ChatInputCommandInteraction): void {
    const options: Record<string, string> = {};
    for (const o of interaction.options.data) if (typeof o.value === "string") options[o.name] = o.value;
    const event: CommandEvent = {
      name: interaction.commandName,
      threadId: interaction.channelId,
      userId: interaction.user.id,
      userName: interaction.user.displayName,
      options,
      reply: async (text, ephemeral) => {
        await wrapped(() =>
          interaction.reply({
            content: text,
            allowedMentions: { parse: [] },
            ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
          }),
        );
      },
    };
    for (const cb of this.commandCallbacks) cb(event);
  }

  private handleAutocomplete(interaction: AutocompleteInteraction): void {
    const event: AutocompleteEvent = {
      commandName: interaction.commandName,
      threadId: interaction.channelId,
      userId: interaction.user.id,
      focused: String(interaction.options.getFocused()),
      respond: async (choices) => {
        await wrapped(() => interaction.respond(choices.slice(0, 25)));
      },
    };
    for (const cb of this.autocompleteCallbacks) cb(event);
  }

  private async ack(interaction: ButtonInteraction | StringSelectMenuInteraction, text?: string, ephemeral?: boolean): Promise<void> {
    await wrapped(async () => {
      if (text !== undefined) {
        await interaction.reply({
          content: text,
          allowedMentions: { parse: [] },
          ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
        });
      } else {
        await interaction.deferUpdate();
      }
    });
  }
}
