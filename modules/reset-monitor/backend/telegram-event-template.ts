import type { ResetAlert } from "./alert-types.ts";
import { platformLabel } from "./alert-types.ts";
import { escapeHtml } from "./alert-http.ts";

function headline(payload: ResetAlert) {
  const platform = platformLabel(payload.platform);
  if (!payload.event) return `🗑 ${platform} event alert withdrawn`;
  const kind = { direct_reset: "reset", reset_credit: "reset credit", bonus_credit: "bonus credit" }[payload.event.type];
  if (payload.action === "restored") return `♻️ ${platform} ${kind} alert restored`;
  if (payload.event.status === "cancelled") return `❌ ${platform} ${kind} cancelled`;
  const update = payload.event.updates[0];
  if (update.action === "confirm") return update.sources.length
    ? `✅ ${platform} ${kind} confirmed` : `ℹ️ ${platform} ${kind} confirmation recorded`;
  return { announce: `📣 ${platform} ${kind} announced`, progress: `🔄 ${platform} ${kind} update`, amend: `📝 ${platform} ${kind} amended` }[update.action];
}

function clipped(value: string, budget: number) {
  if (value.length <= budget) return value;
  // Telegram entity offsets use UTF-16; never leave half an emoji at the cut.
  let prefix = value.slice(0, budget - 1);
  if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  return prefix + "…";
}

/** A compact alert with a native quote and every original link supplied by the latest action. */
export function telegramEventTemplate(payload: ResetAlert, origin: string) {
  const platform = platformLabel(payload.platform);
  const title = `${platform} Resets Alert`;
  const status = headline(payload);
  const site = new URL(origin);
  const siteLabel = site.hostname.replace(/^www\./, "");
  const page = new URL(`/${payload.platform}`, site).href;
  const update = payload.event?.updates[0];
  const quote = payload.event && update
    ? [...new Set([update.title.en, payload.event.title.en, update.summary?.en ?? payload.event.summary?.en].filter((value): value is string => !!value))].join("\n\n")
    : `Event ${payload.eventId} has been withdrawn.`;
  const sources = update?.sources ?? [];
  const links = sources.map((source, index) => {
    const host = new URL(source.url).hostname.toLowerCase();
    const isX = host === "x.com" || host.endsWith(".x.com") || host === "twitter.com" || host.endsWith(".twitter.com");
    const label = `${isX ? "View on X" : "View original"}${sources.length > 1 ? ` (${index + 1})` : ""}`;
    return { label, html: `<a href="${escapeHtml(source.url)}">${label}</a>` };
  });
  const footer = [...links.map(link => link.html), `Tracked by <a href="${escapeHtml(page)}">${escapeHtml(siteLabel)}</a>`].join(" · ");
  const footerText = [...links.map(link => link.label), `Tracked by ${siteLabel}`].join(" · ");
  const budget = 4096 - title.length - status.length - footerText.length - 6;
  if (budget < 1) throw new Error("Telegram source links exceed the message limit");
  return {
    text: `<b>${escapeHtml(title)}</b>\n<b>${escapeHtml(status)}</b>\n\n<blockquote>${escapeHtml(clipped(quote, budget))}</blockquote>\n\n${footer}`,
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true },
  };
}
