/**
 * Standalone Gemini multimodal + function-calling client (Professional Mode, iter3).
 *
 * The per-mode `provider.ts` stays the JSON-text abstraction; this module adds the
 * Gemini-specific capabilities (image/audio `inline_data`, `functionDeclarations`)
 * via the same REST endpoint + global `fetch` (no SDK). Reads the same env as the
 * Gemini provider: `GEMINI_API_KEY` / `GEMINI_MODEL` / `PROFESSIONAL_AI_PROVIDER`.
 *
 * Callers gate on `isGeminiLive()` and provide deterministic fallbacks for the
 * offline/demo case (no live key) — same philosophy as the JSON generators.
 */

import { requestGemini } from "./geminiRequest";
import { modelFor, outputSettings, type ModelTier } from "./models";

// ─── Types ────────────────────────────────────────────────────────────────────

export type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  // Prior model tool call / our tool result — used to drive multi-step agent loops.
  | { functionCall: { name: string; args: Record<string, unknown> }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

/** One conversation turn. `model` turns carry the assistant's text/functionCall;
 *  `user` turns carry the user's message or a functionResponse from a tool we ran. */
export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiToolFunction {
  name: string;
  description: string;
  /** JSON-Schema object describing the function's parameters. */
  parameters: Record<string, unknown>;
  /** Third-party schema we do not control: dropped first if Gemini rejects the request. */
  optional?: boolean;
}

export interface GeminiResult {
  /** Concatenated text parts (JSON string when `json` was requested). */
  raw: string;
  /** Present when the model chose to call a declared function. */
  functionCall?: { name: string; args: Record<string, unknown> };
  /** Preserve all parallel calls and signed model parts for subsequent turns. */
  functionCalls?: { name: string; args: Record<string, unknown> }[];
  modelParts?: GeminiPart[];
  model: string;
  latencyMs: number;
  groundingSources?: { uri: string; title: string }[];
  webSearchQueries?: string[];
  searchSuggestionHtml?: string;
  /** Every source in Google's order, so `groundingSupports` can point at them. */
  groundingChunks?: GroundingChunk[];
  groundingSupports?: GroundingSupport[];
}

export interface GroundingChunk {
  kind: "web" | "maps" | "other";
  uri: string;
  title: string;
  /** Google Maps only: labelled place details. */
  text?: string;
}

/** A passage of the answer, ending at UTF-8 byte `end`, and the chunks behind it. */
export interface GroundingSupport {
  end: number;
  chunks: number[];
}

// ─── Config ─────────────────────────────────────────────────────────────────

function geminiConfig(tier: ModelTier = "fast"): { apiKey?: string; model: string; demo: boolean } {
  const providerName = (process.env.PROFESSIONAL_AI_PROVIDER ?? "gemini")
    .toLowerCase()
    .trim();
  const apiKey = process.env.GEMINI_API_KEY;
  return { apiKey, model: modelFor(tier), demo: providerName === "demo" || !apiKey };
}

/** True when a live Gemini call is possible (not demo, key present). */
export function isGeminiLive(): boolean {
  return !geminiConfig().demo;
}

// ─── REST call ────────────────────────────────────────────────────────────────

function toApiPart(p: GeminiPart): Record<string, unknown> {
  if ("text" in p) return { text: p.text };
  if ("inlineData" in p) return { inline_data: { mime_type: p.inlineData.mimeType, data: p.inlineData.data } };
  if ("functionCall" in p) return { functionCall: p.functionCall, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) };
  return { functionResponse: { name: p.functionResponse.name, response: p.functionResponse.response } };
}

