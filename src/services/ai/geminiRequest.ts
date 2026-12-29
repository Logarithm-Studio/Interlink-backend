/**
 * One resilient path to Gemini's `generateContent`.
 *
 * Autolink sends every tool with every question, so a single bad tool, a retired model or a
 * short provider outage would otherwise fail every question a user asks. Each problem below
 * gets a narrower request instead of an error:
 *
 *   400 naming tools        drop exactly those tools
 *   400 for another reason  drop the thinking budget, then the connected-app tools
 *   404 / 429 / 5xx / network failure   use the fallback model once
 *   no credit left         stop at once and say so (AiCreditError)
 *
 * The caller's abort signal bounds the total time, so recovery never extends a turn.
 */

import { logger } from "../../observability/logger";
import { AppError } from "../../utils/errors";
import { fallbackModelFor } from "./models";

const MAX_ATTEMPTS = 6;
const TRANSIENT_DELAY_MS = 300;

/** The Gemini account has no credit left. Every model is refused, and only adding credit helps. */
export class AiCreditError extends AppError {
  static readonly MESSAGE =
    "Autolink can't answer right now because Interlink's AI credit has run out. It will work again as soon as the person who manages Interlink adds credit.";

  constructor() {
    super(AiCreditError.MESSAGE, 503);
    Object.setPrototypeOf(this, AiCreditError.prototype);
  }
}

export function isOutOfCredit(status: number, errorBody: string): boolean {
  return status === 402 || (status === 429 && /credits? (?:are|is) depleted/i.test(errorBody));
}

interface FunctionDeclaration {
  name: string;
}

export interface GeminiRequest {
  apiKey: string;
  model: string;
  body: Record<string, unknown>;
  /** Tools the request can live without, such as those of third-party connected apps. */
  optionalTools?: ReadonlySet<string>;
  signal: AbortSignal;
}

/**
 * Gemini names invalid declarations by index. Returns those indexes, or [] for any other error.
 */
export function rejectedToolIndexes(errorBody: string, toolCount: number): number[] {
  const indexes = [...errorBody.matchAll(/function_declarations\[(\d+)\]/g)].map((match) => Number(match[1]));
  return [...new Set(indexes)].filter((index) => index < toolCount);
}

function declaredTools(body: Record<string, unknown>): FunctionDeclaration[] {
  const groups = body.tools as { function_declarations?: FunctionDeclaration[] }[] | undefined;
  return groups?.[0]?.function_declarations ?? [];
}

function withTools(body: Record<string, unknown>, tools: FunctionDeclaration[]): Record<string, unknown> {
  return { ...body, tools: [{ function_declarations: tools }] };
}

/** A smaller request that avoids whatever Gemini called invalid, or null when none is left. */
function narrowRequest(
  body: Record<string, unknown>,
  errorBody: string,
  optionalTools?: ReadonlySet<string>,
): { body: Record<string, unknown>; change: string } | null {
  if (errorBody.includes("API_KEY_INVALID")) return null;
  const tools = declaredTools(body);
  const rejected = rejectedToolIndexes(errorBody, tools.length);
  if (rejected.length) {
    const kept = tools.filter((_tool, index) => !rejected.includes(index));
    if (!kept.length) return null;
    return { body: withTools(body, kept), change: `invalid tools: ${rejected.map((index) => tools[index].name).join(",")}` };
  }
  const { thinkingConfig, ...generationConfig } = (body.generationConfig ?? {}) as Record<string, unknown>;
  if (thinkingConfig) return { body: { ...body, generationConfig }, change: "thinking budget" };
  const required = tools.filter((tool) => !optionalTools?.has(tool.name));
  if (required.length && required.length < tools.length) {
    return { body: withTools(body, required), change: `${tools.length - required.length} connected-app tools` };
  }
  return null;
}

/** Send one request, recovering where possible. Throws when no usable response is available. */
export async function requestGemini(request: GeminiRequest): Promise<Response> {
  const fallbackModel = fallbackModelFor(request.model);
  let { model, body } = request;
  let usedFallback = false;

  for (let attempt = 1; ; attempt++) {
    let status = 0;
    let errorBody = "";
    let networkError: unknown;
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${request.apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: request.signal,
          body: JSON.stringify(body),
        },
      );
      if (response.ok) return response;
      status = response.status;
      errorBody = await response.text();
    } catch (error) {
      if (request.signal.aborted) throw error;
      networkError = error;
    }

    if (isOutOfCredit(status, errorBody)) {
      logger.error("[gemini] ACTION NEEDED: the Gemini account has no credit left; every AI feature is down until credit is added", { model, status });
      throw new AiCreditError();
    }

    if (attempt < MAX_ATTEMPTS) {
      if (status === 400) {
        const narrower = narrowRequest(body, errorBody, request.optionalTools);
        if (narrower) {
          // Tool names only: provider error bodies may contain private inputs.
          logger.error("[gemini] request rejected; retrying without part of it", { model, dropped: narrower.change });
          body = narrower.body;
          continue;
        }
      } else if (!usedFallback && (networkError || status === 404 || status === 429 || status >= 500)) {
        logger.error("[gemini] model unavailable; using the fallback model", { model, fallbackModel, status });
        usedFallback = true;
        model = fallbackModel;
        if (status !== 404) await new Promise((resolve) => setTimeout(resolve, TRANSIENT_DELAY_MS));
        continue;
      }
    }

    logger.error("[gemini] request failed", { model, status, attempts: attempt });
    if (networkError) throw networkError;
    throw new Error(`Gemini request failed (${status}). Please try again.`);
  }
}
