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
  type ButtonInteraction,
  type ForumChannel,
  type Interaction,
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
  type DiscordPort,
  type SendPayload,
  type ThreadMessageEvent,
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
    buttons.map((b) => new ButtonBuilder().setCustomId(b.customId).setLabel(b.label).setStyle(STYLES[b.style])),
  );
}

function toMessageOptions(payload: SendPayload): MessageCreateOptions {
  const options: MessageCreateOptions = { allowedMentions: { parse: [] } };
  if (payload.content !== undefined && payload.content.length > 0) options.content = payload.content;
  if (payload.files && payload.files.length > 0) options.files = toAttachments(payload.files);
  if (payload.buttons && payload.buttons.length > 0) options.components = [toButtonRow(payload.buttons)];
  return options;
}

export class DiscordJsPort implements DiscordPort {
  private readonly client: Client;
  private readonly messageCallbacks: ((e: ThreadMessageEvent) => void)[] = [];
  private readonly buttonCallbacks: ((e: ButtonEvent) => void)[] = [];
  private readonly deleteCallbacks: ((threadId: string) => void)[] = [];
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
    if (!interaction.isButton() || !interaction.customId.startsWith("perm:")) return;
    const event: ButtonEvent = {
      threadId: interaction.channelId,
      messageId: interaction.message.id,
      userId: interaction.user.id,
      userName: interaction.user.displayName,
      customId: interaction.customId,
      ack: (text, ephemeral) => this.ack(interaction, text, ephemeral),
    };
    for (const cb of this.buttonCallbacks) cb(event);
  }

  private async ack(interaction: ButtonInteraction, text?: string, ephemeral?: boolean): Promise<void> {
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
