/** The alerts a phone or browser can switch on and off, in the order Settings shows them, and how each starts. */
export const PUSH_SWITCHES = { problems: true, approvals: true, successes: false };
export type PushSwitch = keyof typeof PUSH_SWITCHES;

/** What this browser is told about its own alerts. */
export interface PushState extends Record<PushSwitch, boolean> {
  /** The public half of this Quietus's push key; a browser subscribes with it. */
  key: string;
  on: boolean;
  /** How many things wait on the owner: the number on the app icon. */
  waiting: number;
}

/** A push a browser shows. Never a reason, a log line, a command or a tag: only the stack and what it needs. */
export interface PushMessage {
  title: string;
  body: string;
  badge: number;
  stack?: string;
}
