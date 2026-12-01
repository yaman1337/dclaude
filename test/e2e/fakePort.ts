import type { ButtonEvent, DiscordPort, SendPayload, ThreadMessageEvent } from "../../src/daemon/port.ts";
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
