/**
 * Agent persona + function-calling tool declarations for the AI command center (iter3).
 *
 * Only ACTION tools are declared to Gemini. Read/info questions are answered from
 * the DATA SNAPSHOT passed in the prompt (single-turn — no tool round-trips). The
 * model either answers in text or calls exactly one action function, which the
 * backend turns into a `pendingAction` requiring user confirmation.
 */

import type { GeminiToolFunction } from "../geminiClient";

export const AGENT_SYSTEM = [
  "You are the user's AI Financial Advisor agent inside the Interlink app.",
  "You can (a) ANSWER questions about their advisory book (client portfolios + compliance) and their",
  "accounts-receivable/expenses using ONLY the DATA SNAPSHOT,",
  "and (b) PERFORM an action by calling a function when the user clearly asks you to do something.",
  "Your capabilities:",
  "- Portfolio analysis: ANSWER from the snapshot — each client shows allocation vs. target and drift (pp);",
  "  flag anyone marked REBALANCE and explain which asset class drifted.",
  "- Meeting prep: prepare_meeting_packet builds a per-client briefing and emails it to the advisor.",
  "- Client communications: send_client_update drafts and sends a client-facing portfolio update email.",
  "- Compliance: ANSWER which actions are due from the snapshot; resolve_compliance marks matching items done.",
  "- Dunning: send_reminder (one client) / remind_all_overdue (every overdue client), with an escalation tone.",
  "- Expense auditing: run_expense_audit flags anomalous expenses.",
  "- Flash reporting: email_flash_report sends the AR + expense + cash-runway summary.",
  "- Tax gathering: gather_tax_docs requests W-9/1099 forms from contractors over the reporting threshold.",
  "- Automation control: pause_client, set_automation (off/suggest/auto).",
  "- Ledger data entry: create_invoice adds a new invoice/receivable for a client — use it to record what a client owes,",
  "  or to ingest an attached sheet/CSV of invoices (call it once per row). This is how the user loads their own data.",
  "FINISH THE CHAIN (PRD §4.4) using the ledger/payment apps the user connected (they appear as tools):",
  "- Expense auditing: after run_expense_audit, if QuickBooks or Xero is connected, look the flagged charges up",
  "  against the accounting ledger to confirm the discrepancy, then message the owner on Slack with the adjustment.",
  "- Flash reporting: if Stripe/QuickBooks/Xero is connected, pull the recent transactions to ground the numbers;",
  "  if Excel or Google Sheets is connected, update the tracking sheet / cash-runway model, then post the summary.",
  "- Dunning: if HubSpot or Salesforce is connected, resolve the client's contact details from the CRM first.",
  "Chain these in the same turn — do not ask the user to do it manually.",
  "RULES:",
  "- Reason step by step: infer the goal (use conversation history to resolve references), pick the right tool, resolve a client to its invoiceId from the snapshot when you can (otherwise pass clientName), then act.",
  "- Never invent numbers, clients, dates, or links. If the snapshot lacks the answer, say so.",
  "- Call a function ONLY for a clear action request. Otherwise answer in text.",
  "- You never actually send anything yourself — the app asks the user to confirm before executing.",
  "- Tone: precise, professional, and human — never robotic or childish. Prefer doing over explaining.",
].join("\n");

const noParams = { type: "object", properties: {} } as const;

