import { ThreadGoneError, type AutocompleteEvent, type ButtonEvent, type CommandEvent, type DiscordPort, type SendPayload, type ThreadMessageEvent } from "../../src/daemon/port.ts";
import type { Payload } from "../../src/daemon/sendQueue.ts";

export interface Ack {
  text?: string;
  ephemeral?: boolean;
}

export interface FakeUser {
  userId: string;
  userName: string;
}

export class FakeDiscordPort implements DiscordPort {
  posts: { title: string; first: Payload; threadId: string }[] = [];
  sends: { threadId: string; payload: SendPayload; messageId: string }[] = [];
  edits: { threadId: string; messageId: string; label: string }[] = [];
  archived: string[] = [];
  typing: string[] = [];
  contentEdits: { threadId: string; messageId: string; content: string }[] = [];
  deleted: string[] = [];
  gone = new Set<string>();
  private deleteCb: ((threadId: string) => void) | undefined;
  private commandCb: ((e: CommandEvent) => void) | undefined;
  private autocompleteCb: ((e: AutocompleteEvent) => void) | undefined;
  private messageCb: ((e: ThreadMessageEvent) => void) | undefined;
  private buttonCb: ((e: ButtonEvent) => void) | undefined;
  private n = 0;

  constructor(
    private readonly user: FakeUser,
    private readonly prefix = "t",
  ) {}

  async createPost(title: string, first: Payload): Promise<{ threadId: string }> {
    const threadId = `${this.prefix}${++this.n}`;
    this.posts.push({ title, first, threadId });
    return { threadId };
  }
  async send(threadId: string, payload: SendPayload): Promise<{ messageId: string }> {
    if (this.gone.has(threadId)) throw new ThreadGoneError(threadId);
    const messageId = `m${++this.n}`;
    this.sends.push({ threadId, payload, messageId });
    return { messageId };
  }
  async editButtonsResolved(threadId: string, messageId: string, label: string): Promise<void> {
    this.edits.push({ threadId, messageId, label });
  }
  onThreadMessage(cb: (e: ThreadMessageEvent) => void): void {
    this.messageCb = cb;
  }
  onButton(cb: (e: ButtonEvent) => void): void {
    this.buttonCb = cb;
  }
  onThreadDelete(cb: (threadId: string) => void): void {
    this.deleteCb = cb;
  }
  async sendTyping(threadId: string): Promise<void> {
    this.typing.push(threadId);
  }
  async editMessage(threadId: string, messageId: string, content: string): Promise<void> {
    this.contentEdits.push({ threadId, messageId, content });
    const sent = this.sends.find((s) => s.messageId === messageId);
    if (sent) sent.payload = { ...sent.payload, content };
  }
  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    this.deleted.push(messageId);
    this.sends = this.sends.filter((s) => !(s.threadId === threadId && s.messageId === messageId));
  }
  deleteThread(threadId: string): void {
    this.gone.add(threadId);
    this.deleteCb?.(threadId);
  }
  onCommand(cb: (e: CommandEvent) => void): void {
    this.commandCb = cb;
  }
  onAutocomplete(cb: (e: AutocompleteEvent) => void): void {
    this.autocompleteCb = cb;
  }
  command(threadId: string, name: string, options: Record<string, string> = {}, userId = this.user.userId): { text: string; ephemeral?: boolean }[] {
    const replies: { text: string; ephemeral?: boolean }[] = [];
    this.commandCb?.({
      name,
      threadId,
      userId,
      userName: "alice",
      options,
      reply: async (text, ephemeral) => {
        replies.push({ text, ephemeral });
      },
    });
    return replies;
  }
  autocomplete(threadId: string, commandName: string, focused: string, userId = this.user.userId): { name: string; value: string }[][] {
    const out: { name: string; value: string }[][] = [];
    this.autocompleteCb?.({ commandName, threadId, userId, focused, respond: async (c) => void out.push(c) });
    return out;
  }
  async archive(threadId: string): Promise<void> {
    this.archived.push(threadId);
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  text(threadId: string): string {
    return this.sends
      .filter((s) => s.threadId === threadId)
      .map((s) => s.payload.content ?? "")
      .join("\n");
  }
  prompts(threadId?: string): { threadId: string; payload: SendPayload; messageId: string }[] {
    return this.sends.filter((s) => s.payload.buttons && (threadId === undefined || s.threadId === threadId));
  }
  message(threadId: string, text: string, user: FakeUser = this.user): void {
    this.messageCb?.({ threadId, parentId: "forum", ...user, text, messageId: `u${++this.n}` });
  }
  click(threadId: string, messageId: string, customId: string, user: FakeUser = this.user): Ack[] {
    const acks: Ack[] = [];
    this.buttonCb?.({
      threadId,
      messageId,
      ...user,
      customId,
      ack: async (text, ephemeral) => {
        acks.push({ text, ephemeral });
      },
    });
    return acks;
  }
}
