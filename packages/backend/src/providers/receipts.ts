// Paid requests (models, SocialData, Jina; historical Dajiala records retained) go through here.
//
// 1. A logical request has a stable key bound to task, input revision, provider, model, prompt and config.
// 2. Before calling, a placeholder row and an attempt row are persisted; budgets count attempts.
// 3. The raw response is saved before any business write; recovery reuses a received response.
// 4. Scheduled monitor recovery links new receipts to uncertain or unusable attempts.
//    Definite refusals can resume under one key. Other callers retain operations/recover.ts.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type Sql, type Db } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { shutdownSignal } from "../lib/shutdown.ts";

/** The text of a spent budget's error; with `%` for both parts it is the LIKE pattern that finds every saved one. */
export const budgetMessage = (service: string, window: string) => `Budget for ${service} exhausted (${window})`;

export class BudgetExceededError extends Error {
  readonly service: string;
  readonly retryAfterSeconds: number;
  constructor(service: string, window: string, retryAfterSeconds: number) {
    super(budgetMessage(service, window));
    this.service = service;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ReceiptBusyError extends Error {}

/** The attempt was reserved, but stopped before any request reached the provider. */
export class ProviderNotSentError extends Error {
  receiptId?: number;
}

export class ReceiptFailedError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number, message: string, options?: ErrorOptions) { super(message, options); this.receiptId = receiptId; }
}

export const MONITOR_PURPOSE_PATTERN = "^(monitor|reset_monitor\\.[a-z][a-z0-9-]*)\\.(scan|lookback|context|recognize|public_v2)$";
export const isMonitorRequest = (purpose: string) => new RegExp(MONITOR_PURPOSE_PATTERN).test(purpose);

export class ReceiptUnknownError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.receiptId = receiptId;
  }
}

