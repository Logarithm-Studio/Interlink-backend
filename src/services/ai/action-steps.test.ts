import assert from "node:assert/strict";
import test from "node:test";
import { MAX_STEPS, readSteps, runSteps, stepReferenceHint, stepsReceipt, type ActionStep, type StepOutcome } from "./action-steps";

const step = (name: string, args: Record<string, unknown> = {}): ActionStep => ({ name, args });

/** Runs steps against a fake that records what overlapped and in which order things started. */
async function record(steps: ActionStep[], answers: Record<string, StepOutcome | Error> = {}) {
  const events: string[] = [];
  let active = 0;
  let most = 0;
  const seen: Record<string, unknown>[] = [];
  const results = await runSteps(steps, async (name, args) => {
    events.push(`start ${name}`);
    seen.push(args);
    most = Math.max(most, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    events.push(`end ${name}`);
    const answer = answers[name] ?? { ok: true, message: `${name} done` };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { results, events, most, seen };
}

test("independent actions run at the same time, at most four at once", async () => {
  const { results, most } = await record(["send_gmail", "post_slack_message", "create_google_task", "schedule_meet", "create_notion_note", "send_discord_message"].map((name) => step(name)));
  assert.equal(most, 4);
  assert.equal(results.every((result) => result.ok), true);
});

test("a step that uses an earlier result waits for it and receives the real value", async () => {
  const { events, seen } = await record(
    [step("create_drive_doc"), step("post_slack_message", { text: "Ready: {{1.link}}" }), step("share_drive_file", { fileId: "{{ 1.id }}", people: ["{{1.text}}"] })],
    { create_drive_doc: { ok: true, message: "Created", data: { id: "file-1", webViewLink: "https://docs.google.com/document/d/file-1" } } },
  );
  assert.equal(events[1], "end create_drive_doc");
  assert.deepEqual(seen.slice(1), [{ text: "Ready: https://docs.google.com/document/d/file-1" }, { fileId: "file-1", people: ["Created"] }]);
});

test("changes in one app keep their order and a deletion waits for everything before it", async () => {
  const { events } = await record([step("update_github_repository"), step("send_gmail"), step("commit_github_files"), step("delete_drive_file"), step("post_slack_message")]);
  const at = (event: string) => events.indexOf(event);
  assert.ok(at("start commit_github_files") > at("end update_github_repository"));
  for (const earlier of ["update_github_repository", "send_gmail", "commit_github_files"]) assert.ok(at("start delete_drive_file") > at(`end ${earlier}`), earlier);
});

test("a failure stops only the steps that depend on it and the receipt says so", async () => {
  const steps = [step("create_drive_doc"), step("post_slack_message", { text: "{{1.link}}" }), step("send_gmail")];
  const { results, events } = await record(steps, { create_drive_doc: new Error("Drive is full") });
  assert.deepEqual(results.map((result) => result.ok), [false, false, true]);
  assert.equal(events.includes("start post_slack_message"), false);
  const receipt = stepsReceipt(steps, results);
  assert.match(receipt, /1 of 3 steps are done/);
  assert.match(receipt, /1\. \*\*Failed:\*\* Not run: Drive is full/);
  assert.match(receipt, /2\. \*\*Failed:\*\* Not run, because step 1 did not finish/);
});

test("a result without the requested value never sends a message with a hole in it", async () => {
  const { results, events } = await record([step("create_google_task"), step("send_gmail", { body: "See {{1.link}}" })]);
  assert.equal(results[1].ok, false);
  assert.equal(events.includes("start send_gmail"), false);
});

test("references may only name an earlier step", () => {
  assert.equal(stepReferenceHint([step("a"), step("b", { text: "{{1.link}}" })]), null);
  for (const text of ["{{2.link}}", "{{3.id}}", "{{0.text}}"]) assert.match(stepReferenceHint([step("a"), step("b", { text })]) ?? "", /Action 2 \(b\)/, text);
});

test("a step list from the app is checked before anything runs", () => {
  assert.deepEqual(readSteps({ steps: [{ name: "send_gmail", args: { to: ["a@b.co"] }, summary: "x" }] }), [{ name: "send_gmail", args: { to: ["a@b.co"] } }]);
  for (const steps of [undefined, [], [null], [{ name: "send_gmail" }], [{ name: "send_gmail", args: [] }], [{ name: "run_steps", args: { steps: [] } }], Array.from({ length: MAX_STEPS + 1 }, () => step("a"))]) {
    assert.equal(readSteps({ steps }), null, JSON.stringify(steps)?.slice(0, 60));
  }
});
