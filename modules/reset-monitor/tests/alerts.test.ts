import "../../../tests/setup.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fastify from "fastify";
import { after, beforeEach, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { config, REPO_ROOT } from "@aihot/backend/config";
import { SITE } from "@aihot/site";
import { RESET_MONITOR_BACKENDS } from "@aihot/site/reset-monitor-backends";
import { registerResetAlerts } from "../api/alerts.ts";
import { initializeAlertBaselines, captureAlertEvent, refreshAlertBaseline } from "../backend/alert-events.ts";
import { sweepAlertDeliveries } from "../backend/alert-delivery.ts";
import { AlertProviderError, type AlertTransport } from "../backend/alert-http.ts";
import { inMonitor } from "../backend/context.ts";
import { properName } from "../backend/public-v2.ts";
import { enableTestAlerts } from "./alert-fixture.ts";
import { applyAlertCutover, inspectAlertCutover } from "../scripts/alert-cutover.ts";
import { createAlertsServer } from "../alerts-server.ts";

const origin = "https://news.example.invalid", foreignOrigin = "https://external.example.invalid";
const at = "2026-11-30T00:00:00.000Z";
const settings = {
  RESEND_PUSH_ENABLED: "true", RESEND_API_KEY: "synthetic",
  RESEND_FROM: "alerts@example.invalid", RESEND_SEGMENT_ID: "audience",
  NOTIFICATION_LINK_SECRET: "synthetic-confirmation-secret-for-tests",
  RESEND_TOPIC_CODEX: "topic-codex", RESEND_TOPIC_GEMINI: "topic-gemini",
};
beforeEach(async () => {
  config.siteUrl = origin;
  Object.assign(process.env, settings);
  enableTestAlerts();
  await sql`DELETE FROM monitor_event_actions`;
  await sql`DELETE FROM monitor_event_records`;
  await sql`DELETE FROM monitor_state`;
  await sql`DELETE FROM receipts`;
});
after(() => closeDb());

test("subscriptions require the site origin, and a token changes only its platform topic", async () => {
  let now = Date.parse(at), unsubscribed = false;
  const calls: Parameters<AlertTransport>[] = [];
  const request: AlertTransport = async (...args) => {
    calls.push(args);
    if (args[0].includes("/contacts/") && !args[1].method) return { id: "contact", unsubscribed };
    return { id: "fixture" };
  };
  const app = fastify();
  registerResetAlerts(app, RESET_MONITOR_BACKENDS, { request, now: () => now });
  const submit = (from: string | undefined, email: string, platform = "gemini") => app.inject({ method: "POST", url: "/api/reset-alerts/email",
    headers: from ? { origin: from } : {}, payload: { email, platforms: [platform] } });
  const confirm = (token: string, from = origin) => app.inject({ method: "POST", url: "/api/reset-alerts/email/confirm",
    headers: { origin: from }, payload: { token } });
  try {
    const channels = await app.inject("/api/reset-alerts/config");
    assert.deepEqual(channels.json().email, { codex: true, gemini: true });
    assert.equal(channels.json().telegram["claude-code"], "https://t.me/test_claude");
    assert.equal((await app.inject("/api/admin/reset-subscriptions")).statusCode, 404);
    assert.equal((await submit(foreignOrigin, "first@example.invalid")).statusCode, 403);
    assert.equal((await submit(undefined, "first@example.invalid")).statusCode, 403);
    assert.equal((await submit(origin, "first@example.invalid")).statusCode, 200);
    const mail = calls[0]![1].body as { subject: string; text: string };
    assert.equal(mail.subject, `Confirm your ${SITE.name} subscription`);
    const token = /#token=([\w-]+)/.exec(mail.text)![1]!;
    assert.ok(mail.text.includes(origin + "/reset-alerts/email/confirm"));
    const blocked = await submit(origin, "FIRST@example.invalid", "codex");
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers["retry-after"], "600");
    assert.equal((await confirm(token, foreignOrigin)).statusCode, 403);
    assert.equal(calls.length, 1);
    assert.equal((await confirm(token)).statusCode, 200);
    assert.deepEqual(calls.at(-1)![1].body, [{ id: "topic-gemini", subscription: "opt_in" }]);
    unsubscribed = true;
    assert.equal((await confirm(token)).statusCode, 409);
    assert.equal(calls.at(-1)![1].method, undefined);
    now += 30 * 60_000;
    assert.equal((await confirm(token)).statusCode, 400);
    assert.equal((await submit(origin, "second@example.invalid", "grok")).statusCode, 503);
    assert.equal((await submit(origin, "second@example.invalid", "codex")).statusCode, 200);
    const receipts = await sql`SELECT service,request FROM receipts ORDER BY id`;
    assert.ok(receipts.every(receipt => receipt.service === "resend-confirmation" && !JSON.stringify(receipt).includes("@")));
  } finally { await app.close(); }
});

