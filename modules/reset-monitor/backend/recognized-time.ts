import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { defaultActionTime, type ActionKind } from "../actions.ts";
import { businessTimeSchema, isFutureBusinessTime, utcInstantSchema, type BusinessTime } from "../public-v2.ts";
import { quotedInPost, scopeText } from "./evidence.ts";

export const utcBusinessTimeSchema = z.discriminatedUnion("kind", [
  businessTimeSchema.options[0].extend({ at: utcInstantSchema }),
  businessTimeSchema.options[1].safeExtend({ from: utcInstantSchema, through: utcInstantSchema }),
  businessTimeSchema.options[2].extend({ at: utcInstantSchema }),
]);

const endOfDay = /\b(?:EOD|end of (?:the |that )?day)\b|(?:今天|明天|明日|当天|當天|次日|当日|當日)\s*的?\s*(?:结束|結束)|日[终終]/i;
const tomorrow = /\btomorrow\b|明天|明日|次日/i;
const today = /\btoday\b|今天/i;
const explicitClock = /\b\d{1,2}(?::[0-5]\d\b|\s*[ap]\.?(?:m\b|m\.))|\b(?:noon|midnight)\b|\d{1,2}\s*[点點时時]/i;
const zoneOffsets: Record<string, string> = {
  UTC: "UTC", GMT: "UTC", PST: "-08:00", PDT: "-07:00", PT: "America/Los_Angeles", "PACIFIC TIME": "America/Los_Angeles",
  EST: "-05:00", EDT: "-04:00", ET: "America/New_York", "EASTERN TIME": "America/New_York", "北京时间": "Asia/Shanghai", "北京時間": "Asia/Shanghai",
};

function timeZones(text: string): string[] {
  const matches = text.matchAll(/\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b|\b(?:UTC|GMT|PST|PDT|PT|EST|EDT|ET|Pacific time|Eastern time)\b|\b[A-Za-z]+(?:\/[A-Za-z_]+)+\b|北京时间|北京時間/gi);
  const zones = new Set<string>();
  for (const [value, sign, hour, minute] of matches) {
    const zone = sign ? `${sign}${hour!.padStart(2, "0")}:${minute ?? "00"}` : zoneOffsets[value.toUpperCase()] ?? value;
    try { zones.add(Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone).timeZoneId); } catch { /* Unrecognized identifier. */ }
  }
  return [...zones];
}

function relativeDeadline(excerpt: string, actionExcerpt: string, publishedAt: Date | string,
  context: readonly string[]): { time?: BusinessTime; issue: string | null } | undefined {
  if (!endOfDay.test(excerpt) && (!endOfDay.test(actionExcerpt) || explicitClock.test(excerpt))) return;
  const dayText = tomorrow.test(excerpt) || today.test(excerpt) ? excerpt : actionExcerpt;
  if (tomorrow.test(dayText) === today.test(dayText) || /\b(?:yesterday|day after tomorrow)\b|昨天|后天|後天/i.test(dayText)) return;
  const explicit = timeZones(excerpt);
  if (!explicit.length) explicit.push(...timeZones(actionExcerpt));
  const zones = explicit.length ? explicit : [...new Set(context.flatMap(text => timeZones(scopeText(text))))];
  if (zones.length > 1) return { issue: "截止时间的时区依据冲突" };
  const instant = Temporal.Instant.from(publishedAt instanceof Date ? publishedAt.toISOString() : publishedAt);
  const local = instant.toZonedDateTimeISO(zones[0] ?? "UTC");
  const date = local.toPlainDate().add({ days: tomorrow.test(dayText) ? 1 : 0 });
  const at = date.toZonedDateTime({ timeZone: local.timeZoneId, plainTime: "23:59:59" }).toInstant().toString();
  return { time: { kind: "deadline", at }, issue: null };
}

export function recognizedActionTime(
  claim: { action: ActionKind; invalidatesEvent: boolean; excerpt?: string; time?: unknown; timeExcerpt?: unknown },
  post: { published_at: Date | string; text: string },
  context: readonly string[] = [],
): { time: BusinessTime; issue: string | null } {
  const fallback = defaultActionTime(claim.action, post.published_at);
  const excerpt = typeof claim.timeExcerpt === "string" ? claim.timeExcerpt.trim() : "";
  const excerptIssue = claim.timeExcerpt != null && typeof claim.timeExcerpt !== "string"
    ? "动作时间引文格式无效"
    : excerpt && !quotedInPost(excerpt, post.text) ? "时间引文不在原帖中" : null;
  const actionExcerpt = claim.excerpt && quotedInPost(claim.excerpt, post.text) && quotedInPost(excerpt, claim.excerpt)
    ? scopeText(claim.excerpt) : "";
  const deadline = claim.action === "announce" && excerpt && !excerptIssue
    ? relativeDeadline(scopeText(excerpt), actionExcerpt || scopeText(excerpt), post.published_at, context) : undefined;
  if (deadline?.time) return { time: deadline.time, issue: null };
  if (claim.time == null) return { time: fallback, issue: excerptIssue ?? deadline?.issue ?? null };
  const parsed = utcBusinessTimeSchema.safeParse(claim.time);
  if (!parsed.success) return { time: fallback, issue: "动作时间格式无效" };
  const time = parsed.data;
  if (claim.action === "confirm" && time.kind !== "instant")
    return { time: fallback, issue: "确认需要明确的实际生效时刻" };
  if (excerptIssue || !excerpt) return { time, issue: excerptIssue ?? "动作时间缺少原文引文" };
  if (claim.action === "confirm" || claim.action === "progress" || claim.invalidatesEvent) {
    const publishedAt = post.published_at instanceof Date ? post.published_at.toISOString() : post.published_at;
    if (isFutureBusinessTime(time, publishedAt)) return { time, issue: "已发生的动作时间晚于发帖时刻" };
  }
  return { time, issue: deadline?.issue ?? null };
}

export function sameBusinessTime(a: BusinessTime, b: BusinessTime): boolean {
  if (a.kind === "range" && b.kind === "range")
    return Temporal.Instant.compare(a.from, b.from) === 0 && Temporal.Instant.compare(a.through, b.through) === 0;
  return a.kind !== "range" && b.kind !== "range" && a.kind === b.kind && Temporal.Instant.compare(a.at, b.at) === 0;
}
