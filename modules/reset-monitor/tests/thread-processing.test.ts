import { stub } from "../../../tests/setup.ts";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { installModules } from "@aihot/backend/modules";
import { backendDefinition as codex } from "../../codex-reset/backend-definition.ts";
import { createMonitorServer } from "../server.ts";
import { inMonitor } from "../backend/context.ts";
import { storeCollectedPost, sourcePost, loadActionInput } from "../backend/action-store.ts";
import { applyOfflineRecognition, applyRecognitionGroup } from "../backend/assemble.ts";
import { processPending } from "../backend/thread-processing.ts";
import { publicV2Snapshot } from "../backend/public-v2.ts";
import { sweepConfirmationResults } from "../backend/alert-events.ts";
import { monitorPostDetail, previewMonitorReview, submitMonitorReview } from "../backend/manual-review.ts";
import type { ActionRecognitionBody, ThreadRecognitionInput } from "../backend/recognize.ts";
import { threadOutputSchema } from "../backend/recognize.ts";

const author = codex.authors[0]!.handle;
const local = (value: string) => ({ en: value, zh: value, "zh-Hant": value, ja: value, ko: value, ru: value, es: value });
const posts = {
  "101": { text: "We will reset usage.", at: "2026-10-29T08:00:00Z" },
  "102": { text: "The usage reset lands Oct 29 at 10:00 UTC.", at: "2026-10-29T08:01:00Z" },
  "103": { text: "The usage reset is completed.", at: "2026-10-29T09:00:00Z" },
  "104": { text: "A new website is available.", at: "2026-10-29T09:30:00Z" },
  "105": { text: "We shipped some good updates to dots today and the banked reset has been activated and should land in everyones accounts sometime soon!", at: "2026-11-12T21:59:39Z" },
  "106": { text: "We will issue a banked reset on Thursday.", at: "2026-11-11T06:57:08Z" },
};
function bodyFor(id: string, existingEventId: string | null = null): ActionRecognitionBody {
  const post = posts[id as keyof typeof posts];
  return { relevant: id !== "104", needsReview: false, title: local(`Post ${id}`), summary: local(`Summary ${id}`),
    actions: id === "104" ? [] : [{ eventId: existingEventId, localEventKey: existingEventId ? null : "reset-group", existingActionId: null,
      kind: "direct_reset", kindExplicit: true, action: id === "103" ? "confirm" : "announce", invalidatesEvent: false,
      real: true, role: "action", excerpt: post.text, title: local(`Reset ${id}`), summary: local(`Reset summary ${id}`),
      time: id === "102" ? { kind: "instant", at: "2026-10-29T10:00:00Z" } : null,
      timeExcerpt: id === "102" ? "Oct 29 at 10:00 UTC" : null,
      scope: { type: "unknown", note: null }, scopeExcerpt: null }] };
}
const inputs: ThreadRecognitionInput[] = [];
let beforeReply: ((input: ThreadRecognitionInput) => Promise<void>) | null = null;
let omitLastTarget = false;
let reviewFirstTarget = false;
let outputEventId: string | null = null;
let postScope: null | Record<string, unknown> | undefined;
let rootType: string | undefined;
let adjustOutput: ((postId: string, output: ActionRecognitionBody) => unknown) | undefined;
const model = await stub(async (_hit, request) => {
  const input = JSON.parse(JSON.parse(request.body).messages[1].content) as ThreadRecognitionInput;
  inputs.push(input);
  if (beforeReply) await beforeReply(input);
  const targets = omitLastTarget ? input.targets.slice(0, -1) : input.targets;
  const existingEventId = outputEventId ?? input.events[0]?.id ?? null;
  const content = { ...(rootType === undefined ? {} : { type: rootType }), posts: targets.map(post => {
    const body = bodyFor(post.id, existingEventId);
    return { postId: post.id, ...body, ...(postScope === undefined ? {} : { scope: postScope }),
      ...(reviewFirstTarget && post.id === "101" ? { needsReview: true, reviewReason: "A separate unsupported detail needs review" } : { reviewReason: null }),
      ...adjustOutput?.(post.id, body) as object };
  }) };
  return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }] };
});
Object.assign(process.env, { MONITOR_MODEL: "default", LLM_MODEL: "synthetic-thread", LLM_API_KEY: "synthetic", LLM_BASE_URL: `${model.url}/v1` });
config.allowPrivateNetworkFetch = true;
installModules([createMonitorServer(codex)]);
beforeEach(async () => {
  await sql`DELETE FROM monitor_event_actions`;
  await sql`DELETE FROM monitor_event_records`;
  await sql`DELETE FROM monitor_source_posts`;
  await sql`DELETE FROM monitor_state`;
  await sql`DELETE FROM receipts`;
  await sql`DELETE FROM budgets`;
  inputs.length = 0; beforeReply = null; omitLastTarget = false; reviewFirstTarget = false; outputEventId = null;
  postScope = undefined; rootType = undefined; adjustOutput = undefined;
  process.env.LLM_MODEL = "synthetic-thread";
  config.modelCallsEnabled = true; process.env.COLLECT_ENABLED = "true";
});
after(async () => { await model.close(); installModules([]); await closeDb(); });

