import assert from "node:assert/strict";
import test from "node:test";
import { isComposioReadOnlyTool, toGeminiSchema } from "./composio.service";

test("connector exports and composite mutation actions always require review", () => {
  for (const tool of ["HUBSPOT_GET_OR_CREATE_CONTACT", "CRM_FIND_OR_CREATE_CONTACT", "GMAIL_SEARCH_AND_SEND_MESSAGE", "NOTION_EXPORT_PAGE", "TODOIST_LIST_AND_DELETE_TASKS", "BILLING_GET_OR_REFUND_PAYMENT", "HELPDESK_GET_AND_CLOSE_TICKET", "STRIPE_CREATE_REFUND"]) {
    assert.equal(isComposioReadOnlyTool(tool), false, tool);
  }
  for (const tool of ["GMAIL_GET_MESSAGE", "HUBSPOT_SEARCH_CONTACTS", "NOTION_LIST_PAGES", "GITHUB_GET_PULL_REQUEST", "CRM_LIST_DELETED_RECORDS"]) {
    assert.equal(isComposioReadOnlyTool(tool), true, tool);
  }
  assert.equal(isComposioReadOnlyTool("UNKNOWN_OPERATION"), false);
});

test("connector schemas never carry the enum shapes Gemini rejects", () => {
  // Zoom's registrant tools list "" as the first choice, which failed every Autolink request.
  const schema = toGeminiSchema({
    type: "object",
    properties: {
      role: { type: "string", enum: ["", "Decision Maker", "Influencer", "Influencer", null] },
      blank: { type: "string", enum: ["", " "], format: "enum" },
      kind: { type: "integer", enum: [1, 2], description: "Meeting type." },
      nested: { type: "array", items: { type: "string", enum: ["", "a"] } },
    },
    required: ["role"],
  });
  assert.deepEqual(schema, {
    type: "object",
    properties: {
      role: { type: "string", enum: ["Decision Maker", "Influencer"] },
      blank: { type: "string" },
      kind: { type: "integer", description: "Meeting type. Allowed values: 1, 2." },
      nested: { type: "array", items: { type: "string", enum: ["a"] } },
    },
    required: ["role"],
  });
});
