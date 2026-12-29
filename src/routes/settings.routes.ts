/** /api/v1/settings — user preferences. */

import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth";
import { AuthenticatedRequest } from "../types";
import { BadRequestError } from "../utils/errors";
import { listActiveMailbox } from "../services/settings/mailPreference.service";

const router = Router();
router.use(authMiddleware as never);

// Installed app versions still offer an Outlook switch, so both calls keep answering.
router.get("/mail-provider", (_req: Request, res: Response) => {
  res.json({ provider: "gmail" });
});

const MailProviderBody = z.object({ provider: z.literal("gmail") });

router.patch("/mail-provider", (req: Request, res: Response, next: NextFunction) => {
  if (!MailProviderBody.safeParse(req.body ?? {}).success) return next(new BadRequestError("Outlook is no longer supported. Your mail comes from Gmail."));
  res.json({ ok: true, provider: "gmail" });
});

// The mailbox in a provider-agnostic shape, for the Mails tab.
router.get("/mailbox", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await listActiveMailbox((req as AuthenticatedRequest).user.id));
  } catch (err) {
    next(err);
  }
});

export default router;
