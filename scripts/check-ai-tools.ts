/**
 * Asks the live Gemini API to accept every tool Autolink can send (each built-in set and each
 * connectable app), and checks that everyday requests pick the right tool.
 * Read-only: no account, message or connected-app action is touched.
 * Run `npm run ai:check` after changing tools, models or the app catalog.
 * `npm run ai:check -- --requests` skips the connectable apps, and `--only=words` runs just the
 * requests that contain those words.
 */
import "dotenv/config";
import { Composio } from "@composio/core";
import { PROFESSIONAL_TASK_READ_TOOLS } from "../src/services/accountant/agent-task.service";
import { runAgentTurn } from "../src/services/ai/agentLoop";
import type { GeminiToolFunction } from "../src/services/ai/geminiClient";
import { AiCreditError, isOutOfCredit } from "../src/services/ai/geminiRequest";
import { RUN_STEPS } from "../src/services/ai/action-steps";
import { fallbackModelFor, modelFor } from "../src/services/ai/models";
import { AGENT_TOOLS } from "../src/services/ai/prompts/agentTools";
import { sharingHint, withAttachDecision } from "../src/services/ai/sharing-guards";
import { COMPOSIO_CATALOG, loadToolkitTools, TOOLKIT_PRIORITY_TOOLS, toGeminiSchema } from "../src/services/composio/composio.service";
import { buildSystemPrompt, isReadOnlyAction, PERSONAL_TOOLS } from "../src/services/personal-assistant/personal-assistant.service";
import { findPlaces, researchWeb } from "../src/services/web/web-research.service";
import { MARKETING_TOOLS } from "../src/services/professional/marketing/assistant-workflow.service";
import { VERTICALS } from "../src/services/professional/registry";

const key = process.env.GEMINI_API_KEY ?? "";
const agentModel = modelFor("agent");
/** Everything a request can be sent to, so that a retired model is noticed here first. */
const otherModels = [...new Set([modelFor("fast"), modelFor("reasoning"), fallbackModelFor(agentModel), fallbackModelFor(modelFor("fast"))])].filter((model) => model !== agentModel);
const only = process.argv.find((argument) => argument.startsWith("--only="))?.slice(7).toLowerCase();
let failures = 0;

/** Nothing else can be learned from a refused account, so one clear line replaces a page of failures. */
function stopWithoutCredit(): never {
  console.log("FAIL: the Gemini account has no credit left, so every AI feature is down. Add credit at https://aistudio.google.com/billing, then run this again.");
  process.exit(1);
}

// Deliberately bypasses requestGemini: its recovery would hide the problems this looks for.
async function check(label: string, tools: GeminiToolFunction[], model = agentModel): Promise<void> {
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
  const problem = response.ok ? "" : await response.text();
  if (isOutOfCredit(response.status, problem)) stopWithoutCredit();
  const detail = problem && ` ${problem.replace(/\s+/g, " ").slice(0, 400)}`;
  if (!response.ok) failures++;
  console.log(`${response.ok ? "PASS" : "FAIL"} ${label}: ${tools.length} tools${detail}`);
}

interface Request {
  say: string;
  /** The tool it must end in. For several actions behind one confirmation, all of them. */
  expect: string | string[];
  args?: RegExp;
  /** Name of a file the user attached. */
  attached?: string;
  /** Connected apps, when it matters that one is missing. */
  apps?: string;
  /** What it must say next to the action. */
  says?: RegExp;
  /** What the assistant was asked to remember. */
  remembered?: string;
}

