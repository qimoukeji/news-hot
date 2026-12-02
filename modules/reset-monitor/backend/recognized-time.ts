import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { defaultActionTime, type ActionKind } from "../actions.ts";
import { businessTimeSchema, isFutureBusinessTime, utcInstantSchema, type BusinessTime } from "../public-v2.ts";
import { quotedInPost } from "./evidence.ts";

export const utcBusinessTimeSchema = z.discriminatedUnion("kind", [
  businessTimeSchema.options[0].extend({ at: utcInstantSchema }),
  businessTimeSchema.options[1].safeExtend({ from: utcInstantSchema, through: utcInstantSchema }),
  businessTimeSchema.options[2].extend({ at: utcInstantSchema }),
]);

export function recognizedActionTime(
  claim: { action: ActionKind; invalidatesEvent: boolean; time?: unknown; timeExcerpt?: unknown },
  post: { published_at: Date | string; text: string },
): { time: BusinessTime; issue: string | null } {
  const fallback = defaultActionTime(claim.action, post.published_at);
  const excerpt = typeof claim.timeExcerpt === "string" ? claim.timeExcerpt.trim() : "";
  const excerptIssue = claim.timeExcerpt != null && typeof claim.timeExcerpt !== "string"
    ? "动作时间引文格式无效"
    : excerpt && !quotedInPost(excerpt, post.text) ? "时间引文不在原帖中" : null;
  if (claim.time == null) return { time: fallback, issue: excerptIssue };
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
  return { time, issue: null };
}

export function sameBusinessTime(a: BusinessTime, b: BusinessTime): boolean {
  if (a.kind === "range" && b.kind === "range")
    return Temporal.Instant.compare(a.from, b.from) === 0 && Temporal.Instant.compare(a.through, b.through) === 0;
  return a.kind !== "range" && b.kind !== "range" && a.kind === b.kind && Temporal.Instant.compare(a.at, b.at) === 0;
}