async function seed(ids: Array<keyof typeof posts>) {
  for (const id of ids) {
    const post = posts[id];
    await storeCollectedPost({ id, author, publishedAt: post.at, text: post.text, url: `https://x.com/${author}/status/${id}`, receiptId: null,
      replyTo: id === "102" ? { postId: "101", author: null } : null,
      quotedPost: id === "103" ? { id: "102", author, publishedAt: posts["102"].at, text: posts["102"].text,
        relation: "quote", url: `https://x.com/${author}/status/102`, replyTo: { postId: "101", author: null } } : null });
  }
}

test("ABC form one recognition group and independent D forms another, with source-bound actions", async () => inMonitor(codex, async () => {
  await seed(["103", "104", "101", "102"]);
  const result = await processPending();
  assert.equal(result.processed, 4); assert.equal(result.groups, 2); assert.equal(result.modelCalls, 2);
  assert.ok(inputs.every(input => Object.keys(input).sort().join(",") === "context,events,targets"));
  assert.deepEqual(inputs.map(input => input.targets.map(post => post.id)), [["101", "102", "103"], ["104"]]);
  const saved = await loadActionInput();
  assert.ok(saved.posts.every(post => post.processing_status === "processed"));
  assert.equal(saved.events.length, 1);
  assert.deepEqual(saved.actions.sort((a, b) => a.sequence - b.sequence).map(action => ({ action: action.action, sources: action.sources })), [
    { action: "announce", sources: [{ postId: "101" }] }, { action: "announce", sources: [{ postId: "102" }] }, { action: "confirm", sources: [{ postId: "103" }] },
  ]);
  const receipts = new Set(saved.posts.filter(post => post.id !== "104").map(post => post.model_receipt_id));
  assert.equal(receipts.size, 1, "one model receipt is shared by all targets of a group");
  const before = model.hits(); await processPending(); assert.equal(model.hits(), before);
}));

test("a media-only self-reply is reviewed separately while the parent and sibling produce actions", async () => inMonitor(codex, async () => {
  await seed(["101", "102"]);
  await storeCollectedPost({ id: "107", author, publishedAt: "2026-10-29T08:00:30Z", text: "",
    url: `https://x.com/${author}/status/107`, receiptId: null, replyTo: { postId: "101", author: null } });

  const result = await processPending();
  assert.equal(result.reviewed, 1);
  assert.equal(result.modelCalls, 1);
  assert.equal(result.processed, 3);
  assert.deepEqual(inputs[0]!.targets.map(post => post.id), ["101", "102"]);
  assert.deepEqual(inputs[0]!.context, []);
  const saved = await loadActionInput();
  const empty = saved.posts.find(post => post.id === "107")!;
  assert.equal(empty.processing_status, "needs_attention");
  assert.equal(empty.review_reason, "帖子 107 缺少可读正文");
  assert.equal(empty.model_receipt_id, null);
  assert.ok(saved.posts.filter(post => post.id !== "107").every(post => post.processing_status === "processed"));
  assert.equal(saved.events.length, 1);
  assert.deepEqual(saved.actions.sort((a, b) => a.sequence - b.sequence).map(action => action.sources), [
    [{ postId: "101" }], [{ postId: "102" }],
  ]);
}));

