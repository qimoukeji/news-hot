import { randomUUID } from "node:crypto";
import { sql, type Db } from "@aihot/backend/db";
import { completeReceipt } from "@aihot/backend/providers/receipts";
import { monitor, isAuthor } from "./context.ts";
import { sourcePost, loadActionInput, saveAcceptedPost, markPostReview, markPostFailure, StalePostWork, lockActionRecords, rowVersion, type ActionDraft, type EventWrite } from "./action-store.ts";
import { actionEvidence, quotedInPost, bankedRoundCounts, explicitConfirmation, prospectiveConfirmation } from "./evidence.ts";
export { quotedInPost } from "./evidence.ts";
import { recognizedScope } from "./recognition-scope.ts";
import { relatedContextEvents, uniqueContextEvent, uniqueRoundContextEvent } from "./context-association.ts";
import { currentUnsourcedConfirmation, defaultActionTime, reduceEvent, type ActionKind, type ActionInput, type SourcePostRow } from "../actions.ts";
import { isFutureBusinessTime } from "../public-v2.ts";
import { recognizedActionTime, sameBusinessTime } from "./recognized-time.ts";
import { actionRecognitionSchema, type ActionRecognition, type ActionRecognitionBody, type Proposition, type ThreadRecognition } from "./recognize.ts";
import { postContext, needsReplyContext } from "./post-context.ts";

export interface Applied {
  eventIds: string[];
  notify: Array<{ eventId: string; action: ActionKind; postId: string }>;
}