async function seed(monitor: string, id: string) {
  const time = sql.json({ kind: "instant", at }), title = sql.json(properName("Quota restored"));
  await sql`INSERT INTO monitor_event_records(monitor_id,id,type,title,created_at) VALUES(${monitor},${id},'direct_reset',${title},${at})`;
  await sql`INSERT INTO monitor_event_actions(monitor_id,id,event_id,sequence,action,title,time,sources,created_at)
    VALUES(${monitor},${id},${id},1,'confirm',${title},${time},'[]'::jsonb,${at})`;
}

test("business alerts are deduplicated across sweeps and isolate delivery failures by channel", async () => {
  await seed("codex", "historical");
  await initializeAlertBaselines(RESET_MONITOR_BACKENDS);
  const pending = () => sql`SELECT value FROM monitor_state WHERE starts_with(key,'reset-alert:delivery:') ORDER BY monitor_id,key`;
  assert.equal((await pending()).length, 0);
  for (const definition of RESET_MONITOR_BACKENDS) {
    await seed(definition.monitorId, "new-event");
    await inMonitor(definition, async () => {
      const capture = () => sql.begin(db => captureAlertEvent(db, "new-event"));
      await capture(); await capture();
      await sql`UPDATE monitor_event_actions SET title=${sql.json(properName("Edited after generation"))} WHERE monitor_id=${definition.monitorId} AND id='new-event'`;
      await sql.begin(db => refreshAlertBaseline(db, "new-event"));
      await capture();
      await sql`UPDATE monitor_event_actions SET title=${sql.json(properName("New verified details"))} WHERE monitor_id=${definition.monitorId} AND id='new-event'`;
      await capture();
      await sql`UPDATE monitor_event_records SET withdrawn=true WHERE monitor_id=${definition.monitorId} AND id='new-event'`;
      await capture();
      await sql`UPDATE monitor_event_records SET withdrawn=false WHERE monitor_id=${definition.monitorId} AND id='new-event'`;
      await capture();
    });
  }
  const queued = await pending();
  assert.equal(queued.length, 24);
  const actions = queued.filter(row => row.value.alert.platform === "gemini" && row.value.channel === "email")
    .map(row => row.value.alert.action);
  assert.deepEqual(actions, ["created", "updated", "withdrawn", "restored"]);
  let telegram = 0, email = 0;
  const request: AlertTransport = async (url, options) => {
    if (url === "https://api.resend.com/broadcasts") {
      email++;
      const body = options.body as { topic_id: string; html: string; text: string };
      assert.ok(["topic-codex", "topic-gemini"].includes(body.topic_id));
      const path = body.topic_id === "topic-codex" ? "/codex-reset" : "/gemini-reset";
      assert.ok(body.text.includes(new URL(path, origin).href));
      assert.match(body.html, /RESEND_UNSUBSCRIBE_URL/);
      return { id: "broadcast-" + email };
    }
    const body = options.body as { chat_id: string; text: string };
    const path = `/${body.chat_id.replace("@test_", "")}-reset`;
    assert.ok(body.text.includes(new URL(path, origin).href));
    telegram++;
    throw new AlertProviderError(401);
  };
  const first = await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, request);
  const second = await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, request);
  assert.equal(first.sent + second.sent, 8);
  assert.equal(first.failed + second.failed, 16);
  assert.deepEqual(await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, request), { sent: 0, failed: 0, unknown: 0, skipped: 0 });
  assert.equal(email, 8);
  assert.equal(telegram, 16);
});

