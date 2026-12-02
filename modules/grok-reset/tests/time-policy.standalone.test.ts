import "../../../tests/standalone.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { backendDefinition } from "../backend-definition.ts";

test("Grok does not configure author timing profiles", () => {
  assert.equal("timing" in backendDefinition || "timingProfiles" in backendDefinition, false);
});
