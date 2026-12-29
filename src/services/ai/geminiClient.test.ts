import assert from "node:assert/strict";
import { test } from "node:test";
import { geminiGenerateContent } from "./geminiClient";
import { draftEmail } from "../professional/draft";

test("professional copy reserves output for complete structured draft content", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalProvider = process.env.PROFESSIONAL_AI_PROVIDER;
  process.env.GEMINI_API_KEY = "test-key";
  process.env.PROFESSIONAL_AI_PROVIDER = "gemini";
  let request: { generationConfig: { maxOutputTokens: number; thinkingConfig: { thinkingBudget: number }; responseSchema: { required: string[] } } } | undefined;
  globalThis.fetch = (async (_url, init) => {
    request = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: "Planning your next campaign", body: "A specific message grounded in the brief." }) }] } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await draftEmail({ role: "marketer", purpose: "campaign copy", context: "A planning workshop for small businesses." });
    assert.equal(result.isFallback, false);
    assert.equal(result.subject, "Planning your next campaign");
    assert.ok(request);
    assert.ok(request.generationConfig.maxOutputTokens - request.generationConfig.thinkingConfig.thinkingBudget >= 1500);
    assert.deepEqual(request.generationConfig.responseSchema.required, ["subject", "body"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey;
    if (originalProvider === undefined) delete process.env.PROFESSIONAL_AI_PROVIDER; else process.env.PROFESSIONAL_AI_PROVIDER = originalProvider;
  }
});

test("Google Search grounding returns the answer, unique secure sources, search queries, and suggestion widget", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalProvider = process.env.PROFESSIONAL_AI_PROVIDER;
  process.env.GEMINI_API_KEY = "test-key";
  process.env.PROFESSIONAL_AI_PROVIDER = "gemini";
  let requestBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: "Evidence summary and three creative hypotheses." }] },
        groundingMetadata: {
          webSearchQueries: ["market audience need"],
          searchEntryPoint: { renderedContent: "<div>Google Search suggestions</div>" },
          groundingChunks: [
            { web: { uri: "https://example.com/research", title: "Research source" } },
            { web: { uri: "https://example.com/research", title: "Duplicate" } },
            { web: { uri: "http://unsafe.example.com", title: "Not secure" } },
          ],
        },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    const result = await geminiGenerateContent({ system: "research", parts: [{ text: "Find current evidence" }], json: false, googleSearch: true });
    assert.equal(result.raw, "Evidence summary and three creative hypotheses.");
    assert.deepEqual(result.groundingSources, [{ uri: "https://example.com/research", title: "Research source" }]);
    assert.deepEqual(result.webSearchQueries, ["market audience need"]);
    assert.equal(result.searchSuggestionHtml, "<div>Google Search suggestions</div>");
    assert.deepEqual((requestBody?.tools as unknown[])[0], { google_search: {} });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalApiKey;
    if (originalProvider === undefined) delete process.env.PROFESSIONAL_AI_PROVIDER; else process.env.PROFESSIONAL_AI_PROVIDER = originalProvider;
  }
});

test("Google Search grounding leaves source collections empty when metadata is absent", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalProvider = process.env.PROFESSIONAL_AI_PROVIDER;
  process.env.GEMINI_API_KEY = "test-key";
  process.env.PROFESSIONAL_AI_PROVIDER = "gemini";
  globalThis.fetch = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Answer" }] } }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  })) as typeof fetch;
  try {
    const result = await geminiGenerateContent({ system: "research", parts: [{ text: "Find" }], json: false, googleSearch: true });
    assert.deepEqual(result.groundingSources, []);
    assert.deepEqual(result.webSearchQueries, []);
    assert.equal(result.searchSuggestionHtml, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalApiKey;
    if (originalProvider === undefined) delete process.env.PROFESSIONAL_AI_PROVIDER; else process.env.PROFESSIONAL_AI_PROVIDER = originalProvider;
  }
});

async function withFakeGemini(respond: (toolNames: string[]) => Response, run: (calls: string[][]) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalProvider = process.env.PROFESSIONAL_AI_PROVIDER;
  process.env.GEMINI_API_KEY = "test-key";
  process.env.PROFESSIONAL_AI_PROVIDER = "gemini";
  const calls: string[][] = [];
  globalThis.fetch = (async (_url, init) => {
    const names = JSON.parse(String(init?.body)).tools[0].function_declarations.map((tool: { name: string }) => tool.name);
    calls.push(names);
    return respond(names);
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey;
    if (originalProvider === undefined) delete process.env.PROFESSIONAL_AI_PROVIDER; else process.env.PROFESSIONAL_AI_PROVIDER = originalProvider;
  }
}

const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const rejection = (...indexes: number[]) => new Response(JSON.stringify({ error: { code: 400, message: indexes.map(i => `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.properties[role].enum[0]: cannot be empty`).join("\n") } }), { status: 400 });
const answer = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello" }] } }] }), { status: 200 });

test("one invalid connector tool is dropped instead of failing the whole request", async () => {
  await withFakeGemini(names => names.includes("BAD_ONE") ? rejection(names.indexOf("BAD_ONE"), names.indexOf("BAD_TWO")) : answer(), async calls => {
    const result = await geminiGenerateContent({ system: "s", parts: [{ text: "Hello" }], json: false, tools: ["read_mail", "BAD_ONE", "list_events", "BAD_TWO"].map(tool) });
    assert.equal(result.raw, "Hello");
    assert.deepEqual(calls, [["read_mail", "BAD_ONE", "list_events", "BAD_TWO"], ["read_mail", "list_events"]]);
  });
});

test("other provider errors are not retried, and retries stay bounded", async () => {
  const send = (names: string[]) => geminiGenerateContent({ system: "s", parts: [{ text: "Hello" }], json: false, tools: names.map(tool) });
  await withFakeGemini(() => new Response("{}", { status: 429 }), async calls => {
    await assert.rejects(send(["a", "b"]), /\(429\)/);
    assert.equal(calls.length, 1);
  });
  await withFakeGemini(() => rejection(0), async calls => {
    await assert.rejects(send(["a"]), /\(400\)/);
    assert.equal(calls.length, 1);
  });
  await withFakeGemini(() => rejection(0), async calls => {
    await assert.rejects(send(["a", "b", "c", "d", "e", "f"]), /\(400\)/);
    assert.equal(calls.length, 4);
  });
});
