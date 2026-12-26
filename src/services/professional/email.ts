/**
 * Generic Gmail send for professional verticals (sales follow-ups, support
 * replies, real-estate lead follow-ups, recruiter outreach, …). Wraps the same
 * create-draft + send-draft pair the accountant dunning flow uses so every
 * profession sends through the user's connected Gmail with idempotency.
 */

import { randomUUID } from "crypto";
import { AuthError, createGmailDraft, sendGmailDraft } from "../email/gmail.service";
import { logger } from "../../observability/logger";
import { AppUser } from "../../types";

/**
 * `not_sent`: Gmail never accepted the message, so trying again is safe.
 * `uncertain`: the send was attempted but not confirmed, so a retry could
 * deliver the message twice.
 */
export type ProfessionalEmailResult =
  | { status: "sent"; messageId: string }
  | { status: "not_sent" | "uncertain"; message: string };

function httpStatus(error: unknown): number {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return Number(status) || Number(code) || 0;
}

function failure(error: unknown, attempted: boolean): Exclude<ProfessionalEmailResult, { status: "sent" }> {
  if (error instanceof AuthError) {
    return { status: "not_sent", message: "The email was not sent. Reconnect your Google account in Settings, then try again." };
  }
  const status = httpStatus(error);
  if (attempted && !(status >= 400 && status < 500)) {
    return { status: "uncertain", message: "Gmail did not confirm the email. Check your Sent folder before trying again." };
  }
  return { status: "not_sent", message: "Gmail did not accept the email, so nothing was sent. Please try again." };
}

export async function sendProfessionalEmail(params: {
  user: AppUser;
  to: string;
  subject: string;
  body: string;
  /** Short stable label for logs/idempotency, e.g. "sales_followup". */
  tag: string;
}): Promise<ProfessionalEmailResult> {
  let attempted = false;
  try {
    const draft = await createGmailDraft({
      executionId: null,
      stepId: params.tag,
      userId: params.user.id,
      recipients: [params.to],
      subject: params.subject,
      body: params.body,
      idempotencyKey: `prof:${params.tag}:draft:${params.user.id}:${randomUUID()}`,
    });
    attempted = true;
    const sendResult = await sendGmailDraft({
      executionId: params.tag,
      stepId: params.tag,
      userId: params.user.id,
      providerDraftId: draft.providerDraftId,
      idempotencyKey: `prof:${params.tag}:send:${params.user.id}:${randomUUID()}`,
    });
    return { status: "sent", messageId: sendResult.messageId };
  } catch (error) {
    const result = failure(error, attempted);
    logger.warn("[professional] email was not confirmed", { userId: params.user.id, tag: params.tag, status: result.status, err: String(error) });
    return result;
  }
}
