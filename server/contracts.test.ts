/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { AutofixEventSchema } from "../shared/types";

test("settings parse to the documented defaults", () => {
  assert.equal(DEFAULT_SETTINGS.pollIntervalSeconds, 60);
  assert.equal(DEFAULT_SETTINGS.triggers.issueComments, false);
  assert.equal(DEFAULT_SETTINGS.triggers.ci, true);
  assert.equal(DEFAULT_SETTINGS.maxAttemptsPerSignature, 3);
});

test("events discriminate on kind", () => {
  const event = AutofixEventSchema.parse({ kind: "merged", key: "merged", detectedAt: "x" });
  assert.equal(event.kind, "merged");
  assert.throws(() => AutofixEventSchema.parse({ kind: "nope", key: "k", detectedAt: "x" }));
});
