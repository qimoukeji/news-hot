import { z } from "zod";
import { sql, type Db } from "@aihot/backend/db";
import { telegramApiOrigin } from "@aihot/backend/lib/http-fetch";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { BudgetExceededError, completeReceipt, paidRequest } from "@aihot/backend/providers/receipts";
import { readAlertConfig, type AlertChannel } from "./alert-config.ts";
import { AlertProviderError, ensureResendBudget, requestAlertProvider, type AlertTransport } from "./alert-http.ts";
import { emailEventTemplate } from "./email-event-template.ts";
import { telegramEventTemplate } from "./telegram-event-template.ts";
import type { ResetAlert } from "./alert-types.ts";
import type { ResetMonitorBackendDefinition } from "./context.ts";

interface Delivery {
  channel: AlertChannel;
  destination: string;
  alert: ResetAlert;
  status: "pending" | "sending";
}
type Result = { status: "sent" | "failed" | "unknown" | "skipped"; providerId?: string | number; reason?: string };
const prefix = "reset-alert:delivery:";

export async function enqueueAlert(db: Db, monitorId: string, alert: ResetAlert) {
  const config = readAlertConfig();
  let queued = 0;
  for (const channel of ["email", "telegram"] as const) {
    const destination = config.destination(alert.platform, channel);
    if (!destination) continue;
    const key = `${prefix}${encodeURIComponent(alert.eventId)}:${alert.revision}:${channel}`;
    const value = { alert, channel, destination, status: "pending" } satisfies Delivery;
    queued += (await db`INSERT INTO monitor_state(monitor_id,key,value) VALUES(${monitorId},${key},${db.json(value as never)})
      ON CONFLICT(monitor_id,key) DO NOTHING`).count;
  }
  return queued;
}

async function send(delivery: Delivery, definition: ResetMonitorBackendDefinition | undefined, request: AlertTransport): Promise<Result> {
  const { alert, channel, destination } = delivery;
  const config = readAlertConfig();
  if (!config.origin || definition?.publicV2?.platform !== alert.platform || config.destination(alert.platform, channel) !== destination) {
    return { status: "skipped", reason: "destination_changed" };
  }
  const page = new URL(definition.pagePath, config.origin);
  if (channel === "telegram") {
    const target = config.telegram(alert.platform)!;
    const token = target.token.split(":").map(encodeURIComponent).join(":");
    const result = z.object({ ok: z.literal(true), result: z.object({ message_id: z.number() }) }).parse(
      await request(`${telegramApiOrigin}/bot${token}/sendMessage`, { method: "POST", body: {
        chat_id: target.id, ...telegramEventTemplate(alert, page),
      } }));
    return { status: "sent", providerId: result.result.message_id };
  }
  const target = config.email(alert.platform)!;
  await ensureResendBudget("resend-broadcast");
  const receipt = await paidRequest({ service: "resend-broadcast", purpose: "reset_alert.broadcast",
    subject: alert.id, identity: { id: alert.id, destination } }, async () => {
    const result = await request("https://api.resend.com/broadcasts", { method: "POST", headers: { Authorization: `Bearer ${target.apiKey}` },
      body: { segment_id: target.segmentId, topic_id: target.topicId, from: target.from, send: true, ...emailEventTemplate(alert, page) } });
    return { response: z.object({ id: z.string().min(1) }).parse(result) };
  });
  await completeReceipt(sql, receipt.receiptId);
  return { status: "sent", providerId: z.object({ id: z.string() }).parse(receipt.response).id };
}

export async function sweepAlertDeliveries(definitions: readonly ResetMonitorBackendDefinition[], request = requestAlertProvider) {
  // A stopped worker may have reached the provider. Settle expired claims without sending again.
  const lost = await sql`UPDATE monitor_state SET value=jsonb_build_object(
    'status','unknown','reason','worker_interrupted','id',value#>>'{alert,id}','channel',value->>'channel'),updated_at=now()
    WHERE starts_with(key,${prefix}) AND value->>'status'='sending' AND updated_at < now()-interval '2 minutes'`;
  await sql`DELETE FROM monitor_state WHERE starts_with(key,${prefix})
    AND value->>'status' IN ('sent','failed','unknown','skipped') AND updated_at < now()-interval '7 days'`;
  const candidates = await sql<{ monitor_id: string; key: string }[]>`SELECT monitor_id,key FROM monitor_state
    WHERE starts_with(key,${prefix}) AND value->>'status'='pending'
    ORDER BY value#>>'{alert,occurredAt}',monitor_id,key LIMIT 20`;
  const results = { sent: 0, failed: 0, unknown: lost.count, skipped: 0 };
  for (const candidate of candidates) {
    if (shutdownSignal.signal.aborted) break;
    const [claimed] = await sql<{ value: Delivery }[]>`UPDATE monitor_state
      SET value=value || '{"status":"sending"}'::jsonb,updated_at=now()
      WHERE monitor_id=${candidate.monitor_id} AND key=${candidate.key} AND value->>'status'='pending' RETURNING value`;
    if (!claimed) continue;
    let result: Result;
    try { result = await send(claimed.value, definitions.find(definition => definition.monitorId === candidate.monitor_id), request); }
    catch (error) {
      result = error instanceof BudgetExceededError ? { status: "failed", reason: "budget" }
        : error instanceof AlertProviderError ? { status: "failed", reason: `http_${error.status}` }
        : { status: "unknown", reason: "provider_outcome_unknown" };
    }
    results[result.status]++;
    await sql`UPDATE monitor_state SET value=${sql.json({ ...result, id: claimed.value.alert.id, channel: claimed.value.channel })},updated_at=now()
      WHERE monitor_id=${candidate.monitor_id} AND key=${candidate.key} AND value->>'status'='sending'`;
  }
  return results;
}
