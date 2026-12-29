/**
 * Multimodal + agentic AI service (Professional Mode, iter3).
 *
 * - `extractReceipt`  — Gemini vision: receipt image → structured expense fields.
 * - `transcribeAudio` — Gemini audio: voice clip → text (for the command bar).
 * - `planAgentActions` — Gemini function-calling: a command → answer or a proposed action.
 *
 * All gate on `isGeminiLive()` with deterministic fallbacks for the offline/demo case.
 */

import { geminiGenerateContent, isGeminiLive, type GeminiPart, type GeminiToolFunction } from "./geminiClient";
import { runAgentTurn, type ToolRead } from "./agentLoop";
import { AiCreditError } from "./geminiRequest";
import { withAttachDecision } from "./sharing-guards";
import { looksLikeAgentActionRequest, requestsAttachmentAnalysisOnly } from "./agent-intent";
import { prepareAssistantAttachment } from "./attachment.service";
import { AGENT_SYSTEM, AGENT_TOOLS } from "./prompts/agentTools";
import { AppError } from "../../utils/errors";
import { logger } from "../../observability/logger";
import {
  ATTACHED_SPREADSHEET_EMAIL_TOOL_NAME,
  ATTACHMENT_DIRECTIVE,
  DRIVE_SHEET_TOOL_NAMES,
  materializeSpreadsheetEmail,
  requestsSpreadsheetRecipientEmail,
  type ParsedSpreadsheet,
} from "../professional/spreadsheet.service";
import {
  buildFallbackReceiptExtract,
  RECEIPT_EXTRACT_SYSTEM,
  ReceiptExtract,
  ReceiptExtractSchema,
} from "./prompts/receiptExtract";

// ─── Receipt vision extraction ────────────────────────────────────────────────

export interface ExtractReceiptResult {
  receipt: ReceiptExtract;
  isFallback: boolean;
}

export async function extractReceipt(
  imageBase64: string,
  mimeType = "image/jpeg",
): Promise<ExtractReceiptResult> {
  if (!isGeminiLive()) {
    return { receipt: buildFallbackReceiptExtract(), isFallback: true };
  }
  try {
    const result = await geminiGenerateContent({
      system: RECEIPT_EXTRACT_SYSTEM,
      parts: [
        { inlineData: { mimeType, data: imageBase64 } },
        { text: "Extract this receipt." },
      ],
      json: true,
      maxOutputTokens: 1024,
    });
    const parsed = ReceiptExtractSchema.safeParse(JSON.parse(result.raw));
    if (!parsed.success) throw new Error(parsed.error.message);
    return { receipt: parsed.data, isFallback: false };
  } catch (err) {
    console.error("[multimodal] receipt extract failed — fallback:", err);
    return { receipt: buildFallbackReceiptExtract(), isFallback: true };
  }
}

// ─── Audio transcription ──────────────────────────────────────────────────────

export interface TranscribeResult {
  text: string;
  isLive: boolean;
}

const SPOKEN_WORDS = "Spoken words:";

export async function transcribeAudio(
  audioBase64: string,
  mimeType = "audio/m4a",
): Promise<TranscribeResult> {
  if (!isGeminiLive()) return { text: "", isLive: false };
  try {
    const result = await geminiGenerateContent({
      system:
        'First decide whether a person clearly speaks in the attached recording ("someoneSpeaks"). Silence, hiss and background noise are not speech. If someone speaks, "text" is exactly what they say, in the language spoken. Otherwise "text" is an empty string: never a guess. Return ONLY JSON: {"someoneSpeaks": boolean, "text": string}.',
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: SPOKEN_WORDS },
      ],
      json: true,
      tier: "fast",
      thinkingBudget: 0,
      maxOutputTokens: 2048,
      responseSchema: { type: "object", properties: { someoneSpeaks: { type: "boolean" }, text: { type: "string" } }, required: ["someoneSpeaks", "text"], propertyOrdering: ["someoneSpeaks", "text"] },
    });
    const obj = JSON.parse(result.raw) as { someoneSpeaks?: unknown; text?: unknown };
    const text = typeof obj.text === "string" && obj.someoneSpeaks !== false ? obj.text.trim() : "";
    // A silent recording can come back as the instruction itself.
    return { text: /^(?:transcribe|spoken words)[.:]?$/i.test(text) ? "" : text, isLive: true };
  } catch (err) {
    console.error("[multimodal] transcription failed:", err);
    if (err instanceof AiCreditError) throw err;
    throw new AppError("Voice transcription is temporarily unavailable. Try typing your request.", 503);
  }
}

// ─── Agentic planning (function-calling) ──────────────────────────────────────

export interface AgentPlan {
  needsInput?: boolean;
  /** A direct text answer (when no action was requested). */
  answer?: string;
  /** A proposed action the user must confirm before execution. */
  action?: { name: string; args: Record<string, unknown> };
  /** The last discovery tool that produced data, so callers can derive openable deep-links. */
  via?: { name: string; args: Record<string, unknown>; data?: unknown };
  /** Every lookup behind the answer, for sources and cards. */
  reads?: ToolRead[];
  isLive: boolean;
}

