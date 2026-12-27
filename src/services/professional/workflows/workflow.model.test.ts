import assert from "node:assert/strict";
import { test } from "node:test";
import { WORKFLOW_TEMPLATES, templateById, templatesFor } from "./templates";
import { advance, cleanValues, dropUnsupportedDates, initialState, missingFor, progressOf, qualificationScore, reopen, riceScore, stageOf, templateProblems, valuesHash, type WorkflowTemplate } from "./workflow.model";

const small: WorkflowTemplate = {
  id: "small", persona: "sales", name: "Small", summary: "", startsWith: "", endsWith: "", outcome: "Finished", icon: "x",
  stages: [
    { id: "one", title: "One", purpose: "", exit: "", fields: [{ key: "a", label: "A", kind: "text", required: true }] },
    { id: "two", title: "Two", purpose: "", exit: "", approval: true, fields: [{ key: "copy", label: "Copy", kind: "long", required: true }] },
    { id: "side", title: "Side", purpose: "", exit: "", detour: true, fields: [] },
    { id: "three", title: "Three", purpose: "", exit: "", fields: [
      { key: "go", label: "Go", kind: "choice", required: true, human: true, options: [{ value: "yes", label: "Yes" }, { value: "back", label: "Back" }, { value: "side", label: "Side" }, { value: "stop", label: "Stop" }] },
      { key: "why", label: "Why", kind: "text", requiredWhen: { field: "go", in: ["stop"] } }],
      route: { field: "go", to: { yes: { to: "next" }, back: { to: "one" }, side: { to: "two" }, stop: { to: "close", outcome: "Stopped" } } } },
  ],
};
const atThree = () => advance(small, advance(small, initialState(small), { a: "x" }, false).state, { copy: "Hello" }, true).state;

test("every shipped workflow has a start, valid routes and an end", () => {
  for (const template of WORKFLOW_TEMPLATES) assert.deepEqual(templateProblems(template), [], template.id);
  for (const persona of ["sales", "marketing", "product_manager", "customer_support", "finance"]) assert(templatesFor(persona).length, persona);
  for (const template of WORKFLOW_TEMPLATES) for (const handoff of template.handoffs ?? []) assert.equal(templateById(handoff.template)?.persona, handoff.persona, `${template.id}.${handoff.id}`);
});

test("Autolink never drafts advice, gates or decisions", () => {
  for (const template of WORKFLOW_TEMPLATES) for (const stage of template.stages) {
    if (stage.draft) assert(stage.fields.some((field) => !field.human), `${template.id}.${stage.id} has nothing to draft`);
    for (const field of stage.fields) if (field.kind === "checklist" && field.mustInclude) assert(field.human, `${template.id}.${stage.id}.${field.key}`);
  }
  assert(templateProblems({ ...small, stages: [{ ...small.stages[0], id: "close" }] }).some((item) => item.includes("reserved")));
  const advice = stageOf(templateById("client_review")!, "plan");
  assert.equal(advice.draft, undefined);
  assert(advice.fields.every((field) => field.human));
});

test("numbers keep zero and negatives instead of changing them", () => {
  const stage = { ...small.stages[0], fields: [{ key: "n", label: "N", kind: "number" as const, min: 0 }] };
  assert.deepEqual(cleanValues(stage, { n: 0 }), { n: 0 });
  assert.deepEqual(cleanValues(stage, { n: "12.5" }), { n: 12.5 });
  assert.throws(() => cleanValues(stage, { n: -12 }), /0 or more/);
  for (const value of ["12abc", "1e999", "", " "].slice(0, 2)) assert.throws(() => cleanValues(stage, { n: value }), /Enter a number/);
});

test("unknown fields, impossible dates and unlisted choices are rejected", () => {
  assert.throws(() => cleanValues(small.stages[0], { nope: "x" }), /not part of/);
  assert.throws(() => cleanValues(small.stages[3], { go: "maybe" }), /listed option/);
  const stage = { ...small.stages[0], fields: [{ key: "d", label: "D", kind: "date" as const }] };
  assert.throws(() => cleanValues(stage, { d: "2026-02-30" }), /real date/);
});