/** Requests users make in their own words. */
const REQUESTS: Request[] = [
  { say: "send this to ana@corp.example", attached: "invoice.pdf", expect: "send_gmail", args: /"attachFile":true/ },
  { say: "Mail this photo to Sam", attached: "photo.jpg", expect: "send_gmail", args: /sam@work\.example.*"attachFile":true|"attachFile":true.*sam@work\.example/ },
  { say: "Save this in my drive", attached: "invoice.pdf", expect: "upload_to_drive" },
  { say: "Email the file Budget 2026.xlsx from my drive to ana@corp.example", expect: "send_gmail", args: /"driveFiles":\["Budget 2026/ },
  { say: "Let ana@corp.example edit Budget 2026.xlsx", expect: "share_drive_file", args: /"people":\["ana@corp\.example"\].*|"role":"editor"/ },
  { say: "Make Budget 2026.xlsx public", expect: "share_drive_file", args: /anyone_with_link/ },
  { say: "Make Budget 2026.xlsx private again", expect: "share_drive_file", args: /restricted/ },
  { say: "Email ana@corp.example that the launch moved to Friday, post the same in #general on Slack and add a task to update the site", expect: ["send_gmail", "post_slack_message", "create_google_task"] },
  { say: "Email ana@corp.example that I am late and add buy milk to my Todoist", apps: "Gmail, Google Calendar", expect: "send_gmail", says: /todoist/i },
  { say: "Write a one page launch brief in a google doc and post the link in #general on Slack", expect: ["create_drive_doc", "post_slack_message"], args: /\{\{1\.link\}\}/ },
  { say: "Write a one page launch brief in a google doc and email it to sam@corp.example", expect: "create_drive_doc", args: /sam@corp\.example/ },
  { say: "what's the ev capacity of my car", remembered: "Drives a 2021 Hyundai Kona Electric 64 kWh", expect: "search_web", args: /Kona/ },
  { say: "Is there anything in my stuff about when my car was last serviced?", expect: "search_my_accounts" },
  { say: "Any good dentist near me?", expect: "find_places" },
  { say: "Who won the last men's football world cup and what was the score?", expect: "search_web" },
  { say: "Does my car have recalls? VIN 5YJ3E1EA7KF317000", expect: "look_up_vehicle", args: /5YJ3E1EA7KF317000/ },
  { say: "Remember that I'm allergic to peanuts", expect: "remember_fact", args: /peanut/i },
  { say: "Start a zoom meeting", expect: "ZOOM_CREATE_A_MEETING", args: /"type":1/ },
  { say: "Schedule a zoom call tomorrow at 5pm for 30 minutes called Planning", expect: "ZOOM_CREATE_A_MEETING", args: /"type":2/ },
  { say: "Start a google meet", expect: "schedule_meet" },
  { say: "Send a message in the general channel on discord saying lunch is ready", expect: "send_discord_message" },
  { say: "Create a private repository called weather-app", expect: "create_github_repo", args: /weather-app/ },
  { say: "Commit a file hello.txt with the text hi to my repo sam/demo and push it", expect: "commit_github_files", args: /hello\.txt/ },
  { say: "In sam/demo change the title in index.html from Old to New and push", expect: "commit_github_files", args: /edits/ },
  { say: "Delete the file old.txt from sam/demo", expect: "commit_github_files", args: /old\.txt/ },
  { say: "Delete my github repository sam/demo", expect: "delete_github_repo" },
  { say: "Open an issue in sam/demo: the login button does nothing", expect: "create_github_issue" },
  { say: "Run my project sam/demo so I can see it live", expect: "launch_github_project" },
  { say: "Merge pull request 4 in sam/demo", expect: "merge_github_pull_request" },
];

const FIXTURE_READS: Record<string, string> = {
  list_discord_channels: "- #general\n- #random",
  list_github_repos: "- sam/demo (public)",
  browse_github_repo: "sam/demo/index.html on main, from line 1:\n<html><head><title>Old</title></head><body><p>Hi</p></body></html>",
  search_contacts: "- Sam Lee: sam@work.example",
  list_slack_channels: "- #general\n- #random",
  list_drive_files: "- Budget 2026.xlsx",
  read_github_discussion: "Pull request #4 in sam/demo: Add login. Open, no conflicts.",
};

async function checkRequest({ say, expect, args, attached, remembered, apps, says }: Request, zoom: GeminiToolFunction[]): Promise<void> {
  const started = Date.now();
  const tools = [...PERSONAL_TOOLS, ...zoom];
  const outcome = await runAgentTurn({
    system: buildSystemPrompt("general"),
    tools: attached ? tools.map(withAttachDecision) : tools,
    combineWrites: true,
    timeoutMs: 80_000,
    validateAction: async (name, input) => sharingHint(name, input, say, [], attached),
    userParts: [{ text: `The current date and time is ${new Date().toISOString()} in timezone Asia/Dhaka.` }, { text: `Connected apps: ${apps ?? "Google Calendar, Gmail, Google Tasks, Google Drive, Google Meet, github, slack, Discord, Zoom"}.` },
      { text: ["The user's name is Alex Kim.", remembered && `The user asked you to remember:\n- ${remembered}`].filter(Boolean).join("\n") },
      ...(attached ? [{ text: `The user attached "${attached}". It can be emailed with send_gmail (attachFile) or uploaded with upload_to_drive.` }] : []),
      { text: say }],
    isReadOnly: isReadOnlyAction,
    execReadOnly: async (name) => ({ message: FIXTURE_READS[name] ?? "Nothing found." }),
    looksLikeAction: true,
  });
  const lookups = outcome.reads.map((read) => ({ name: read.name, args: read.args }));
  const actions = outcome.kind !== "action" ? [] : outcome.name === RUN_STEPS ? (outcome.args.steps as typeof lookups) : [{ name: outcome.name, args: outcome.args }];
  const wanted = [expect].flat();
  const chosen = isReadOnlyAction(wanted[0]) ? lookups.filter((read) => read.name === wanted[0]) : actions;
  const ok = (isReadOnlyAction(wanted[0]) ? chosen.length > 0 : chosen.map((action) => action.name).sort().join() === [...wanted].sort().join()) && (!args || args.test(JSON.stringify(chosen.map((item) => item.args)))) && (!says || says.test(outcome.text ?? ""));
  const got = `${Date.now() - started} ms, ${outcome.kind === "action" && outcome.text ? `says "${outcome.text}"; ` : ""}${[...lookups, ...actions].map((item) => `${item.name} ${JSON.stringify(item.args)}`).join("; ") || `answer: ${outcome.text}`}`;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} "${say}": ${got.replace(/\s+/g, " ").slice(0, 420)}`);
}

/** Live search and maps, because their answers depend on Google keeping its result format. */
async function checkLookups(): Promise<void> {
  const results = await Promise.allSettled([
    researchWeb("What is the usable battery capacity of the 2021 Hyundai Kona Electric with the larger battery?").then((found) => {
      if (!/64/.test(found.plain) || !found.sources.length || !/\]\(https:/.test(found.answer)) throw new Error(`weak answer: ${found.answer.slice(0, 200)}`);
      return `${found.sources.length} sources`;
    }),
    findPlaces("coffee shop near me", { lat: 23.793, lon: 90.408 }).then((found) => {
      if (!found.places.some((place) => place.address && place.rating)) throw new Error(`no usable places: ${found.answer.slice(0, 200)}`);
      return `${found.places.length} places`;
    }),
  ]);
  results.forEach((result, index) => {
    if (result.status === "rejected") { if (result.reason instanceof AiCreditError) stopWithoutCredit(); failures++; }
    console.log(`${result.status === "fulfilled" ? "PASS" : "FAIL"} live ${index ? "Google Maps" : "web search"}: ${result.status === "fulfilled" ? result.value : String(result.reason)}`);
  });
}

/** Every tool set and model Autolink can use. */
async function checkSurfaces(): Promise<void> {
  await Promise.all([...otherModels.map((model) => check(`model ${model}`, PERSONAL_TOOLS, model)), checkLookups()]);
  await check("personal", PERSONAL_TOOLS);
  await check("finance", AGENT_TOOLS);
  await check("marketing", MARKETING_TOOLS);
  await check("tasks", PROFESSIONAL_TASK_READ_TOOLS);
  for (const [role, vertical] of Object.entries(VERTICALS)) if (vertical) await check(role, vertical.tools);
}

async function main(): Promise<void> {
  if (!key) throw new Error("GEMINI_API_KEY is not set.");
  if (!only) await checkSurfaces();

  if (!process.env.COMPOSIO_API_KEY) return console.log("SKIP connected apps: COMPOSIO_API_KEY is not set.");
  const composio = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
  const zoom = await loadToolkitTools(composio, "zoom", 12);
  const requests = REQUESTS.filter((request) => !only || request.say.toLowerCase().includes(only));
  const routing = Promise.all(Array.from({ length: 5 }, async () => {
    for (let request = requests.shift(); request; request = requests.shift()) {
      await checkRequest(request, zoom).catch((error) => { if (error instanceof AiCreditError) stopWithoutCredit(); failures++; console.log(`FAIL "${request!.say}": ${String(error).slice(0, 200)}`); });
    }
  }));
  const queue = only || process.argv.includes("--requests") ? [] : COMPOSIO_CATALOG.map((toolkit) => toolkit.slug);
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let slug = queue.shift(); slug; slug = queue.shift()) {
      try {
        const priority = TOOLKIT_PRIORITY_TOOLS[slug] ?? [];
        const [raw, offered] = await Promise.all([composio.tools.getRawComposioTools({ toolkits: [slug], limit: 40 }), loadToolkitTools(composio, slug, 12)]);
        const missing = priority.slice(0, 12).filter((name) => !offered.some((tool) => tool.name === name));
        if (missing.length) { failures++; console.log(`FAIL app ${slug}: these actions no longer exist: ${missing.join(", ")}`); }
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
  await routing;
}

main()
  .catch((error) => { failures++; console.error(error instanceof Error ? error.message : error); })
  .finally(() => {
    console.log(failures ? `${failures} check(s) failed.` : "All checks passed.");
    process.exit(failures ? 1 : 0);
  });
