import assert from "node:assert/strict";
import { test } from "node:test";
import { AiCreditError, requestGemini } from "./geminiRequest";

interface Sent {
  model: string;
  tools: string[];
  thinking: boolean;
}

const ok = () => new Response("{}", { status: 200 });
const fail = (status: number, message = "failed") => new Response(JSON.stringify({ error: { message } }), { status });
const invalidTools = (...indexes: number[]) =>
  fail(400, indexes.map((i) => `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.properties[role].enum[0]: cannot be empty`).join("\n"));

/** Runs one request against a scripted provider and returns everything that was sent. */
async function send(
  respond: (sent: Sent, attempt: number) => Response,
  { tools = [] as string[], optional = [] as string[], thinking = false, signal = new AbortController().signal } = {},
): Promise<{ sent: Sent[]; error?: Error }> {
  const originalFetch = globalThis.fetch;
  const originalFallback = process.env.GEMINI_FALLBACK_MODEL;
  process.env.GEMINI_FALLBACK_MODEL = "backup-model";
  const sent: Sent[] = [];
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push({
      model: String(url).match(/models\/([^:]+):/)![1],
      tools: (body.tools?.[0].function_declarations ?? []).map((tool: { name: string }) => tool.name),
      thinking: Boolean(body.generationConfig?.thinkingConfig),
    });
    return respond(sent[sent.length - 1], sent.length);
  }) as typeof fetch;
  try {
    await requestGemini({
      apiKey: "test-key",
      model: "main-model",
      signal,
      optionalTools: new Set(optional),
      body: {
        generationConfig: thinking ? { thinkingConfig: { thinkingBudget: 0 } } : {},
        ...(tools.length ? { tools: [{ function_declarations: tools.map((name) => ({ name })) }] } : {}),
      },
    });
    return { sent };
  } catch (error) {
    return { sent, error: error as Error };
  } finally {
    globalThis.fetch = originalFetch;
    if (originalFallback === undefined) delete process.env.GEMINI_FALLBACK_MODEL; else process.env.GEMINI_FALLBACK_MODEL = originalFallback;
  }
}

test("tools Gemini names as invalid are dropped and the rest still work", async () => {
  const { sent, error } = await send(
    ({ tools }) => (tools.includes("BAD_ONE") ? invalidTools(tools.indexOf("BAD_ONE"), tools.indexOf("BAD_TWO")) : ok()),
    { tools: ["read_mail", "BAD_ONE", "list_events", "BAD_TWO"] },
  );
  assert.equal(error, undefined);
  assert.deepEqual(sent.map((s) => s.tools), [["read_mail", "BAD_ONE", "list_events", "BAD_TWO"], ["read_mail", "list_events"]]);
});

test("an unexplained rejection falls back to a plain request with only built-in tools", async () => {
  const { sent, error } = await send(
    ({ tools }) => (tools.includes("ZOOM_X") ? fail(400, "Request contains an invalid argument.") : ok()),
    { tools: ["read_mail", "ZOOM_X"], optional: ["ZOOM_X"], thinking: true },
  );
  assert.equal(error, undefined);
  assert.deepEqual(sent, [
    { model: "main-model", tools: ["read_mail", "ZOOM_X"], thinking: true },
    { model: "main-model", tools: ["read_mail", "ZOOM_X"], thinking: false },
    { model: "main-model", tools: ["read_mail"], thinking: false },
  ]);
});

test("a retired, limited or failing model hands over to the fallback model once", async () => {
  for (const status of [404, 429, 500, 503]) {
    const recovered = await send(({ model }) => (model === "main-model" ? fail(status) : ok()));
    assert.equal(recovered.error, undefined, String(status));
    assert.deepEqual(recovered.sent.map((s) => s.model), ["main-model", "backup-model"]);

    const down = await send(() => fail(status));
    assert.match(String(down.error), new RegExp(`\\(${status}\\)`));
    assert.equal(down.sent.length, 2);
  }
});

test("a dropped connection is retried, but an expired deadline is not", async () => {
  const dropped = await send((_sent, attempt) => {
    if (attempt === 1) throw new TypeError("fetch failed");
    return ok();
  });
  assert.equal(dropped.error, undefined);
  assert.equal(dropped.sent.length, 2);

  const controller = new AbortController();
  const expired = await send(() => {
    controller.abort();
    throw new Error("aborted");
  }, { signal: controller.signal });
  assert.match(String(expired.error), /aborted/);
  assert.equal(expired.sent.length, 1);
});

test("an account without credit is reported as such, without trying another model", async () => {
  for (const status of [402, 429]) {
    const { sent, error } = await send(() => fail(status, "Your prepayment credits are depleted."), { tools: ["read_mail"] });
    assert.ok(error instanceof AiCreditError);
    assert.match(error.message, /credit has run out/);
    assert.equal(sent.length, 1);
  }
  const busy = await send(({ model }) => (model === "main-model" ? fail(429, "Resource has been exhausted") : ok()));
  assert.equal(busy.error, undefined, "an ordinary rate limit still uses the fallback model");
});

test("problems a retry cannot fix fail at once, and recovery is bounded", async () => {
  for (const response of [() => fail(401), () => fail(403), () => fail(400, "API_KEY_INVALID"), () => fail(400)]) {
    const { sent, error } = await send(response, { tools: ["read_mail"] });
    assert.ok(error);
    assert.equal(sent.length, 1);
  }
  const endless = await send(() => invalidTools(0), { tools: Array.from({ length: 20 }, (_v, i) => `tool_${i}`) });
  assert.match(String(endless.error), /\(400\)/);
  assert.equal(endless.sent.length, 6);
});
