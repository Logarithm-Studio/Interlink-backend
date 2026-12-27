/**
 * What finishing a stage changes in the user's own Interlink records.
 *
 * Effects never contact a customer, publish or schedule anything: those stay behind the existing
 * reviewed screens. Every effect checks the workflow's links first, so running it again (after a
 * failure or a reopened stage) updates the same record instead of creating a copy.
 */
import { query } from "../../../config/db";
import { AppError } from "../../../utils/errors";
import type { AppUser } from "../../../types";
import { resolveClient } from "../../accountant/advisor.service";
import { cancelEmailSequence } from "../marketing/email-sequence.service";
import { parseCampaignInput } from "../marketing/campaign-input";
import {
  createContact, createMarketingCampaign, createMarketingOpportunity, getContact, getDeal, listMarketingCampaigns, logActivity,
  updateContact, updateDeal, updateMarketingCampaign, type DealStage, type MarketingLeadStatus,
} from "../sales/sales.service";
import { createTicket, getTicket, updateTicket, type TicketPriority } from "../support/support.service";
import type { StageValues } from "./workflow.model";

export interface WorkflowLink { type: string; id: string; label: string }
export interface EffectContext {
  user: AppUser;
  template: string;
  title: string;
  stage: string;
  values: StageValues;
  /** Values of every stage, including the one being finished. */
  all: Record<string, StageValues>;
  links: WorkflowLink[];
}
export interface EffectResult {
  links?: WorkflowLink[];
  /** Starting values for a later stage, used only where the user has not written anything. */
  prefill?: { stage: string; values: StageValues };
  /** Shown to the user so a skipped or partial update is never silent. */
  note?: string;
}

const str = (value: unknown): string => typeof value === "string" ? value : value === undefined ? "" : String(value);
const linked = (context: EffectContext, type: string) => context.links.find((item) => item.type === type)?.id;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function setLeadStatus(userId: string, contactId: string, status: MarketingLeadStatus): Promise<void> {
  await query("UPDATE sales_contacts SET marketing_lead_status=$3,updated_at=now() WHERE id=$1 AND user_id=$2", [contactId, userId, status]);
}

/** Stop automatic follow-ups. A send already in progress cannot be recalled, so say so. */
async function stopSequences(userId: string, contactId: string): Promise<string | undefined> {
  const rows = await query<{ id: string }>("SELECT id FROM sales_marketing_email_sequences WHERE user_id=$1 AND contact_id=$2 AND status IN ('pending','checking','review','sending')", [userId, contactId]);
  let running = 0;
  for (const row of rows.rows) await cancelEmailSequence(userId, row.id).catch((error) => { if (error instanceof AppError && error.statusCode === 409) running += 1; else throw error; });
  if (running) return "One automatic follow-up was already being sent and could not be stopped. Check Automatic follow-ups.";
  return rows.rows.length ? "Automatic follow-ups were stopped." : undefined;
}

async function moveDeal(context: EffectContext, stage: DealStage, note: string): Promise<void> {
  const id = linked(context, "sales_deal");
  if (!id || !(await updateDeal(context.user.id, id, { stage }))) return;
  await logActivity(context.user.id, { dealId: id, contactId: linked(context, "sales_contact"), kind: "stage_changed", note });
}