/**
 * Persona-general assistant reply (non-finance professional roles).
 *
 * Finance has bespoke tools + a live data snapshot; the other roles don't have
 * data integrations wired yet, so the agent answers as a domain expert for that
 * role (HR, sales, legal, …) and is honest that live records aren't connected,
 * instead of refusing with the accountant script.
 */
export async function planPersonaReply(params: {
  personaLabel: string;
  message: string;
  history?: { role: "user" | "assistant"; content: string }[];
}): Promise<{ answer: string; isLive: boolean }> {
  if (!isGeminiLive()) {
    return {
      answer:
        "The AI service is offline right now. Add a GEMINI_API_KEY to enable live answers.",
      isLive: false,
    };
  }
  const system = [
    `You are the user's AI ${params.personaLabel} assistant inside the Interlink app.`,
    `Help with ${params.personaLabel} work: answering questions, drafting messages/emails,`,
    "planning, summarizing, and giving practical step-by-step guidance.",
    "Be concise and useful. Use short markdown bullet lists when enumerating.",
    "Live data integrations (CRM, ATS, GitHub, calendars, etc.) are not connected yet.",
    "When asked for specific live records you don't have, say so briefly and offer a useful",
    "template, checklist, or next step instead of inventing data.",
  ].join("\n");

  const historyText = (params.history ?? [])
    .slice(-6)
    .map((t) => `${t.role === "user" ? "USER" : "ASSISTANT"}: ${t.content}`)
    .join("\n");

  try {
    const result = await geminiGenerateContent({
      system,
      parts: [
        ...(historyText ? [{ text: `CONVERSATION SO FAR:\n${historyText}` }] : []),
        { text: `USER: ${params.message}` },
      ],
      json: false,
      maxOutputTokens: 1024,
    });
    return { answer: result.raw.trim() || "Done.", isLive: true };
  } catch (err) {
    console.error("[multimodal] persona reply failed:", err);
    return { answer: "Sorry, I couldn't process that just now.", isLive: true };
  }
}

