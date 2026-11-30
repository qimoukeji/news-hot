import { randomUUID } from "node:crypto";
import { sql, type Db } from "@aihot/backend/db";
import { sha256, stableJson } from "@aihot/backend/lib/ids";
import { inMonitor, monitor, monitorId, type ResetMonitorBackendDefinition } from "./context.ts";
import { loadPublicV2Input, projectPublicV2, projectRawV2, type PublicV2Input, type PublicV2EventRow } from "./public-v2.ts";
import { reduceEvent, translated } from "../actions.ts";
import type { ResetAlert } from "./alert-types.ts";
import { enqueueAlert } from "./alert-delivery.ts";
import { inferredConfirmation } from "./confirmation.ts";
import { lockActionRecords } from "./action-store.ts";
import { scopeReadyForPublication } from "./scope-labels.ts";
import { threadRecognitionVersion } from "./recognize.ts";

export const retiredScopeFields = ["productCodes", "planCodes", "quotaWindowCodes"] as const;
export const legacyScopeBaselineKey = "webhook:source-less-confirmations:v1";
const initializedKey = "reset-alert:initialized";
const eventKey = (id: string) => `reset-alert:event:${id}`;
interface Baseline {
  revision: number; fingerprint: string | null; withdrawn: boolean; notified: boolean; historicalPending?: boolean;
}

export function readyEvent(row: PublicV2EventRow, input: PublicV2Input, now = Date.now()): ResetAlert["event"] {
  if (row.withdrawn) return null;
  const reduced = reduceEvent(row, input);
  if (!reduced || reduced.actions.some(({ action }) => action.sources.length > 0 && (!translated(action.title) || action.summary && !translated(action.summary)))) return null;
  if (!scopeReadyForPublication(reduced.scope)) return null;
  const event = projectRawV2({ ...input, events: [row] }, monitor(), now).events[0];
  if (!event) return null;
  return event;
}

async function saveBaseline(db: Db, id: string, value: Baseline) {
  await db`INSERT INTO monitor_state(monitor_id,key,value) VALUES(${monitorId()},${eventKey(id)},${db.json(value as never)})
    ON CONFLICT(monitor_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
}

export async function loadAlertBaselines(db: Db) {
  const rows = await db<{ key: string; value: Baseline }[]>`SELECT key,value FROM monitor_state
    WHERE monitor_id=${monitorId()} AND (key=${initializedKey} OR starts_with(key,'reset-alert:event:')) ORDER BY key`;
  if (!rows.some(row => row.key === initializedKey)) return null;
  return new Map(rows.filter(row => row.key !== initializedKey).map(row => [row.key.slice(eventKey("").length), row.value]));
}

/** A data backfill may replace a verified fingerprint without changing its notification state. */
export async function replaceAlertFingerprint(db: Db, id: string, fingerprint: string) {
  await db`UPDATE monitor_state SET value=jsonb_set(value,'{fingerprint}',to_jsonb(${fingerprint}::text)),updated_at=now()
    WHERE monitor_id=${monitorId()} AND key=${eventKey(id)}`;
}

export async function assertScopeCutoverComplete(db: Db = sql) {
  const [result] = await db<{ blocked: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM monitor_event_records WHERE scope ?| ${[...retiredScopeFields]}::text[])
    OR EXISTS (SELECT 1 FROM monitor_state WHERE starts_with(key,'recognition:pending:')
      AND value->>'promptVersion' IS DISTINCT FROM ${threadRecognitionVersion})
    OR EXISTS (SELECT 1 FROM monitor_event_actions WHERE (time->>'kind' IN ('instant','range','deadline')) IS NOT TRUE) AS blocked`;
  if (result?.blocked) throw new Error("Complete the reviewed reset-monitor scope cutover and time normalization before starting the current contract");
}

