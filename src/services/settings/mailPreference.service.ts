/** The mailbox shown in the Mails tab. Gmail is the only supported provider. */

import { listGmailMailboxMessages } from "../googleApi.service";

export type MailProvider = "gmail";

export interface UnifiedMessage {
  id: string;
  subject: string;
  from: string;
  preview: string;
}

/** List the mailbox's recent messages in a provider-agnostic shape. */
export async function listActiveMailbox(
  userId: string,
  limit = 15,
): Promise<{ provider: MailProvider; messages: UnifiedMessage[] }> {
  const result = await listGmailMailboxMessages({ userId, mailbox: "inbox", maxResults: limit });
  return {
    provider: "gmail",
    messages: result.messages.map((m) => ({
      id: m.id,
      subject: m.subject ?? "(no subject)",
      from: m.from ?? "unknown sender",
      preview: m.snippet ?? "",
    })),
  };
}
