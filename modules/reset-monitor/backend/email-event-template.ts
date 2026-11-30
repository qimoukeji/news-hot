import type { PublicTime } from "../public-v2.ts";
import type { ResetAlert } from "./alert-types.ts";
import { formatAlertTime } from "./alert-types.ts";
import { platformLabel } from "./alert-types.ts";
import { escapeHtml } from "./alert-http.ts";

const actions: Record<ResetAlert["action"], string> = {
  created: "New event", updated: "Event updated", withdrawn: "Event withdrawn", restored: "Event restored",
};
function timestamp(value: string): string { return `${formatAlertTime(value)} UTC`; }
function eventTime(value: PublicTime): string {
  if (value.kind === "range") return `${timestamp(value.from)} – ${timestamp(value.through)}`;
  return `${value.kind === "deadline" ? "Before " : ""}${timestamp(value.at)}`;
}

/** Inline styles and presentation tables keep event emails independent of website CSS. */
export function emailEventTemplate(payload: ResetAlert, origin: string) {
  const platform = platformLabel(payload.platform);
  const action = actions[payload.action];
  const title = payload.event?.title.en ?? action;
  const updateTitle = payload.event?.updates[0].title.en;
  const summary = payload.event
    ? payload.event.updates[0].summary?.en ?? payload.event.summary?.en ?? ""
    : `Event ${payload.eventId} has been withdrawn.`;
  const times = payload.event
    ? [["Event time", eventTime(payload.event.time)], ["Latest update", timestamp(payload.event.updates[0].publishedAt)]]
    : [["Notice time", timestamp(payload.occurredAt)]];
  const url = `${origin}/${payload.platform}`;
  const subject = `${platform} · ${title.replace(/\s+/g, " ").trim()}`;
  const unsubscribe = "{{{RESEND_UNSUBSCRIBE_URL}}}";
  const text = [
    `${platform} · ${action}`, title, updateTitle, summary,
    times.map(([label, value]) => `${label}: ${value}`).join("\n"),
    `View ${platform} events: ${url}`,
    `You received this email because you subscribed to ${platform} event updates.`,
    `Manage preferences or unsubscribe: ${unsubscribe}`,
  ].filter(Boolean).join("\n\n");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(subject)}</title>
  <style>@media only screen and (max-width:480px){.event-card{padding:24px 20px!important}.event-title{font-size:26px!important}}</style>
</head>
<body style="margin:0;padding:0;background-color:#FFFFFF;color:#2C261F;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%">
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${escapeHtml(summary.slice(0, 180) || `${platform} · ${action}`)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#FFFFFF">
    <tr><td align="center" style="padding:32px 16px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px">
        <tr><td class="event-card" bgcolor="#FFFFFF" style="padding:32px;border:2px solid #30281F;border-radius:14px;background-color:#FFFFFF;overflow-wrap:anywhere">
          <p style="margin:0 0 16px;color:#786E60;font-size:12px;line-height:1.6;font-weight:700;letter-spacing:0.5px">${escapeHtml(platform)} &nbsp;·&nbsp; ${escapeHtml(action)}</p>
          <h1 class="event-title" style="margin:0 0 20px;font-size:30px;line-height:1.3;font-weight:700;letter-spacing:-0.5px;overflow-wrap:anywhere">${escapeHtml(title)}</h1>
          ${updateTitle ? `<p style="margin:0 0 12px;color:#574F42;font-size:15px;line-height:1.8;font-weight:700;overflow-wrap:anywhere">${escapeHtml(updateTitle)}</p>` : ""}
          ${summary ? `<p style="margin:0 0 24px;color:#574F42;font-size:15px;line-height:1.8;overflow-wrap:anywhere">${escapeHtml(summary).replaceAll("\n", "<br>")}</p>` : ""}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border-top:1px solid #30281F;border-bottom:1px solid #30281F">
            ${times.map(([label, value]) => `<tr><td style="padding:12px 12px 12px 0;color:#786E60;font-size:12px;line-height:1.7;vertical-align:top;width:100px">${label}</td><td style="padding:12px 0;color:#574F42;font-size:13px;line-height:1.7;vertical-align:top">${escapeHtml(value)}</td></tr>`).join("\n")}
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0">
            <tr><td align="center" bgcolor="#2C261F" style="border:2px solid #30281F;border-radius:8px;background-color:#2C261F;mso-padding-alt:14px 24px">
              <a href="${escapeHtml(url)}" style="display:inline-block;padding:14px 24px;color:#FFFFFF;font-size:15px;line-height:20px;font-weight:700;text-align:center;text-decoration:none">View ${escapeHtml(platform)} events</a>
            </td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:20px 4px 0;color:#786E60;font-size:12px;line-height:1.8">
          <p style="margin:0 0 8px">You received this email because you subscribed to ${escapeHtml(platform)} event updates.</p>
          <a href="${unsubscribe}" style="color:#786E60;text-decoration:underline">Manage preferences or unsubscribe</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject, html, text };
}