test("a stage cannot finish with missing answers or without its review", () => {
  assert.throws(() => advance(small, initialState(small), {}, false), /Still needed: A/);
  const second = advance(small, initialState(small), { a: "x" }, false).state;
  assert.equal(second.currentStage, "two");
  assert.throws(() => advance(small, second, { copy: "Hello" }, false), /Review this stage/);
  const third = advance(small, second, { copy: "Hello" }, true).state;
  assert.equal(third.currentStage, "three");
  assert.equal(third.stages.two.approvedHash, valuesHash({ copy: "Hello" }));
  assert.notEqual(third.stages.two.approvedHash, valuesHash({ copy: "Hello!" }));
  assert.equal(third.stages.side.status, "skipped");
});

test("conditional answers are needed only for that decision", () => {
  assert.deepEqual(missingFor(small.stages[3], { go: "yes" }), []);
  assert.deepEqual(missingFor(small.stages[3], { go: "stop" }), ["Why"]);
});

test("dates a draft made up become gaps that block the stage", () => {
  const facts = "Start date: 2027-03-01. Demo on 4 May";
  assert.equal(dropUnsupportedDates("Launch 2023-03-01, demo 4 May, start 2027-03-01, review March 9th, 2024", facts), "Launch [date], demo 4 May, start 2027-03-01, review [date]");
  assert.equal(dropUnsupportedDates("You may 3x output in week 2", facts), "You may 3x output in week 2");
  assert.deepEqual(missingFor(small.stages[1], { copy: "Launch [date]" }), ["Copy: replace [date]"]);
});

test("a stage can ask for one of several answers", () => {
  const stage = { ...small.stages[1], fields: [...small.stages[1].fields, { key: "post", label: "Post", kind: "long" as const }], anyOf: ["copy", "post"] };
  assert.ok(missingFor(stage, {}).includes("Copy or Post"));
  assert.ok(!missingFor(stage, { post: "Hello" }).includes("Copy or Post"));
});

test("branches close with their own outcome or continue to the default one", () => {
  assert.deepEqual([advance(small, atThree(), { go: "yes" }, false).state.status, advance(small, atThree(), { go: "yes" }, false).state.outcome], ["completed", "Finished"]);
  assert.equal(advance(small, atThree(), { go: "stop", why: "No budget" }, false).state.outcome, "Stopped");
});

test("going back removes later approvals but keeps the answers", () => {
  const result = advance(small, atThree(), { go: "back" }, false);
  assert.equal(result.state.currentStage, "one");
  assert.deepEqual(result.reopened, ["one", "two"]);
  assert.equal(result.state.stages.two.status, "pending");
  assert.equal(result.state.stages.two.approvedHash, undefined);
  assert.deepEqual(result.state.stages.two.values, { copy: "Hello" });
  const reopened = reopen(small, atThree(), "one");
  assert.equal(reopened.stages.two.approvedAt, undefined);
  assert.throws(() => reopen(small, atThree(), "three"), /finished stage/);
});

test("closed and waiting work cannot continue by accident", () => {
  const done = advance(small, atThree(), { go: "yes" }, false).state;
  assert.throws(() => advance(small, done, { go: "yes" }, false), /closed/);
  assert.throws(() => advance(small, { ...atThree(), status: "waiting" }, { go: "yes" }, false), /Resume/);
  assert.equal(progressOf(small, done).percent, 100);
  assert.deepEqual(progressOf(small, initialState(small)), { done: 0, total: 3, percent: 0 });
});

test("a released feature needs a confirmed deployment", () => {
  const release = stageOf(templateById("initiative")!, "release");
  assert.deepEqual(missingFor(release, { result: "released", checks: ["acceptance", "defects", "rollback"], evidence: "QA run", released_on: "2026-12-01" }), ["Deployment confirmed in production"]);
  assert.deepEqual(missingFor(release, { result: "failed", evidence: "Two tests failed" }), []);
});

test("scores are explainable and blank until their inputs exist", () => {
  assert.equal(riceScore({ reach: 500, impact: "2", confidence: 80, effort: 2 }), 400);
  assert.equal(riceScore({ reach: 500, impact: "2", confidence: 80 }), null);
  assert.equal(qualificationScore({ fit: "strong", interest: "active", need: "x", timeline: "Q1" }), 100);
  assert.equal(qualificationScore({ fit: "strong" }), null);
});
