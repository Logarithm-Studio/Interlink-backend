/**
 * Shared multi-step agent loop (Personal + Professional command centers).
 *
 * The old flow was single-shot: one Gemini call → one function call → stop. That
 * dead-ends multi-app workflows ("post the standup to Slack" could only *list*
 * channels, then the user had to re-prompt). This loop lets the model chain:
 * it runs read-only/discovery tools server-side, feeds their results back as
 * functionResponse turns, and continues — until it either returns a WRITE action
 * (which the caller confirms before executing) or a final prose answer.
 *
 * Writes never auto-execute here: the first non-read-only function call is returned
 * for the human-in-the-loop confirmation the app already implements.
 */

import {
  geminiGenerateContent,
  type GeminiContent,
  type GeminiPart,
  type GeminiToolFunction,
} from "./geminiClient";
import { MAX_STEPS, RUN_STEPS, stepReferenceHint } from "./action-steps";

/** Models rarely write text next to tool calls, so what they leave out needs a tool of its own. */
const LEFT_OUT: GeminiToolFunction = {
  name: "tell_user_left_out",
  description: "Call this together with the other tools whenever a part of the request will not be done, because its app is not connected, a detail is missing or it is not possible. The user sees the message next to the actions they confirm.",
  parameters: { type: "object", properties: { message: { type: "string", description: "One sentence to the user: which part is left out, why, and what they can do. Example: 'I left out the Todoist task because Todoist is not connected; connect it in Settings.'" } }, required: ["message"] },
};

async function withinDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Lookup deadline reached")), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}

export function validArguments(value: unknown, schema: Record<string, unknown>, depth = 0): boolean {
  if (depth > 12 || value === undefined) return false;
  if (value === null) return schema.nullable === true;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  const type = String(schema.type ?? "").toLowerCase();
  if (type === "object") {
    if (typeof value !== "object" || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    if (Array.isArray(schema.required) && schema.required.some(key => !(String(key) in object) || (typeof object[String(key)] === "string" && !String(object[String(key)]).trim()))) return false;
    return Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>).every(([key, child]) => !(key in object) || validArguments(object[key], child, depth + 1));
  }
  if (type === "array") return Array.isArray(value) && value.length <= 100 && (!schema.items || value.every(item => validArguments(item, schema.items as Record<string, unknown>, depth + 1)));
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number" || type === "integer") return typeof value === "number" && Number.isFinite(value) && (type !== "integer" || Number.isInteger(value));
  return true;
}

export type AgentTurnOutcome = (
  | { kind: "action"; name: string; args: Record<string, unknown>; text?: string }
  | { kind: "text"; text: string }
) & {
  // `via` carries the last discovery tool that produced `data`, so callers can turn
  // it into openable deep-links (e.g. the YouTube result the answer describes).
  via?: { name: string; args: Record<string, unknown>; data?: unknown };
  /** Every lookup that ran this turn, oldest first, for source lists and cards. */
  reads: ToolRead[];
};

export interface ToolRead {
  name: string;
  args: Record<string, unknown>;
  message: string;
  data?: unknown;
  /** For the app only: pictures, places and sources the model does not need to see. */
  display?: unknown;
}

export interface RunAgentTurnOptions {
  finalizeTools?: GeminiToolFunction[];
  system: string;
  tools: GeminiToolFunction[];
  /** The current user turn's parts (e.g. connected-apps summary, message text, an image). */
  userParts: GeminiPart[];
  /** Prior conversation turns, oldest-first, for memory/pronoun resolution. */
  history?: { role: "user" | "assistant"; content: string }[];
  /** True for tools that read/discover and may be executed automatically to chain. */
  isReadOnly: (name: string) => boolean;
  /** Executes a read-only tool and returns a concise result to feed back to the model. */
  execReadOnly: (name: string, args: Record<string, unknown>) => Promise<ReadResult>;
  /** Let several writes proposed together share one confirmation, as a `run_steps` action. */
  combineWrites?: boolean;
  /** Return a safe repair hint for invalid write arguments; never execute a write here. */
  validateAction?: (name: string, args: Record<string, unknown>) => Promise<string | null>;
  /** When true, log agent step transitions for debugging "why did it do nothing" cases. */
  debug?: boolean;
  /** When the first reply is prose but the message clearly asked for an action, force a tool. */
  looksLikeAction?: boolean;
  /** Max model/discovery rounds before stopping. Default 8, hard cap 12. */
  maxSteps?: number;
  /** Entire planning turn, including model retries and discoveries. */
  timeoutMs?: number;
}

