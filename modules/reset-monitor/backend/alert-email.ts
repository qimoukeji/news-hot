import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { sql } from "@aihot/backend/db";
import { paidRequest, completeReceipt } from "@aihot/backend/providers/receipts";
import { type readAlertConfig } from "./alert-config.ts";
import { AlertProviderError, ensureResendBudget, requestAlertProvider, type AlertTransport } from "./alert-http.ts";
import { emailConfirmationTemplate } from "./email-confirmation-template.ts";

export const emailInput = z.strictObject({ email: z.string().trim().pipe(z.email().max(254)), platforms: z.tuple([z.string().regex(/^[a-z][a-z0-9-]*$/)]) });
const signedInput = emailInput.extend({ expires: z.number().int() });
type EmailInput = z.infer<typeof emailInput>;
type Settings = NonNullable<ReturnType<ReturnType<typeof readAlertConfig>["subscription"]>>;
const purpose = Buffer.from("news-hot:reset-alerts:confirm:v1");
const encryptionKey = (secret: string) => createHash("sha256").update(secret).digest();
const minute = 60_000, day = 24 * 60 * minute, cooldown = 10 * minute;

export class ConfirmationLimited extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super("Email request limited");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function createEmailToken(input: EmailInput, secret: string, now = Date.now()) {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), nonce);
  cipher.setAAD(purpose);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ...input, expires: now + 30 * minute }), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
}

export function readEmailToken(token: string, secret: string, now = Date.now()): EmailInput | null {
  try {
    if (!/^[A-Za-z0-9_-]{40,2048}$/.test(token)) return null;
    const bytes = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), bytes.subarray(0, 12));
    decipher.setAAD(purpose);
    decipher.setAuthTag(bytes.subarray(12, 28));
    const input = signedInput.parse(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")));
    return input.expires > now && input.expires <= now + 30 * minute ? { email: input.email, platforms: input.platforms } : null;
  } catch { return null; }
}

async function reserveConfirmation(recipient: string, now: number) {
  await sql.begin(async db => {
    await db`SELECT pg_advisory_xact_lock(hashtext('reset-alert:confirmation-limit'))`;
    const [row] = await db<{ value: { at: number; recipient: string }[] }[]>`SELECT value FROM monitor_state
      WHERE monitor_id='reset-alerts' AND key='reset-alert:confirmation-limit'`;
    const attempts = (row?.value ?? []).filter(item => item.at + day > now);
    const recent = attempts.filter(item => item.at + minute > now);
    const last = attempts.findLast(item => item.recipient === recipient)?.at;
    const retryAt = Math.max(last === undefined ? now : last + cooldown,
      recent.length >= 10 ? recent[0]!.at + minute : now, attempts.length >= 100 ? attempts[0]!.at + day : now);
    if (retryAt > now) throw new ConfirmationLimited(Math.ceil((retryAt - now) / 1000));
    attempts.push({ at: now, recipient });
    await db`INSERT INTO monitor_state(monitor_id,key,value) VALUES('reset-alerts','reset-alert:confirmation-limit',${db.json(attempts)})
      ON CONFLICT(monitor_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
  });
}

export async function requestConfirmation(input: EmailInput, settings: Settings, request = requestAlertProvider, now = Date.now()) {
  const recipient = createHmac("sha256", settings.linkSecret).update("reset-alert:recipient:v1\0").update(input.email.toLowerCase()).digest("hex");
  await reserveConfirmation(recipient, now);
  const bucket = Math.floor(now / cooldown);
  const token = createEmailToken(input, settings.linkSecret, now);
  const url = `${settings.origin}/reset-alerts/email/confirm#token=${token}`;
  const mail = emailConfirmationTemplate({ platforms: input.platforms, url, origin: settings.origin });
  await ensureResendBudget("resend-confirmation");
  try {
    const receipt = await paidRequest({ service: "resend-confirmation", purpose: "reset_alert.confirmation", identity: { recipient, bucket } }, async () => {
      const result = await request("https://api.resend.com/emails", { method: "POST", headers: {
        Authorization: `Bearer ${settings.apiKey}`, "Idempotency-Key": `reset-alert-confirm/v1/${bucket}/${recipient}`,
      }, body: { from: settings.from, to: [input.email], ...mail } });
      return { response: z.object({ id: z.string().min(1) }).parse(result) };
    });
    await completeReceipt(sql, receipt.receiptId);
  } catch (error) {
    if (error instanceof AlertProviderError && error.status === 409) throw new ConfirmationLimited(cooldown / 1000);
    throw error;
  }
}

export async function confirmSubscription(input: EmailInput, settings: Settings, request: AlertTransport = requestAlertProvider) {
  const headers = { Authorization: `Bearer ${settings.apiKey}` };
  const contacts = "https://api.resend.com/contacts";
  const schema = z.object({ id: z.string().min(1), unsubscribed: z.boolean().optional() });
  let contact: z.infer<typeof schema>;
  try {
    contact = schema.parse(await request(`${contacts}/${encodeURIComponent(input.email)}`, { headers }));
  } catch (error) {
    if (!(error instanceof AlertProviderError) || error.status !== 404) throw error;
    contact = schema.parse(await request(contacts, { method: "POST", headers, body: { email: input.email } }));
  }
  if (contact.unsubscribed) return false;
  const path = `${contacts}/${encodeURIComponent(contact.id)}`;
  await request(`${path}/segments/${encodeURIComponent(settings.segmentId)}`, { method: "POST", headers, body: {} });
  await request(`${path}/topics`, { method: "PATCH", headers, body: [{ id: settings.topicId, subscription: "opt_in" }] });
  return true;
}
