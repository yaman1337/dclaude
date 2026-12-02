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

export interface CommandEvent {
  name: string;
  /** Channel the command was used in; a thread id inside the forum. */
  threadId: string;
  userId: string;
  userName: string;
  options: Record<string, string>;
  reply(text: string, ephemeral?: boolean): Promise<void>;
}

export interface AutocompleteEvent {
  commandName: string;
  threadId: string;
  userId: string;
  /** What the user has typed so far in the focused option. */
  focused: string;
  respond(choices: { name: string; value: string }[]): Promise<void>;
}

/** The bot's slash commands, registered in the forum's server on start. */
export const SLASH_COMMANDS = [
  {
    name: "skill",
    description: "Run one of this session's skills or custom commands",
    options: [
      { name: "name", description: "Skill or command", type: "string", required: true, autocomplete: true },
      { name: "args", description: "Arguments", type: "string", required: false, autocomplete: false },
    ],
  },
  { name: "status", description: "What this session is doing", options: [] },
  { name: "usage", description: "Plan limits (5-hour and 7-day), plus this session's context and cost", options: [] },
  { name: "sessions", description: "List live Claude Code sessions", options: [] },
] as const;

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
  onCommand(cb: (e: CommandEvent) => void): void;
  onAutocomplete(cb: (e: AutocompleteEvent) => void): void;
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
