/**
 * Checks shared by both assistants, run before an action is shown for confirmation. Each returns
 * a correction for the model, or null when the action may proceed. Nothing is executed here.
 */

import { hasCustomDiscordBot, isToolkitConnected } from "../composio/composio.service";
import { DIRECT_MESSAGES_UNAVAILABLE, resolveDiscordChannel, resolveDiscordMember } from "../discord/discord.service";
import { githubActionHint, type AttachedFile } from "../github/github-tools";
import { driveFileFor, listDriveFiles } from "../google/drive.service";
import { AppError } from "../../utils/errors";
import { sharingHint } from "./sharing-guards";

export type MeetingApp = "zoom" | "meet";

const ZOOM = /\bzoom\b/i;
const MEET = /\b(?:google\s*meet|gmeet|g-meet|meet\s+(?:link|call|room))\b/i;
const NOT_MEET = /\b(?:not|instead of|rather than|no)\s+(?:a\s+|on\s+|in\s+)*(?:google\s*meet|gmeet|meet)\b/i;
const NOT_ZOOM = /\b(?:not|instead of|rather than|no)\s+(?:a\s+|on\s+|in\s+)*zoom\b/i;
const NEW_MEETING = /\b(?:meeting|call|meet|schedule|invite)\b/i;

function meetingAppIn(message: string): MeetingApp | null {
  const zoom = ZOOM.test(message) && !NOT_ZOOM.test(message);
  const meet = MEET.test(message) && !NOT_MEET.test(message);
  return zoom === meet ? null : zoom ? "zoom" : "meet";
}

/**
 * The meeting app the user named. A short reply such as "tomorrow at 5" keeps the app from the
 * request it answers, but a new meeting request starts fresh.
 */
export function requestedMeetingApp(message: string, earlier: string[] = []): MeetingApp | null {
  if (ZOOM.test(message) || MEET.test(message) || NEW_MEETING.test(message)) return meetingAppIn(message);
  for (const previous of earlier.slice(-3).reverse()) {
    if (ZOOM.test(previous) || MEET.test(previous) || NEW_MEETING.test(previous)) return meetingAppIn(previous);
  }
  return null;
}

async function meetingHint(userId: string, name: string, app: MeetingApp | null): Promise<string | null> {
  if (name === "schedule_meet" && app === "zoom") {
    return (await isToolkitConnected(userId, "zoom"))
      ? 'The user asked for Zoom, not Google Meet. Call ZOOM_CREATE_A_MEETING with user_id "me": type 1 to start now, or type 2 with start_time, timezone and duration for a later time.'
      : "The user asked for Zoom, but Zoom is not connected. Do not create a Google Meet. Tell them to connect Zoom in Settings, Connected accounts, and offer Google Meet as an alternative.";
  }
  if (name === "ZOOM_CREATE_A_MEETING" && app === "meet") return "The user asked for Google Meet, not Zoom. Call schedule_meet.";
  return null;
}

async function discordHint(userId: string, name: string, args: Record<string, unknown>): Promise<string | null> {
  try {
    if (name === "send_discord_message") {
      args.channel = `#${(await resolveDiscordChannel(userId, String(args.channel ?? ""))).name}`;
      if (Array.isArray(args.mention)) {
        const people: string[] = [];
        for (const person of args.mention) people.push((await resolveDiscordMember(userId, String(person))).username);
        args.mention = people;
      }
    }
    if (name === "send_discord_dm") {
      if (!hasCustomDiscordBot()) {
        return `${DIRECT_MESSAGES_UNAVAILABLE} Explain this and ask which channel to use. Never post a private message in a channel unless the user agrees.`;
      }
      args.person = (await resolveDiscordMember(userId, String(args.person ?? ""))).username;
    }
    return null;
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500) return `${error.message} Tell the user, and ask only for what is missing.`;
    throw error;
  }
}

/**
 * Replaces loose file references with the exact names found in Drive, so the confirmation shows the
 * file that will really be sent, shared or deleted.
 */
async function driveHint(userId: string, name: string, args: Record<string, unknown>): Promise<string | null> {
  const field = name === "send_gmail" ? "driveFiles" : name === "share_drive_file" || name === "delete_drive_file" ? "names" : null;
  if (!field) return null;
  const listed = (Array.isArray(args[field]) ? args[field] : []).map(String);
  const wanted = (field === "names" ? [String(args.fileId || args.name || ""), ...listed] : listed).filter((item) => item.trim());
  // A file made by an earlier action of the same request does not exist yet.
  if (wanted.some((item) => item.includes("{{"))) return null;
  try {
    const found = new Map<string, string>();
    for (const item of wanted) {
      const file = await driveFileFor(userId, item);
      if (!file) return `There is no file named "${item}" in the user's Google Drive. If an earlier action in this response creates it, refer to it as {{n.id}}. Otherwise ask which file they mean.`;
      found.set(file.id, file.name);
    }
    if (field === "names" && args.query) for (const file of await listDriveFiles(userId, String(args.query))) found.set(file.id, file.name);
    if (!found.size) return field === "names" ? "Name the Drive file to change." : null;
    args[field] = [...found.values()];
    if (field === "names") for (const key of ["name", "fileId", "query"]) delete args[key];
    return null;
  } catch {
    // Drive may be disconnected. Running the action reports that in plain words.
    return null;
  }
}

/** `earlier` holds the user's previous messages in this conversation, oldest first. */
export async function sharedActionHint(
  userId: string,
  name: string,
  args: Record<string, unknown>,
  message: string,
  earlier: string[] = [],
  /** The attached file, or only its name when the app will send it with the confirmed action. */
  attachment?: AttachedFile | string,
): Promise<string | null> {
  const attachedName = typeof attachment === "string" ? attachment : attachment?.name;
  // The app sends the file along with any confirmed action that names it here.
  if (name === "send_gmail") args.attachmentName = args.attachFile === true ? attachedName : undefined;
  return sharingHint(name, args, message, earlier, attachedName)
    ?? (await driveHint(userId, name, args))
    ?? (await meetingHint(userId, name, requestedMeetingApp(message, earlier)))
    ?? (await discordHint(userId, name, args))
    ?? githubActionHint(userId, name, args, attachment);
}
