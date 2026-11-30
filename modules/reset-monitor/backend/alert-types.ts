import type { ResetEvent } from "../public-v2.ts";

export interface ResetAlert {
  id: string;
  occurredAt: string;
  platform: string;
  eventId: string;
  revision: number;
  action: "created" | "updated" | "withdrawn" | "restored";
  event: ResetEvent | null;
}

const labels = new Map([["codex", "Codex"], ["claude-code", "Claude Code"], ["grok", "Grok"], ["gemini", "Gemini"]]);
export const platformLabel = (platform: string) => labels.get(platform) ?? platform;

const englishUtc = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
export function formatAlertTime(value: string) {
  const parts = englishUtc.formatToParts(new Date(value));
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  return `${part("month")} ${part("day")} ${part("hour")}:${part("minute")}`;
}
