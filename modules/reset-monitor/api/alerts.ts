import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";
import { publicAlertConfig, readAlertConfig } from "../backend/alert-config.ts";
import { ConfirmationLimited, confirmSubscription, emailInput, readEmailToken, requestConfirmation } from "../backend/alert-email.ts";
import { type AlertTransport } from "../backend/alert-http.ts";
import type { ResetMonitorBackendDefinition } from "../backend/context.ts";

export function registerResetAlerts(app: FastifyInstance, definitions: readonly ResetMonitorBackendDefinition[],
  deps: { request?: AlertTransport; now?: () => number } = {}) {
  const platforms = definitions.flatMap(definition => definition.publicV2 ? [definition.publicV2.platform] : []);
  const now = deps.now ?? Date.now;
  const tokenInput = z.strictObject({ token: z.string().min(40).max(2048) });
  app.get("/api/reset-alerts/config", (_, reply) => reply.header("Cache-Control", "no-store").send(publicAlertConfig(platforms)));
  for (const confirm of [false, true]) {
    app.post(confirm ? "/api/reset-alerts/email/confirm" : "/api/reset-alerts/email", { bodyLimit: 4096 }, async (request, reply) => {
      const config = readAlertConfig();
      reply.header("Cache-Control", "no-store");
      if (!request.headers.origin || request.headers.origin !== config.origin && (confirm || request.headers.origin !== config.whenReset)) {
        return reply.code(403).send({ error: "invalid_origin" });
      }
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return reply.code(415).send({ error: "unsupported_media_type" });
      }
      const parsed = confirm ? tokenInput.safeParse(request.body) : emailInput.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: confirm ? "invalid_confirmation" : "invalid_input" });
      const settings = platforms.map(platform => config.subscription(platform)).find(value => value !== null);
      if (!settings) return reply.code(503).send({ error: "not_configured" });
      const input = "token" in parsed.data ? readEmailToken(parsed.data.token, settings.linkSecret, now()) : parsed.data;
      if (!input) return reply.code(400).send({ error: "invalid_confirmation" });
      const [platform] = input.platforms;
      if (!platforms.includes(platform)) return reply.code(400).send({ error: "invalid_platform" });
      const channel = config.subscription(platform);
      if (!channel) return reply.code(503).send({ error: "not_configured" });
      try {
        if (confirm) {
          if (!await confirmSubscription(input, channel, deps.request)) return reply.code(409).send({ error: "already_unsubscribed" });
        } else await requestConfirmation(input, channel, deps.request, now());
        return reply.send({ ok: true });
      } catch (error) {
        if (error instanceof ConfirmationLimited || error instanceof BudgetExceededError) {
          return reply.code(429).header("Retry-After", String(error.retryAfterSeconds))
            .send({ error: "rate_limited", retryAfterSeconds: error.retryAfterSeconds });
        }
        return reply.code(502).send({ error: confirm ? "subscription_failed" : "confirmation_failed" });
      }
    });
  }
}
