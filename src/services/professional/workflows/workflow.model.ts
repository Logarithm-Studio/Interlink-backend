/**
 * Rules for stage-based professional work. Pure functions only: the database, provider calls and
 * the AI model live in workflow.service.ts, so no model output can move work past these checks.
 */
import { createHash } from "crypto";
import { AppError } from "../../../utils/errors";

export type FieldKind = "text" | "long" | "number" | "choice" | "checklist" | "date";
export type FieldValue = string | number | string[];
export type StageValues = Record<string, FieldValue>;

export interface FieldOption { value: string; label: string }
export interface WorkflowField {
  key: string;
  label: string;
  kind: FieldKind;
  help?: string;
  required?: boolean;
  /** Required only when another field in this stage has one of these values. */
  requiredWhen?: { field: string; in: string[] };
  options?: FieldOption[];
  /** Checklist entries that must be ticked before the stage can finish. */
  mustInclude?: string[];
  min?: number;
  max?: number;
  /** Decisions and verified facts belong to the professional. Autolink never fills these. */
  human?: boolean;
}

/** `next` continues; a stage id jumps there; `close` ends the work with `outcome`. */
export interface StageRoute { to: string; outcome?: string }
export interface WorkflowTool { label: string; detail: string; href: string }
export interface WorkflowStage {
  id: string;
  title: string;
  purpose: string;
  /** What has to be true before the work moves on. */
  exit: string;
  fields: WorkflowField[];
  /** At least one of these fields must be answered. */
  anyOf?: string[];
  /** Consequential stage: the exact values must be reviewed before it can finish. */
  approval?: boolean;
  route?: { field: string; to: Record<string, StageRoute> };
  /**
   * This stage's reviewed text can be emailed from here. `body` is the field that is sent and
   * `sent` the checklist it completes; `to` and `subject` are [stage, field] suggestions.
   */
  email?: { body: string; sent: { field: string; value: string }; to: [string, string]; subject: [string, string] };
  /** Instruction for an optional Autolink draft. Omitted when the stage is entirely human. */
  draft?: string;
  tools?: WorkflowTool[];
  /** Only reached through a route, never by simply continuing. */
  detour?: boolean;
}
export interface WorkflowHandoff { id: string; label: string; detail: string; persona: string; template: string; /** Carry only what the user types, never client data. */ private?: boolean }
export interface WorkflowTemplate {
  id: string;
  persona: string;
  name: string;
  summary: string;
  startsWith: string;
  endsWith: string;
  outcome: string;
  icon: string;
  /** Record types that can be attached when the work starts. */
  startRecord?: string;
  stages: WorkflowStage[];
  handoffs?: WorkflowHandoff[];
}

export type StageStatus = "pending" | "active" | "done" | "skipped";
export interface StageState { status: StageStatus; values: StageValues; approvedHash?: string; approvedAt?: string; completedAt?: string }
export interface WorkflowState {
  status: "active" | "waiting" | "completed" | "cancelled";
  currentStage: string;
  stages: Record<string, StageState>;
  outcome: string | null;
}

const MAX_TEXT: Record<"text" | "long", number> = { text: 300, long: 8000 };
const bad = (message: string) => new AppError(message, 400);

export function stageOf(template: WorkflowTemplate, id: string): WorkflowStage {
  const stage = template.stages.find((item) => item.id === id);
  if (!stage) throw bad("This stage is not part of the workflow.");
  return stage;
}

export function initialState(template: WorkflowTemplate, values: StageValues = {}): WorkflowState {
  const stages: Record<string, StageState> = {};
  template.stages.forEach((stage, index) => { stages[stage.id] = { status: index ? "pending" : "active", values: {} }; });
  const first = template.stages[0];
  stages[first.id].values = cleanValues(first, values);
  return { status: "active", currentStage: first.id, stages, outcome: null };
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Check types and limits. Blank answers are dropped, so partial work can always be saved. */
export function cleanValues(stage: WorkflowStage, raw: Record<string, unknown>): StageValues {
  const values: StageValues = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    const field = stage.fields.find((item) => item.key === key);
    if (!field) throw bad(`"${key}" is not part of ${stage.title}.`);
    if (value === null || value === undefined || value === "") continue;
    if (field.kind === "checklist") {
      if (!Array.isArray(value) || value.some((item) => !field.options?.some((option) => option.value === item))) throw bad(`Choose listed items for ${field.label}.`);
      if (value.length) values[key] = field.options!.filter((option) => value.includes(option.value)).map((option) => option.value);
    } else if (field.kind === "number") {
      const number = typeof value === "number" ? value : /^\s*-?\d+(\.\d+)?\s*$/.test(String(value)) ? Number(value) : NaN;
      if (!Number.isFinite(number)) throw bad(`Enter a number for ${field.label}.`);
      if (field.min !== undefined && number < field.min) throw bad(`${field.label} must be ${field.min} or more.`);
      if (field.max !== undefined && number > field.max) throw bad(`${field.label} must be ${field.max} or less.`);
      values[key] = number;
    } else {
      if (typeof value !== "string") throw bad(`Enter text for ${field.label}.`);
      const text = value.trim();
      if (!text) continue;
      if (field.kind === "choice" && !field.options?.some((option) => option.value === text)) throw bad(`Choose a listed option for ${field.label}.`);
      if (field.kind === "date" && !isRealDate(text)) throw bad(`Use a real date (YYYY-MM-DD) for ${field.label}.`);
      if ((field.kind === "text" || field.kind === "long") && text.length > MAX_TEXT[field.kind]) throw bad(`${field.label} is too long.`);
      values[key] = text;
    }
  }
  return values;
}