function explicitLifecycle(claim: ActionRecognition["actions"][number]) {
  if (!claim.invalidatesEvent) return true;
  if (claim.invalidatesEvent && claim.action !== "amend") return false;
  return (claim.excerpt.match(/[^.!?。！？]+[.!?。！？]?/g) ?? []).some(sentence =>
    !/\?|\？|\b(?:if|unless|will|soon|tomorrow|might|maybe|not|never|my|your)\b|如果|尚未|还未|我的|你的/i.test(sentence)
    && /\b(?:cancelled|canceled|withdrawn|scrapped|no (?:reset|credits?)|won['’]t (?:reset|grant|issue))\b|取消|撤回|不再发放|不再發放/i.test(sentence));
}

/** All accepted state changes enter through an action with this post as evidence. */
export async function applyRecognition(postId: string, recognition: ActionRecognition, expectedVersion: string): Promise<Applied> {
  return applyRecognitionBody(postId, recognition, expectedVersion, recognition.receiptId);
}

/** Browser-sourced claims use the same action rules without a paid receipt. */
export async function applyOfflineRecognition(postId: string, body: unknown, expectedVersion: string): Promise<Applied> {
  return applyRecognitionBody(postId, actionRecognitionSchema.parse(body), expectedVersion, null);
}

/** One model response is committed with all of its target posts and exact input revisions. */
export async function applyRecognitionGroup(targets: SourcePostRow[], context: SourcePostRow[], baseline: ActionInput, recognition: ThreadRecognition,
  options: { db?: Db; preserveReceipt?: boolean } = {}): Promise<Applied> {
  const targetIds = new Set(targets.map(post => post.id));
  const failedPosts = recognition.failedPosts ?? [];
  const returned = [...recognition.posts.map(post => post.postId), ...failedPosts.map(post => post.postId)];
  if (returned.length !== targetIds.size || new Set(returned).size !== targetIds.size || returned.some(id => !targetIds.has(id)))
    throw Object.assign(new Error("识别组目标不完整"), { statusCode: 400 });
  if (options.preserveReceipt) for (const post of recognition.posts) for (const claim of post.actions) {
    if (claim.eventId && !baseline.events.some(event => event.id === claim.eventId)
      || claim.existingActionId && !baseline.actions.some(action => action.id === claim.existingActionId)
        && !targets.slice(0, targets.findIndex(target => target.id === post.postId)).some(target => claim.existingActionId === `source:${target.id}`)) {
      throw Object.assign(new Error("识别结果引用了输入之外的事件或动作"), { statusCode: 400 });
    }
  }
  const save = async (tx: Db) => {
    const relatedIds = new Set(baseline.events.map(event => event.id));
    await lockActionRecords(tx, relatedIds, baseline.actions.map(action => action.id), [...targets, ...context].map(post => post.id));
    const current = await loadActionInput(tx);
    for (const post of [...targets, ...context]) {
      const saved = current.posts.find(row => row.id === post.id);
      if (!saved || rowVersion(saved) !== rowVersion(post)) throw new StalePostWork("识别组来源已变化，忽略过期结果");
    }
    for (const event of baseline.events) {
      if (rowVersion(current.events.find(row => row.id === event.id)) !== rowVersion(event)) throw new StalePostWork("识别组事件已变化");
      if (rowVersion(current.actions.filter(row => row.event_id === event.id)) !== rowVersion(baseline.actions.filter(row => row.event_id === event.id))) throw new StalePostWork("识别组动作已变化");
    }
    const events = new Set<string>(), localEvents = new Map<string, string>(), earlierTargets = new Set<string>();
    for (const post of targets) {
      const result = recognition.posts.find(result => result.postId === post.id);
      if (!result) {
        const failure = failedPosts.find(failed => failed.postId === post.id)!;
        await markPostFailure(post.id, rowVersion(post), recognition.receiptId, tx, failure.reason);
        continue;
      }
      const affected = await applyRecognitionBody(post.id, result, rowVersion(post), recognition.receiptId, tx, localEvents, result.reviewReason,
        !options.preserveReceipt, options.preserveReceipt ? undefined : baseline, earlierTargets);
      earlierTargets.add(post.id);
      for (const id of affected.eventIds) events.add(id);
    }
    if (!options.preserveReceipt) await completeReceipt(tx, recognition.receiptId);
    return { eventIds: [...events], notify: [] };
  };
  return options.db ? save(options.db) : sql.begin(save);
}

async function applyRecognitionBody(postId: string, recognition: ActionRecognitionBody, expectedVersion: string, receiptId: number | null, db: Db = sql, sharedEvents?: Map<string, string>, reviewDetail?: string | null, completePaidReceipt = true, paidBaseline?: ActionInput, earlierTargets?: ReadonlySet<string>): Promise<Applied> {
  const transaction = <T>(run: (tx: Db) => Promise<T>): Promise<T> => db === sql ? sql.begin(run) as Promise<T> : run(db);
  const finish = (db: Db) => receiptId === null || !completePaidReceipt ? Promise.resolve() : completeReceipt(db, receiptId);
  const empty: Applied = { eventIds: [], notify: [] };
  const source = await sourcePost(postId, db);
  const version = expectedVersion;
  if (!source || source.context_only || source.processing_status !== "pending" || source.version !== version) {
    if (db !== sql) throw new StalePostWork("识别组帖子已变化");
    await transaction(finish);
    return empty;
  }
  const post = source;
  if (!post.text?.trim() && !paidBaseline) {
    await transaction(async db => {
      await markPostReview(post.id, "资料不完整：缺少原帖正文", version, receiptId ?? undefined, db, recognition);
      await finish(db);
    });
    return empty;
  }
  const text = post.text ?? "";
  const input = await loadActionInput(db);
  const context = postContext(post, input.posts);
  const directContext = context.filter(source => source.id === post.quoted_post?.id || source.id === post.reply_to?.postId);
  const deadlineContext = (kind: Proposition["kind"]) => directContext.filter(source =>
    source.author.toLowerCase() === post.author.toLowerCase()
    && input.actions.some(action => action.action === "announce" && action.sources.some(ref => ref.postId === source.id)
      && input.events.some(event => event.id === action.event_id && event.type === kind))).map(source => source.text);
  const drafts: ActionDraft[] = [], localEvents = new Map<string, string>(sharedEvents), acceptedClaims: Proposition[] = [], events = new Map<string, EventWrite>();
  const missingReplyContext = needsReplyContext(post, context);
  const reasons: string[] = missingReplyContext ? ["回复缺少可核验的父帖或引用上下文"] : [];
  const blockedPost = !recognition.relevant && recognition.actions.length > 0;
  const standaloneFollowups = new Set<string>();
  const verifiedTimes = new Map<string, ActionDraft["time"] | null>();
  const publication = post.published_at instanceof Date ? post.published_at.toISOString() : post.published_at;
  const confirmationNeedsReview = (excerpt: string, time: ActionDraft["time"]) => {
    if (prospectiveConfirmation(excerpt, text)) reasons.push("原帖只说明未来安排，无法确认已生效");
    else if (isFutureBusinessTime(time, publication)) reasons.push("确认的实际生效时间晚于发帖时刻");
    else return false;
    return true;
  };
  if (paidBaseline && !recognition.relevant && recognition.actions.some(action => action.real)) reasons.push("模型相关性与识别动作不一致");
  if (recognition.needsReview && reviewDetail) reasons.push(reviewDetail);
  function planClaim(original: ActionRecognitionBody["actions"][number]): "accepted" | "review" | "invalid-link" | undefined {
    const claim = structuredClone(original);
    const confirmation = claim.action === "confirm";
    if (confirmation && !claim.real) return;
    const rejectLink = (reason: string) => { reasons.push(reason); return "invalid-link" as const; };
    const earlierSource = claim.existingActionId?.startsWith("source:") && earlierTargets?.has(claim.existingActionId.slice(7))
      ? claim.existingActionId.slice(7) : null;
    if (paidBaseline && (claim.eventId && !paidBaseline.events.some(event => event.id === claim.eventId)
      || claim.existingActionId && !earlierSource && !paidBaseline.actions.some(action => action.id === claim.existingActionId))) {
      return rejectLink("识别结果引用了输入之外的事件或动作");
    }
    if (!confirmation && paidBaseline && claim.kind === "direct_reset" && quotedInPost(claim.excerpt, text)
      && (/\b(?:banked resets?|reset (?:credits?|cards?))\b|重置卡/i.test(claim.excerpt)
        || /\b(?:resets?\b.{0,100}\b(?:redeem|use (?:them|these) anytime)|redeem\b.{0,40}\bresets?)\b/i.test(claim.excerpt))) {
      reasons.push("模型识别为额度重置，但原帖描述可兑换的重置次数"); return;
    }
    const round = bankedRoundCounts(claim.excerpt);
    if (!claim.eventId && claim.action === "announce" && round
      && (recognition.needsReview || round.completed <= 0 || round.completed >= round.total
        || !acceptedClaims.some(prior => prior.action === "confirm" && prior.kind === claim.kind && prior.eventId))) {
      reasons.push("下一轮预告缺少已核验的前轮确认或剩余轮次依据"); return;
    }
    if (claim.localEventKey && localEvents.has(claim.localEventKey) && input.events.some(event => event.id === localEvents.get(claim.localEventKey!))) {
      claim.eventId = localEvents.get(claim.localEventKey)!; claim.localEventKey = null;
    }
    const followup = claim.action !== "announce" || !/\b(?:resets?|banked|quota|credits?|usage|limits?)\b|重置|额度|額度/i.test(claim.excerpt);
    const linkedEvents = confirmation ? relatedContextEvents(post, input) : null;
    const related = linkedEvents ? linkedEvents.filter(event => event.type === claim.kind)
      : followup ? relatedContextEvents(post, input, claim.kind) : [];
    if (linkedEvents?.length && !related.length) return rejectLink("识别目标与原帖上下文关联冲突");
    const roundTarget = related.length > 1 && claim.action === "confirm" && claim.eventId && !recognition.needsReview
      ? uniqueRoundContextEvent(post, input, claim.kind) : null;
    const contextual = followup ? uniqueContextEvent(post, input, claim.kind) ?? roundTarget : null;
    if (related.length > 1 && roundTarget?.id !== claim.eventId) return rejectLink("上下文存在多个可能事件，需人工确定目标");
    if (!claim.eventId && related.length && (!contextual || related.length !== 1)) {
      return rejectLink("上下文关联不唯一或事件已取消、撤回");
    }
    if (claim.eventId && related.length && !related.some(event => event.id === claim.eventId)) {
      return rejectLink("识别目标与原帖上下文关联冲突");
    }
    if (!claim.eventId && contextual) {
      claim.eventId = contextual.id;
      claim.localEventKey = null;
    }
    const target = claim.eventId ? input.events.find(event => event.id === claim.eventId) : undefined;
    if (target && followup && recognition.needsReview && contextual?.id !== target.id) return rejectLink("待复核的已有事件关联缺少唯一原帖关系");
    if (target && claim.action === "announce" && !/\b(?:reset(?:s|ting)?|banked|quota|credits?|usage|limits?)\b|重置|额度|額度/i.test(claim.excerpt) && contextual?.id !== target.id) {
      reasons.push("泛指动作与目标事件缺少唯一可核验的上下文关联"); return;
    }
    if (!monitor().eventKinds.includes(claim.kind)) {
      if (paidBaseline && claim.real) reasons.push("此监控未启用该类型");
      return;
    }
    if (!confirmation) {
      const exclusion = monitor().excludeProposition?.(claim, text, { trustedEventKinds: target ? [target.type] : [] });
      if (exclusion) { if (paidBaseline && claim.real) reasons.push(exclusion); return; }
      const evidence = actionEvidence(claim, context, acceptedClaims);
      if (!claim.real || evidence === "related") return;
      if (evidence !== "action" || !quotedInPost(claim.excerpt, text)) {
        reasons.push("动作缺少本帖明确依据"); return;
      }
      if (!explicitLifecycle(claim)) { reasons.push("活动结果缺少明确整体状态依据"); return; }
    }
    const samePostEvent = claim.localEventKey && localEvents.has(claim.localEventKey);
    if (samePostEvent && events.get(localEvents.get(claim.localEventKey!)!)?.type !== claim.kind) {
      return rejectLink("同帖分组包含不同事件类型");
    }
    if (claim.eventId && (!target || target.withdrawn || target.type !== claim.kind || reduceEvent(target, input)?.status === "cancelled")) {
      return rejectLink("事件关联不存在、已取消或类型冲突");
    }
    if (!confirmation && post.reply_to && target && !/\b(?:reset(?:s|ting)?|banked|quota|credits?|usage|limits?)\b|重置|额度|額度/i.test(claim.excerpt)) {
      const linked = new Set(input.actions.filter(action => action.event_id === target.id).flatMap(action => action.sources.map(source => source.postId)));
      if (!context.some(source => linked.has(source.id))) { reasons.push("泛指回复与目标事件缺少可核验的上下文关联"); return; }
    }
    if (target && monitor().requireCrossAuthorEvidence) {
      const linked = new Set(input.actions.filter(action => action.event_id === target.id).flatMap(action => action.sources.map(source => source.postId)));
      const sources = input.posts.filter(source => linked.has(source.id));
      const explicit = contextual?.id === target.id && sources.some(source => isAuthor(source.author) && context.some(ancestor => ancestor.id === source.id)) || sources.some(source => source.author.toLowerCase() === post.author.toLowerCase()
        || context.some(quote => quote.id === source.id && isAuthor(quote.author) && quote.author.toLowerCase() === source.author.toLowerCase()
          && quote.publishedAt && Date.parse(quote.publishedAt) === new Date(source.published_at).getTime())
        || (text.match(/https?:\/\/[^\s<>"']+/g) ?? []).some(value => {
          try {
            const linked = new URL(value.replace(/[),.;!?]+$/, "")), saved = new URL(source.url);
            return linked.hostname === saved.hostname && linked.pathname.replace(/\/$/, "") === saved.pathname.replace(/\/$/, "");
          } catch { return false; }
        }));
      if (!explicit) return rejectLink("跨作者关联缺少原帖依据");
    }
    let eventId = claim.eventId;
    if (!eventId) {
      if (!claim.localEventKey) return rejectLink("新事件缺少分组标识");
      eventId = localEvents.get(claim.localEventKey) ?? null;
      if (!eventId) {
        if (!["announce", "confirm"].includes(claim.action)) { reasons.push("新事件必须从预告或确认开始"); return; }
        eventId = randomUUID();
      }
    } else if (claim.localEventKey) return rejectLink("已有事件不能指定本地分组");
    if (earlierSource) {
      const candidates = input.actions.filter(action => action.event_id === eventId && action.action === "announce"
        && action.sources.some(source => source.postId === earlierSource));
      if (claim.action !== "announce" || candidates.length !== 1) {
        return rejectLink("同组补充时间未关联唯一预告动作");
      }
      claim.existingActionId = candidates[0]!.id;
    }
    const referenced = claim.existingActionId ? input.actions.find(action => action.id === claim.existingActionId) : undefined;
    const completesAnnouncement = confirmation && referenced?.action === "announce" && referenced.event_id === eventId
      && contextual?.id === eventId && linkedEvents?.length === 1
      && referenced.sources.some(ref => directContext.some(source => source.id === ref.postId)) && explicitConfirmation(claim.excerpt, text);
    const existingActionId = completesAnnouncement ? null : claim.existingActionId;
    const confirmationId = completesAnnouncement && target ? reduceEvent(target, input)?.confirmationId : null;
    const prior = existingActionId ? referenced : confirmationId ? input.actions.find(action => action.id === confirmationId)
      : target && confirmation ? currentUnsourcedConfirmation(target, input) : null;
    if (existingActionId) {
      const confirmationTimeCorrection = prior?.action === "confirm" && claim.action === "amend" && !claim.invalidatesEvent && claim.time != null;
      if (!prior || prior.event_id !== eventId || (!confirmationTimeCorrection && prior.action !== claim.action) || prior.invalidates_event !== claim.invalidatesEvent) {
        return rejectLink("重复事实没有匹配的已有动作");
      }
    }
    const action = prior?.action ?? claim.action;
    const resolvedTime = recognizedActionTime({ ...claim, action }, { text, published_at: post.published_at },
      action === "announce" ? deadlineContext(claim.kind) : []);
    if (action === "confirm" && confirmationNeedsReview(claim.excerpt, resolvedTime.time)) return "review";
    if (resolvedTime.issue) reasons.push(resolvedTime.issue);
    const time = resolvedTime.time;
    // A linked time correction may change the clock. Scope changes still require a new sourced amendment.
    const initial = !target && !events.has(eventId);
    const updatesScope = claim.action === "amend" && !claim.invalidatesEvent && claim.scopeExcerpt !== null && claim.scope.type !== "unknown";
    if (!prior && (initial || updatesScope)) {
      const { scope, issue } = recognizedScope(claim, text);
      if (issue) reasons.push(issue);
      if (initial) events.set(eventId, { id: eventId, type: claim.kind, title: claim.title, summary: claim.summary, scope });
      else if (!issue) events.set(eventId, { ...(events.get(eventId) ?? { id: eventId }), scope });
    }
    if (claim.localEventKey) localEvents.set(claim.localEventKey, eventId);
    if (prior) {
      const earlierTime = verifiedTimes.get(prior.id);
      if (claim.time != null && !resolvedTime.issue) {
        if (earlierTime === undefined) verifiedTimes.set(prior.id, time);
        else if (earlierTime && !sameBusinessTime(earlierTime, time)) {
          verifiedTimes.set(prior.id, null);
          reasons.push("同一来源为同一动作返回了不同时间");
        }
      }
      const verifiedTime = verifiedTimes.get(prior.id);
      const upgrading = prior.action === "confirm" && !prior.sources.length;
      const draftIndex = drafts.findIndex(draft => draft.id === prior.id);
      if (upgrading && verifiedTime === null) {
        if (draftIndex !== -1) drafts.splice(draftIndex, 1);
        return "review";
      }
      let savedTime = prior.time;
      if (verifiedTime && !sameBusinessTime(verifiedTime, prior.time)) savedTime = verifiedTime;
      if (upgrading && verifiedTime === undefined) savedTime = defaultActionTime("confirm", post.published_at);
      const existingDraft = drafts[draftIndex];
      if (existingDraft) existingDraft.time = savedTime;
      else {
        drafts.push({ id: prior.id, eventId, action: prior.action, title: upgrading ? claim.title : prior.title,
          summary: upgrading ? claim.summary : prior.summary, time: savedTime, invalidatesEvent: prior.invalidates_event });
      }
    } else drafts.push({ eventId, action: claim.action, title: claim.title, summary: claim.summary, time, invalidatesEvent: claim.invalidatesEvent });
    acceptedClaims.push(claim);
    return "accepted";
  }
  for (const claim of recognition.actions) {
    const confirmation = claim.action === "confirm";
    if (confirmation && missingReplyContext) continue;
    const before = reasons.length;
    const result = (!paidBaseline || !blockedPost) && !missingReplyContext ? planClaim(claim) : undefined;
    if (result === "accepted" || result === "review" || confirmation && result === "invalid-link") continue;
    if (!paidBaseline || !claim.real || !monitor().eventKinds.includes(claim.kind)) continue;

    // Preserve a model action without attaching an unverified update to an existing event.
    const { time, issue } = recognizedActionTime(claim, { text, published_at: post.published_at },
      claim.action === "announce" ? deadlineContext(claim.kind) : []);
    if (confirmation && confirmationNeedsReview(claim.excerpt, time)) continue;
    if (reasons.length === before) reasons.push("模型识别动作的事实或关联需要复核");
    // Evidence for a specific prior action or cancellation cannot start a separate event.
    if (claim.existingActionId || claim.invalidatesEvent) continue;
    const key = claim.localEventKey && JSON.stringify(["review", claim.kind, claim.localEventKey]);
    const proposed = claim.localEventKey ? localEvents.get(claim.localEventKey) : undefined;
    const sameNewGroup = proposed && events.get(proposed)?.type === claim.kind ? proposed : undefined;
    const eventId = sameNewGroup ?? (key ? localEvents.get(key) : undefined) ?? randomUUID();
    const initial = !events.has(eventId) && !input.events.some(event => event.id === eventId);
    if (issue) reasons.push(issue);
    if (initial) {
      const scope = recognizedScope(claim, text);
      if (scope.issue) reasons.push(scope.issue);
      events.set(eventId, { id: eventId, type: claim.kind, title: claim.title, summary: claim.summary, scope: scope.scope });
      if (claim.action === "progress" || claim.action === "amend") standaloneFollowups.add(eventId);
    }
    if (key) localEvents.set(key, eventId);
    if (claim.localEventKey && !proposed) localEvents.set(claim.localEventKey, eventId);
    drafts.push({ eventId, action: claim.action, title: claim.title, summary: claim.summary,
      time, invalidatesEvent: claim.invalidatesEvent });
  }
  if ((!paidBaseline && blockedPost) || (!drafts.length && (recognition.needsReview || reasons.length))) {
    await transaction(async db => {
      await markPostReview(postId, [...new Set(reasons)].join("；") || "事件关联或事实需要复核", version, receiptId ?? undefined, db, recognition);
      await finish(db);
    });
    return empty;
  }
  let eventIds: string[];
  const reviewReason = recognition.needsReview || reasons.length ? [...new Set(reasons)].join("；") || "部分事件关联或事实仍需复核" : null;
  const verifiedTimeUpdateIds = new Set([...verifiedTimes].filter(([, time]) => time !== null).map(([id]) => id));
  try {
    eventIds = await transaction(async db => {
      const affected = await saveAcceptedPost(postId, { title: recognition.title, summary: recognition.summary, actions: drafts, events: [...events.values()], receiptId, expectedVersion: version,
        filteredOut: monitor().collection.resetOnly && recognition.relevant === false, reviewReason, standaloneFollowups, verifiedTimeUpdateIds }, db);
      await finish(db);
      return affected;
    });
  } catch (error) {
    if (db !== sql || !(error instanceof StalePostWork)) throw error;
    await transaction(finish);
    return empty;
  }
  for (const [key, id] of localEvents) if (eventIds.includes(id)) sharedEvents?.set(key, id);
  return { eventIds, notify: [] };
}
