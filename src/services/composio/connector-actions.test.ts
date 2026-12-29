import assert from "node:assert/strict";
import test from "node:test";
import { deriveOpenLinks } from "../personal-assistant/personal-assistant.service";
import { COMPOSIO_CATALOG, summarizeComposioAction, TOOLKIT_PRIORITY_TOOLS, zoomJoinUrl } from "./composio.service";

test("Zoom confirmations and links say what will happen, and never expose the host link", () => {
  assert.equal(summarizeComposioAction("ZOOM_CREATE_A_MEETING", { type: 1, topic: "Standup" }), 'Start a Zoom meeting "Standup" now');
  assert.equal(
    summarizeComposioAction("ZOOM_CREATE_A_MEETING", { type: 2, start_time: "2026-12-30T17:00:00", timezone: "Asia/Dhaka", duration: 30 }),
    "Schedule a Zoom meeting for 2026-12-30 17:00:00 (Asia/Dhaka), 30 minutes",
  );
  const data = { join_url: "https://us05web.zoom.us/j/123?pwd=abc", start_url: "https://us05web.zoom.us/s/123?zak=host-secret" };
  assert.equal(zoomJoinUrl(data), data.join_url);
  assert.equal(zoomJoinUrl({ data }), data.join_url);
  assert.equal(zoomJoinUrl({ join_url: "https://zoom.us.example.com/j/1" }), "");
  assert.deepEqual(deriveOpenLinks("ZOOM_CREATE_A_MEETING", {}, data), [{ label: "Open Zoom meeting", url: data.join_url, app: "web" }]);
});

test("the catalog explains every connection that is not a plain sign-in", () => {
  const bySlug = new Map(COMPOSIO_CATALOG.map((toolkit) => [toolkit.slug, toolkit]));
  assert.equal(bySlug.size, COMPOSIO_CATALOG.length);
  assert.equal(bySlug.has("discord"), false);
  for (const slug of ["canvas", "telegram", "discordbot"]) assert.ok(bySlug.get(slug)?.connectHint, slug);
  for (const [slug, tools] of Object.entries(TOOLKIT_PRIORITY_TOOLS)) {
    assert.ok(bySlug.has(slug), slug);
    assert.equal(new Set(tools).size, tools.length, slug);
    for (const tool of tools) assert.ok(tool.startsWith(`${slug.toUpperCase()}_`), tool);
  }
});
