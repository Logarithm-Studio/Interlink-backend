import "dotenv/config";
import express, { Express, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import { errorHandler } from "./utils/errors";
import { requestIdMiddleware } from "./middleware/requestId";
import { initKeyring } from "./security/keyring";
import { resolveWorkerOrigin } from "./config/workerOrigin";

// Route imports
import authRoutes from "./routes/auth.routes";
import calendarRoutes from "./routes/calendar.routes";
import eventsRoutes from "./routes/events.routes";
import emailTemplatesRoutes from "./routes/emailTemplates.routes";
import preferencesRoutes from "./routes/preferences.routes";
import workflowsRoutes from "./routes/workflows.routes";
import workflowActionsRoutes from "./routes/workflow.actions.routes";
import googleRoutes from "./routes/google.routes";
import remindersRoutes from "./routes/reminders.routes";
import pushTokensRoutes from "./routes/pushTokens.routes";
import jiraRoutes from "./routes/jira.routes";
import slackRoutes from "./routes/slack.routes";
import workersRoutes from "./routes/workers.routes";
import accountantRoutes from "./routes/accountant.routes";
// Personal mode integrations
import personaRoutes from "./routes/persona.routes";
import weatherRoutes from "./routes/weather.routes";
import tasksRoutes from "./routes/tasks.routes";
import todoistRoutes from "./routes/todoist.routes";
import microsoftRoutes from "./routes/microsoft.routes";
import settingsRoutes from "./routes/settings.routes";
import notionRoutes from "./routes/notion.routes";
import fitnessRoutes from "./routes/fitness.routes";
import composioRoutes from "./routes/composio.routes";
import personalAssistantRoutes from "./routes/personal-assistant.routes";
// Professional mode personas
import pmRoutes from "./routes/pm.routes";
import hrRoutes from "./routes/hr.routes";
import professionalStubsRoutes from "./routes/professional-stubs.routes";
import professionalWorkflowRoutes from "./routes/professional-workflows.routes";
import professionalRoutes from "./routes/professional.routes";
import salesRoutes from "./routes/sales.routes";
import marketingRoutes from "./routes/marketing.routes";
import publicListingRoutes from "./routes/publicListing.routes";
import notificationsRoutes from "./routes/notifications.routes";

const app: Express = express();

// Required in serverless runtimes that import app directly (without server.ts).
initKeyring();

configureMiddleware(app);
setupRoutes(app);
setupErrorHandling(app);

function configureMiddleware(app: Express) {
  // requestId must come first — attaches req.requestId and req.log used by all
  // subsequent middleware and route handlers.
  app.use(requestIdMiddleware);
  app.use(helmet());
  app.use(cors());
  // Capture raw body bytes so QStash signature verification in workers.routes.ts
  // can verify the Upstash-Signature header against the original payload bytes.
  app.use(
    express.json({
      // Voice clips and image attachments are sent as base64 in the JSON body; the
      // 100kb default rejected them with 413 "request entity too large" (broke voice
      // transcription and image analysis in the assistant). 25mb covers both.
      limit: "25mb",
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString("utf8");
      },
    }),
  );
  app.use(express.urlencoded({ extended: true }));
}

function setupRoutes(app: Express) {
  // Health check.
  //
  // `commit` is here because "is my fix actually deployed?" was previously unanswerable from
  // outside: the auth middleware returns 401 for EVERY path under /api/v1 — including paths that
  // do not exist — so probing for a new route told you nothing, and a fix that had never shipped
  // looked identical to one that had. That ambiguity cost a full debugging cycle. Vercel injects
  // VERCEL_GIT_COMMIT_SHA at build time; compare it against `git rev-parse HEAD`.
  app.get("/health", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      status: "ok",
      timestamp: new Date().toISOString(),
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "local",
      workerOrigin: resolveWorkerOrigin(process.env) ?? null,
    });
  });

  // API v1 routes
  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1/calendar", calendarRoutes);
  app.use("/api/v1/events", eventsRoutes);
  app.use("/api/v1/preferences", preferencesRoutes);
  app.use("/api/v1/workflows", workflowsRoutes);
  app.use("/api/v1/workflows", workflowActionsRoutes);
  app.use("/api/v1/email-templates", emailTemplatesRoutes);
  app.use("/api/v1/google", googleRoutes);
  app.use("/api/v1/reminders", remindersRoutes);
  app.use("/api/v1/push-tokens", pushTokensRoutes);
  app.use("/api/v1/jira", jiraRoutes);
  app.use("/api/v1/slack", slackRoutes);
  app.use("/api/v1/accountant", accountantRoutes);
  app.use("/api/v1/workers", workersRoutes);
  // Personal mode
  app.use("/api/v1/weather", weatherRoutes);
  app.use("/api/v1/tasks", tasksRoutes);
  app.use("/api/v1/todoist", todoistRoutes);
  app.use("/api/v1/microsoft", microsoftRoutes);
  app.use("/api/v1/settings", settingsRoutes);
  app.use("/api/v1/notion", notionRoutes);
  app.use("/api/v1/fitness", fitnessRoutes);
  app.use("/api/v1/composio", composioRoutes);
  app.use("/api/v1/personal-assistant", personalAssistantRoutes);
  app.use("/api/v1/notifications", notificationsRoutes);
  // Professional mode
  app.use("/api/v1/pm", pmRoutes);
  app.use("/api/v1/hr", hrRoutes);
  app.use("/api/v1/professional/workflows", professionalWorkflowRoutes);
  app.use("/api/v1/professional", professionalRoutes);
  app.use("/api/v1/professional", professionalStubsRoutes);
  app.use("/api/v1/sales", salesRoutes);
  app.use("/api/v1/marketing", marketingRoutes);

  // personaRoutes is a catch-all mounted at /api/v1 and applies authMiddleware
  // to everything that reaches it — so it MUST be registered last, after every
  // specific router. Otherwise it intercepts unauthenticated public routes (e.g.
  // the provider OAuth callbacks under /notion, /pm) and returns 401 before they
  // are reached.
  app.use("/api/v1", personaRoutes);

  // Public, unauthenticated listing pages (`/l/:slug`) — deliberately outside /api/v1
  // because buyers open these in a browser from an emailed link.
  app.use(publicListingRoutes);
}

function setupErrorHandling(app: Express) {
  // Global error handler (must be last)
  app.use(errorHandler);
}

export default app;