interface ReadResult {
  message: string;
  data?: unknown;
  display?: unknown;
  /** Already the complete reply to the user, so no second model call rewrites it. */
  finalAnswer?: string;
}

/** Run one intelligent turn: chain discovery tools, then return an action or an answer. */
export async function runAgentTurn(opts: RunAgentTurnOptions): Promise<AgentTurnOutcome> {
  const maxSteps = Math.min(opts.maxSteps ?? 8, 12);
  const deadline = Date.now() + (opts.timeoutMs ?? 40_000);
  const tools = opts.combineWrites ? [...opts.tools, LEFT_OUT] : opts.tools;
  const declared = new Map(tools.map(tool => [tool.name, tool]));
  const leftOut = new Set<string>();
  const seenReads = new Map<string, Promise<ReadResult>>();
  const reads: ToolRead[] = [];
  const remaining = () => Math.max(1, deadline - Date.now());

  const contents: GeminiContent[] = [];
  for (const h of opts.history ?? []) {
    contents.push({ role: h.role === "user" ? "user" : "model", parts: [{ text: h.content }] });
  }
  contents.push({ role: "user", parts: opts.userParts });

  let lastReadMessage: string | null = null;
  let lastRead: { name: string; args: Record<string, unknown>; data?: unknown } | undefined;
  let repairAttempted = false;
  // A request with several actions can need more than one correction.
  let hintsLeft = 2;
  let repairText: string | undefined;
  let replayedRepairRead = false;

  /** Work tasks keep a state: turn a prose reply into "finished" or "needs an answer". */
  const recordState = async (text: string, modelParts?: GeminiPart[]): Promise<AgentTurnOutcome | null> => {
    const final = await geminiGenerateContent({
      system: opts.system,
      contents: [...contents, { role: "model", parts: modelParts?.length ? modelParts : [{ text }] }, { role: "user", parts: [{ text: "Record this request's state using one provided function. If a missing detail or choice is still needed, call ask_professional_question with the question. Otherwise call complete_professional_task with the final answer. Preserve confirmed receipts. Do not perform another action or treat a question needed to finish the goal as completion." }] }],
      tools: opts.finalizeTools, toolMode: "ANY", tier: "fast", thinkingBudget: 0, maxOutputTokens: 8192, timeoutMs: remaining(),
    });
    const call = final.functionCall;
    const declaration = opts.finalizeTools?.find(tool => tool.name === call?.name);
    if (!call || !declaration || !validArguments(call.args, declaration.parameters)) return null;
    return { kind: "action", ...call, args: call.name === "complete_professional_task" ? { ...call.args, answer: repairText ?? text } : call.args, via: lastRead, reads };
  };

  for (let step = 0; step < maxSteps; step++) {
    let result = await geminiGenerateContent({
      system: opts.system,
      contents,
      json: false,
      tools,
      // The full catalog can exceed Gemini's constrained-decoding state limit.
      toolMode: "AUTO",
      tier: "agent",
      thinkingBudget: 1024,
      maxOutputTokens: 8192,
      timeoutMs: remaining(),
    });

    // First reply was prose for an action-shaped request — force a tool call once.
    if (!result.functionCall && !result.raw?.trim() && step === 0 && opts.looksLikeAction) {
      result = await geminiGenerateContent({
        system: opts.system,
        contents,
        json: false,
        tools,
        toolMode: opts.finalizeTools?.length ? "AUTO" : "ANY",
        tier: "agent",
        timeoutMs: remaining(),
      });
    }

    // Empty candidate: no text AND no tool call. Almost always the reasoning model
    // spent its token budget "thinking" and truncated. Retry once on the faster model
    // (less thinking) with a hard thinking cap before giving up — this is the single
    // biggest cause of the assistant looking "dumb"/unresponsive.
    if (!result.functionCall && !result.raw?.trim()) {
      result = await geminiGenerateContent({
        system: opts.system,
        contents,
        json: false,
        tools,
        toolMode: opts.looksLikeAction && !opts.finalizeTools?.length ? "ANY" : "AUTO",
        tier: "agent",
        thinkingBudget: 512,
        maxOutputTokens: 8192,
        timeoutMs: remaining(),
      });
    }

    if (!result.functionCall) {
      const text = result.raw?.trim();
      if (text && opts.looksLikeAction && opts.finalizeTools?.length && !repairAttempted && opts.tools.some(tool => !opts.isReadOnly(tool.name) && !opts.finalizeTools!.some(final => final.name === tool.name))) {
        repairAttempted = true;
        repairText = text;
        contents.push({ role: "model", parts: result.modelParts?.length ? result.modelParts : [{ text }] });
        contents.push({ role: "user", parts: [{ text: "Check the original request against actual receipts. Read-only preparation is not execution. If a requested write remains, propose its next exact action for the app's review; the user already asked for that work, so do not ask for permission again in prose. Never execute it here or add an unrequested export. If this was only a drafting/analysis request or all requested work is confirmed complete, preserve the full answer with complete_professional_task. Ask only for a missing required fact." }] });
        continue;
      }
      if (text && opts.finalizeTools?.length) {
        const recorded = await recordState(text, result.modelParts);
        if (recorded) return recorded;
      }
      if (text) return { kind: "text", text, via: lastRead, reads };
      if (lastReadMessage) break;
      return { kind: "text", text: "I'm not sure how to help with that yet — try rephrasing, or tell me which app to use.", reads };
    }

    const calls = result.functionCalls?.length ? result.functionCalls : [result.functionCall];
    // No generated name can escape the tool surface authorized for this turn.
    if (calls.some(call => !declared.has(call.name))) {
      return { kind: "text", text: "That operation is not available in this workspace. Tell me the app or task you want to use.", reads };
    }
    if (calls.some(call => !validArguments(call.args, declared.get(call.name)!.parameters))) {
      if (!repairAttempted && Date.now() < deadline) {
        repairAttempted = true;
        contents.push({ role: "model", parts: result.modelParts?.length ? result.modelParts : calls.map(functionCall => ({ functionCall })) });
        contents.push({ role: "user", parts: calls.map(call => ({ functionResponse: { name: call.name, response: { executed: false, error: `The supplied arguments do not match this schema: ${JSON.stringify(declared.get(call.name)!.parameters)}. Correct the field names and types using known details; ask for missing facts instead of guessing.` } } })) });
        continue;
      }
      return { kind: "text", text: "I couldn't prepare valid action details for that request. Please clarify the destination and required details before I make a change.", reads };
    }
    for (const call of calls) if (call.name === LEFT_OUT.name) leftOut.add(String(call.args.message).trim());
    const spoken = [result.raw?.trim(), ...leftOut].filter(Boolean).join("\n") || undefined;
    const writes = calls.filter(call => call.name !== LEFT_OUT.name && !opts.isReadOnly(call.name));
    const write = writes[0];
    if (spoken && calls.every(call => call.name === LEFT_OUT.name)) return { kind: "text", text: spoken, via: lastRead, reads };
    if (write && !calls.some(call => opts.isReadOnly(call.name))) {
      const planned = opts.combineWrites ? writes.slice(0, MAX_STEPS) : [write];
      const hints = await Promise.all(planned.map((call) => opts.validateAction?.(call.name, call.args)));
      const repairHint = (planned.length > 1 && stepReferenceHint(planned)) || hints.find(Boolean);
      if (repairHint) {
        if ((opts.combineWrites ? hintsLeft-- <= 0 : repairAttempted) || Date.now() >= deadline) return { kind: "text", text: "I couldn't resolve the records or details for this action. No change was made. Clarify the selected record or destination.", reads };
        repairAttempted = true;
        contents.push({ role: "model", parts: result.modelParts?.length ? result.modelParts : calls.map(functionCall => ({ functionCall })) });
        contents.push({ role: "user", parts: calls.map((call) => ({ functionResponse: { name: call.name, response: { error: hints[planned.indexOf(call)] || (planned.length > 1 ? `${repairHint} None of the actions ran: call all of them again together, corrected.` : repairHint), executed: false } } })) });
        continue;
      }
      if (planned.length > 1) {
        return { kind: "action", name: RUN_STEPS, args: { steps: planned.map(({ name, args }) => ({ name, args })) }, text: spoken, via: lastRead, reads };
      }
      // One reviewed write at a time. Remaining work is replanned from actual outcomes,
      // never speculative results or a queue of writes based on stale IDs.
      return { kind: "action", ...write, args: write.name === "complete_professional_task" && repairText ? { ...write.args, answer: repairText } : write.args, text: spoken, via: lastRead, reads };
    }
    repairText = undefined;
    let newReads = 0;
    const results = await Promise.all(calls.slice(0, 12).map(async ({ name, args }) => {
      if (name === LEFT_OUT.name) return { part: { functionResponse: { name, response: { result: "The user will see this." } } } as GeminiPart };
      if (!opts.isReadOnly(name)) return { part: { functionResponse: { name, response: { executed: false, error: "Discovery is still pending. Use the returned real IDs and propose this write again in the next round for user review." } } } as GeminiPart };
      const key = JSON.stringify([name, args]);
      let pending = seenReads.get(key);
      if (!pending) {
        if (Date.now() >= deadline) return null;
        newReads++;
        pending = (async () => {
          try { return await withinDeadline(opts.execReadOnly(name, args), remaining()); }
          catch { return { message: "This lookup failed. Do not invent a result or treat it as an empty list; ask for the missing information or explain the blocked step." }; }
        })();
        seenReads.set(key, pending);
      }
      const exec = await pending;
      const response = JSON.parse(JSON.stringify({ result: exec.message, data: exec.data }, (_key, value) => typeof value === "string" ? value.slice(0, 24000) : value));
      return { part: { functionResponse: { name, response } } as GeminiPart, read: { name, args, exec } };
    }));
    const responses: GeminiPart[] = [];
    for (const result of results) {
      if (!result) continue;
      responses.push(result.part);
      if (!result.read) continue;
      const { name, args, exec } = result.read;
      lastReadMessage = exec.message;
      lastRead = { name, args, data: exec.data };
      reads.push({ name, args, message: exec.message, data: exec.data, display: exec.display });
    }
    const only = results.length === 1 ? results[0]?.read?.exec : undefined;
    if (only?.finalAnswer && !opts.finalizeTools?.length) return { kind: "text", text: only.finalAnswer, via: lastRead, reads };
    if (responses.length !== calls.length || Date.now() >= deadline) break;
    if (!newReads) {
      if (!repairAttempted || replayedRepairRead) break;
      replayedRepairRead = true;
    }
    contents.push({ role: "model", parts: result.modelParts?.length ? result.modelParts : calls.map(functionCall => ({ functionCall })) });
    contents.push({ role: "user", parts: responses });
  }

  // Out of lookups, but not out of things to say: answer from what was found.
  if (reads.length && remaining() > 2_000) {
    const last = contents.at(-1)!;
    const question = { text: "Stop looking things up. Answer the original request now from the results above: give what you found first, then say plainly what you could not find or do and the one best next step. Nothing has been sent, changed or created unless a confirmed receipt above says so." };
    contents.splice(-1, 1, ...(last.role === "user" ? [{ ...last, parts: [...last.parts, question] }] : [last, { role: "user" as const, parts: [question] }]));
    const closing = await geminiGenerateContent({ system: opts.system, contents, json: false, tools, toolMode: "NONE", tier: "agent", thinkingBudget: 512, maxOutputTokens: 8192, timeoutMs: remaining() });
    const text = closing.raw?.trim();
    if (text) return (opts.finalizeTools?.length ? await recordState(text, closing.modelParts) : null) ?? { kind: "text", text, via: lastRead, reads };
  }

  // Discovery payloads can contain signed previews; never render them as chat.
  if (opts.finalizeTools?.length) throw new Error("Discovery did not resolve the requested next step.");
  return {
    kind: "text",
    text: "I couldn't finish preparing the next step. Your confirmed changes are kept. Please try again.",
    via: lastRead,
    reads,
  };
}