/** Raised by a call when the provider clearly did not accept (and will not bill) the request. */
export class ProviderRejectedError extends Error {
  receiptId?: number;
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * The HTTP rule for every provider: an answer outside 2xx means the request was not taken. Rate limits
 * and server errors may pass; any other status is a refusal the same request would meet again.
 */
export function assertAccepted(service: string, status: number, body: string): void {
  if (status >= 200 && status < 300) return;
  throw new ProviderRejectedError(`${service} HTTP ${status}: ${body.slice(0, 500)}`, status, status === 429 || status >= 500);
}

export interface CallOutcome {
  response: unknown;
  requestId?: string | null;
  usage?: Record<string, unknown> | null;
  cost?: { amount: number; currency: string; basis: "actual" | "estimated" } | null;
}

export interface ReceiptRequest {
  service: string;
  model?: string | null;
  purpose: string;
  subject?: string | null;
  /** Everything that determines the output. Hashed into the logical key; only a redacted summary is stored. */
  identity: unknown;
  /** Stored for diagnosis; must not contain secrets. */
  requestSummary?: Record<string, unknown>;
  /** Distinguishes an explicit re-run (e.g. admin "re-evaluate") from recovery of the same request. */
  attemptTag?: string;
  /** A resumed model operation may retry definite failures under the same persisted key. */
  retryFailed?: boolean;
  /** A scheduled monitor round may retry refusals or replace an uncertain or unusable receipt. */
  resumeMonitorFailure?: boolean;
}

export interface ReceiptResult {
  receiptId: number;
  response: unknown;
  reused: boolean;
}

const PENDING_STALE_MS = 10 * 60 * 1000;

const stagedLedger = new AsyncLocalStorage<{ database: Sql; run: string }>();

/** Share the live budget and receipt identities while staging business writes in a separate database. */
export function withStagedReceiptLedger<T>(database: Sql, run: string, execute: () => Promise<T>): Promise<T> {
  return stagedLedger.run({ database, run }, execute);
}

function ledgerRequest(req: ReceiptRequest): ReceiptRequest {
  const ledger = stagedLedger.getStore();
  if (!ledger) return req;
  if (!req.purpose.startsWith("reset_monitor.gemini.")) throw new Error("Unexpected staged provider request");
  return { ...req, attemptTag: ["gemini-history", ledger.run, req.attemptTag ?? "0"].join(":") };
}

export function receiptLedger(): Sql {
  return stagedLedger.getStore()?.database ?? sql;
}

async function mirrorStagedReceipt(id: number) {
  const ledger = stagedLedger.getStore();
  if (!ledger) return;
  const [row] = await ledger.database<{ receipt: object; attempts: object[] }[]>`SELECT to_jsonb(r) AS receipt,
    ARRAY(SELECT to_jsonb(a) FROM receipt_attempts a WHERE a.receipt_id=r.id ORDER BY a.attempt) AS attempts FROM receipts r WHERE id=${id}`;
  if (!row) throw new Error("Staged receipt disappeared");
  await sql.begin(async tx => {
    await tx`INSERT INTO receipts SELECT * FROM jsonb_populate_record(NULL::receipts,${tx.json(row.receipt as never)})
      ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, attempts=EXCLUDED.attempts, response=EXCLUDED.response,
      error=EXCLUDED.error, updated_at=EXCLUDED.updated_at WHERE receipts.logical_key=EXCLUDED.logical_key AND receipts.attempts<EXCLUDED.attempts`;
    for (const attempt of row.attempts) await tx`INSERT INTO receipt_attempts
      SELECT * FROM jsonb_populate_record(NULL::receipt_attempts,${tx.json(attempt as never)})
      ON CONFLICT (id) DO NOTHING`;
    const [matched] = await tx`SELECT 1 FROM receipts WHERE id=${id} AND logical_key=${(row.receipt as { logical_key: string }).logical_key}`;
    if (!matched) throw new Error("Staging contains a conflicting receipt");
  });
}

export function logicalKeyFor(req: ReceiptRequest): string {
  const identity = sha256(stableJson(req.identity));
  return [req.service, req.purpose, req.model ?? "-", identity, req.attemptTag ?? "0"].join(":");
}

/** A later collection round may resume a definite refusal, never an already-paid or uncertain answer. */
export async function canResumeDefiniteFailure(req: ReceiptRequest): Promise<boolean> {
  const [row] = await receiptLedger()<{ receipt_status: string; attempt_status: string | null }[]>`
    SELECT r.status AS receipt_status,
      (SELECT status FROM receipt_attempts WHERE receipt_id=r.id ORDER BY attempt DESC LIMIT 1) AS attempt_status
    FROM receipts r WHERE logical_key=${logicalKeyFor(ledgerRequest(req))}`;
  return row?.receipt_status === "failed" && row.attempt_status === "failed";
}

interface ReceiptRow {
  id: number;
  status: string;
  response: unknown;
  has_response: boolean;
  created_at: Date;
  updated_at: Date;
  attempts: number;
  error: string | null;
}

async function checkBudget(tx: Db, service: string): Promise<void> {
  const [budget] = await tx<{ per_minute: number; per_hour: number; per_day: number }[]>`
    SELECT per_minute, per_hour, per_day FROM budgets WHERE service = ${service}`;
  if (!budget) return; // default rows come with the migrations; a service an operator removed is unlimited
  // Every request sent counts, retries of the same logical request included.
  const [counts] = await tx<{ minute: number; hour: number; day: number }[]>`
    SELECT
      count(*) FILTER (WHERE started_at > now() - interval '1 minute') AS minute,
      count(*) FILTER (WHERE started_at > now() - interval '1 hour') AS hour,
      count(*) AS day
    FROM receipt_attempts
    WHERE service = ${service} AND origin = 'live' AND started_at > now() - interval '1 day'`;
  const c = counts!;
  if (budget.per_minute <= 0 || budget.per_hour <= 0 || budget.per_day <= 0) {
    throw new BudgetExceededError(service, "stopped", 3600);
  }
  if (c.minute >= budget.per_minute) throw new BudgetExceededError(service, "minute", 60);
  if (c.hour >= budget.per_hour) throw new BudgetExceededError(service, "hour", 600);
  if (c.day >= budget.per_day) throw new BudgetExceededError(service, "day", 3600);
}

/** Recheck the stop controls immediately before sending an already-reserved attempt. */
export async function assertRequestCanSend(service: string): Promise<void> {
  if (shutdownSignal.signal.aborted) throw new ProviderNotSentError("Request stopped before sending", { cause: shutdownSignal.signal.reason });
  const [budget] = await receiptLedger()<{ per_minute: number; per_hour: number; per_day: number }[]>`
    SELECT per_minute, per_hour, per_day FROM budgets WHERE service = ${service}`;
  // Reservation already counted this attempt. Rechecking counts would reject the last allowed one.
  if (budget && (budget.per_minute <= 0 || budget.per_hour <= 0 || budget.per_day <= 0)) {
    throw new ProviderNotSentError(budgetMessage(service, "stopped"));
  }
  if (shutdownSignal.signal.aborted) throw new ProviderNotSentError("Request stopped before sending", { cause: shutdownSignal.signal.reason });
}

/**
 * Runs a paid request at most once per logical key and returns its raw response.
 * A caller persisting business results completes the receipt in the same transaction.
 */
export async function paidRequest(req: ReceiptRequest, call: () => Promise<CallOutcome>): Promise<ReceiptResult> {
  const database = receiptLedger();
  let result: ReceiptResult;
  try { result = await runPaidRequest(database, ledgerRequest(req), call); }
  catch (error) {
    if (error instanceof Error && "receiptId" in error && typeof error.receiptId === "number") await mirrorStagedReceipt(error.receiptId);
    throw error;
  }
  await mirrorStagedReceipt(result.receiptId);
  return result;
}

async function runPaidRequest(database: Sql, req: ReceiptRequest, call: () => Promise<CallOutcome>): Promise<ReceiptResult> {
  const claimed = await database.begin(async (tx) => {
    // Serialise budget checks per service so concurrent workers cannot overshoot.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"budget:" + req.service}))`;
    let logicalKey = logicalKeyFor(req), summary = req.requestSummary ?? {};
    const findReceipt = async () => (await tx<ReceiptRow[]>`
      SELECT id, status, response, response IS NOT NULL AS has_response, created_at, updated_at, attempts, error
      FROM receipts WHERE logical_key = ${logicalKey} FOR UPDATE`)[0];
    let existing = await findReceipt();
    if (req.resumeMonitorFailure) {
      while (existing) {
        if (existing.status === "pending" && Date.now() - existing.updated_at.getTime() >= PENDING_STALE_MS) {
          await markUnknown(tx, existing.id, "placeholder went stale without a recorded result", true);
          existing.status = "unknown";
        }
        if (existing.status !== "failed" && existing.status !== "unknown") break;
        const priorOutcome = await tx`SELECT 1 FROM receipt_attempts WHERE receipt_id = ${existing.id} AND status IN ('unknown', 'received') LIMIT 1`;
        if (existing.status === "failed" && !existing.has_response && !priorOutcome.length) break;
        summary = { ...req.requestSummary, replacesReceiptId: existing.id };
        logicalKey = logicalKeyFor({ ...req, attemptTag: `after:${existing.id}` });
        existing = await findReceipt();
      }
    }
    if (existing?.status === "received" || existing?.status === "completed") return { kind: "reuse" as const, row: existing };
    // Finish business writes from saved answers during shutdown, but never reserve or send the
    // next paid page/batch. An answer already in flight still saves below, without this check.
    shutdownSignal.signal.throwIfAborted();
    if (existing) {
      if (existing.status === "pending") {
        if (Date.now() - existing.updated_at.getTime() < PENDING_STALE_MS) return { kind: "busy" as const, row: existing };
        await markUnknown(tx, existing.id, "placeholder went stale without a recorded result", isMonitorRequest(req.purpose));
        return { kind: "unknown" as const, row: existing };
      }
      if (req.retryFailed) {
        const unknownAttempts = await tx`SELECT 1 FROM receipt_attempts WHERE receipt_id = ${existing.id} AND status = 'unknown' LIMIT 1`;
        // Older monitor receipts were retired to failed while their billing outcome stayed unknown.
        if (existing.status === "unknown" || unknownAttempts.length) return { kind: "unknown" as const, row: existing };
      }
      if (isMonitorRequest(req.purpose)) {
        if (existing.status === "unknown") await tx`UPDATE receipts SET status = 'failed', updated_at = now() WHERE id = ${existing.id}`;
        if (!req.retryFailed && !req.resumeMonitorFailure) return { kind: "failed" as const, row: existing };
      }
      if (existing.status === "unknown") return { kind: "unknown" as const, row: existing };
      // failed: the provider did not take the request, or its answer was unusable; a new attempt is allowed.
      await checkBudget(tx, req.service);
      const [r] = await tx<{ attempts: number }[]>`
        UPDATE receipts SET status = 'pending', attempts = attempts + 1, error = NULL, updated_at = now() WHERE id = ${existing.id} RETURNING attempts`;
      const attemptId = await startAttempt(tx, existing.id, r!.attempts, req);
      return { kind: "call" as const, id: existing.id, attemptId, attempt: r!.attempts };
    }
    await checkBudget(tx, req.service);
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request, attempts)
      VALUES (${logicalKey}, ${req.service}, ${req.model ?? null}, ${req.purpose}, ${req.subject ?? null}, 'pending',
              ${tx.json(summary as never)}, 1)
      RETURNING id`;
    const attemptId = await startAttempt(tx, row!.id, 1, req);
    return { kind: "call" as const, id: row!.id, attemptId, attempt: 1 };
  });

  if (claimed.kind === "reuse") return { receiptId: claimed.row.id, response: claimed.row.response, reused: true };
  if (claimed.kind === "busy") throw new ReceiptBusyError(`Receipt ${claimed.row.id} is in flight`);
  if (claimed.kind === "failed") throw new ReceiptFailedError(claimed.row.id, `Receipt ${claimed.row.id} failed; automatic resend of this request is disabled`);
  if (claimed.kind === "unknown") {
    throw new ReceiptUnknownError(claimed.row.id, `Receipt ${claimed.row.id} has an unknown outcome`);
  }

  const { id: receiptId, attemptId } = claimed;
  const started = Date.now();
  let outcome: CallOutcome;
  try {
    await assertRequestCanSend(req.service);
    outcome = await call();
  } catch (error) {
    const notAccepted = error instanceof ProviderRejectedError || error instanceof ProviderNotSentError;
    const status = notAccepted ? "failed" : "unknown";
    const receiptStatus = isMonitorRequest(req.purpose) ? "failed" : status;
    // "unknown": the request may have reached the provider (timeout, reset). Preserve its attempt.
    const message = (notAccepted ? error.message : String(error)).slice(0, 2000);
    await database.begin(async (tx) => {
      await tx`UPDATE receipts SET status = ${receiptStatus}, error = ${message}, updated_at = now() WHERE id = ${receiptId}`;
      await tx`UPDATE receipt_attempts SET status = ${status}, error = ${message}, latency_ms = ${Date.now() - started}, finished_at = now() WHERE id = ${attemptId}`;
    });
    if (notAccepted) error.receiptId = receiptId;
    // The first transport failure needs the same durable identity as a later unknown-result retry.
    if (status === "unknown") throw new ReceiptUnknownError(receiptId, message, { cause: error });
    throw error;
  }

  await database.begin(async (tx) => {
    await tx`
      UPDATE receipts SET
        status = 'received',
        response = ${tx.json((outcome.response ?? null) as never)},
        request_id = ${outcome.requestId ?? null},
        usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null},
        currency = ${outcome.cost?.currency ?? null},
        cost_basis = ${outcome.cost?.basis ?? null},
        received_at = now(),
        updated_at = now()
      WHERE id = ${receiptId}`;
    await tx`
      UPDATE receipt_attempts SET
        status = 'received', request_id = ${outcome.requestId ?? null}, usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null}, currency = ${outcome.cost?.currency ?? null}, cost_basis = ${outcome.cost?.basis ?? null},
        latency_ms = ${Date.now() - started}, finished_at = now()
      WHERE id = ${attemptId}`;
  });
  return { receiptId, response: outcome.response, reused: false };
}

async function startAttempt(tx: Db, receiptId: number, attempt: number, req: ReceiptRequest): Promise<number> {
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status) VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending')
    RETURNING id`;
  return row!.id;
}