export async function assertAlertCutoverComplete() {
  const [row] = await sql<{ blocked: boolean }[]>`SELECT EXISTS(SELECT 1 FROM monitor_state WHERE starts_with(key,'webhook:')) AS blocked`;
  if (row?.blocked) throw new Error("Run the stopped-writer reset alert cutover before starting the new sender");
}

/** Serialize initial baseline and publication across API and worker processes without locking event rows. */
export async function lockAlertMonitor(db: Db) {
  await db`SELECT pg_advisory_xact_lock(hashtext(${`reset-alert:${monitorId()}`}))`;
}

/** Existing events establish comparison state; starting the feature never sends historical content. */
export async function initializeAlertBaselines(definitions: readonly ResetMonitorBackendDefinition[], now = Date.now()) {
  for (const definition of definitions) {
    if (!definition.publicV2) continue;
    // A cross-platform review may hold another monitor lock; never retain multiple baseline locks.
    await sql.begin(async tx => {
      await inMonitor(definition, async () => {
        const [done] = await tx`SELECT 1 FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${initializedKey}`;
        if (done) return;
        const initial = await loadPublicV2Input(tx);
        const candidates = initial.events.filter(row => inferredConfirmation(row, initial, now)).map(row => row.id);
        await lockActionRecords(tx, candidates, [], []);
        await lockAlertMonitor(tx);
        const [existing] = await tx`SELECT 1 FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${initializedKey}`;
        if (existing) return;
        const input = await loadPublicV2Input(tx);
        await persistConfirmations(tx, input, now, new Set(candidates));
        for (const row of input.events) {
          const event = readyEvent(row, input, now);
          const [stored] = await tx<{value: Baseline}[]>`SELECT value FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${eventKey(row.id)}`;
          await saveBaseline(tx, row.id, { revision: stored?.value.revision ?? 0, fingerprint: event ? sha256(stableJson(event)) : null,
            withdrawn: row.withdrawn || !reduceEvent(row,input), notified: stored?.value.notified ?? false, historicalPending: !event && !!reduceEvent(row,input) });
        }
        await tx`INSERT INTO monitor_state(monitor_id,key,value) VALUES(${monitorId()},${initializedKey},'{"initialized":true}'::jsonb)`;
      });
    });
  }
}

/** Called with the event's business transaction. Queue records become visible only with that commit. */
export async function captureAlertEvent(db: Db, id: string, savedInput?: PublicV2Input, now = Date.now()) {
  if (!monitor().publicV2) return;
  await lockAlertMonitor(db);
  const [initialized] = await db`SELECT 1 FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${initializedKey}`;
  if (!initialized) return;
  const input = savedInput ?? await loadPublicV2Input(db), row = input.events.find(row => row.id === id);
  if (!row) return;
  const [stored] = await db<{ value: Baseline }[]>`SELECT value FROM monitor_state WHERE monitor_id=${monitorId()} AND key=${eventKey(id)}`;
  const previous = stored?.value ?? { revision: 0, fingerprint: null, withdrawn: false, notified: false };
  const event = readyEvent(row, input, now);
  const fingerprint = event ? sha256(stableJson(event)) : previous.fingerprint;
  const withdrawn = row.withdrawn || !reduceEvent(row,input);
  const [mode] = await db`SELECT current_setting('aihot.suppress_monitor_notifications',true) AS suppressed`;
  if (mode?.suppressed === "true") {
    await saveBaseline(db, id, { ...previous, fingerprint, withdrawn, historicalPending: !event && !withdrawn });
    return;
  }
  if (!row.withdrawn && reduceEvent(row,input) && !event) return;
  if (withdrawn ? previous.withdrawn : !previous.withdrawn && previous.fingerprint === fingerprint) return;
  if (previous.historicalPending) {
    await saveBaseline(db, id, { ...previous, fingerprint, withdrawn, historicalPending: !event && !withdrawn });
    return;
  }
  if (withdrawn && !previous.notified) {
    await saveBaseline(db, id, { ...previous, fingerprint, withdrawn: true });
    return;
  }
  const revision = previous.revision + 1;
  const alert: ResetAlert = { id: randomUUID(), occurredAt: new Date(now).toISOString(),
    platform: monitor().publicV2!.platform, eventId: id, revision,
    action: withdrawn ? "withdrawn" : previous.withdrawn && previous.fingerprint ? "restored" : previous.fingerprint ? "updated" : "created",
    event: withdrawn ? null : projectPublicV2({ ...input, events: [row] }, monitor(), now).events[0] ?? null };
  const queued = await enqueueAlert(db, monitorId(), alert);
  await saveBaseline(db, id, { revision, fingerprint, withdrawn, notified: previous.notified || queued > 0 });
}