async function campaignEffect(context: EffectContext): Promise<EffectResult> {
  const { user, stage, values, all } = context;
  if (stage !== "strategy" && stage !== "content") return {};
  const id = linked(context, "marketing_campaign");
  const campaign = id ? (await listMarketingCampaigns(user.id)).find((item) => item.id === id) : undefined;

  if (stage === "content") {
    if (!campaign) return {};
    const subject = str(values.email_subject), body = str(values.email_body);
    if (!subject && !body) return {};
    if (campaign.status !== "draft") return { note: "The campaign is already with the email provider, so its copy was not changed there." };
    await updateMarketingCampaign(user.id, campaign.id, { ...(subject ? { subject } : {}), ...(body ? { body } : {}) });
    return { note: "The approved email copy was saved to the campaign." };
  }

  const objective = all.objective ?? {}, audience = all.audience ?? {};
  const goal = { goalMetric: str(objective.metric), goalTarget: Math.round(Number(objective.target)) };
  const brief = parseCampaignInput({
    topic: context.title.slice(0, 300), audience: str(audience.segment).slice(0, 500) || undefined,
    objective: `${str(objective.product)} for ${str(objective.market)}`.slice(0, 500), offer: str(objective.offer).slice(0, 1000) || undefined,
    ...goal, channels: values.channels, startDate: objective.start, endDate: objective.end,
    budgetCents: objective.budget === undefined ? undefined : Math.round(Number(objective.budget) * 100),
  });
  if (campaign) {
    if (campaign.status !== "draft") return { note: "The campaign is already with the email provider, so its brief was not changed there." };
    await updateMarketingCampaign(user.id, campaign.id, { audience: str(audience.segment).slice(0, 500), goalMetric: brief.goalMetric, goalTarget: brief.goalTarget });
    return { note: "The campaign brief was updated." };
  }
  const created = await createMarketingCampaign(user.id, brief);
  return {
    links: [{ type: "marketing_campaign", id: created.id, label: created.topic }],
    prefill: { stage: "content", values: { ...(created.subject ? { email_subject: created.subject.slice(0, 300) } : {}), ...(created.body ? { email_body: created.body } : {}) } },
    note: "Campaign draft created. Nothing was sent.",
  };
}

