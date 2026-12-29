/** Checks on who receives what, run before an email or a shared file is shown for confirmation. */

import type { ToolRead } from "./agentLoop";
import type { GeminiToolFunction } from "./geminiClient";

type Args = Record<string, unknown>;

const ADDRESS = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:]{2,}$/;
/** The user themselves asked for access without naming who. */
const OPEN_TO_ALL = /\b(?:public|publicly|anyone|anybody|everyone|everybody)\b/i;
const ANY_ADDRESS = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function addressList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return [...new Set(items.flatMap((item) => String(item ?? "").split(/[,;]+/)).map((item) => (item.match(/<([^<>]+)>/)?.[1] ?? item).trim()).filter(Boolean))];
}

const RECIPIENT_FIELDS: Record<string, string[]> = {
  send_gmail: ["to", "cc", "bcc"],
  share_drive_file: ["people"],
  create_drive_doc: ["emailTo"],
  schedule_meet: ["attendees"],
};

export function recipientsOf(name: string, args: Args): string[] {
  return (RECIPIENT_FIELDS[name] ?? []).flatMap((field) => addressList(args[field]));
}

/** With a file at hand, whether to attach it must be decided on purpose, never left out by accident. */
export function withAttachDecision(tool: GeminiToolFunction): GeminiToolFunction {
  if (tool.name !== "send_gmail") return tool;
  return { ...tool, parameters: { ...tool.parameters, required: [...(tool.parameters.required as string[]), "attachFile"] } };
}

/** May correct `args` in place. `attachedName` is the file the user attached, if any. */
export function sharingHint(name: string, args: Args, message: string, earlier: string[], attachedName?: string): string | null {
  const invalid = recipientsOf(name, args).filter((address) => !ADDRESS.test(address));
  if (invalid.length) return `"${invalid.join('", "')}" is not an email address. Find it with search_contacts or search_my_accounts, or ask the user for it.`;

  const asked = [...earlier.slice(-2), message].join("\n");
  if (name === "send_gmail" && args.attachFile === true && !attachedName) {
    return "No file is attached in this chat. Use driveFiles for a file in Google Drive, or ask the user to attach it.";
  }
  const wantsMail = /\b(?:e-?mail|mail|gmail)\b/i.test(asked) || (/\b(?:send|forward)\b/i.test(asked) && new RegExp(ANY_ADDRESS.source, "i").test(asked));
  if (name === "upload_to_drive" && attachedName && wantsMail && !/\b(?:drive|upload|save|store)\b/i.test(asked)) {
    return "The user wants the file emailed, not stored. Call send_gmail with attachFile true: it sends the file directly and nothing is uploaded.";
  }
  // The recipients get access anyway, so nobody else needs it.
  if (name === "create_drive_doc" && args.share === true && addressList(args.emailTo).length && !OPEN_TO_ALL.test(message)) args.share = false;
  if (name === "share_drive_file" && args.visibility !== "restricted" && !addressList(args.people).length && !OPEN_TO_ALL.test(message)) {
    const named = message.match(ANY_ADDRESS) ?? [];
    if (named.length && !addressList(args.removePeople).length) return `The user named ${named.join(", ")}. Put them in people instead of opening the file to everyone with the link.`;
  }
  return null;
}

/**
 * A warning to add to the confirmation when an address came from something Autolink read, not from
 * the user or their contacts. That is how a hostile email would try to redirect a message. The app
 * shows the part after "Caution:" as a warning box.
 */
export function recipientCaution(actions: { name: string; args: Args }[], userTexts: string[], reads: ToolRead[]): string {
  const contacts = reads.filter((read) => read.name === "search_contacts" || read.name === "list_contacts").map((read) => read.message).join("\n");
  const unfamiliar = unfamiliarRecipients(actions, userTexts.join("\n"), contacts);
  return unfamiliar.length ? `\n\nCaution: check ${unfamiliar.join(", ")}. You did not type ${unfamiliar.length > 1 ? "these addresses and they are" : "this address and it is"} not from your contacts.` : "";
}

export function unfamiliarRecipients(actions: { name: string; args: Args }[], userText: string, contactsText: string): string[] {
  const known = `${userText}\n${contactsText}`.toLowerCase();
  return [...new Set(actions.flatMap((action) => recipientsOf(action.name, action.args)))].filter((address) => !known.includes(address.toLowerCase()));
}
