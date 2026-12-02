import type { Payload } from "./sendQueue.ts";

export type ButtonStyleName = "success" | "danger" | "secondary";

export interface ButtonSpec {
  customId: string;
  label: string;
  style: ButtonStyleName;
}

export interface SelectSpec {
  customId: string;
  placeholder: string;
  options: { label: string; value: string; description?: string }[];
  minValues: number;
  maxValues: number;
}

export type SendPayload = Payload & { buttons?: ButtonSpec[]; select?: SelectSpec };

export interface ThreadMessageEvent {
  threadId: string;
  parentId: string;
  userId: string;
  userName: string;
  text: string;
  messageId: string;
}

export interface ButtonEvent {
  threadId: string;
  messageId: string;
  userId: string;
  userName: string;
  customId: string;
  /** Chosen values when the component is a select menu. */
  values?: string[];
  ack(text?: string, ephemeral?: boolean): Promise<void>;
}

/** The thread no longer exists, usually because someone deleted the post. */
export class ThreadGoneError extends Error {
  readonly permanent = true;
  constructor(
    readonly threadId: string,
    override readonly cause?: unknown,
  ) {
    super(`thread ${threadId} no longer exists`);
    this.name = "ThreadGoneError";
  }
}

export interface DiscordPort {
  createPost(title: string, first: Payload): Promise<{ threadId: string }>;
  send(threadId: string, payload: SendPayload): Promise<{ messageId: string }>;
  editButtonsResolved(threadId: string, messageId: string, label: string): Promise<void>;
  onThreadMessage(cb: (e: ThreadMessageEvent) => void): void;
  onButton(cb: (e: ButtonEvent) => void): void;
  /** A forum post was deleted. */
  onThreadDelete(cb: (threadId: string) => void): void;
  /** Shows "<bot> is typing…" in the thread for about 10 seconds. */
  sendTyping(threadId: string): Promise<void>;
  editMessage(threadId: string, messageId: string, content: string): Promise<void>;
  deleteMessage(threadId: string, messageId: string): Promise<void>;
  archive(threadId: string): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type PermBehavior = "allow" | "deny";

const PERM_PREFIX = "perm:";

export function permCustomId(requestId: string, behavior: PermBehavior): string {
  return `${PERM_PREFIX}${requestId}:${behavior}`;
}

export function parsePermCustomId(id: string): { requestId: string; behavior: PermBehavior } | undefined {
  if (!id.startsWith(PERM_PREFIX)) return undefined;
  const rest = id.slice(PERM_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return undefined;
  const behavior = rest.slice(sep + 1);
  if (behavior !== "allow" && behavior !== "deny") return undefined;
  return { requestId: rest.slice(0, sep), behavior };
}