test("accepted A is read-only context while B and C share one new model response and the same existing event", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103", "104"]);
  const first = (await sourcePost("101"))!;
  await applyOfflineRecognition(first.id, bodyFor(first.id), first.version);
  await sql`UPDATE monitor_source_posts SET processing_status='processed',title=${sql.json(local("Already handled"))} WHERE monitor_id='codex' AND id='104'`;
  const before = await loadActionInput(), eventId = before.events[0]!.id, firstActionId = before.actions[0]!.id;
  const firstVersion = (await sourcePost("101"))!.version, independentVersion = (await sourcePost("104"))!.version;
  const result = await processPending();
  assert.equal(result.processed, 2); assert.equal(result.modelCalls, 1);
  assert.deepEqual(inputs[0]!.targets.map(post => post.id), ["102", "103"]);
  assert.deepEqual(inputs[0]!.context.map(post => post.id), ["101"]);
  assert.equal(inputs[0]!.events[0]!.id, eventId);
  const saved = await loadActionInput();
  assert.equal(saved.events.length, 1); assert.equal(saved.events[0]!.id, eventId);
  assert.ok(saved.actions.some(action => action.id === firstActionId));
  assert.equal((await sourcePost("101"))!.version, firstVersion);
  assert.equal((await sourcePost("104"))!.version, independentVersion);
}));

test("a database failure on the second target rolls back the whole group and reuses the received answer", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]);
  await sql`ALTER TABLE monitor_source_posts ADD CONSTRAINT thread_test_second_write CHECK(id<>'102' OR processing_status<>'processed') NOT VALID`;
  const before = model.hits();
  try {
    await assert.rejects(processPending(), /thread_test_second_write/);
    const failed = await loadActionInput();
    assert.equal(failed.events.length, 0); assert.equal(failed.actions.length, 0);
    assert.ok(failed.posts.every(post => post.processing_status === "pending" && post.model_receipt_id === null));
    assert.equal((await sql`SELECT status FROM receipts WHERE purpose='monitor.recognize'`)[0].status, "received");
    assert.equal((await sql`SELECT count(*)::int AS n FROM monitor_state WHERE key LIKE 'recognition:pending:%'`)[0].n, 1);
  } finally { await sql`ALTER TABLE monitor_source_posts DROP CONSTRAINT thread_test_second_write`; }
  const recovered = await processPending();
  assert.equal(recovered.processed, 3); assert.equal(recovered.modelCalls, 0);
  assert.equal(model.hits() - before, 1);
  assert.ok((await loadActionInput()).posts.every(post => post.processing_status === "processed"));
  assert.equal((await sql`SELECT status FROM receipts WHERE purpose='monitor.recognize'`)[0].status, "completed");
}));

test("manual edits while the model is running are preserved and no partial group facts are accepted", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]);
  beforeReply = async () => {
    await sql`UPDATE monitor_source_posts SET processing_status='processed',title=${sql.json({ zh: "Manual title" })},updated_at=clock_timestamp() WHERE monitor_id='codex' AND id='102'`;
    beforeReply = null;
  };
  await processPending();
  const saved = await loadActionInput();
  assert.equal(saved.events.length, 0); assert.equal(saved.actions.length, 0);
  assert.deepEqual(saved.posts.find(post => post.id === "102")!.title, { zh: "Manual title" });
  assert.equal(saved.posts.find(post => post.id === "102")!.processing_status, "processed");
  assert.ok(saved.posts.filter(post => post.id !== "102").every(post => post.processing_status === "needs_attention"));
  const before = model.hits(); await processPending(); assert.equal(model.hits(), before);
}));

for (const missingId of [false, true]) test(`an output ${missingId ? "without the target ID" : "missing one target"} preserves other actions without repurchasing`, async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]);
  if (missingId) adjustOutput = id => id === "103" ? { postId: undefined } : {};
  else omitLastTarget = true;
  const before = model.hits();
  const result = await processPending();
  assert.equal(result.reviewed, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.modelCalls, 1);
  assert.equal(result.schemaFailures, 1);
  const saved = await loadActionInput();
  assert.equal(saved.events.length, 1); assert.equal(saved.actions.length, 2);
  assert.ok(saved.posts.filter(post => post.id !== "103").every(post => post.processing_status === "processed"));
  const failed = saved.posts.find(post => post.id === "103")!;
  assert.equal(failed.processing_status, "failed");
  assert.match(failed.review_reason!, missingId ? /缺少 postId/ : /未返回此帖的 postId/);
  assert.ok(saved.actions.every(action => action.sources.every(source => source.postId !== failed.id)));
  assert.equal((await sql`SELECT status FROM receipts WHERE purpose='monitor.recognize'`)[0].status, "completed");
  await processPending(); assert.equal(model.hits() - before, 1);
}));

