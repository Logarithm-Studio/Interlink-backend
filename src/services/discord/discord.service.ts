/**
 * Discord through Composio's `discordbot` toolkit.
 *
 * Discord only lets bots post messages: its "sign in with Discord" connection (the `discord`
 * toolkit) can read a profile and nothing else. The bot acts in the one server the user picked
 * while connecting. Composio's managed bot is shared by all of its customers, so every call here
 * is pinned to that server and the raw toolkit is never offered to the assistant.
 *
 * Private messages need our own Discord application (DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET
 * and DISCORD_BOT_TOKEN). On the managed bot the closest thing is a channel message that
 * mentions the person.
 */

import { AppError } from "../../utils/errors";
import { executeComposioTool, hasCustomDiscordBot } from "../composio/composio.service";

/** Discord channel types that hold ordinary messages: text and announcement. */
const MESSAGE_CHANNEL_TYPES = new Set([0, 5]);
const MAX_MESSAGE_LENGTH = 2000;

export interface DiscordChannel {
  id: string;
  name: string;
}

export interface DiscordMember {
  id: string;
  name: string;
  username: string;
}

export interface DiscordMessage {
  author: string;
  content: string;
  timestamp: string;
}

type Data = Record<string, unknown>;

async function run(userId: string, action: string, args: Data = {}): Promise<Data> {
  const result = await executeComposioTool(userId, `DISCORDBOT_${action}`, args);
  if (!result.ok) throw new AppError(result.message, 422);
  const data = (result.data ?? {}) as Data;
  return data.data && typeof data.data === "object" && !Array.isArray(data.data) ? (data.data as Data) : data;
}

const list = (value: unknown): Data[] => (Array.isArray(value) ? (value as Data[]) : []);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const plain = (value: string): string => value.trim().replace(/^[#@]/, "").toLowerCase();

async function connectedServerId(userId: string): Promise<string> {
  const id = text((await run(userId, "GET_CONNECTED_GUILD")).id);
  if (!id) throw new AppError("Discord did not return a server. Reconnect Discord and choose the server to use.", 422);
  return id;
}

export async function listDiscordChannels(userId: string): Promise<DiscordChannel[]> {
  const data = await run(userId, "LIST_GUILD_CHANNELS", { guild_id: await connectedServerId(userId) });
  return list(data.channels)
    .filter((channel) => MESSAGE_CHANNEL_TYPES.has(Number(channel.type)) && text(channel.id))
    .map((channel) => ({ id: text(channel.id), name: text(channel.name) }));
}

/** Accepts "#general", "general" or an id, and only ever returns a channel of the user's server. */
export async function resolveDiscordChannel(userId: string, reference: string): Promise<DiscordChannel> {
  const channels = await listDiscordChannels(userId);
  const wanted = plain(reference);
  const matches = channels.filter((channel) => channel.id === wanted || channel.name.toLowerCase() === wanted);
  if (matches.length === 1) return matches[0];
  const available = channels.slice(0, 25).map((channel) => `#${channel.name}`).join(", ") || "none";
  throw new AppError(
    wanted
      ? `${matches.length ? "Several Discord channels are" : "No Discord channel is"} named "${reference}". Channels: ${available}.`
      : `Choose a Discord channel. Channels: ${available}.`,
    400,
  );
}

export async function findDiscordMembers(userId: string, name: string): Promise<DiscordMember[]> {
  const query = plain(name);
  if (!query) return [];
  const data = await run(userId, "SEARCH_GUILD_MEMBERS", { guild_id: await connectedServerId(userId), query, limit: 10 });
  return list(data.members).flatMap((member) => {
    const user = (member.user ?? {}) as Data;
    const id = text(user.id);
    if (!id || user.bot === true) return [];
    const username = text(user.username);
    return [{ id, username, name: text(member.nick) || text(user.global_name) || username }];
  });
}

export async function resolveDiscordMember(userId: string, name: string): Promise<DiscordMember> {
  const members = await findDiscordMembers(userId, name);
  const wanted = plain(name);
  const exact = members.filter((member) => [member.name.toLowerCase(), member.username.toLowerCase()].includes(wanted));
  const matches = exact.length ? exact : members;
  if (matches.length === 1) return matches[0];
  throw new AppError(
    matches.length
      ? `Several people match "${name}" on Discord: ${matches.map((member) => `${member.name} (${member.username})`).join(", ")}. Which one?`
      : `Nobody named "${name}" is in the connected Discord server.`,
    400,
  );
}

export async function readDiscordMessages(userId: string, channel: string, limit = 20): Promise<DiscordMessage[]> {
  const { id } = await resolveDiscordChannel(userId, channel);
  const data = await run(userId, "LIST_MESSAGES", { channel_id: id, limit: Math.min(Math.max(Math.trunc(limit) || 20, 1), 50) });
  return list(data.messages).map((message) => {
    const author = (message.author ?? {}) as Data;
    return {
      author: text(author.global_name) || text(author.username) || "Unknown",
      content: text(message.content),
      timestamp: text(message.timestamp),
    };
  });
}

function messageText(value: string): string {
  const content = value.trim();
  if (!content) throw new AppError("Write the Discord message first.", 400);
  if (content.length > MAX_MESSAGE_LENGTH) {
    throw new AppError(`Discord messages can have at most ${MAX_MESSAGE_LENGTH} characters. This one has ${content.length}.`, 400);
  }
  return content;
}

async function post(userId: string, channelId: string, content: string, mentionIds: string[]): Promise<void> {
  await run(userId, "CREATE_MESSAGE", {
    channel_id: channelId,
    content: messageText(content),
    // Only the people named by the user are notified; "@everyone" in the text never pings.
    allowed_mentions: { parse: [], users: mentionIds },
  });
}

export async function sendDiscordMessage(
  userId: string,
  input: { channel: string; text: string; mention?: string[] },
): Promise<{ channel: string; mentioned: string[] }> {
  messageText(input.text);
  const channel = await resolveDiscordChannel(userId, input.channel);
  const people: DiscordMember[] = [];
  for (const name of input.mention ?? []) people.push(await resolveDiscordMember(userId, name));
  const prefix = people.map((person) => `<@${person.id}>`).join(" ");
  await post(userId, channel.id, prefix ? `${prefix} ${input.text}` : input.text, people.map((person) => person.id));
  return { channel: channel.name, mentioned: people.map((person) => person.name) };
}

export async function sendDiscordDirectMessage(userId: string, input: { person: string; text: string }): Promise<{ person: string }> {
  if (!hasCustomDiscordBot()) throw new AppError(DIRECT_MESSAGES_UNAVAILABLE, 422);
  messageText(input.text);
  const person = await resolveDiscordMember(userId, input.person);
  const channelId = text((await run(userId, "CREATE_DM", { recipient_id: person.id })).id);
  if (!channelId) throw new AppError(`Discord could not open a private chat with ${person.name}. Nothing was sent.`, 422);
  await post(userId, channelId, input.text, []);
  return { person: person.name };
}

export const DIRECT_MESSAGES_UNAVAILABLE =
  "Discord does not allow private messages from the connected bot. It can post in a server channel and mention the person there.";
