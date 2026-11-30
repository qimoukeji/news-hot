import { parseArgs } from "node:util";
import { closeDb, sql, type Db } from "@aihot/backend/db";
import { verifyActionBackup } from "../backend/backup.ts";

const oldTables = ["monitor_webhook_deliveries", "monitor_webhook_notifications", "monitor_webhook_subscriptions"] as const;
const retiredQueues = ["cron.reset-subscriptions.sweep", "reset-subscriptions.deliver"];
const senderFlags = ["WEBHOOK_PUSH_ENABLED", "RESEND_PUSH_ENABLED", "TELEGRAM_PUSH_ENABLED"];

async function legacyTables(db: Db) {
  const existing = await db<{ name: string }[]>`SELECT name FROM unnest(${[...oldTables]}::text[]) AS name
    WHERE to_regclass('public.' || name) IS NOT NULL`;
  return oldTables.filter(table => existing.some(row => row.name === table));
}

export async function inspectAlertCutover(db: Db = sql) {
  const [state] = await db<{ baselines: number; legacyKeys: number; hasQueue: boolean }[]>`SELECT
    count(*) FILTER (WHERE starts_with(key,'webhook:event:'))::int AS baselines,
    count(*)::int AS "legacyKeys", to_regclass('pgboss.queue') IS NOT NULL AS "hasQueue"
    FROM monitor_state WHERE starts_with(key,'webhook:')`;
  const tables = await legacyTables(db);
  const deliveries = tables.includes("monitor_webhook_deliveries") ? await db<{ status: string; count: number }[]>`
    SELECT status,count(*)::int AS count FROM monitor_webhook_deliveries GROUP BY status ORDER BY status` : [];
  const queues = state!.hasQueue ? await db<{ name: string; active: boolean }[]>`
    SELECT name, EXISTS (SELECT 1 FROM pgboss.job WHERE name = q.name AND state = 'active') AS active
    FROM pgboss.queue q WHERE name IN ${db(retiredQueues)} ORDER BY name` : [];
  return { baselines: state!.baselines, legacyKeys: state!.legacyKeys, tables, deliveries, queues };
}

function assertCutoverReady(inventory: Awaited<ReturnType<typeof inspectAlertCutover>>) {
  if (senderFlags.some(key => process.env[key] === "true")) {
    throw new Error("Disable old Webhook, Resend and Telegram delivery before the cutover");
  }
  if (inventory.deliveries.some(row => row.status === "sending") || inventory.queues.some(row => row.active)) {
    throw new Error("Resolve in-flight legacy Webhook deliveries or jobs before the cutover");
  }
}

/** Run on a stopped, backed-up database before the guarded table drops. */
export async function applyAlertCutover() {
  return sql.begin(async db => {
    await db`SET LOCAL lock_timeout = '2s'`;
    const tables = await legacyTables(db);
    if (tables.length) await db`LOCK TABLE ${db(tables)} IN ACCESS EXCLUSIVE MODE`;
    const inventory = await inspectAlertCutover(db);
    assertCutoverReady(inventory);
    const moved = await db`INSERT INTO monitor_state(monitor_id,key,value)
      SELECT monitor_id, 'reset-alert:event:' || substr(key, length('webhook:event:') + 1), value
      FROM monitor_state WHERE starts_with(key,'webhook:event:')
      ON CONFLICT(monitor_id,key) DO NOTHING`;
    const removed = await db`DELETE FROM monitor_state WHERE starts_with(key,'webhook:')`;
    if (tables.length) await db`TRUNCATE ${db(tables)}`;
    // Use pg-boss's queue deletion function in this transaction, without starting a scheduler.
    for (const queue of inventory.queues) await db`SELECT pgboss.delete_queue(${queue.name}::text)`;
    return { moved: moved.count, removed: removed.count, clearedTables: tables, retiredQueues: inventory.queues.map(row => row.name) };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { apply: { type: "boolean" }, check: { type: "boolean" },
    "worker-stopped": { type: "boolean" }, backup: { type: "string" }, "verification-database-env": { type: "string" } } });
  try {
    if (values.apply && values.check) throw new Error("Choose either --apply or --check");
    if (!values.apply && (values["worker-stopped"] || values.backup || values["verification-database-env"])) {
      throw new Error("Backup and stopped-writer options require --apply");
    }
    const inventory = await sql.begin("read only", db => inspectAlertCutover(db));
    console.log(JSON.stringify(inventory, null, 2));
    if (values.check || values.apply) assertCutoverReady(inventory);
    if (values.apply) {
      if (!values["worker-stopped"] || !values.backup) throw new Error("Apply requires stopped writers and a complete backup");
      const variable = values["verification-database-env"];
      if (variable && (!/^[A-Z][A-Z0-9_]*$/.test(variable) || !process.env[variable])) {
        throw new Error("Specify the name of a configured verification database variable");
      }
      await verifyActionBackup(values.backup, variable ? process.env[variable] : undefined);
      console.log(JSON.stringify(await applyAlertCutover(), null, 2));
    }
  } finally { await closeDb(); }
}
