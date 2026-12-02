import { SITE } from "@aihot/site";
import { platformLabel } from "./alert-types.ts";
import { escapeHtml } from "./alert-http.ts";

/** Self-contained email styles; neutral surfaces with the site's ink and outlines. */
export function emailConfirmationTemplate(input: { platforms: readonly string[]; url: string; origin: string }) {
  const names = input.platforms.map(platform => platformLabel(platform)).join(", ");
  const url = escapeHtml(input.url), origin = escapeHtml(input.origin), platforms = escapeHtml(names);
  const siteName = escapeHtml(SITE.name);
  const subject = `Confirm your ${SITE.name} subscription`;
  const text = [
    "Confirm your subscription",
    `You requested email updates for ${names} from ${SITE.name}.`,
    "To finish subscribing, open the confirmation page and select Confirm subscriptions.",
    `Confirm subscription: ${input.url}`,
    "This link expires in 30 minutes.",
    "If you did not request this subscription, no action is needed. Your subscriptions will stay as they are.",
    input.origin,
  ].join("\n\n");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(subject)}</title>
  <style>@media only screen and (max-width:480px){.email-card{padding:24px 20px!important}.email-title{font-size:26px!important}}</style>
</head>
<body style="margin:0;padding:0;background-color:#FFFFFF;color:#2C261F;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%">
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">Verify your email to receive ${platforms} updates. This link expires in 30 minutes.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#FFFFFF">
    <tr><td align="center" style="padding:32px 16px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px">
        <tr><td class="email-card" bgcolor="#FFFFFF" style="padding:32px;border:2px solid #30281F;border-radius:14px;background-color:#FFFFFF">
          <h1 class="email-title" style="margin:0 0 20px;font-size:30px;line-height:1.2;font-weight:700;letter-spacing:-0.5px">Confirm your subscription</h1>
          <p style="margin:0 0 16px;color:#574F42;font-size:15px;line-height:1.7">You requested email updates for <strong style="color:#2C261F">${platforms}</strong> from ${siteName}.</p>
          <p style="margin:0 0 24px;color:#574F42;font-size:15px;line-height:1.7">To finish subscribing, open the confirmation page and select <strong style="color:#2C261F">Confirm subscriptions</strong>.</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0">
            <tr><td align="center" bgcolor="#2C261F" style="border:2px solid #30281F;border-radius:8px;background-color:#2C261F;mso-padding-alt:14px 24px">
              <a href="${url}" style="display:inline-block;padding:14px 24px;color:#FFFFFF;font-size:15px;line-height:20px;font-weight:700;text-align:center;text-decoration:none">Confirm subscription</a>
            </td></tr>
          </table>
          <p style="margin:16px 0 24px;color:#574F42;font-size:13px;line-height:1.6">This link expires in <strong>30 minutes</strong>.</p>
          <p style="margin:0;padding-top:20px;border-top:1px solid #30281F;color:#786E60;font-size:12px;line-height:1.7">If the button does not work, copy and paste this link into your browser:</p>
          <p style="margin:8px 0 0;font-size:12px;line-height:1.7;word-break:break-all;overflow-wrap:anywhere"><a href="${url}" style="color:#574F42;text-decoration:underline;word-break:break-all;overflow-wrap:anywhere">${url}</a></p>
        </td></tr>
        <tr><td style="padding:20px 4px 0;color:#786E60;font-size:12px;line-height:1.7">
          <p style="margin:0 0 12px">If you did not request this subscription, no action is needed. Your subscriptions will stay as they are.</p>
          <a href="${origin}" style="color:#786E60;text-decoration:underline">${siteName}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject, html, text };
}