async function markUnknown(tx: Db, receiptId: number, reason: string, failed = false) {
  await tx`UPDATE receipts SET status = ${failed ? "failed" : "unknown"}, error = ${reason}, updated_at = now() WHERE id = ${receiptId}`;
  await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now() WHERE receipt_id = ${receiptId} AND status = 'pending'`;
}

/**
 * Placeholders left behind by a process that stopped mid-request (crash, kill) become "unknown", so
 * they are released like any other unknown outcome even when nothing retries them.
 */
export async function markStalePendingReceipts(): Promise<number> {
  const reason = "placeholder went stale without a recorded result";
  return sql.begin(async (tx) => {
    // Recheck status and age when the row lock is acquired: a response may commit while we wait.
    const stale = await tx<{ id: number }[]>`
      UPDATE receipts SET status = CASE WHEN purpose ~ ${MONITOR_PURPOSE_PATTERN} THEN 'failed' ELSE 'unknown' END,
        error = ${reason}, updated_at = now()
      WHERE status = 'pending' AND updated_at < ${new Date(Date.now() - PENDING_STALE_MS)} RETURNING id`;
    if (stale.length) {
      await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now()
               WHERE receipt_id IN ${tx(stale.map((r) => r.id))} AND status = 'pending'`;
    }
    return stale.length;
  });
}