test("a single target with a matching action quote is saved despite a missing postId", async () => inMonitor(codex, async () => {
  await seed(["101"]);
  adjustOutput = () => ({ postId: undefined });
  const before = model.hits();
  const result = await processPending();
  assert.equal(result.processed, 1); assert.equal(result.failed, 0); assert.equal(result.schemaFailures, 1);
  const saved = await loadActionInput();
  assert.equal(saved.posts[0]!.processing_status, "processed");
  assert.deepEqual(saved.actions[0]!.sources, [{ postId: "101" }]);
  await processPending(); assert.equal(model.hits() - before, 1);
}));

test("the observed empty scope is accepted, while nonempty extra facts produce safe field diagnostics", async () => inMonitor(codex, async () => {
  await seed(["104"]); postScope = null;
  const accepted = await processPending();
  assert.equal(accepted.reviewed, 0); assert.equal(accepted.schemaFailures, 0);
  assert.equal((await sourcePost("104"))!.processing_status, "processed");
  const [receipt] = await sql`SELECT request FROM receipts WHERE purpose='monitor.recognize' ORDER BY id DESC LIMIT 1`;
  assert.ok(receipt.request.systemChars > 0);
  assert.equal(receipt.request.inputMetrics.contextChars, 2);
  assert.ok(receipt.request.inputMetrics.targetsChars > 0);
  await sql`UPDATE monitor_source_posts SET processing_status='pending',updated_at=clock_timestamp() WHERE monitor_id='codex' AND id='104'`;
  postScope = { confidential: "Do not leak this value into review reasons" };
  const rejected = await processPending();
  assert.equal(rejected.schemaFailures, 1);
  const saved = (await sourcePost("104"))!;
  assert.match(saved.review_reason!, /帖子级范围无法归属到动作/);
  assert.doesNotMatch(saved.review_reason!, /confidential|Do not leak/);
}));

test("JSON-mode metadata cannot discard a connected group's valid and unrelated posts", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103", "104"]);
  await sql`UPDATE monitor_source_posts SET reply_to=${sql.json({ postId: "103", author })} WHERE monitor_id='codex' AND id='104'`;
  rootType = "json_object";
  const result = await processPending();
  assert.equal(result.modelCalls, 1); assert.equal(result.schemaFailures, 0); assert.equal(result.reviewed, 0);
  const saved = await loadActionInput();
  assert.equal(saved.events.length, 1); assert.equal(saved.actions.length, 3);
  assert.ok(saved.posts.every(post => post.processing_status === "processed" && post.title));
  assert.equal(new Set(saved.posts.map(post => post.model_receipt_id)).size, 1);
  const before = model.hits(); await processPending(); assert.equal(model.hits(), before);
}));

test("a real card action with unknown classification confirms at publication and reviews unsupported scope", async () => inMonitor(codex, async () => {
  await seed(["101", "104"]);
  await sql`UPDATE monitor_source_posts SET text='To all the ChatGPT Business teams out there. We have two small things for you, a banked reset and fast mode at no extra charge through Dec 31. Have fun!' WHERE monitor_id='codex' AND id='101'`;
  adjustOutput = (id, body) => id === "101" ? { actions: [{ ...body.actions[0]!, kind: "reset_credit", action: "unknown",
    excerpt: undefined, time: null, timeExcerpt: "through Dec 31", scope: { type: "selected_users", note: local("ChatGPT Business users") },
    scopeExcerpt: undefined }] } : {};

  const result = await processPending();
  assert.equal(result.reviewed, 1);
  assert.equal(result.schemaFailures, 0);
  const saved = await loadActionInput();
  const source = saved.posts.find(post => post.id === "101")!;
  assert.equal(source.processing_status, "needs_attention");
  assert.match(source.review_reason!, /缺少范围原文依据/);
  assert.equal(saved.posts.find(post => post.id === "104")?.processing_status, "processed");
  assert.equal(saved.events.length, 1);
  assert.equal(saved.events[0]!.scope?.type, "unknown");
  assert.equal(saved.events[0]!.scope?.note?.en, "All users");
  assert.equal(saved.actions.length, 1);
  const [action] = saved.actions;
  assert.equal(action!.action, "confirm");
  assert.deepEqual(action!.time, { kind: "instant", at: new Date(posts["101"].at).toISOString() });
  assert.deepEqual(action!.sources, [{ postId: "101" }]);
}));

