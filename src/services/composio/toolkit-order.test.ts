import assert from "node:assert/strict";
import test from "node:test";
import { mentionedToolkits, orderConnectedToolkits, shareToolBudget } from "./toolkit-order";

test("CRM and signature requests remain reachable when many marketing apps are connected", () => {
  const connected = ["mailchimp", "facebook", "instagram", "linkedin", "youtube", "canva", "googleads", "kit", "stripe", "google_analytics", "hubspot", "salesforce", "docusign"];
  assert.equal(orderConnectedToolkits(connected, connected, "Research my Salesforce leads")[0], "salesforce");
  assert.equal(orderConnectedToolkits(connected, connected, "Prepare a DocuSign envelope")[0], "docusign");
  assert.deepEqual(orderConnectedToolkits(connected, connected, "Use HubSpot and Salesforce").slice(0, 2), ["hubspot", "salesforce"]);
});

test("tool selection never introduces disconnected apps and preserves default order", () => {
  assert.deepEqual(orderConnectedToolkits(["facebook", "hubspot", "hubspot"], ["hubspot"], "Use Salesforce"), ["hubspot", "facebook"]);
  assert.deepEqual(orderConnectedToolkits(["facebook", "kit"], ["facebook"], "Toolkit examples"), ["facebook", "kit"]);
  assert.equal(orderConnectedToolkits(["facebook", "google_analytics"], ["facebook"], "Check Google Analytics")[0], "google_analytics");
});

test("apps are recognised by the name shown in the app", () => {
  const label = (slug: string) => ({ discordbot: "Discord", google_analytics: "Google Analytics" })[slug] ?? slug;
  assert.deepEqual(mentionedToolkits(["zoom", "discordbot"], "Post on Discord", label), ["discordbot"]);
  assert.deepEqual(mentionedToolkits(["zoom", "discordbot"], "Zoomed in on a discordant note", label), []);
});

test("the tool budget is shared, so a late app keeps its best actions", () => {
  // Zoom once received 4 of 40 tools because it sorts last, and lost "create a meeting".
  const groups = ["airtable", "calendly", "dropbox", "zoom"].map((app) => Array.from({ length: 12 }, (_, i) => `${app}${i}`));
  const shared = shareToolBudget(groups, 40);
  assert.equal(shared.length, 40);
  assert.equal(shared.filter((tool) => tool.startsWith("zoom")).length, 10);
  assert.deepEqual(shareToolBudget(groups, 20, 1).slice(0, 13), [...groups[0], "calendly0"]);
  assert.deepEqual(shareToolBudget([["a"], [], ["b", "c"]], 10), ["a", "b", "c"]);
});