/** Stands in for a date the draft had no source for. A stage cannot finish while one remains. */
export const DATE_GAP = "[date]";

/** Remove calendar dates from a draft unless the same date appears in the recorded facts. */
export function dropUnsupportedDates(text: string, facts: string): string {
  const months = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
  const dates = new RegExp(`\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b|\\b${months}\\.? \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)? ${months}\\b(?: \\d{4})?`, "gi");
  const known = facts.toLowerCase();
  return text.replace(dates, (date) => known.includes(date.toLowerCase()) ? date : DATE_GAP);
}

/** What still blocks this stage, in plain words. Empty means it can finish. */
export function missingFor(stage: WorkflowStage, values: StageValues): string[] {
  const missing: string[] = [];
  if (stage.anyOf && !stage.anyOf.some((key) => values[key] !== undefined)) missing.push(stage.anyOf.map((key) => stage.fields.find((field) => field.key === key)?.label ?? key).join(" or "));
  for (const field of stage.fields) {
    const value = values[field.key];
    const needed = field.required || (field.requiredWhen && field.requiredWhen.in.includes(String(values[field.requiredWhen.field] ?? "")));
    if (needed && (value === undefined || (Array.isArray(value) && !value.length))) { missing.push(field.label); continue; }
    if (typeof value === "string" && value.includes(DATE_GAP)) missing.push(`${field.label}: replace ${DATE_GAP}`);
    if (field.mustInclude && needed) {
      const ticked = Array.isArray(value) ? value : [];
      for (const item of field.mustInclude) if (!ticked.includes(item)) missing.push(field.options?.find((option) => option.value === item)?.label ?? item);
    }
  }
  return missing;
}

export function valuesHash(values: StageValues): string {
  return createHash("sha256").update(JSON.stringify(Object.keys(values).sort().map((key) => [key, values[key]]))).digest("hex");
}

/** Where finishing this stage leads, given the recorded decision. */
export function routeFrom(template: WorkflowTemplate, stage: WorkflowStage, values: StageValues): StageRoute {
  const chosen = stage.route?.to[String(values[stage.route.field] ?? "")];
  if (chosen && chosen.to !== "next") return chosen;
  const index = template.stages.indexOf(stage);
  const next = template.stages.slice(index + 1).find((item) => !item.detour);
  return next ? { to: next.id } : { to: "close", outcome: chosen?.outcome ?? template.outcome };
}

export interface Advance { state: WorkflowState; route: StageRoute; reopened: string[] }

export function advance(template: WorkflowTemplate, current: WorkflowState, raw: Record<string, unknown>, approved: boolean, now = new Date()): Advance {
  if (current.status !== "active") throw new AppError(current.status === "waiting" ? "Resume this work before continuing." : "This work is closed. Reopen a stage to change it.", 409);
  const stage = stageOf(template, current.currentStage);
  const values = cleanValues(stage, raw);
  const missing = missingFor(stage, values);
  if (missing.length) throw new AppError(`Still needed: ${missing.join(", ")}.`, 422);
  if (stage.approval && !approved) throw new AppError("Review this stage before it can continue.", 422);

  const stages: Record<string, StageState> = Object.fromEntries(Object.entries(current.stages).map(([id, item]) => [id, { ...item }]));
  const at = now.toISOString();
  stages[stage.id] = { status: "done", values, completedAt: at, ...(stage.approval ? { approvedAt: at, approvedHash: valuesHash(values) } : {}) };

  const route = routeFrom(template, stage, values);
  const order = template.stages.map((item) => item.id);
  const from = order.indexOf(stage.id);
  const reopened: string[] = [];
  if (route.to === "close") {
    for (const id of order) if (stages[id].status === "pending" || stages[id].status === "active") stages[id].status = "skipped";
    return { state: { status: "completed", currentStage: stage.id, stages, outcome: route.outcome ?? template.outcome }, route, reopened };
  }
  const target = order.indexOf(route.to);
  if (target < 0) throw new AppError("This workflow has an invalid next stage.", 500);
  // Going forward past optional stages skips them. Going back reopens everything after the target,
  // because later approvals were given for content that is about to change.
  for (let index = 0; index < order.length; index += 1) {
    const id = order[index];
    if (target > from && index > from && index < target && stages[id].status !== "done") stages[id].status = "skipped";
    if (target <= from && index >= target && index <= from) { if (stages[id].status === "done" && id !== stage.id) reopened.push(id); stages[id] = { status: "pending", values: stages[id].values }; }
  }
  if (target <= from) stages[stage.id] = { status: "pending", values };
  stages[route.to] = { status: "active", values: stages[route.to].values };
  return { state: { status: "active", currentStage: route.to, stages, outcome: null }, route, reopened };
}

