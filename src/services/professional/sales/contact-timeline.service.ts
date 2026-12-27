/** Everything recorded about one person, in order: marketing touches, sales activity and agreements. */
import { query } from "../../../config/db";
import { AppError } from "../../../utils/errors";
import { getContact } from "./sales.service";

export interface TimelineEntry { kind: string; title: string; detail: string | null; at: Date }

const ACTIVITY_LABELS: Record<string, string> = {
  marketing_opportunity_created: "Deal created", stage_changed: "Deal moved", reply_recorded: "Reply recorded", discovery_completed: "Discovery finished", handed_over: "Handed over",
};
const words = (kind: string) => ACTIVITY_LABELS[kind] ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1).replace(/_/g, " ")}`;

export async function getContactTimeline(userId: string, contactId: string) {
  const contact = await getContact(userId, contactId);
  if (!contact) throw new AppError("Contact not found.", 404);
  const owned = [userId, contactId];
  const [activities, consent, touches, sequences, contracts, deals, work, duplicates] = await Promise.all([
    query<{ kind: string; note: string | null; created_at: Date }>(`SELECT kind,note,created_at FROM sales_activities WHERE user_id=$1 AND (contact_id=$2 OR deal_id IN (SELECT id FROM sales_deals WHERE user_id=$1 AND contact_id=$2)) ORDER BY created_at DESC LIMIT 60`, owned),
    query<{ opted_in: boolean; evidence: string | null; created_at: Date }>("SELECT opted_in,evidence,created_at FROM sales_marketing_consent_events WHERE user_id=$1 AND contact_id=$2 ORDER BY created_at DESC LIMIT 20", owned),
    query<{ topic: string | null; captured_at: Date }>("SELECT c.topic,a.captured_at FROM sales_marketing_contact_attributions a LEFT JOIN sales_marketing_campaigns c ON c.id=a.campaign_id AND c.user_id=a.user_id WHERE a.user_id=$1 AND a.contact_id=$2 ORDER BY a.captured_at DESC LIMIT 20", owned),
    query<{ status: string; created_at: Date }>("SELECT status,created_at FROM sales_marketing_email_sequences WHERE user_id=$1 AND contact_id=$2 ORDER BY created_at DESC LIMIT 20", owned),
    query<{ title: string; status: string; created_at: Date; signed_at: Date | null }>("SELECT k.title,k.status,k.created_at,k.signed_at FROM sales_contracts k JOIN sales_deals d ON d.id=k.deal_id WHERE k.user_id=$1 AND d.user_id=$1 AND d.contact_id=$2 ORDER BY k.created_at DESC LIMIT 20", owned),
    query<{ id: string; title: string; stage: string; amount_cents: string; currency: string }>("SELECT id,title,stage,amount_cents,currency FROM sales_deals WHERE user_id=$1 AND contact_id=$2 ORDER BY created_at DESC LIMIT 20", owned),
    query<{ id: string; title: string; status: string; template: string; current_stage: string; outcome: string | null }>("SELECT w.id,w.title,w.status,w.template,w.current_stage,w.outcome FROM professional_workflows w JOIN professional_workflow_links l ON l.workflow_id=w.id WHERE w.user_id=$1 AND l.record_type='sales_contact' AND l.record_id=$2::text ORDER BY w.updated_at DESC LIMIT 10", owned),
    contact.email ? query<{ id: string; name: string; company: string | null }>("SELECT id,name,company FROM sales_contacts WHERE user_id=$1 AND id<>$2 AND lower(email)=lower($3) LIMIT 5", [...owned, contact.email]) : null,
  ]);
  const entries: TimelineEntry[] = [
    ...activities.rows.map((row) => ({ kind: "activity", title: words(row.kind), detail: row.note, at: row.created_at })),
    ...consent.rows.map((row) => ({ kind: "permission", title: row.opted_in ? "Marketing permission given" : "Marketing permission withdrawn", detail: row.evidence, at: row.created_at })),
    ...touches.rows.map((row) => ({ kind: "campaign", title: "Came from a campaign", detail: row.topic, at: row.captured_at })),
    ...sequences.rows.map((row) => ({ kind: "sequence", title: "Automatic follow-ups set up", detail: `Status: ${row.status}`, at: row.created_at })),
    ...contracts.rows.flatMap((row) => [
      { kind: "agreement", title: "Agreement prepared", detail: `${row.title}, ${row.status}`, at: row.created_at },
      ...(row.signed_at ? [{ kind: "agreement", title: "Agreement signed", detail: row.title, at: row.signed_at }] : []),
    ]),
    { kind: "contact", title: "Added to Contacts", detail: `Source: ${contact.source}`, at: contact.createdAt },
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return {
    contact, entries,
    deals: deals.rows.map((row) => ({ id: row.id, title: row.title, stage: row.stage, amountCents: Number(row.amount_cents), currency: row.currency })),
    workflows: work.rows.map((row) => ({ id: row.id, title: row.title, status: row.status, outcome: row.outcome })),
    duplicates: duplicates?.rows ?? [],
  };
}
