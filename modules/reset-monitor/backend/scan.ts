import { formatBusinessTime } from "../business-time.ts";
import { randomUUID } from "node:crypto";
import { config } from "@aihot/backend/config";
import { sql, type Db } from "@aihot/backend/db";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { ReceiptBusyError } from "@aihot/backend/providers/receipts";
import { deliverContent } from "@aihot/backend/notify/deliver";
import { monitor, monitorId, authorHandles, purpose } from "./context.ts";
import { publicV2Snapshot } from "./public-v2.ts";
import { cursorKey, watermarksKey, collectorName } from "../config.ts";
import { collectPosts, collectionProgressKey, CollectionIncompleteError } from "./collection.ts";
import { processPending } from "./thread-processing.ts";
import { cancelReviewNotification } from "./review-notifications.ts";

const PUSH_MAX_AGE_MS = 36 * 3600_000;
const FAILED_RUNS_BEFORE_COOLDOWN = 4; // The initial attempt and three scheduled retries.
const RETRY_COOLDOWN_MS = 3600_000;
interface Cursor { checkpointVersion: 2; scannedThrough?: string }
interface Window { startedAt: string; roundId: string; failedRuns?: number; retryAt?: string }
async function getState<T>(key: string): Promise<T | null> {
  const [row] = await sql<{ value: T }[]>`SELECT value FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${key}`;
  return row?.value ?? null;
}
async function setState(key: string, value: unknown, db: Db = sql) {
  await db`INSERT INTO monitor_state (monitor_id,key,value) VALUES (${monitorId()},${key},${db.json(value as never)})
    ON CONFLICT (monitor_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
}
async function touchWatermarks(patch: Record<string, string>, db: Db = sql) {
  await db`INSERT INTO monitor_state (monitor_id,key,value) VALUES (${monitorId()},${watermarksKey()},${db.json(patch)})
    ON CONFLICT (monitor_id,key) DO UPDATE SET value=monitor_state.value || EXCLUDED.value,updated_at=now()`;
}
async function pendingPosts(): Promise<number> {
  // A paid answer with an unreadable target is a settled outcome, unlike a failed request with no response.
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM monitor_source_posts post WHERE monitor_id=${monitorId()}
    AND NOT context_only AND lower(author)=ANY(${authorHandles()}::text[])
    AND (processing_status='pending' OR processing_status='failed' AND NOT EXISTS (
      SELECT 1 FROM receipts WHERE id=post.model_receipt_id AND purpose=${purpose("recognize")}
        AND status IN ('completed','failed') AND response IS NOT NULL))`;
  return row?.n ?? 0;
}
async function resumeFailedPosts() {
  // Older workers settled request failures without an answer as failed, rather than keeping the group pending.
  await sql.begin(async db => {
    const restored = await db<{ id: string }[]>`UPDATE monitor_source_posts post
      SET processing_status='pending', review_reason=NULL, updated_at=clock_timestamp()
      WHERE monitor_id=${monitorId()} AND NOT context_only AND lower(author)=ANY(${authorHandles()}::text[])
        AND processing_status='failed' AND NOT EXISTS (
          SELECT 1 FROM receipts WHERE id=post.model_receipt_id AND purpose=${purpose("recognize")}
            AND status IN ('completed','failed') AND response IS NOT NULL)
      RETURNING post.id`;
    for (const post of restored) await cancelReviewNotification(db, post.id);
  });
}
export { collectPosts } from "./collection.ts";
export { openEvents } from "./open-events.ts";
export { processPending } from "./thread-processing.ts";

/** Notifications use exactly the accepted v2 action timeline, with a stable action delivery key. */
export async function flushResetPushes(): Promise<number> {
  const snapshot = await publicV2Snapshot();
  const baseline = await getState<{ convertedBefore: string }>("actions:notification_baseline");
  const targets = await sql<{ key: string; enabled_at: Date | null }[]>`SELECT key,enabled_at FROM notify_targets WHERE purpose='content' AND enabled`;
  const historical = new Set((await sql<{ key: string }[]>`SELECT key FROM monitor_state WHERE monitor_id=${monitorId()} AND key LIKE 'recognition:historical:%'`).map(row => row.key.slice("recognition:historical:".length)));
  let pushed = 0;
  for (const event of snapshot.events) for (const update of event.updates) {
    if (update.sources.some(source => historical.has(source.postId))) continue;
    const at = new Date(update.publishedAt);
    if (at.getTime() <= Date.now() - PUSH_MAX_AGE_MS || baseline && at.getTime() <= Date.parse(baseline.convertedBefore)) continue;
    for (const target of targets) {
      if (target.enabled_at && at < target.enabled_at) continue;
      if (["amend", "progress"].includes(update.action)) {
        const [told] = await sql`SELECT 1 FROM deliveries WHERE subject_kind=${monitor().names.deliveryKind} AND subject_id=${event.id}
          AND target_key=${target.key} AND status IN ('sent','unknown','sending') LIMIT 1`;
        if (!told) continue;
      }
      const dedupeKey = `${monitor().names.deliveryPrefix}:action:${update.id}`;
      const [delivered] = await sql`SELECT 1 FROM deliveries WHERE target_key=${target.key} AND dedupe_key=${dedupeKey}`;
      if (delivered) continue;
      const card = {
        header: { title: { tag: "plain_text", content: update.title.zh ?? update.title.en }, template: update.invalidatesEvent ? "grey" : update.action === "confirm" ? "turquoise" : "orange" },
        elements: [
          { tag: "div", text: { tag: "lark_md", content: [update.summary?.zh ?? update.summary?.en, `**事件时间**：${formatBusinessTime(event.time)}`,
            `**影响范围**：${event.scope.note?.zh ?? event.scope.note?.en ?? "所有用户"}`,
            event.type === "bonus_credit" ? "活动可领取不表示个人已到账。" : null].filter(Boolean).join("\n") } },
          { tag: "action", actions: [
            ...update.sources.map((source, index) => ({ tag: "button", text: { tag: "plain_text", content: `原帖 ${index + 1}` }, url: source.url, type: "default" })),
            { tag: "button", text: { tag: "plain_text", content: monitor().title }, url: `${config.siteUrl}${monitor().pagePath}`, type: "primary" },
          ] },
        ],
      };
      const results = await deliverContent({ subjectKind: monitor().names.deliveryKind, subjectId: event.id, dedupeKey, contentAt: at, card, targetKey: target.key });
      pushed += results.filter(result => result.status === "sent").length;
    }
  }
  return pushed;
}