async function dealEffect(context: EffectContext): Promise<EffectResult> {
  const { user, stage, values, all } = context;
  const contactId = linked(context, "sales_contact");

  if (stage === "prospect") {
    const email = str(values.email).toLowerCase();
    if (email && !EMAIL.test(email)) throw new AppError("Enter a valid email address or leave it blank.", 400);
    if (contactId && await getContact(user.id, contactId)) return {};
    const match = email ? (await query<{ id: string; name: string; company: string | null }>("SELECT id,name,company FROM sales_contacts WHERE user_id=$1 AND lower(email)=$2 ORDER BY created_at LIMIT 1", [user.id, email])).rows[0] : undefined;
    if (match) return { links: [{ type: "sales_contact", id: match.id, label: match.name }], ...(match.company ? { prefill: { stage: "prospect", values: { company: match.company.slice(0, 300) } } } : {}), note: `Linked to ${match.name}, already in Contacts. No duplicate was made.` };
    const contact = await createContact(user.id, { name: str(values.name), email: email || undefined, company: str(values.company) || undefined, notes: str(values.reason) || undefined, source: "workflow" });
    return { links: [{ type: "sales_contact", id: contact.id, label: contact.name }], note: `${contact.name} was added to Contacts without marketing permission.` };
  }
  if (!contactId) return {};

  if (stage === "qualify") {
    const decision = str(values.decision);
    if (decision === "nurture") { await setLeadStatus(user.id, contactId, "nurture"); await moveDeal(context, "nurture", "Returned to nurturing"); return {}; }
    if (decision === "disqualified") { await setLeadStatus(user.id, contactId, "disqualified"); await moveDeal(context, "lost", "Not a fit"); return {}; }
    const currency = str(values.currency).toUpperCase();
    if ((values.value !== undefined || currency) && !/^[A-Z]{3}$/.test(currency)) throw new AppError("Enter the three-letter currency for the expected value, such as USD.", 400);
    const amountCents = values.value === undefined ? undefined : Math.round(Number(values.value) * 100);
    await setLeadStatus(user.id, contactId, "qualified");
    const dealId = linked(context, "sales_deal");
    if (dealId && await getDeal(user.id, dealId)) { await updateDeal(user.id, dealId, { stage: "qualified", amountCents }); return {}; }
    const contact = await getContact(user.id, contactId);
    if (!contact) throw new AppError("The linked contact was deleted. Reopen Prospect to choose someone.", 409);
    const deal = await createMarketingOpportunity(user.id, { contactId, title: (contact.company && !context.title.toLowerCase().includes(contact.company.toLowerCase()) ? `${contact.company}: ${context.title}` : context.title).slice(0, 200), amountCents, currency: currency || undefined, notes: str(values.need) || undefined });
    return { links: [{ type: "sales_deal", id: deal.id, label: deal.title }], note: "A deal was added to your pipeline." };
  }

  if (stage === "engage") {
    const reply = str(values.reply);
    await logActivity(user.id, { dealId: linked(context, "sales_deal"), contactId, kind: "reply_recorded", note: { meeting: "Meeting booked", interested: "Interested", question: "Asked a question", later: "Not now", none: "No reply", opt_out: "Asked not to be contacted" }[reply] });
    if (reply === "opt_out") {
      await updateContact(user.id, contactId, { marketingOptIn: false, marketingOptInSource: "contact_request", marketingOptInEvidence: `Opt-out recorded in "${context.title}".` });
      await setLeadStatus(user.id, contactId, "disqualified");
      await moveDeal(context, "lost", "Asked not to be contacted");
      const note = await stopSequences(user.id, contactId);
      return { note: ["Marketing permission was withdrawn.", note].filter(Boolean).join(" ") };
    }
    if (reply === "none" || reply === "later") { await setLeadStatus(user.id, contactId, "nurture"); await moveDeal(context, "nurture", reply === "none" ? "No reply" : "Not now"); }
    else await setLeadStatus(user.id, contactId, "following_up");
    return { note: await stopSequences(user.id, contactId) };
  }

  if (stage === "proposal") { await moveDeal(context, "proposal", `Proposal approved: ${str(values.price)}`); return {}; }
  if (stage === "decision") {
    const outcome = str(values.outcome);
    if (outcome === "won") await moveDeal(context, "won", `Won. Evidence: ${str(values.evidence)}`);
    if (outcome === "lost") await moveDeal(context, "lost", `Lost: ${str(values.reason)}`);
    if (outcome === "deferred") { await moveDeal(context, "nurture", `Postponed: ${str(values.reason)}`); await setLeadStatus(user.id, contactId, "nurture"); }
    return {};
  }
  if (stage === "discovery" || stage === "handover") {
    await logActivity(user.id, { dealId: linked(context, "sales_deal"), contactId, kind: stage === "handover" ? "handed_over" : "discovery_completed", note: str(stage === "handover" ? values.owner : all.discovery?.next_step).slice(0, 500) });
  }
  return {};
}

async function caseEffect(context: EffectContext): Promise<EffectResult> {
  const { user, stage, values } = context;
  const ticketId = linked(context, "support_ticket");
  const ticket = ticketId ? await getTicket(user.id, ticketId) : null;
  if (stage === "intake") {
    if (ticket) return {};
    const email = str(values.email);
    if (email && !EMAIL.test(email)) throw new AppError("Enter a valid customer email or leave it blank.", 400);
    const created = await createTicket(user.id, { subject: str(values.subject), body: str(values.details), customerName: str(values.customer) || undefined, customerEmail: email || undefined, source: "workflow" });
    return { links: [{ type: "support_ticket", id: created.id, label: created.subject }] };
  }
  if (!ticket) return ticketId ? { note: "The linked ticket no longer exists, so its status was not updated." } : {};
  const set = async (patch: Parameters<typeof updateTicket>[2]) => { await updateTicket(user.id, ticket.id, patch); return {}; };
  if (stage === "classify") return set({ category: str(values.category), priority: str(values.priority) as TicketPriority });
  if (stage === "respond") return set({ status: "pending" });
  if (stage === "resolve") return set({ status: values.result === "escalate" ? "escalated" : "pending" });
  if (stage === "escalate") return set({ status: "pending" });
  if (stage === "confirm") return set({ status: values.confirmed === "no" ? "open" : "resolved" });
  return {};
}

