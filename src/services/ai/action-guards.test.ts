import assert from "node:assert/strict";
import test from "node:test";
import { requestedMeetingApp } from "./action-guards";

test("the meeting app the user names is the one that is used", () => {
  for (const [message, app] of [
    ["Start a zoom meeting", "zoom"], ["start a Zoom call with Sam now", "zoom"], ["Set up a Google Meet for 5pm", "meet"], ["send me a meet link", "meet"],
    ["Schedule a meeting tomorrow", null], ["Use Zoom, not Google Meet", "zoom"], ["Use Google Meet instead of Zoom", "meet"], ["Zoom or Google Meet?", null],
    ["What is on my calendar?", null],
  ] as const) assert.equal(requestedMeetingApp(message), app, message);
});

test("a short follow-up keeps the app, and a new request does not", () => {
  assert.equal(requestedMeetingApp("tomorrow at 5", ["Start a zoom meeting"]), "zoom");
  assert.equal(requestedMeetingApp("yes, 30 minutes", ["Start a zoom meeting", "tomorrow at 5"]), "zoom");
  assert.equal(requestedMeetingApp("Schedule a meeting with Ana", ["Start a zoom meeting"]), null);
});