export async function geminiGenerateContent(args: {
  system: string;
  /** Single user turn. Ignored when `contents` is provided. */
  parts?: GeminiPart[];
  /**
   * Full multi-turn conversation (user/model turns incl. functionCall/functionResponse).
   * When present it replaces `parts` — this is how the agent loop feeds tool results back.
   */
  contents?: GeminiContent[];
  /** Force JSON output (default true). Ignored when `tools` are present. */
  json?: boolean;
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  /** Sampling temperature. Ignored for JSON output (always 0). Defaults to 0.4. */
  temperature?: number;
  /**
   * How much the model may think, in tokens (mapped to a level for Gemini 3). Thinking tokens are drawn from
   * the SAME budget as `maxOutputTokens`, so leaving it dynamic can let the model
   * think itself out of room and return an empty candidate (no text, no tool call).
   * Capping it on agentic turns keeps enough budget for the actual function call.
   */
  thinkingBudget?: number;
  /** Which model answers; see models.ts. */
  tier?: ModelTier;
  tools?: GeminiToolFunction[];
  /** Ground a user-requested research answer in live Google Search results. */
  googleSearch?: boolean;
  /** With `googleSearch`: also read whole pages. */
  urlContext?: boolean;
  /** Ground the answer in Google Maps places, near `latLng` when known. */
  googleMaps?: { latLng?: { latitude: number; longitude: number } };
  /**
   * Function-calling mode when `tools` are present. "AUTO" (default) lets the model
   * choose between prose and a tool; "ANY" forces it to return a function call —
   * used as a second-pass retry when an obvious action produced prose the first time.
   */
  toolMode?: "AUTO" | "ANY" | "NONE";
  timeoutMs?: number;
}): Promise<GeminiResult> {
  const { apiKey, model, demo } = geminiConfig(args.tier);
  if (demo || !apiKey) {
    throw new Error("Gemini is not configured (PROFESSIONAL_AI_PROVIDER=demo or no GEMINI_API_KEY)");
  }

  const start = Date.now();
  const useJson = (args.json ?? true) && !args.tools;
  const generationConfig: Record<string, unknown> = {
    // JSON generators stay deterministic; conversational/agentic turns get a little
    // warmth so responses don't read robotic/childish.
    temperature: useJson ? 0 : args.temperature ?? 0.4,
    // Agentic (tool) turns get plenty of room: a thin limit truncates the tool call or
    // answer, and the model appears to "fail" for no reason.
    ...outputSettings(model, args.maxOutputTokens ?? (args.tools ? 16384 : 4096), args.thinkingBudget ?? (args.tools ? 4096 : undefined)),
  };
  if (useJson) {
    generationConfig.responseMimeType = "application/json";
    if (args.responseSchema) generationConfig.responseSchema = args.responseSchema;
  }

  const contents = args.contents
    ? args.contents.map((c) => ({ role: c.role, parts: c.parts.map(toApiPart) }))
    : [{ role: "user", parts: (args.parts ?? []).map(toApiPart) }];

  const body: Record<string, unknown> = {
    system_instruction: { parts: [{ text: args.system }] },
    contents,
    generationConfig,
  };
  const tools = args.tools ?? [];
  if (tools.length > 0) {
    body.tools = [
      {
        function_declarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
    body.tool_config = {
      function_calling_config: { mode: args.toolMode ?? "AUTO" },
    };
  } else if (args.googleMaps) {
    body.tools = [{ google_maps: {} }];
    if (args.googleMaps.latLng) body.toolConfig = { retrievalConfig: { latLng: args.googleMaps.latLng } };
  } else if (args.googleSearch) {
    body.tools = [{ google_search: {} }, ...(args.urlContext ? [{ url_context: {} }] : [])];
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), args.timeoutMs ?? 30_000);

  let payload: unknown;
  try {
    const response = await requestGemini({
      apiKey,
      model,
      body,
      optionalTools: new Set(tools.filter((t) => t.optional).map((t) => t.name)),
      signal: controller.signal,
    });
    payload = await response.json();
  } finally {
    clearTimeout(timeout);
  }

  const data = payload as {
    candidates?: {
      content?: {
        parts?: {
          text?: string;
          functionCall?: { name?: string; args?: Record<string, unknown> };
          thoughtSignature?: string;
          thought?: boolean;
        }[];
      };
      groundingMetadata?: {
        webSearchQueries?: string[];
        searchEntryPoint?: { renderedContent?: string };
        groundingChunks?: { web?: { uri?: string; title?: string }; maps?: { uri?: string; title?: string; text?: string } }[];
        groundingSupports?: { segment?: { endIndex?: number }; groundingChunkIndices?: number[] }[];
      };
    }[];
    modelVersion?: string;
  };

  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const raw = parts.filter(p => !p.thought).map((p) => p.text ?? "").join("");
  const grounding = data.candidates?.[0]?.groundingMetadata;
  const groundingSources = (grounding?.groundingChunks ?? [])
    .map((chunk) => chunk.web)
    .filter((web): web is { uri?: string; title?: string } => Boolean(web?.uri && web.uri.startsWith("https://")))
    .map((web) => ({ uri: web.uri!, title: web.title?.trim() || new URL(web.uri!).hostname }))
    .filter((source, index, all) => all.findIndex((candidate) => candidate.uri === source.uri) === index);

  const functionCalls = parts.flatMap(p => p.functionCall?.name ? [{ name: p.functionCall.name, args: p.functionCall.args ?? {} }] : []);
  const modelParts: GeminiPart[] = parts.flatMap((p): GeminiPart[] => {
    if (p.functionCall?.name) return [{ functionCall: { name: p.functionCall.name, args: p.functionCall.args ?? {} }, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) }];
    return p.text && !p.thought ? [{ text: p.text }] : [];
  });

  return {
    raw,
    functionCall: functionCalls[0],
    functionCalls,
    modelParts,
    model: data.modelVersion ?? model,
    latencyMs: Date.now() - start,
    groundingSources,
    webSearchQueries: grounding?.webSearchQueries ?? [],
    searchSuggestionHtml: grounding?.searchEntryPoint?.renderedContent,
    groundingChunks: (grounding?.groundingChunks ?? []).map((chunk): GroundingChunk => {
      const source = chunk.web ?? chunk.maps;
      const uri = source?.uri ?? "";
      const kind = !/^https:\/\//.test(uri) ? "other" : chunk.web ? "web" : "maps";
      return { kind, uri, title: source?.title?.trim() || (kind === "other" ? "" : new URL(uri).hostname), text: chunk.maps?.text };
    }),
    groundingSupports: (grounding?.groundingSupports ?? []).map((support) => ({ end: support.segment?.endIndex ?? 0, chunks: support.groundingChunkIndices ?? [] })),
  };
}