test("API readiness initializes the carried-over baselines before accepting event writes", async () => {
  const baseline = { revision: 7, fingerprint: "previous-projection", withdrawn: false, notified: true };
  await sql`INSERT INTO monitor_state(monitor_id,key,value) VALUES
    ('codex','webhook:scope-text:v1','{}'),('codex','webhook:event:historical',${sql.json(baseline)})`;
  const { baselines, legacyKeys } = await inspectAlertCutover();
  assert.deepEqual({ baselines, legacyKeys }, { baselines: 1, legacyKeys: 2 });
  process.env.RESEND_PUSH_ENABLED = "false";
  process.env.TELEGRAM_PUSH_ENABLED = "false";
  assert.deepEqual(await applyAlertCutover(), { moved: 1, removed: 2, clearedTables: [], retiredQueues: [] });
  assert.deepEqual(await applyAlertCutover(), { moved: 0, removed: 0, clearedTables: [], retiredQueues: [] });
  await seed("codex", "historical");
  process.env.RESEND_PUSH_ENABLED = "true";
  enableTestAlerts();
  const app = fastify();
  try {
    await createAlertsServer(RESET_MONITOR_BACKENDS).http!(app);
    assert.equal((await app.inject("/api/reset-alerts/config")).statusCode, 200);
    const [moved] = await sql`SELECT value FROM monitor_state WHERE monitor_id='codex' AND key='reset-alert:event:historical'`;
    assert.equal(moved!.value.revision, 7);
    assert.equal(moved!.value.notified, true);
    assert.equal((await sql`SELECT 1 FROM monitor_state WHERE starts_with(key,'reset-alert:delivery:')`).length, 0);
    await seed("codex", "after-api-ready");
    await inMonitor(RESET_MONITOR_BACKENDS.find(definition => definition.monitorId === "codex")!,
      () => sql.begin(db => captureAlertEvent(db, "after-api-ready")));
    const queued = await sql`SELECT value#>>'{alert,action}' AS action FROM monitor_state WHERE starts_with(key,'reset-alert:delivery:')`;
    assert.deepEqual(queued.map(row => row.action), ["created", "created"]);
  } finally { await app.close(); }
});

test("a restarted sender does not retry a completed or interrupted delivery", async () => {
  await initializeAlertBaselines(RESET_MONITOR_BACKENDS);
  const codex = RESET_MONITOR_BACKENDS.find(definition => definition.monitorId === "codex")!;
  for (const id of ["completed", "interrupted"]) {
    await seed("codex", id);
    await inMonitor(codex, () => sql.begin(db => captureAlertEvent(db, id)));
  }
  await sql`UPDATE monitor_state SET value=value || '{"status":"sending"}',updated_at=now()
    WHERE starts_with(key,'reset-alert:delivery:interrupted:')`;
  const first = await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, async url => url.includes("resend.com")
    ? { id: "synthetic-broadcast" } : { ok: true, result: { message_id: 1 } });
  assert.deepEqual(first, { sent: 2, failed: 0, unknown: 0, skipped: 0 });
  await sql`UPDATE monitor_state SET updated_at=now()-interval '3 minutes'
    WHERE starts_with(key,'reset-alert:delivery:interrupted:')`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { closeDb } from "@aihot/backend/db";
    import { RESET_MONITOR_BACKENDS } from "@aihot/site/reset-monitor-backends";
    import { sweepAlertDeliveries } from "./modules/reset-monitor/backend/alert-delivery.ts";
    let calls = 0;
    try {
      const result = await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, async () => { calls++; throw new Error("Unexpected repeat"); });
      console.log(JSON.stringify({ calls, result }));
    } finally { await closeDb(); }
  `], { cwd: REPO_ROOT, timeout: 30_000 });
  assert.deepEqual(JSON.parse(stdout), { calls: 0, result: { sent: 0, failed: 0, unknown: 2, skipped: 0 } });
});

test("deliveries queued for a previous site address are skipped without sending", async () => {
  config.siteUrl = foreignOrigin;
  await initializeAlertBaselines(RESET_MONITOR_BACKENDS);
  const codex = RESET_MONITOR_BACKENDS.find(definition => definition.monitorId === "codex")!;
  await seed("codex", "previous-destination");
  await inMonitor(codex, () => sql.begin(db => captureAlertEvent(db, "previous-destination")));
  config.siteUrl = origin;

  const result = await sweepAlertDeliveries(RESET_MONITOR_BACKENDS, async () => {
    throw new Error("Unexpected delivery to the previous destination");
  });
  assert.deepEqual(result, { sent: 0, failed: 0, unknown: 0, skipped: 2 });
});
