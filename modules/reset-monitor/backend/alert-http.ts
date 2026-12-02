import { guardedFetch, telegramApiOrigin } from "@aihot/backend/lib/http-fetch";
import { ProviderRejectedError } from "@aihot/backend/providers/receipts";
import { sql } from "@aihot/backend/db";

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!);

export class AlertProviderError extends ProviderRejectedError {
  constructor(status: number) { super(`Notification provider HTTP ${status}`, status, false); }
}

export type AlertTransport = (url: string, options: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<unknown>;

export async function ensureResendBudget(service: "resend-confirmation" | "resend-broadcast") {
  const confirmation = service === "resend-confirmation";
  await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day,note)
    VALUES(${service},10,100,${confirmation ? 100 : 200},${confirmation ? "额度提醒确认邮件" : "额度事件邮件广播"})
    ON CONFLICT(service) DO NOTHING`;
}

export const requestAlertProvider: AlertTransport = async (url, options) => {
  let response;
  try {
    response = await guardedFetch(url, { method: options.method ?? "GET", maxRedirects: 0, timeoutMs: 5_000,
      maxBytes: 128 * 1024, allowPrivateNetwork: false, route: new URL(url).origin === telegramApiOrigin ? "telegram" : "egress",
      headers: { "content-type": "application/json", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  } catch { throw new Error("Notification provider connection failed"); }
  if (response.status < 200 || response.status >= 300) throw new AlertProviderError(response.status);
  try { return JSON.parse(response.text()) as unknown; }
  catch { throw new Error("Notification provider returned an invalid response"); }
};