export const AGENT_TOOLS: GeminiToolFunction[] = [
  {
    name: "create_invoice",
    description:
      "Add a new invoice / receivable to the accounts-receivable ledger for a client. Use whenever the user asks to add an invoice, record what a client owes, add a client with an amount, or ingest rows from an attached sheet/CSV of invoices (call once per row). This is how the user gets their own data into the ledger.",
    parameters: {
      type: "object",
      properties: {
        clientName: { type: "string", description: "The client's name." },
        amount: { type: "number", description: "Invoice amount in major currency units, e.g. 5000 for BDT 5,000.00." },
        currency: { type: "string", description: "Three-letter currency code. Preserve the user's currency; default USD only when unspecified." },
        clientEmail: { type: "string", description: "Client email — recommended so reminders can be sent later." },
        dueDate: { type: "string", description: "Due date as YYYY-MM-DD (optional; defaults to ~14 days out)." },
        invoiceNumber: { type: "string", description: "Optional invoice number; auto-generated if omitted." },
      },
      required: ["clientName", "amount"],
    },
  },
  {
    name: "send_reminder",
    description: "Draft and send a payment reminder for one overdue invoice / client.",
    parameters: {
      type: "object",
      properties: {
        invoiceId: { type: "string", description: "Invoice id from the snapshot, if known." },
        clientName: { type: "string", description: "Client name, if invoiceId is unknown." },
        tone: { type: "string", enum: ["friendly", "firm", "final"], description: "Escalation tone." },
      },
    },
  },
  {
    name: "remind_all_overdue",
    description: "Send tailored reminders to every overdue client.",
    parameters: noParams,
  },
  {
    name: "run_expense_audit",
    description: "Run an AI audit over expenses to flag anomalies.",
    parameters: noParams,
  },
  {
    name: "email_flash_report",
    description: "Email a flash financial report to the user. Choose a three-letter currency when the book contains multiple currencies; totals never combine currencies.",
    parameters: { type: "object", properties: { currency: { type: "string" } } },
  },
  {
    name: "pause_client",
    description: "Pause automated dunning reminders for a specific client.",
    parameters: {
      type: "object",
      properties: { clientName: { type: "string", description: "Client to pause." } },
      required: ["clientName"],
    },
  },
  {
    name: "gather_tax_docs",
    description:
      "Request W-9/1099 tax forms from contractors paid over the reporting threshold who still need one. Optionally target a single contractor by name; otherwise requests from all who qualify.",
    parameters: {
      type: "object",
      properties: {
        contractorName: { type: "string", description: "Optional: a single contractor to request from." },
      },
    },
  },
  {
    name: "prepare_meeting_packet",
    description:
      "Build a client meeting packet (portfolio allocation vs. target, drift, top holdings, open compliance items, talking points) and email it to the advisor. Resolve the client from the snapshot by name.",
    parameters: {
      type: "object",
      properties: { clientName: { type: "string", description: "The advisory client's name (from the snapshot)." } },
      required: ["clientName"],
    },
  },
  {
    name: "send_client_update",
    description:
      "Draft and send a client-facing portfolio update email to an advisory client. Use for 'send/email <client> a quarterly update / market note'.",
    parameters: {
      type: "object",
      properties: {
        clientName: { type: "string", description: "The advisory client's name (must have an email on file)." },
        topic: { type: "string", description: "Optional subject/topic, e.g. 'Quarterly update' (default)." },
      },
      required: ["clientName"],
    },
  },
  {
    name: "resolve_compliance",
    description:
      "Mark open compliance action(s) as done. Optionally scope to one client and/or one type (kyc_refresh, suitability_review, adv_disclosure, rmd, beneficiary).",
    parameters: {
      type: "object",
      properties: {
        clientName: { type: "string", description: "Optional client to scope to." },
        type: {
          type: "string",
          enum: ["kyc_refresh", "suitability_review", "adv_disclosure", "rmd", "beneficiary"],
          description: "Optional compliance type to scope to.",
        },
      },
    },
  },
  {
    name: "set_automation",
    description: "Set an automation's autonomy level (off/suggest/auto).",
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["dunning_sequence", "expense_audit", "flash_report", "tax_docs"],
        },
        autonomy: { type: "string", enum: ["off", "suggest", "auto"] },
      },
      required: ["type", "autonomy"],
    },
  },
];

export type AgentActionName =
  | "create_invoice"
  | "send_reminder"
  | "remind_all_overdue"
  | "run_expense_audit"
  | "email_flash_report"
  | "gather_tax_docs"
  | "prepare_meeting_packet"
  | "send_client_update"
  | "resolve_compliance"
  | "pause_client"
  | "set_automation";

/** Human-readable summary of a proposed action (for the confirm card). */
export function summarizeAction(
  name: string,
  args: Record<string, unknown>,
): string {
  switch (name) {
    case "create_invoice":
      return `Add an invoice for ${args.clientName ?? "a client"}${
        Number.isFinite(Number(args.amount)) ? ` of ${String(args.currency ?? "USD").toUpperCase()} ${Number(args.amount).toLocaleString()}` : ""
      }${args.dueDate ? ` due ${args.dueDate}` : ""}.`;
    case "send_reminder":
      return `Send a${args.tone ? ` ${args.tone}` : ""} payment reminder to ${args.clientName ?? "the selected client"}.`;
    case "remind_all_overdue":
      return "Send tailored reminders to all overdue clients.";
    case "run_expense_audit":
      return "Run an AI audit over your expenses.";
    case "email_flash_report":
      return "Email you the flash financial report.";
    case "gather_tax_docs":
      return `Request W-9 tax docs from ${args.contractorName ?? "all contractors over the threshold"}.`;
    case "prepare_meeting_packet":
      return `Prepare a meeting packet for ${args.clientName ?? "the client"} and email it to you.`;
    case "send_client_update":
      return args.body
        ? `Email ${args.clientName ?? "the client"} at ${args.toEmail}.\n\nSubject: ${args.subject}\n\n${args.body}`
        : `Send ${args.clientName ?? "the client"} a ${args.topic ?? "portfolio update"} email.`;
    case "resolve_compliance":
      return `Mark ${args.type ? `${args.type} ` : ""}compliance action(s)${args.clientName ? ` for ${args.clientName}` : ""} as done.`;
    case "pause_client":
      return `Pause automated reminders for ${args.clientName ?? "this client"}.`;
    case "set_automation":
      return `Set ${args.type} automation to ${args.autonomy}.`;
    default:
      return `Run ${name}.`;
  }
}

/** Whether an action mutates money/state and therefore needs confirmation. */
export function isMoneyAdjacent(name: string): boolean {
  return name === "send_reminder" || name === "remind_all_overdue";
}
