import { Hono } from "hono";
import { inspectConfiguration, type WorkerBindings } from "./config/env";
import { evaluateScheduledAutomations } from "./lib/automation-engine";
import { createDbClient } from "./lib/db";
import { emitNotification } from "./lib/notifications";
import { dbMiddleware } from "./middleware/auth";
import { createAccountRoutes } from "./routes/account";
import { createActionButtonRoutes } from "./routes/action-button";
import { createAdminRoutes } from "./routes/admin";
import { createAuthRoutes } from "./routes/auth";
import { createAutomationRoutes } from "./routes/automations";
import { createBoardRoutes } from "./routes/boards";
import { createBoardInstanceRoutes } from "./routes/board-instances";
import { createDeviceApiRoutes } from "./routes/device-api";
import { createDeviceRoutes } from "./routes/devices";
import { createFirmwareRoutes } from "./routes/firmware";
import { createHomeRoutes } from "./routes/homes";
import {
  createAdminNotificationRoutes,
  createUserNotificationRoutes,
} from "./routes/notifications";
import { createPlannerRoutes } from "./routes/planner";
import { createProjectRoutes } from "./routes/projects";
import { createRealtimeRoutes } from "./routes/realtime";
import { createRecoveryRoutes } from "./routes/recovery";
import type { AppEnv, WorkerRuntimeDeps } from "./types/context";

export function createWorkerApp(defaultDeps?: WorkerRuntimeDeps) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    if (defaultDeps) {
      c.set("deps", defaultDeps);
    } else {
      c.set("deps", {});
    }
    await next();
  });

  // Correlation id: accepted from the caller when well-formed, otherwise
  // freshly generated. It is echoed as `x-request-id` on every response and
  // included in error bodies so a client report can be matched to the exact
  // server-side log line.
  app.use("*", async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId =
      incoming && /^[A-Za-z0-9._-]{1,64}$/.test(incoming)
        ? incoming
        : crypto.randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    await next();
  });

  app.use("/api/*", dbMiddleware());

  app.get("/health", (c) => {
    const cfg = inspectConfiguration(c.env ?? {});
    const missingVariables = cfg.entries
      .filter((e) => e.kind !== "secret" && !e.valid)
      .map((e) => e.key);
    const missingSecretsCount = cfg.entries.filter(
      (e) => e.kind === "secret" && !e.valid
    ).length;
    return c.json({
      status: "ok",
      service: "homecoreos-worker",
      supabaseConfigured: cfg.supabaseReady,
      emqxConfigured: cfg.emqxReady,
      r2Bound: cfg.r2Ready,
      missingVariables,
      missingSecretsCount,
    });
  });

  // Customer & Auth APIs
  app.route("/api/action-button", createActionButtonRoutes());
  app.route("/api/auth", createAuthRoutes());
  app.route("/api/account", createAccountRoutes());
  app.route("/api/homes", createHomeRoutes());
  app.route("/api/board-library", createBoardRoutes());
  app.route("/api/board-instances", createBoardInstanceRoutes());
  app.route("/api/automations", createAutomationRoutes());
  app.route("/api/firmware", createFirmwareRoutes());
  app.route("/api/notifications", createUserNotificationRoutes());
  app.route("/api/planner", createPlannerRoutes());
  app.route("/api/projects", createProjectRoutes());
  app.route("/api/realtime", createRealtimeRoutes());
  app.route("/api/recovery", createRecoveryRoutes());
  app.route("/api", createDeviceRoutes());

  // Device / ESP32 Controller APIs
  app.route("/api/device", createDeviceApiRoutes());

  // Platform Admin APIs (completely separated)
  app.route("/api/admin/notifications", createAdminNotificationRoutes());
  app.route("/api/admin", createAdminRoutes());

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "API route not found." }, 404);
    }
    if (c.env?.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text("Not Found", 404);
  });

  app.onError((err, c) => {
    const requestId = c.get("requestId") ?? "unknown";
    // Full detail (message + stack) stays server-side, tagged with the
    // correlation id. API clients only ever see a generic body.
    console.error(
      `[${requestId}] ${c.req.method} ${c.req.path}: ${err.message}`,
      err.stack ?? ""
    );
    try {
      const db = c.get("db");
      if (db && c.req.path.startsWith("/api/")) {
        const emitPromise = emitNotification(db, {
          scope: "admin",
          category: "system",
          eventKey: "admin.platform_error",
          preferenceKey: "platform_errors",
          severity: "danger",
          title: `Worker Error on ${c.req.path}`,
          message: `[${requestId}] ${err.message || "Unhandled Worker exception."}`,
          dedupKey: `err:${c.req.path}:${(err.message || "").slice(0, 40)}`,
          dedupWindowSeconds: 300,
        }).catch(() => null);
        try {
          c.executionCtx.waitUntil(emitPromise);
        } catch {
          void emitPromise;
        }
      }
    } catch {
      // Ignore notification emission errors inside error handler
    }
    if (c.req.path.startsWith("/api/")) {
      return c.json(
        {
          error: "An unexpected error occurred. Please try again.",
          code: "INTERNAL_ERROR",
          requestId,
        },
        500
      );
    }
    return c.text("Internal Server Error", 500);
  });

  return app;
}

const app = createWorkerApp();

export default {
  fetch(request: Request, env: WorkerBindings, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  scheduled(
    event: { scheduledTime?: number },
    env: WorkerBindings,
    ctx: ExecutionContext
  ) {
    const cfg = inspectConfiguration(env);
    if (!cfg.supabaseReady) return;
    const now =
      typeof event.scheduledTime === "number"
        ? new Date(event.scheduledTime)
        : new Date();
    const db = createDbClient(env);
    ctx.waitUntil(
      Promise.all([
        // Keep the auth rate-limit table bounded: expired windows and locks
        // are pruned once a minute alongside the automation tick.
        (async () => {
          try {
            await db.rpc("cleanup_auth_attempts", { p_max_age_seconds: 86_400 });
          } catch {
            // Cleanup is best-effort; a failed prune never breaks the tick.
          }
          try {
            // Expired one-time codes are worthless; drop them once they are
            // safely past every window (both verification and recovery).
            const cutoff = new Date(Date.now() - 86_400_000).toISOString();
            await db
              .from("email_verification_otps")
              .delete()
              .lt("expires_at", cutoff);
            await db.from("password_reset_otps").delete().lt("expires_at", cutoff);
          } catch {
            // Best-effort, same as the attempt prune above.
          }
        })(),
        evaluateScheduledAutomations({ db, env, now }).catch((err) => {
          console.error("HomecoreOS scheduled automation tick failed:", err);
        }),
      ])
    );
  },
};