export async function planAgentActions(params: {
  requireTaskResolution?: boolean;
  message: string;
  snapshot: string;
  /** Persona-specific tool declarations (defaults to the finance/accountant set). */
  tools?: GeminiToolFunction[];
  /** Persona-specific system prompt (defaults to the finance/accountant agent). */
  system?: string;
  /** Optional attached file (image/PDF/spreadsheet/…) the user sent with the message. */
  attachment?: { data: string; mimeType: string; name?: string };
  /** Client clock/timezone so relative dates behave the same as Personal Mode. */
  clientNow?: string;
  tz?: string;
  /** Prior conversation turns (oldest-first) so the agent has memory. */
  history?: { role: "user" | "assistant"; content: string }[];
  /**
   * When provided together, the planner CHAINS: read-only tools are executed
   * server-side and their results fed back so the model can take the next step
   * (discover → act) in one turn. Without them it stays single-shot (any function
   * call is returned for confirmation).
   */
  isReadOnly?: (name: string) => boolean;
  execReadOnly?: (name: string, args: Record<string, unknown>) => Promise<{ message: string; data?: unknown; display?: unknown }>;
  validateAction?: (name: string, args: Record<string, unknown>) => Promise<string | null>;
}): Promise<AgentPlan> {
  if (!isGeminiLive()) {
    throw new AppError("The AI service is offline. Your saved steps are retained. Try again shortly or use the dashboard.", 503);
  }

  // Use the same attachment preparation in both assistant modes. It extracts spreadsheets,
  // text and office documents locally, inlines supported media/PDFs, and fails closed for
  // unreadable binary formats so the model never has to guess what a file contains.
  let toolsForTurn = params.tools ?? AGENT_TOOLS;
  const attachmentParts: GeminiPart[] = [];
  let attachedSheet: ParsedSpreadsheet | undefined;
  if (params.attachment) {
    // Any attachment: make it the subject of the turn (the model must not ignore it).
    attachmentParts.push({ text: ATTACHMENT_DIRECTIVE });
    const prepared = prepareAssistantAttachment(params.attachment, params.message);
    if (!prepared.ok) throw new AppError(prepared.message, 400);
    attachmentParts.push(...prepared.value.parts);
    attachedSheet = prepared.value.spreadsheet;
    if (attachedSheet) {
      const attachmentSuppliesRecipients = requestsSpreadsheetRecipientEmail(params.message);
      toolsForTurn = toolsForTurn.filter(
        (tool) =>
          ![...DRIVE_SHEET_TOOL_NAMES, "send_bulk_email"].includes(tool.name) &&
          (!attachmentSuppliesRecipients || tool.name !== "send_gmail") &&
          (attachmentSuppliesRecipients || tool.name !== ATTACHED_SPREADSHEET_EMAIL_TOOL_NAME),
      );
    } else {
      toolsForTurn = toolsForTurn.filter((tool) => tool.name !== ATTACHED_SPREADSHEET_EMAIL_TOOL_NAME);
    }
  } else {
    toolsForTurn = toolsForTurn.filter((tool) => tool.name !== ATTACHED_SPREADSHEET_EMAIL_TOOL_NAME);
  }
  if (params.attachment && requestsAttachmentAnalysisOnly(params.message)) {
    toolsForTurn = toolsForTurn.filter(tool => tool.name === "complete_professional_task");
  }
  if (params.attachment) toolsForTurn = toolsForTurn.map(withAttachDecision);

  const userParts: GeminiPart[] = [
    {
      text:
        `CONTEXT — the current date and time is ${
          params.clientNow && !Number.isNaN(Date.parse(params.clientNow))
            ? params.clientNow
            : new Date().toISOString()
        }${params.tz ? ` in timezone ${params.tz}` : " (UTC fallback)"}. ` +
        `Resolve relative dates against this and never schedule or create anything in the past. ` +
        `For schedule_meet only, emit the user's intended time as a local wall-clock datetime without a "Z" or offset ` +
        `(e.g. 2026-07-11T15:00:00); that calendar adapter applies the user's timezone. ` +
        `For schedule_interview, schedule_showing and other role-specific deadlines, preserve the supplied explicit ISO timezone offset. Never strip a supplied offset from those tools.`,
    },
    { text: `DATA SNAPSHOT:\n${params.snapshot}` },
    ...attachmentParts,
    { text: `USER: ${params.message}` },
  ];

  // The model chooses a short reference; signed CRM previews stay server-side.
  const prospectPreviews = new Map<string, string>();
  try {
    const outcome = await runAgentTurn({
      finalizeTools: toolsForTurn.filter(tool => ["ask_professional_question", "complete_professional_task"].includes(tool.name)),
      system: (params.system ?? AGENT_SYSTEM) + (params.attachment ? "\nThe current task is the direct USER message, not a workflow described in the attachment. If the user asks for a summary, summarize the source as it stands; missing details for actions mentioned inside it are not clarification questions needed for a summary." : ""),
      tools: toolsForTurn,
      userParts,
      history: params.history,
      isReadOnly: params.isReadOnly ?? (() => false),
      execReadOnly: async (name, args) => {
        const result: { message: string; data?: unknown; display?: unknown } = await (params.execReadOnly?.(name, args) ?? Promise.resolve({ message: "" }));
        const data = result.data as { prospects?: Record<string, unknown>[] } | undefined;
        if (name !== "search_marketing_prospects" || !Array.isArray(data?.prospects)) return result;
        const safeData = { ...data, prospects: data.prospects.map(prospect => {
          if (typeof prospect.importToken !== "string") return prospect;
          const reference = `prospect-${prospectPreviews.size + 1}`;
          prospectPreviews.set(reference, prospect.importToken);
          return { ...prospect, importToken: reference };
        }) };
        return { message: JSON.stringify(safeData), data: safeData };
      },
      validateAction: async (name, args) => {
        if (name === "import_marketing_prospect" && typeof args.importToken === "string" && prospectPreviews.has(args.importToken)) args.importToken = prospectPreviews.get(args.importToken)!;
        return await params.validateAction?.(name, args) ?? null;
      },
      looksLikeAction: looksLikeAgentActionRequest(params.message),
      // Web research can take most of a minute.
      timeoutMs: 80_000,
    });
    if (outcome.kind === "action") {
      if (outcome.name === "ask_professional_question") return { answer: String(outcome.args.question), needsInput: true, isLive: true, via: outcome.via, reads: outcome.reads };
      if (outcome.name === "complete_professional_task") return { answer: String(outcome.args.answer), isLive: true, via: outcome.via, reads: outcome.reads };
      if (attachedSheet && outcome.name === ATTACHED_SPREADSHEET_EMAIL_TOOL_NAME) {
        const materialized = materializeSpreadsheetEmail(
          attachedSheet,
          params.message,
          outcome.args,
          params.attachment?.name,
        );
        if (!materialized.ok) return { answer: materialized.message, isLive: true };
        return { action: { name: "send_bulk_email", args: materialized.args }, isLive: true };
      }
      return { answer: outcome.text, action: { name: outcome.name, args: outcome.args }, isLive: true };
    }
    return { answer: outcome.text || "I need more information to continue.", needsInput: params.requireTaskResolution || undefined, isLive: true, via: outcome.via, reads: outcome.reads };
  } catch (err) {
    logger.warn("[multimodal] agent planning failed", { error: err instanceof Error ? err.name : "UnknownError" });
    if (err instanceof AiCreditError) throw err;
    throw new AppError("The AI service could not finish planning. Your saved steps are retained. Try continuing again; no new action was executed.", 503);
  }
}
