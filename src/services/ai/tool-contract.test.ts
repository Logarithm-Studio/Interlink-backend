import assert from "node:assert/strict";
import { test } from "node:test";
import { PROFESSIONAL_TASK_READ_TOOLS } from "../accountant/agent-task.service";
import { PERSONAL_TOOLS } from "../personal-assistant/personal-assistant.service";
import { MARKETING_TOOLS } from "../professional/marketing/assistant-workflow.service";
import { VERTICALS } from "../professional/registry";
import { AGENT_TOOLS } from "./prompts/agentTools";

// Every tool is sent with every question, so one invalid declaration breaks all of Autolink.
const TOOL_SETS = {
  personal: PERSONAL_TOOLS,
  finance: AGENT_TOOLS,
  marketing: MARKETING_TOOLS,
  tasks: PROFESSIONAL_TASK_READ_TOOLS,
  ...Object.fromEntries(Object.entries(VERTICALS).map(([role, vertical]) => [role, vertical?.tools ?? []])),
};

function schemaProblems(schema: Record<string, unknown>, path: string): string[] {
  const problems: string[] = [];
  const type = String(schema.type ?? "").toLowerCase();
  if (!["string", "number", "integer", "boolean", "array", "object"].includes(type)) problems.push(`${path}: type "${type}"`);
  if (schema.enum !== undefined) {
    const values = schema.enum as unknown[];
    if (type !== "string") problems.push(`${path}: enum on a ${type}`);
    if (!Array.isArray(values) || !values.length || values.some((v) => typeof v !== "string" || !v.trim())) problems.push(`${path}: blank enum`);
  }
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key, child] of Object.entries(properties)) problems.push(...schemaProblems(child, `${path}.${key}`));
  for (const key of (schema.required ?? []) as string[]) if (!(key in properties)) problems.push(`${path}: requires unknown "${key}"`);
  if (type === "array") problems.push(...(schema.items ? schemaProblems(schema.items as Record<string, unknown>, `${path}[]`) : [`${path}: no items`]));
  return problems;
}

test("every built-in Autolink tool is a declaration Gemini accepts", () => {
  for (const [set, tools] of Object.entries(TOOL_SETS)) {
    assert.ok(tools.length, set);
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, `${set}: duplicate names`);
    for (const tool of tools) {
      assert.match(tool.name, /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/, `${set}: ${tool.name}`);
      assert.ok(tool.description.trim(), `${set}: ${tool.name} has no description`);
      assert.deepEqual(schemaProblems(tool.parameters, `${set}.${tool.name}`), []);
    }
  }
});