test("an incomplete response never publishes a default confirmation", async () => inMonitor(codex, async () => {
  await seed(["101"]);
  adjustOutput = () => ({ actions: [{ kind: "reset_credit" }] });
  const result = await processPending();
  assert.equal(result.reviewed, 1);
  const input = await loadActionInput();
  const [post] = input.posts;
  assert.equal(post!.processing_status, "needs_attention");
  assert.match(post!.review_reason!, /动作类型/);
  assert.equal(input.actions.length, 0);
  assert.equal(input.events.length, 0);
}));

test("a confirmation flagged by the model is visible and can be corrected on the same action", async () => inMonitor(codex, async () => {
  await seed(["101"]);
  const excerpt = "We're giving users reset credits on November 12. Use them anytime.";
  await sql`UPDATE monitor_source_posts SET text=${excerpt} WHERE monitor_id='codex' AND id='101'`;
  adjustOutput = (_id, body) => ({ needsReview: true, reviewReason: "发放时间待核对", actions: [{ ...body.actions[0]!, kind: "reset_credit", action: "confirm", excerpt, timeExcerpt: null }] });
  const result = await processPending();
  assert.equal(result.reviewed, 1);
  const snapshot = await publicV2Snapshot();
  const [event] = snapshot.events;
  assert.equal(event!.status, "completed"); assert.equal(event!.type, "reset_credit");
  const published = new Date(posts["101"].at).toISOString();
  assert.deepEqual(event!.time, { kind: "instant", at: published });
  assert.equal(snapshot.resetTime, published);
  const [action] = event!.updates;
  assert.equal(action!.action, "confirm"); assert.equal(action!.sources[0]!.postId, "101");
  assert.match((await sourcePost("101"))!.review_reason!, /发放时间待核对/);
  const detail = (await monitorPostDetail("101"))!;
  const command = { version: detail.version, versions: detail.versions, reason: "核对原帖发放日期", completeProcessing: true,
    actions: { update: [{ id: action!.id, action: "announce", time: { kind: "instant", at: "2026-11-12T18:00:00Z" }, title: local("Planned reset credits"), summary: null }] } };
  const preview = (await previewMonitorReview("101", command))!;
  await submitMonitorReview("101", { ...command, previewToken: preview.previewToken }, "reviewer");
  const corrected = (await publicV2Snapshot()).events[0]!;
  assert.equal(corrected.id, event!.id); assert.equal(corrected.updates[0]!.id, action!.id);
  assert.equal(corrected.updates[0]!.action, "announce"); assert.equal(corrected.status, "announced");
  assert.equal((await sourcePost("101"))!.processing_status, "processed");
  const before = model.hits(); await processPending(); assert.equal(model.hits(), before);
}));

test("official banked-reset activation upgrades the inferred confirmation at publication without an explicit clock", async () => inMonitor(codex, async () => {
  await seed(["106"]);
  const first = (await sourcePost("106"))!;
  const announce = bodyFor("106");
  await applyOfflineRecognition(first.id, { ...announce, actions: [{ ...announce.actions[0]!, kind: "reset_credit", time: { kind: "instant", at: "2026-11-12T18:00:00Z" }, timeExcerpt: "Thursday" }] }, first.version);
  await sweepConfirmationResults([codex], Date.parse("2026-11-12T18:00:01Z"));
  const before = await publicV2Snapshot(Date.parse(posts["105"].at));
  const [event] = before.events;
  const inferred = event!.updates.find(action => action.action === "confirm")!;
  assert.deepEqual(inferred.sources, []);
  assert.equal(event!.status, "completed");

  await seed(["105"]);
  adjustOutput = (_id, body) => ({ actions: [{ ...body.actions[0]!, kind: "reset_credit", action: "confirm" }] });
  const result = await processPending();
  assert.equal(inputs[0]?.events[0]?.id, event!.id, "the prior announcement remains visible to the recognizer");
  assert.equal(result.modelCalls, 1);
  assert.equal(result.reviewed, 0);
  assert.equal((await sourcePost("105"))!.processing_status, "processed");
  const snapshot = await publicV2Snapshot(Date.parse(posts["105"].at));
  const [completed] = snapshot.events;
  assert.equal(snapshot.events.length, 1);
  assert.equal(completed!.id, event!.id);
  assert.equal(completed!.status, "completed");
  assert.equal(completed!.updates.length, 2);
  const official = completed!.updates.find(action => action.id === inferred.id)!;
  assert.equal(official.action, "confirm");
  assert.deepEqual(official.sources.map(source => source.postId), ["105"]);
  const publishedAt = new Date(posts["105"].at).toISOString();
  assert.deepEqual(official.time, { kind: "instant", at: publishedAt });
  assert.equal(snapshot.resetTime, publishedAt);
  assert.equal(snapshot.statistics.cardsLast30Days, 1);
}));

