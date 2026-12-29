/**
 * Asks the live Gemini API to accept every tool Autolink can send: each built-in set and each
 * connectable app. Read-only: no account, message or connected-app action is touched.
 * Run `npm run ai:check` after changing tools, models or the app catalog.
 */
import "dotenv/config";
import { Composio } from "@composio/core";
import { PROFESSIONAL_TASK_READ_TOOLS } from "../src/services/accountant/agent-task.service";
import type { GeminiToolFunction } from "../src/services/ai/geminiClient";
import { AGENT_TOOLS } from "../src/services/ai/prompts/agentTools";
import { COMPOSIO_CATALOG, toGeminiSchema } from "../src/services/composio/composio.service";
import { PERSONAL_TOOLS } from "../src/services/personal-assistant/personal-assistant.service";
import { MARKETING_TOOLS } from "../src/services/professional/marketing/assistant-workflow.service";
import { VERTICALS } from "../src/services/professional/registry";

const key = process.env.GEMINI_API_KEY ?? "";
const mainModel = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || "gemini-flash-latest";
let failures = 0;

// Deliberately bypasses requestGemini: its recovery would hide the problems this looks for.
async function check(label: string, tools: GeminiToolFunction[], model = mainModel): Promise<void> {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "Say hi" }] }],
      tools: [{ function_declarations: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }],
      generationConfig: { maxOutputTokens: 16 },
    }),
  });
  const detail = response.ok ? "" : ` ${(await response.text()).replace(/\s+/g, " ").slice(0, 400)}`;
  if (!response.ok) failures++;
  console.log(`${response.ok ? "PASS" : "FAIL"} ${label}: ${tools.length} tools${detail}`);
}

async function main(): Promise<void> {
  if (!key) throw new Error("GEMINI_API_KEY is not set.");
  await check(`fallback model ${fallbackModel}`, PERSONAL_TOOLS, fallbackModel);
  await check("personal", PERSONAL_TOOLS);
  await check("finance", AGENT_TOOLS);
  await check("marketing", MARKETING_TOOLS);
  await check("tasks", PROFESSIONAL_TASK_READ_TOOLS);
  for (const [role, vertical] of Object.entries(VERTICALS)) if (vertical) await check(role, vertical.tools);

  if (!process.env.COMPOSIO_API_KEY) return console.log("SKIP connected apps: COMPOSIO_API_KEY is not set.");
  const composio = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
  const queue = COMPOSIO_CATALOG.map((toolkit) => toolkit.slug);
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let slug = queue.shift(); slug; slug = queue.shift()) {
      try {
        const raw = await composio.tools.getRawComposioTools({ toolkits: [slug], limit: 40 });
        await check(`app ${slug}`, raw.filter((tool) => /^[a-zA-Z0-9_.-]{1,64}$/.test(tool.slug)).map((tool) => ({
          name: tool.slug,
          description: String(tool.description ?? tool.slug).slice(0, 1000),
          parameters: toGeminiSchema(tool.inputParameters) ?? { type: "object", properties: {}, required: [] },
        })));
      } catch (error) {
        failures++;
        console.log(`FAIL app ${slug}: ${error instanceof Error ? error.message : "could not be checked"}`);
      }
    }
  }));
}

main()
  .catch((error) => { failures++; console.error(error instanceof Error ? error.message : error); })
  .finally(() => {
    console.log(failures ? `${failures} check(s) failed.` : "All checks passed.");
    process.exit(failures ? 1 : 0);
  });
