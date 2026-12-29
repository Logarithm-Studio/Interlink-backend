/**
 * Several actions behind one confirmation.
 *
 * Steps that do not depend on each other run at the same time. A step waits when it uses an
 * earlier result ({{1.link}}), when it changes the same app as an earlier step, or when it deletes
 * something. If the step it waits for fails, it does not run.
 */

export const RUN_STEPS = "run_steps";
export const MAX_STEPS = 10;
const PARALLEL_LIMIT = 4;

export interface ActionStep {
  name: string;
  args: Record<string, unknown>;
  summary?: string;
}

export interface StepOutcome {
  ok: boolean;
  message: string;
  data?: unknown;
  links?: { label: string; url: string }[];
}

const REFERENCE = /\{\{\s*(\d+)\.(link|id|text)\s*\}\}/g;
const DESTRUCTIVE = /(?:^|_)(?:delete|remove|trash|clear|cancel|archive)(?:_|$)/i;
/** Each of these is complete on its own, so two of them never need an order. */
const INDEPENDENT = /^(?:send_|post_|create_google_task|create_todoist_task|complete_google_task|schedule_meet|create_notion_note|create_jira_issue|create_trello_card)/;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

function referencesIn(args: unknown): number[] {
  return [...new Set(strings(args).flatMap((text) => [...text.matchAll(REFERENCE)].map((match) => Number(match[1]))))];
}

/** Steps that change the same place must keep their order. */
function laneOf(name: string): string | null {
  if (INDEPENDENT.test(name)) return null;
  if (/github/.test(name)) return "github";
  if (/drive/.test(name)) return "drive";
  return name === name.toUpperCase() ? name.split("_")[0] : name;
}

function isDestructive(step: ActionStep): boolean {
  return DESTRUCTIVE.test(step.name) || step.args.action === "delete" || (Array.isArray(step.args.deletePaths) && step.args.deletePaths.length > 0);
}

function waitsFor(steps: ActionStep[], index: number): number[] {
  const earlier = steps.slice(0, index).map((_step, i) => i);
  if (isDestructive(steps[index])) return earlier;
  const references = referencesIn(steps[index].args).map((number) => number - 1);
  const lane = laneOf(steps[index].name);
  return earlier.filter((i) => references.includes(i) || (lane !== null && laneOf(steps[i].name) === lane));
}

/** A correction for the model when a step refers to a result that cannot exist yet. */
export function stepReferenceHint(steps: ActionStep[]): string | null {
  for (const [index, step] of steps.entries()) {
    if (referencesIn(step.args).some((number) => number < 1 || number > index)) {
      return `Action ${index + 1} (${step.name}) refers to a result that does not exist. {{n.link}}, {{n.id}} and {{n.text}} may only name an earlier action, counted from 1 in the order you call them.`;
    }
  }
  return null;
}

function resolve(value: unknown, results: (StepOutcome | undefined)[]): unknown {
  if (typeof value === "string") {
    return value.replace(REFERENCE, (_match, number: string, part: string) => {
      const result = results[Number(number) - 1];
      const data = (Array.isArray(result?.data) ? result?.data[0] : result?.data) as Record<string, unknown> | undefined;
      const found = part === "link" ? result?.links?.[0]?.url ?? data?.webViewLink ?? data?.url : part === "id" ? data?.id : result?.message;
      if (typeof found !== "string" || !found) throw new Error(`step ${number} gave no ${part}`);
      return found;
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, results));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, results)]));
  return value;
}

export async function runSteps(steps: ActionStep[], run: (name: string, args: Record<string, unknown>) => Promise<StepOutcome>): Promise<StepOutcome[]> {
  const results: (StepOutcome | undefined)[] = steps.map(() => undefined);
  const started: Promise<void>[] = [];
  let active = 0;
  const waiting: (() => void)[] = [];
  const slot = async () => { if (active >= PARALLEL_LIMIT) await new Promise<void>((free) => waiting.push(free)); active++; };
  const release = () => { active--; waiting.shift()?.(); };

  for (const [index, step] of steps.entries()) {
    const needs = waitsFor(steps, index);
    started[index] = (async () => {
      await Promise.all(needs.map((i) => started[i]));
      const failed = needs.find((i) => !results[i]?.ok);
      if (failed !== undefined) {
        results[index] = { ok: false, message: `Not run, because step ${failed + 1} did not finish.` };
        return;
      }
      await slot();
      try {
        results[index] = await run(step.name, resolve(step.args, results) as Record<string, unknown>);
      } catch (error) {
        results[index] = { ok: false, message: error instanceof Error ? `Not run: ${error.message}.` : "This step failed." };
      } finally {
        release();
      }
    })();
  }
  await Promise.all(started);
  return results as StepOutcome[];
}

/** One readable receipt for all steps. */
export function stepsReceipt(steps: ActionStep[], results: StepOutcome[]): string {
  const done = results.filter((result) => result.ok).length;
  const title = done === steps.length ? `**All ${steps.length} steps are done.**` : `**${done} of ${steps.length} steps are done.** The rest did not run or failed.`;
  return `${title}\n\n${results.map((result, index) => `${index + 1}. ${result.ok ? "" : "**Failed:** "}${result.message.trim().replace(/\n+/g, "\n   ")}`).join("\n")}`;
}

/** Validates the untrusted step list the app sends back. */
export function readSteps(args: Record<string, unknown>): ActionStep[] | null {
  if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > MAX_STEPS) return null;
  const steps = args.steps.map((step) => step as Partial<ActionStep> | null);
  if (steps.some((step) => !step || typeof step.name !== "string" || step.name === RUN_STEPS || !step.args || typeof step.args !== "object" || Array.isArray(step.args))) return null;
  return steps.map((step) => ({ name: step!.name!, args: step!.args! }));
}
