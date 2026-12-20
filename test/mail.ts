// No spec sends real email: setup.ts swaps the mailer for this outbox, which
// specs read (an invite link, a sign-up code) and empty.
export type SentEmail = { to: string; subject: string; html?: string; text?: string; replyTo?: string };

export const outbox: SentEmail[] = [];

/** The last email sent to `to`, or undefined. */
export const lastEmailTo = (to: string) => [...outbox].reverse().find((m) => m.to === to);