async function reviewEffect(context: EffectContext): Promise<EffectResult> {
  const { user, stage, values } = context;
  const clientId = linked(context, "advisor_client");
  if (stage === "engage") {
    if (clientId) return {};
    const name = str(values.client);
    const existing = (await query<{ id: string; name: string }>("SELECT id,name FROM advisor_clients WHERE user_id=$1 AND lower(name)=lower($2) LIMIT 1", [user.id, name])).rows[0];
    if (existing) return { links: [{ type: "advisor_client", id: existing.id, label: existing.name }] };
    const created = (await query<{ id: string }>("INSERT INTO advisor_clients(user_id,name,source) VALUES($1,$2,'workflow') ON CONFLICT(user_id,name) DO UPDATE SET updated_at=now() RETURNING id", [user.id, name])).rows[0];
    return { links: [{ type: "advisor_client", id: created.id, label: name }], note: `${name} was added to your client book.` };
  }
  if (stage === "renewal" && clientId) {
    const client = await resolveClient(user.id, clientId);
    if (!client) return { note: "The linked client no longer exists, so no reminder was saved." };
    // One open review reminder per client. A changed date moves it.
    const due = str(values.next_review), title = "Next client review";
    const moved = await query("UPDATE advisor_compliance_items SET due_date=$3,updated_at=now() WHERE user_id=$1 AND client_id=$2 AND title=$4 AND status<>'done'", [user.id, clientId, due, title]);
    if (!moved.rowCount) await query("INSERT INTO advisor_compliance_items(user_id,client_id,type,title,due_date,status) VALUES($1,$2,'suitability_review',$4,$3,'open')", [user.id, clientId, due, title]);
    return { note: `Next review for ${client.name} was added to your due list for ${due}.` };
  }
  return {};
}

export async function runStageEffect(context: EffectContext): Promise<EffectResult> {
  switch (context.template) {
    case "campaign": return campaignEffect(context);
    case "deal": return dealEffect(context);
    case "case": return caseEffect(context);
    case "client_review": return reviewEffect(context);
    default: return {};
  }
}

/** Load a record the user chose to start from, and turn it into first-stage values. */
export async function startFromRecord(userId: string, type: string, id: string): Promise<{ link: WorkflowLink; title: string; values: StageValues; later?: { stage: string; values: StageValues } }> {
  const present = (values: Record<string, string | null | undefined>): StageValues => Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])));
  if (type === "support_ticket") {
    const ticket = await getTicket(userId, id);
    // Medium is the default, so only a priority somebody chose is carried forward. A draft never replaces an answer that is already there.
    if (ticket) return { link: { type, id: ticket.id, label: ticket.subject }, title: ticket.subject, later: { stage: "classify", values: present({ priority: ticket.priority === "medium" ? undefined : ticket.priority, category: ticket.category?.slice(0, 300) }) }, values: present({ subject: ticket.subject.slice(0, 300), details: ticket.body?.slice(0, 8000), customer: ticket.customerName, email: ticket.customerEmail }) };
  }
  if (type === "sales_contact") {
    const contact = await getContact(userId, id);
    if (contact) return { link: { type, id: contact.id, label: contact.name }, title: contact.company ?? contact.name, values: present({ name: contact.name, email: contact.email, company: contact.company, source: contact.marketingCampaignId ? "campaign" : contact.source === "inbound" ? "inbound" : undefined, reason: contact.notes?.slice(0, 8000) }) };
  }
  if (type === "advisor_client") {
    const client = await resolveClient(userId, id);
    if (client?.id === id) return { link: { type, id: client.id, label: client.name }, title: client.name, values: present({ client: client.name }) };
  }
  throw new AppError("That record was not found.", 404);
}