/** Editorial-only changes advance the comparison baseline without another business notification. */
export async function refreshAlertBaseline(db: Db, id: string) {
  const [previous] = await db`SELECT current_setting('aihot.suppress_monitor_notifications',true) AS value`;
  await db`SELECT set_config('aihot.suppress_monitor_notifications','true',true)`;
  try { await captureAlertEvent(db, id); }
  finally { await db`SELECT set_config('aihot.suppress_monitor_notifications',${previous?.value ?? "false"},true)`; }
}

/** Record complete historical state in the import transaction before live sweeps can see it. */
export async function establishHistoricalAlertBaselines(db: Db, ids: Set<string>, now = Date.now()) {
  await lockAlertMonitor(db);
  await db`INSERT INTO monitor_state(monitor_id,key,value) VALUES(${monitorId()},${initializedKey},'{"initialized":true}'::jsonb)
    ON CONFLICT(monitor_id,key) DO NOTHING`;
  const input = await loadPublicV2Input(db);
  await persistConfirmations(db, input, now, ids);
  for (const id of ids) await refreshAlertBaseline(db, id);
}

/** Time changes publication without new posts; use the same per-monitor lock and fingerprints. */
export async function sweepConfirmationResults(definitions: readonly ResetMonitorBackendDefinition[], now = Date.now()) {
  await initializeAlertBaselines(definitions, now);
  let checked = 0;
  for (const definition of definitions) if (definition.publicV2) await inMonitor(definition, async () => {
    await sql.begin(async db => {
      const initial = await loadPublicV2Input(db);
      const candidates = initial.events.filter(row => inferredConfirmation(row, initial, now)).map(row => row.id);
      await lockActionRecords(db, candidates, [], []);
      await lockAlertMonitor(db);
      const input = await loadPublicV2Input(db);
      await persistConfirmations(db, input, now, new Set(candidates));
      for (const event of input.events) { await captureAlertEvent(db, event.id, input, now); checked++; }
    });
  });
  return { checked };
}

async function persistConfirmations(db: Db, input: PublicV2Input, now: number, candidates: Set<string>) {
  for (const event of input.events) {
    if (!candidates.has(event.id)) continue;
    const action = inferredConfirmation(event, input, now);
    if (!action) continue;
    const rows = await db`INSERT INTO monitor_event_actions(monitor_id,id,event_id,sequence,action,invalidates_event,title,summary,time,sources,created_at,updated_at)
      VALUES(${monitorId()},${action.id},${action.event_id},${action.sequence},'confirm',false,${db.json(action.title)},${action.summary ? db.json(action.summary) : null},${db.json(action.time)},'[]'::jsonb,${action.created_at},${action.updated_at}) ON CONFLICT(monitor_id,id) DO NOTHING`;
    if (rows.count) {
      input.actions.push(action);
      await db`UPDATE monitor_event_records SET updated_at=clock_timestamp() WHERE monitor_id=${monitorId()} AND id=${event.id}`;
      await db`INSERT INTO monitor_state(monitor_id,key,value) VALUES(${monitorId()},${`public_v2:pending:${event.id}`},'{"status":"pending"}'::jsonb)
        ON CONFLICT(monitor_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()`;
    }
  }
}