export const geminiBackfillGate = "backfill:gemini:awaiting-sync";

export async function monitorTick() {
  if (process.env.COLLECT_ENABLED !== "true" || !config.modelCallsEnabled) return { skipped: true, reason: "automatic_processing_disabled" };
  const connection = await sql.reserve();
  try {
    const [lock] = await connection<{ acquired: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${monitor().names.tick})) AS acquired`;
    if (!lock?.acquired) return { skipped: true, reason: "busy" };
    try {
      if (monitorId() === "gemini" && await getState(geminiBackfillGate)) return { skipped: true, reason: "history_sync_pending" };
      return await tick();
    }
    finally { await connection`SELECT pg_advisory_unlock(hashtext(${monitor().names.tick}))`; }
  } finally { connection.release(); }
}
async function tick() {
  const windowKey = `collection:window:${collectorName()}`;
  const saved = await getState<Window>(windowKey);
  const window: Window = saved ?? { startedAt: new Date().toISOString(), roundId: randomUUID() };
  if (window.retryAt && Date.now() < Date.parse(window.retryAt)) {
    return { skipped: true, reason: "retry_cooldown", nextRetryAt: window.retryAt, failedRuns: window.failedRuns };
  }
  if (!saved) await setState(windowKey, window);
  const started = new Date(window.startedAt);
  const result = await runWindow().catch(async error => {
    const busy = error instanceof ReceiptBusyError || error instanceof CollectionIncompleteError
      && error.detail.searchFailures.every(failure => failure.reason === "request_busy");
    if (!busy && !shutdownSignal.signal.aborted && process.env.COLLECT_ENABLED === "true" && config.modelCallsEnabled) {
      window.failedRuns = Math.min((window.failedRuns ?? 0) + 1, FAILED_RUNS_BEFORE_COOLDOWN);
      if (window.failedRuns === FAILED_RUNS_BEFORE_COOLDOWN) window.retryAt = new Date(Date.now() + RETRY_COOLDOWN_MS).toISOString();
      await setState(windowKey, window);
    }
    if (error instanceof CollectionIncompleteError) error.detail.pending = await pendingPosts();
    throw error;
  });
  return result.complete ? { ...result, pushed: await flushResetPushes() } : result;

  async function runWindow() {
    await touchWatermarks({ lastAttemptAt: new Date().toISOString(), windowStartedAt: started.toISOString() });
    const collected = await collectPosts({ startedAt: started, roundId: window.roundId, resume: saved !== null, resumeMonitorFailure: true });
    if (!collected.collectionComplete) return { ...collected, outcome: "partial", complete: false, reason: "page_limit", processed: 0, failed: 0, groups: 0, modelCalls: 0, reviewed: 0, schemaFailures: 0, pushed: 0, pending: await pendingPosts() };
    await resumeFailedPosts();
    const recognized = await processPending(undefined, { resumeMonitorFailure: true });
    const pending = await pendingPosts();
    if (pending) throw new Error(`Monitor round incomplete: ${pending} posts pending or failed`);
    await sql.begin(async db => {
      await setState(cursorKey(), { checkpointVersion: 2, scannedThrough: started.toISOString() }, db);
      await touchWatermarks({ lastVerifiedAt: started.toISOString() }, db);
      await db`DELETE FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${windowKey}`;
      await db`DELETE FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${collectionProgressKey(window.roundId)}`;
    });
    return { ...collected, ...recognized, outcome: recognized.reviewed || recognized.failed ? "needs_review" : "completed", complete: true, pushed: 0, pending: 0, verifiedAt: started.toISOString() };
  }
}
