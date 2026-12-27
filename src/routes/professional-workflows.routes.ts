/** /api/v1/professional/workflows — start-to-finish work for the active professional role. */
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { query } from "../config/db";
import { authMiddleware } from "../middleware/auth";
import type { AppUser, AuthenticatedRequest } from "../types";
import { AppError } from "../utils/errors";
import {
  advanceWorkflow, cancelWorkflow, draftStage, getWorkflow, handOff, pauseWorkflow, reopenStage, resumeWorkflow, sendStageEmail, saveStage, startWorkflow, workflowOverview,
} from "../services/professional/workflows/workflow.service";

const router = Router();
router.use(authMiddleware as never);

const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Use a real date (YYYY-MM-DD).");
const Values = z.record(z.string().max(60), z.unknown());
const revision = z.number().int().positive();
const Start = z.object({ template: z.string().max(60), title: z.string().trim().max(200).optional(), objective: z.string().trim().max(4000).optional(), dueAt: DateOnly.optional(), recordType: z.string().max(60).optional(), recordId: z.string().uuid().optional(), values: Values.optional() });

const handle = (work: (user: AppUser, req: Request) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.status(status).json(await work((req as AuthenticatedRequest).user, req)); } catch (error) { next(error); }
};
const idOf = (req: Request) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new AppError("This work was not found.", 404);
  return id.data;
};
async function persona(userId: string): Promise<string> {
  const row = (await query<{ persona: string }>("SELECT persona FROM profession_profiles WHERE user_id=$1 AND mode='professional' LIMIT 1", [userId])).rows[0];
  if (!row) throw new AppError("Choose your professional role first.", 409);
  return row.persona;
}

router.get("/", handle(async (user) => workflowOverview(user.id, await persona(user.id))));
router.post("/", handle(async (user, req) => ({ workflow: await startWorkflow(user, Start.parse(req.body ?? {}), { persona: await persona(user.id) }) }), 201));
router.get("/:id", handle(async (user, req) => ({ workflow: await getWorkflow(user.id, idOf(req)) })));
router.post("/:id/save", handle(async (user, req) => {
  const body = z.object({ revision, values: Values }).parse(req.body ?? {});
  return { workflow: await saveStage(user, idOf(req), body.revision, body.values) };
}));
router.post("/:id/advance", handle(async (user, req) => {
  const body = z.object({ revision, values: Values, approved: z.boolean().default(false) }).parse(req.body ?? {});
  const { notice, ...workflow } = await advanceWorkflow(user, idOf(req), body.revision, body.values, body.approved);
  return { workflow, notice };
}));
router.post("/:id/send", handle(async (user, req) => {
  const body = z.object({
    revision, again: z.boolean().default(false), to: z.string().trim().email("Enter a valid email address.").max(320),
    subject: z.string().trim().min(1, "Write a subject.").max(300).regex(/^[^\r\n]*$/, "Keep the subject on one line."), body: z.string().trim().min(1, "Write the message first.").max(8000),
  }).parse(req.body ?? {});
  const { notice, ...workflow } = await sendStageEmail(user, idOf(req), body.revision, body);
  return { workflow, notice };
}));
router.post("/:id/reopen", handle(async (user, req) => {
  const body = z.object({ revision, stage: z.string().max(60) }).parse(req.body ?? {});
  return { workflow: await reopenStage(user, idOf(req), body.revision, body.stage) };
}));
router.post("/:id/wait", handle(async (user, req) => {
  const body = z.object({ revision, reason: z.string().trim().min(1, "Say what you are waiting for.").max(300), until: DateOnly.optional() }).parse(req.body ?? {});
  return { workflow: await pauseWorkflow(user, idOf(req), body.revision, body.reason, body.until) };
}));
router.post("/:id/resume", handle(async (user, req) => ({ workflow: await resumeWorkflow(user, idOf(req), z.object({ revision }).parse(req.body ?? {}).revision) })));
router.post("/:id/cancel", handle(async (user, req) => {
  const body = z.object({ revision, reason: z.string().trim().min(1, "Say why this is stopping.").max(300) }).parse(req.body ?? {});
  return { workflow: await cancelWorkflow(user, idOf(req), body.revision, body.reason) };
}));
router.post("/:id/handoff", handle(async (user, req) => {
  const body = z.object({ handoff: z.string().max(60), title: z.string().trim().max(200).optional(), note: z.string().trim().max(4000).optional() }).parse(req.body ?? {});
  return { workflow: await handOff(user, idOf(req), body.handoff, body) };
}, 201));
router.post("/:id/draft", handle(async (user, req) => draftStage(user, idOf(req), z.object({ values: Values.default({}) }).parse(req.body ?? {}).values)));

export default router;
