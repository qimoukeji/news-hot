import { config, credential, isProduction } from "@aihot/backend/config";
import { sha256, stableJson } from "@aihot/backend/lib/ids";

export type AlertChannel = "email" | "telegram";
export type PublicAlertConfig = { email: Record<string, true>; telegram: Record<string, string> };
const setting = (name: string) => credential("integrations", name)?.trim();
const platformSettings: Readonly<Record<string, { topic: string; channel: string; url: string } | undefined>> = {
  codex: { topic: "RESEND_TOPIC_CODEX", channel: "TELEGRAM_CHANNEL_CODEX", url: "TELEGRAM_URL_CODEX" },
  "claude-code": { topic: "RESEND_TOPIC_CLAUDE", channel: "TELEGRAM_CHANNEL_CLAUDE", url: "TELEGRAM_URL_CLAUDE" },
  grok: { topic: "RESEND_TOPIC_GROK", channel: "TELEGRAM_CHANNEL_GROK", url: "TELEGRAM_URL_GROK" },
  gemini: { topic: "RESEND_TOPIC_GEMINI", channel: "TELEGRAM_CHANNEL_GEMINI", url: "TELEGRAM_URL_GEMINI" },
};

export function alertOrigin(raw: string | undefined) {
  try {
    const url = new URL(raw ?? "");
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    if (url.protocol === "https:" || !isProduction && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
  } catch { /* An invalid URL keeps the affected integration disabled. */ }
  return null;
}

export function readAlertConfig() {
  const origin = alertOrigin(config.siteUrl);
  const whenReset = alertOrigin(setting("WHEN_RESET_SITE_URL") ?? "https://www.whenreset.news");
  const apiKey = setting("RESEND_API_KEY"), from = setting("RESEND_FROM"), segmentId = setting("RESEND_SEGMENT_ID");
  const linkSecret = setting("NOTIFICATION_LINK_SECRET");
  const mail = process.env.RESEND_PUSH_ENABLED === "true" && apiKey && from && segmentId ? { apiKey, from, segmentId } : null;
  const telegramToken = process.env.TELEGRAM_PUSH_ENABLED === "true" ? setting("TELEGRAM_BOT_TOKEN") : null;
  function email(platform: string) {
    const names = platformSettings[platform];
    const topicId = names && setting(names.topic);
    return mail && topicId ? { ...mail, topicId } : null;
  }
  function telegram(platform: string) {
    const names = platformSettings[platform];
    if (!telegramToken || !names) return null;
    const id = setting(names.channel), raw = setting(names.url);
    if (!id || !raw) return null;
    try {
      const url = new URL(raw);
      if (url.origin === "https://t.me" && !url.username && !url.password && url.pathname !== "/") {
        return { id, url: url.href, token: telegramToken };
      }
    } catch { /* Invalid links are not shown or used. */ }
    return null;
  }
  function subscription(platform: string) {
    const settings = email(platform);
    return settings && origin && linkSecret && linkSecret.length >= 32 ? { ...settings, origin, linkSecret } : null;
  }
  function destination(platform: string, channel: AlertChannel) {
    if (!whenReset) return null;
    if (channel === "email") {
      const target = email(platform);
      return target ? sha256(stableJson([whenReset, target.from, target.segmentId, target.topicId])) : null;
    }
    const target = telegram(platform);
    return target ? sha256(stableJson([whenReset, target.id, target.url])) : null;
  }
  return { origin, whenReset, email, subscription, telegram, destination };
}

export function publicAlertConfig(platforms: readonly string[], config = readAlertConfig()): PublicAlertConfig {
  const email: PublicAlertConfig["email"] = {}, telegram: PublicAlertConfig["telegram"] = {};
  for (const platform of platforms) {
    if (config.subscription(platform)) email[platform] = true;
    const channel = config.telegram(platform);
    if (channel) telegram[platform] = channel.url;
  }
  return { email, telegram };
}