/**
 * Releases an unknown receipt: marked failed, so the next attempt of its request calls again (who
 * releases and when: operations/recover.ts). Null when the receipt is not, or no longer, unknown.
 */
export async function releaseUnknownReceipt(db: Db, id: number, error: string): Promise<{ subject: string | null; purpose: string } | null> {
  const [released] = await db<{ subject: string | null; purpose: string }[]>`
    UPDATE receipts SET status = 'failed', error = ${error}, updated_at = now()
    WHERE id = ${id} AND status = 'unknown' AND purpose !~ ${MONITOR_PURPOSE_PATTERN} RETURNING subject, purpose`;
  if (released) await db`UPDATE receipt_attempts SET status = 'failed', error = ${error} WHERE receipt_id = ${id} AND status = 'unknown'`;
  return released ?? null;
}

export async function completeReceipt(db: Db, receiptId: number): Promise<void> {
  await db`UPDATE receipts SET status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now() WHERE id = ${receiptId}`;
}

/** Marks a received response that could not be used (e.g. unparsable) so a fresh attempt can be made. */
export async function rejectReceivedResponse(receiptId: number, reason: string, db: Db = sql): Promise<void> {
  await db`UPDATE receipts SET status = 'failed', error = ${reason.slice(0, 2000)}, updated_at = now() WHERE id = ${receiptId}`;
}