test("recognizable type conflicts and incomplete fields preserve the model action and other posts", async () => inMonitor(codex, async () => {
  await seed(["101", "104"]);
  const excerpt = "We have granted users two resets that they can redeem anytime.";
  await sql`UPDATE monitor_source_posts SET text=${excerpt} WHERE monitor_id='codex' AND id='101'`;
  await sql`UPDATE monitor_source_posts SET reply_to=${sql.json({ postId: "101", author })} WHERE monitor_id='codex' AND id='104'`;
  adjustOutput = (id, body) => id === "101" ? { actions: [{ ...body.actions[0]!, action: "announce", excerpt, title: { zh: "发放重置次数" },
    scope: { ...body.actions[0]!.scope, type: "paid" } }] } : {};
  const result = await processPending();
  assert.equal(result.modelCalls, 1); assert.equal(result.schemaFailures, 1); assert.equal(result.failed, 0);
  assert.equal((await sourcePost("104"))!.processing_status, "processed");
  const post = (await sourcePost("101"))!;
  assert.equal(post.processing_status, "needs_attention");
  assert.match(post.review_reason!, /动作范围无法确认/); assert.match(post.review_reason!, /可兑换的重置次数/);
  const [event] = (await publicV2Snapshot()).events;
  assert.equal(event!.type, "direct_reset"); assert.equal(event!.status, "announced");
  assert.equal(event!.updates[0]!.title.zh, "发放重置次数");
}));

test("a follow-up without a safe parent is public as progress, without inventing an initial action", async () => inMonitor(codex, async () => {
  await seed(["101"]);
  adjustOutput = (_id, body) => ({ actions: [{ ...body.actions[0]!, action: "progress", eventId: "unknown", localEventKey: null }] });
  await processPending();
  const [event] = (await publicV2Snapshot()).events;
  assert.equal(event!.status, "in_progress");
  assert.deepEqual(event!.updates.map(update => update.action), ["progress"]);
  adjustOutput = undefined;
  await seed(["104"]);
  await sql`UPDATE monitor_source_posts SET reply_to=${sql.json({ postId: "101", author })} WHERE monitor_id='codex' AND id='104'`;
  await processPending();
  assert.ok(inputs.at(-1)!.events.some(candidate => candidate.id === event!.id && candidate.status === "in_progress"));
  const detail = (await monitorPostDetail("101"))!;
  const command = { version: detail.version, versions: detail.versions, sources: { remove: [{ actionId: event!.updates[0]!.id, postId: "101" }] } };
  const preview = (await previewMonitorReview("101", command))!;
  await submitMonitorReview("101", { ...command, previewToken: preview.previewToken }, "reviewer");
  assert.equal((await publicV2Snapshot()).events.length, 0);
  assert.equal((await loadActionInput()).standaloneFollowupIds!.size, 0);
}));

test("an operator can atomically replay a saved answer while preserving its original paid receipt", async () => inMonitor(codex, async () => {
  const requestsBefore = model.hits();
  await seed(["104"]); await processPending();
  const [receipt] = await sql`SELECT * FROM receipts WHERE purpose='monitor.recognize'`;
  const answer = threadOutputSchema(["104"]).parse(JSON.parse(receipt.response.choices[0].message.content));
  const recognition = { ...answer, receiptId: receipt.id, model: "default", promptVersion: "saved-response", reused: true };
  await sql`UPDATE monitor_source_posts SET processing_status='needs_attention',updated_at=clock_timestamp() WHERE monitor_id='codex' AND id='104'`;
  const replay = async (rollback: boolean) => sql.begin(async db => {
    await db`UPDATE monitor_source_posts SET processing_status='pending' WHERE monitor_id='codex' AND id='104'`;
    const input = await loadActionInput(db);
    await applyRecognitionGroup(input.posts, [], { ...input, events: [], actions: [] }, recognition, { db, preserveReceipt: true });
    if (rollback) throw new Error("Replay transaction interrupted");
  });
  await assert.rejects(replay(true), /Replay transaction interrupted/);
  assert.equal((await sourcePost("104"))!.processing_status, "needs_attention");
  assert.deepEqual((await sql`SELECT * FROM receipts WHERE id=${receipt.id}`)[0], receipt);
  await replay(false);
  assert.equal((await sourcePost("104"))!.processing_status, "processed");
  assert.deepEqual((await sql`SELECT * FROM receipts WHERE id=${receipt.id}`)[0], receipt);
  assert.equal(model.hits(), requestsBefore + 1, "saved response replay makes no new model request");
}));

