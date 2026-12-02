import "../../../tests/standalone.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { backendDefinition as codex } from "../../codex-reset/backend-definition.ts";
import { backendDefinition as claude } from "../../claude-reset/backend-definition.ts";
import { backendDefinition as grok } from "../../grok-reset/backend-definition.ts";
import { backendDefinition as gemini } from "../../gemini-reset/backend-definition.ts";
import { inMonitor } from "../backend/context.ts";
import { recognitionPrompt, threadRecognitionPrompt } from "../backend/recognize.ts";
import { recognizedActionTime, sameBusinessTime } from "../backend/recognized-time.ts";
import { inferredConfirmation } from "../backend/confirmation.ts";
import { fixture } from "./action-fixture.ts";

const at = "2026-12-01T06:13:50Z";
const post = { text: "Global reset tomorrow around 4pm PST.", published_at: at };
const announce = { action: "announce", invalidatesEvent: false, timeExcerpt: "tomorrow around 4pm PST" } as const;
const cutoff = { kind: "deadline", at: "2026-12-01T23:59:59Z" } as const;

test("an approximate forecast keeps the UTC result supplied by the model", () => {
  const time = { kind: "instant", at: "2026-12-02T00:00:00Z" };
  assert.deepEqual(recognizedActionTime({ ...announce, time }, post), { time, issue: null });
});

test("relative end of day uses the outer post date in the applicable zone", () => {
  const excerpt = "Tomorrow, we reset again. It will be by EOD";
  const claim = { ...announce, excerpt, timeExcerpt: "Tomorrow", time: { kind: "deadline", at: "2026-12-03T23:59:59Z" } };
  const source = { text: excerpt, published_at: "2026-12-02T04:44:12Z" };
  const quote = "Global reset tomorrow around 4pm PST.";
  assert.deepEqual(recognizedActionTime(claim, source, [quote]),
    { time: { kind: "deadline", at: "2026-12-03T07:59:59Z" }, issue: null });
  assert.deepEqual(recognizedActionTime(claim, source), { time: claim.time, issue: null });
  const utc = `${excerpt} UTC`;
  assert.deepEqual(recognizedActionTime({ ...claim, excerpt: utc }, { ...source, text: utc }, [quote]),
    { time: claim.time, issue: null });
  assert.deepEqual(recognizedActionTime(claim, { ...source, published_at: "2026-07-02T04:44:12Z" }, ["Global reset tomorrow around 4pm PT."]),
    { time: { kind: "deadline", at: "2026-07-03T06:59:59Z" }, issue: null });
  const dated = "We reset by EOD December 5.";
  const datedTime = { kind: "deadline", at: "2026-12-05T23:59:59Z" };
  assert.deepEqual(recognizedActionTime({ ...claim, excerpt: dated, timeExcerpt: dated, time: datedTime }, { ...source, text: dated }),
    { time: datedTime, issue: null });
});

test("structured ranges and deadlines keep their semantics while equivalent timestamps compare equal", () => {
  const time = { kind: "range", from: "2026-11-01T08:30:00Z", through: "2026-11-01T10:30:00Z" } as const;
  const source = { text: "US reset between 1:30am PDT and 2:30am PST.", published_at: "2026-10-31T18:00:00Z" };
  assert.deepEqual(recognizedActionTime({ ...announce, time, timeExcerpt: "between 1:30am PDT and 2:30am PST" }, source),
    { time, issue: null });
  assert.equal(sameBusinessTime(time, { ...time, through: "2026-11-01T10:30:00.000Z" }), true);
  assert.equal(sameBusinessTime(time, { ...time, through: "2026-11-01T10:30:00.000000001Z" }), false);
  assert.equal(sameBusinessTime(cutoff, { kind: "instant", at: cutoff.at }), false);
});

test("the default announcement deadline uses the UTC publication date and is the inference boundary", () => {
  const result = recognizedActionTime({ ...announce, time: null, timeExcerpt: null },
    { ...post, published_at: "2026-11-30T22:13:50-08:00" });
  assert.deepEqual(result, { time: cutoff, issue: null });
  const input = fixture();
  Object.assign(input.actions[0]!, { action: "announce", time: result.time });
  assert.equal(inferredConfirmation(input.events[0]!, input, Date.parse(cutoff.at) - 1), null);
  assert.deepEqual(inferredConfirmation(input.events[0]!, input, Date.parse(cutoff.at))?.time,
    { kind: "instant", at: cutoff.at });
});

test("unstorable model time defaults, while questionable evidence retains the model time for review", () => {
  const instant = { kind: "instant", at: "2026-12-02T00:00:00Z" };
  for (const claim of [
    { ...announce, time: { kind: "instant", at: "2026-02-30T00:00:00Z" } },
    { ...announce, time: { ...instant, at: "2026-12-01T16:00:00-08:00" } },
    { ...announce, time: { kind: "range", from: instant.at, through: at } },
  ]) {
    const result = recognizedActionTime(claim, post);
    assert.deepEqual(result.time, cutoff);
    assert.ok(result.issue);
  }
  for (const claim of [
    { ...announce, time: instant, timeExcerpt: "wrong quote" },
    { ...announce, time: instant, timeExcerpt: null },
    { ...announce, time: instant, timeExcerpt: 42 },
  ]) {
    const result = recognizedActionTime(claim, post);
    assert.deepEqual(result.time, instant);
    assert.ok(result.issue);
  }
});

test("confirm, progress, amend and cancellation default to the source and preserve admissible times", () => {
  const time = { kind: "instant", at: "2026-11-30T20:00:00Z" };
  const source = { ...post, text: "The change took effect yesterday." };
  for (const [action, invalidatesEvent] of [["confirm", false], ["progress", false], ["amend", false], ["amend", true]] as const) {
    const claim = { action, invalidatesEvent, timeExcerpt: "yesterday" };
    assert.deepEqual(recognizedActionTime({ ...claim, time }, source), { time, issue: null });
    assert.deepEqual(recognizedActionTime({ ...claim, time: null }, source), { time: { kind: "instant", at }, issue: null });
  }
  const future = recognizedActionTime({ action: "confirm", invalidatesEvent: false, timeExcerpt: announce.timeExcerpt,
    time: { kind: "instant", at: "2026-12-02T00:00:00Z" } }, post);
  assert.deepEqual(future.time, { kind: "instant", at: "2026-12-02T00:00:00Z" });
  assert.ok(future.issue);
});

test("all four monitors request UTC times for paid and offline recognition", () => {
  for (const definition of [codex, claude, grok, gemini]) inMonitor(definition, () => {
    for (const prompt of [recognitionPrompt(), threadRecognitionPrompt()]) {
      assert.match(prompt, /timestamps ending in Z/);
      assert.match(prompt, /23:59:59 UTC on the UTC publication date/);
      assert.match(prompt, /tomorrow around 4pm PST.*2026-12-02T00:00:00Z/);
      assert.match(prompt, /yesterday at 4pm PST.*2026-12-02T00:00:00Z/);
      assert.match(prompt, /rolling out since 20:00 UTC.*2026-12-03T20:00:00Z/);
      assert.match(prompt, /"required":\[[^\]]*"time"/);
    }
  });
});