/** Return to an earlier finished stage. Later stages keep their notes but need review again. */
export function reopen(template: WorkflowTemplate, current: WorkflowState, stageId: string): WorkflowState {
  if (current.status === "cancelled") throw new AppError("This work was cancelled. Start a new one instead.", 409);
  stageOf(template, stageId);
  if (current.stages[stageId]?.status !== "done") throw new AppError("Only a finished stage can be reopened.", 409);
  const order = template.stages.map((item) => item.id);
  const target = order.indexOf(stageId);
  const stages: Record<string, StageState> = {};
  order.forEach((id, index) => {
    const item = current.stages[id];
    stages[id] = index < target ? { ...item } : { status: index === target ? "active" : "pending", values: item.values };
  });
  return { status: "active", currentStage: stageId, stages, outcome: null };
}

/** Finished share of the stages that apply to this piece of work. */
export function progressOf(template: WorkflowTemplate, state: WorkflowState): { done: number; total: number; percent: number } {
  const relevant = template.stages.filter((stage) => {
    const status = state.stages[stage.id]?.status;
    return status !== "skipped" && !(stage.detour && status === "pending");
  });
  const done = relevant.filter((stage) => state.stages[stage.id]?.status === "done").length;
  const total = relevant.length;
  return { done, total, percent: state.status === "completed" ? 100 : total ? Math.round((done / total) * 100) : 0 };
}

/** RICE: reach x impact x confidence / effort. Null until every input is present. */
export function riceScore(values: StageValues): number | null {
  const [reach, impact, confidence, effort] = ["reach", "impact", "confidence", "effort"].map((key) => Number(values[key]));
  if (![reach, impact, confidence, effort].every(Number.isFinite) || effort <= 0) return null;
  return Math.round((reach * impact * (confidence / 100) / effort) * 10) / 10;
}

const FIT = { strong: 50, partial: 25, poor: 0 } as Record<string, number>;
const INTEREST = { active: 30, some: 15, none: 0 } as Record<string, number>;
/** Visible 0-100 sorting aid from the marketer's own answers. It is not a probability. */
export function qualificationScore(values: StageValues): number | null {
  if (!(String(values.fit) in FIT) || !(String(values.interest) in INTEREST)) return null;
  return FIT[String(values.fit)] + INTEREST[String(values.interest)] + (values.need ? 10 : 0) + (values.timeline ? 10 : 0);
}

/** Every template must be internally consistent; a unit test runs this over all of them. */
export function templateProblems(template: WorkflowTemplate): string[] {
  const problems: string[] = [];
  const ids = template.stages.map((stage) => stage.id);
  if (new Set(ids).size !== ids.length) problems.push("duplicate stage id");
  if (ids.some((id) => id === "next" || id === "close")) problems.push("next and close are reserved for routes");
  if (template.stages[0]?.detour) problems.push("first stage is a detour");
  for (const stage of template.stages) {
    const keys = stage.fields.map((field) => field.key);
    if (new Set(keys).size !== keys.length) problems.push(`${stage.id}: duplicate field`);
    if (stage.anyOf?.some((key) => !keys.includes(key))) problems.push(`${stage.id}: unknown alternative`);
    for (const field of stage.fields) {
      const values = field.options?.map((option) => option.value) ?? [];
      if ((field.kind === "choice" || field.kind === "checklist") && !values.length) problems.push(`${stage.id}.${field.key}: no options`);
      if (field.mustInclude?.some((item) => !values.includes(item))) problems.push(`${stage.id}.${field.key}: unknown required item`);
      if (field.requiredWhen && !keys.includes(field.requiredWhen.field)) problems.push(`${stage.id}.${field.key}: unknown condition`);
    }
    if (stage.email) {
      const { body, sent, to, subject } = stage.email;
      if (!keys.includes(body) || !stage.fields.find((field) => field.key === sent.field)?.options?.some((option) => option.value === sent.value)) problems.push(`${stage.id}: unknown email field`);
      for (const [from, key] of [to, subject]) if (!template.stages.find((item) => item.id === from)?.fields.some((field) => field.key === key)) problems.push(`${stage.id}: unknown email source`);
    }
    if (stage.route) {
      const field = stage.fields.find((item) => item.key === stage.route!.field);
      if (!field?.required || field.kind !== "choice" || !field.human) problems.push(`${stage.id}: a route needs a required human choice`);
      for (const option of field?.options ?? []) if (!stage.route.to[option.value]) problems.push(`${stage.id}: ${option.value} has no route`);
      for (const route of Object.values(stage.route.to)) if (!["next", "close", ...ids].includes(route.to)) problems.push(`${stage.id}: unknown target ${route.to}`);
    }
  }
  for (const detour of template.stages.filter((stage) => stage.detour)) {
    if (!template.stages.some((stage) => Object.values(stage.route?.to ?? {}).some((route) => route.to === detour.id))) problems.push(`${detour.id}: unreachable`);
  }
  return problems;
}
