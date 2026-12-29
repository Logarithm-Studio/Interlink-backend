/**
 * Gemini model choice in one place.
 *
 * `agent` runs Autolink conversations and web research, `reasoning` the deeper professional
 * drafts, `fast` everything short and frequent. Google keeps answering for retired names by
 * routing them to a smaller model, so a stale name shows up as weaker answers, not as an error.
 */

export type ModelTier = "agent" | "reasoning" | "fast";

const DEFAULT_MODELS: Record<ModelTier, string> = {
  agent: "gemini-3.8-flash",
  reasoning: "gemini-3.8-flash",
  fast: "gemini-3.5-flash-lite",
};
const MODEL_ENV: Record<ModelTier, string> = {
  agent: "GEMINI_AGENT_MODEL",
  reasoning: "GEMINI_REASONING_MODEL",
  fast: "GEMINI_MODEL",
};

export function modelFor(tier: ModelTier): string {
  return process.env[MODEL_ENV[tier]]?.trim() || DEFAULT_MODELS[tier];
}

/** Rolling aliases, so they survive retirements. The other size has its own capacity and limits. */
export function fallbackModelFor(model: string): string {
  return process.env.GEMINI_FALLBACK_MODEL?.trim() || (/lite/.test(model) ? "gemini-flash-latest" : "gemini-flash-lite-latest");
}

/** Room for thinking on top of the answer, because both are counted against one limit. */
const THINKING_ROOM = { minimal: 0, low: 2048, medium: 6144 } as const;

/**
 * Output limit and thinking setting for a request. Gemini 3 and later take a level; 2.5 names take
 * a token budget. Without a `budget` the larger models get "low", because their own default thinks
 * long enough to make a chat feel slow.
 */
export function outputSettings(model: string, maxOutputTokens: number, budget?: number): Record<string, unknown> {
  if (/gemini-2\.5/.test(model)) return { maxOutputTokens, ...(budget == null ? {} : { thinkingConfig: { thinkingBudget: budget } }) };
  const lite = /lite/.test(model);
  const level = lite && (budget ?? 0) <= 256 ? "minimal" : (budget ?? 0) <= 1024 ? "low" : "medium";
  return { maxOutputTokens: maxOutputTokens + THINKING_ROOM[level], thinkingConfig: { thinkingLevel: level } };
}
