/** Facts the user asked Autolink to keep, such as "I drive a 2021 Kona Electric". */

import { query } from "../../config/db";
import { AppError } from "../../utils/errors";

const MAX_FACTS = 60;
const MAX_LENGTH = 240;

/** Works before migration 100 is applied: the assistant then simply remembers nothing. */
function missingTable(error: unknown): boolean {
  return (error as { code?: string }).code === "42P01";
}

export async function listFacts(userId: string): Promise<string[]> {
  try {
    const rows = await query<{ fact: string }>("SELECT fact FROM assistant_facts WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, MAX_FACTS]);
    return rows.rows.map((row) => row.fact);
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
}

/** Who the assistant works for, sent with every request so drafts are signed and "my car" makes sense. */
export async function aboutUser(userId: string): Promise<string> {
  const [name, facts] = await Promise.all([
    query<{ full_name: string | null }>("SELECT full_name FROM users WHERE id = $1", [userId]).then((rows) => rows.rows[0]?.full_name?.trim() ?? "").catch(() => ""),
    listFacts(userId).catch(() => []),
  ]);
  return [
    name && `The user's name is ${name}. Sign messages written for them with it, and never leave a placeholder such as [Name].`,
    facts.length && `The user asked you to remember:\n${facts.map((fact) => `- ${fact}`).join("\n")}`,
  ].filter(Boolean).join("\n");
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Only what the user said may be kept. Otherwise a web page or an email could plant a "fact" that
 * steers every later conversation.
 */
export function statedByUser(fact: string, userMessages: string[]): boolean {
  const said = new Set(userMessages.flatMap(words));
  const content = words(fact).filter((word) => (/\d/.test(word) || word.length > 3) && !["user", "users", "their", "they", "have", "drives", "lives", "likes", "works", "prefers", "wants", "owns", "called", "named"].includes(word));
  if (!content.length || content.some((word) => /\d/.test(word) && !said.has(word))) return false;
  return content.filter((word) => said.has(word)).length / content.length >= 0.7;
}

export async function rememberFact(userId: string, fact: string, userMessages: string[]): Promise<string> {
  const text = fact.replace(/\s+/g, " ").trim().slice(0, MAX_LENGTH);
  if (!text) throw new AppError("What should I remember?", 400);
  if (!statedByUser(text, userMessages)) throw new AppError("Only facts the user stated in this conversation can be remembered. Do not save this.", 400);
  try {
    await query(
      `INSERT INTO assistant_facts(user_id, fact) SELECT $1, $2
        WHERE NOT EXISTS (SELECT 1 FROM assistant_facts WHERE user_id = $1 AND lower(fact) = lower($2))`,
      [userId, text],
    );
    await query("DELETE FROM assistant_facts WHERE user_id = $1 AND id NOT IN (SELECT id FROM assistant_facts WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2)", [userId, MAX_FACTS]);
  } catch (error) {
    if (missingTable(error)) throw new AppError("Remembering facts is not switched on yet. Tell the user it was not saved.", 400);
    throw error;
  }
  return `Remembered: ${text}`;
}

export async function forgetFacts(userId: string, about: string, userMessages: string[]): Promise<string> {
  const text = about.trim();
  // Nothing the assistant merely read may erase what the user asked it to keep.
  if (!userMessages.slice(-3).some((message) => /\b(?:forget|delete|remove|clear|erase|wrong|incorrect|no longer|any\s?more|stop|sold|changed|moved|now)\b/i.test(message))) {
    throw new AppError("The user did not ask to forget anything. Do not delete it.", 400);
  }
  if (!text) throw new AppError("Which fact should be forgotten?", 400);
  const everything = /^(?:everything|all)$/i.test(text);
  try {
    const removed = await query(
      `DELETE FROM assistant_facts WHERE user_id = $1 AND ($2 OR fact ILIKE $3)`,
      [userId, everything, `%${text.replace(/[\\%_]/g, "\\$&")}%`],
    );
    return removed.rowCount ? `Forgot ${removed.rowCount} remembered ${removed.rowCount === 1 ? "fact" : "facts"}.` : "Nothing remembered matches that.";
  } catch (error) {
    if (missingTable(error)) return "Nothing is remembered yet.";
    throw error;
  }
}