test("a target's partial review reason does not discard independently supported group facts", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]); reviewFirstTarget = true;
  await processPending();
  const saved = await loadActionInput();
  assert.equal(saved.events.length, 1); assert.equal(saved.actions.length, 3);
  assert.equal(saved.posts.find(post => post.id === "101")!.processing_status, "needs_attention");
  assert.match(saved.posts.find(post => post.id === "101")!.review_reason!, /unsupported detail/);
  assert.ok(saved.posts.filter(post => post.id !== "101").every(post => post.processing_status === "processed"));
}));

test("a changed model configuration retires received pending work without another purchase", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]);
  await sql`ALTER TABLE monitor_source_posts ADD CONSTRAINT thread_test_changed_model CHECK(id<>'102' OR processing_status<>'processed') NOT VALID`;
  const before = model.hits();
  try { await assert.rejects(processPending(), /thread_test_changed_model/); }
  finally { await sql`ALTER TABLE monitor_source_posts DROP CONSTRAINT thread_test_changed_model`; }
  process.env.LLM_MODEL = "another-synthetic-thread-model";
  await processPending();
  assert.equal(model.hits() - before, 1);
  assert.ok((await loadActionInput()).posts.every(post => post.processing_status === "needs_attention"));
  assert.equal((await sql`SELECT count(*)::int AS n FROM monitor_state WHERE key LIKE 'recognition:pending:%'`)[0].n, 0);
}));

test("an output cannot alter an existing event absent from the group's supplied facts", async () => inMonitor(codex, async () => {
  await storeCollectedPost({ id: "900", author, publishedAt: "2026-10-20T08:00:00Z", text: posts["103"].text,
    url: `https://x.com/${author}/status/900`, receiptId: null });
  const old = (await sourcePost("900"))!;
  await applyOfflineRecognition(old.id, bodyFor("103"), old.version);
  const baseline = await loadActionInput(); outputEventId = baseline.events[0]!.id;
  await seed(["101"]);
  await processPending();
  assert.ok(inputs[0]!.events.every(event => event.id !== outputEventId));
  const saved = await loadActionInput();
  assert.deepEqual(saved.events.filter(event => event.id === outputEventId), [...baseline.events]);
  assert.deepEqual(saved.actions.filter(action => action.event_id === outputEventId), [...baseline.actions]);
  assert.equal(saved.events.length, 2);
  assert.equal(saved.actions.find(action => action.event_id !== outputEventId)!.sources[0]!.postId, "101");
  assert.equal(saved.posts.find(post => post.id === "101")!.processing_status, "needs_attention");
  assert.equal((await sql`SELECT status FROM receipts WHERE purpose='monitor.recognize'`)[0].status, "completed");
  const before = model.hits(); await processPending(); assert.equal(model.hits(), before);
}));


test("oversized groups retain their originals for review without buying or truncating a model input", async () => inMonitor(codex, async () => {
  await seed(["101", "102", "103"]);
  const original = "We will reset usage. " + "Synthetic source paragraph. ".repeat(6000);
  await sql`UPDATE monitor_source_posts SET text=${original} WHERE monitor_id='codex' AND id='101'`;
  const before = model.hits();
  const result = await processPending();
  assert.equal(result.modelCalls, 0); assert.equal(result.reviewed, 3);
  assert.equal(model.hits(), before);
  const saved = await loadActionInput();
  assert.equal(saved.posts.find(post => post.id === "101")!.text, original);
  assert.ok(saved.posts.every(post => post.processing_status === "needs_attention"));
  assert.equal(saved.events.length, 0);
}));
