import type { ContextInput, Proposition } from "./recognize.ts";

/** Literal excerpts are compared without typography and whitespace differences. */
export function quotedInPost(excerpt: string, post: string): boolean {
  const loose = (text: string) => ` ${text.normalize("NFKC").toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const parts = excerpt.split(/…|\.\.\./).map(loose).filter(part => part.trim());
  return parts.length > 0 && parts.every(part => loose(post).includes(part));
}

export type TextSpan = { start: number; end: number };

export function scopeText(text: string): string {
  return text.normalize("NFKC").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/https?:\/\/[^\s<>"']+/gi, url => " ".repeat(url.length));
}

export function literalPattern(text: string): string {
  return text.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
}

// English catalog names can touch Chinese or Japanese prose without a space.
export const scopeWordChars = "\\p{Script=Latin}\\p{Script=Cyrillic}\\p{N}\\p{M}_";

export function literalScopeSpans(excerpt: string, source: string): TextSpan[] {
  const pattern = literalPattern(scopeText(excerpt));
  if (!pattern) return [];
  return [...source.matchAll(new RegExp(`(?<![${scopeWordChars}])${pattern}(?![${scopeWordChars}])`, "giu"))]
    .map(match => ({ start: match.index, end: match.index + match[0].length }));
}

/** Scope quotes may compose literal spans, but may not discard symbols within them. */
export function scopeQuoteSpans(excerpt: string, source: string): TextSpan[] {
  const parts = excerpt.split(/[…;；]|\.\.\./).map(part => literalScopeSpans(part, source));
  return parts.every(part => part.length) ? parts.flat() : [];
}

export function quotedScopeInPost(excerpt: string, post: string): boolean {
  return scopeQuoteSpans(excerpt, scopeText(post)).length > 0;
}

/** Read literal counters only; the recognizer must still establish their event and meaning. */
export function bankedRoundCounts(excerpt: string): { completed: number; total: number } | null {
  const match = /\bbanked\s+(\d+)\s*\/\s*(\d+)\b/i.exec(excerpt);
  if (!match) return null;
  const completed = Number(match[1]), total = Number(match[2]);
  return Number.isSafeInteger(completed) && Number.isSafeInteger(total) ? { completed, total } : null;
}

const reset = /\b(reset(?:s|ting)?|banked|usage limits?|rate limits?)\b|重置/i;
const answer = /^(?:@\w+\s+)*(?:yes|yep|yeah|indeed|absolutely|definitely|ok(?:ay)?[, ]+fine|of course|will do)\b/i;

const futureAction = /(?:\b(?:will|shall|going to|plans? to|scheduled to)\b|'ll)\s+(?:be\s+)?(?:reset(?:ting)?|restor(?:e|ed|ing)|grant(?:ed|ing)?|issu(?:e|ed|ing)|giv(?:e|en|ing)|load(?:ed|ing)?|add(?:ed|ing)?|propagat(?:e|ed|ing)|receiv(?:e|ed|ing)|happen|arrive|land|start|take effect|do)\b/i;
const scheduledAction = /\b(?:reset|grant|issuance|rollout)\b.*\b(?:(?:is|are|was|were|has been|have been) scheduled|(?:is|are|will be) (?:tomorrow|next (?:week|month)))\b|(?:将于|將於|即将|即將|计划|計劃|预计|預計|明天(?:会|會|将|將)).*(?:重置|发放|發放|恢复|恢復)/i;
const completion = /\b(?:done|complete[ds]?|reset|restored|granted|issued|given|loaded|added|received|landed|available|propagated|banked)\b|已(?:完成|生效|重置|发放|發放|恢复|恢復)/i;

/** A mismatched action ID can be repaired only for a literal completion statement. */
export function explicitConfirmation(excerpt: string, post: string): boolean {
  if (!excerpt.trim() || !quotedInPost(excerpt, post)) return false;
  return (scopeText(post).match(/[^\r\n.!?;。！？；]+[.!?;。！？；]?/g) ?? []).some(sentence =>
    !/[?？]/.test(sentence) && sentence.split(/\b(?:but|and)\b/i).some(clause =>
      clause.trim() && quotedInPost(clause, excerpt)
      && !/\b(?:not|never|if|unless|maybe|may|might|could|should|will|soon|tomorrow)\b|尚未|还未|還未|如果|可能/i.test(clause)
      && /^\s*done\s*[.!。！]?\s*$|\b(?:all done|we just reset|(?:is|are|was|were|has been|have been) (?:now |fully |already )?(?:done|complete[ds]?|reset|restored|granted|issued|loaded|propagated))\b|已(?:完成|生效|重置|发放|發放|恢复|恢復)/i.test(clause)));
}

/** Check the source clause around a quote, including a future tense omitted by the model. */
export function prospectiveConfirmation(excerpt: string, post: string): boolean {
  const clauses = scopeText(post).split(/[\r\n.!?;。！？；]+|\b(?:but|and)\b/i).filter(clause => clause.trim());
  const isProspective = (clause: string) => futureAction.test(clause) || scheduledAction.test(clause);
  const quoted = clauses.filter(clause => quotedInPost(excerpt, clause));
  if (quoted.length) return quoted.every(isProspective);
  // A missing or combined quote must not hide a plan-only source or suppress an independent completion.
  return clauses.some(isProspective) && !clauses.some(clause => !isProspective(clause) && completion.test(clause));
}

/** Only the outer source can assert an action; embedded quotes may identify its explicit object. */
export function actionEvidence(proposition: Proposition, context: ContextInput[], earlier: Proposition[] = []): "action" | "related" | "review" {
  const p = proposition, quote = p.excerpt;
  if (!p.real || ["explanation", "policy", "uncertain"].includes(p.role ?? "") || /\b(?:maybe|perhaps|surprise)\b/i.test(quote)) return "related";
  if (p.action === "announce" && /^(?:@\w+\s+)*(?:if|unless)\b|\beither\b[^.]*\bor\b/i.test(quote.trim())) return "related";
  if (p.kind === "bonus_credit") {
    const reward = /\b(?:bonus|reward|promotional|one[ -]time)\s+(?:usage\s+)?credits?\b|奖励额度|獎勵額度/i;
    const action = /\b(?:claim(?:ing|s)?|reopen(?:ed|s)?|restor(?:ed|e)|reinstated|back on|grant(?:ed|ing)?|giv(?:e|en|ing)|get|gets|receive[ds]?|available|opens?|offer(?:ing)?|will|added|redeem|closed|ended|expired|cancelled|canceled)\b|领取|領取|发放|發放|开放|关闭|到期|取消|恢复安排|恢復安排/i;
    if (reward.test(quote) && action.test(quote)) return "action";
    if (p.eventId && ["amend", "progress"].includes(p.action) && action.test(quote)) return "action";
    return "review";
  }
  if (p.action === "announce" && !reset.test(quote)) {
    if (p.eventId && /\b(?:land(?:s|ing)?|arriv(?:e|es|ing)|will|coming|by)\b|将于|將於|生效/i.test(quote)) return "action";
    if (/\banother one\b/i.test(quote) && /\b(?:will|coming|lands?)\b/i.test(quote)
      && earlier.some(prior => prior.real && prior.kind === p.kind && (prior.action === "confirm" || reset.test(prior.excerpt)))) return "action";
    const quotedReset = context.some(source => reset.test(source.text));
    return quotedReset && answer.test(quote.trim()) && quote.length <= 100 ? "action" : "related";
  }
  return "action";
}
