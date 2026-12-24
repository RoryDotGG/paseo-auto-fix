/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../client/format";

const A = "https://github.com/o/r/pull/7";
const B = "https://github.com/o/web/pull/8";

test("/autofix takes nothing, now, off, one or more PR URLs, or off with PR URLs", () => {
  assert.deepEqual(parseCommand(""), { action: "on", prUrls: [] });
  assert.deepEqual(parseCommand(" now "), { action: "now" });
  assert.deepEqual(parseCommand("off"), { action: "off", prUrls: [] });
  assert.deepEqual(parseCommand(A), { action: "on", prUrls: [A] });
  assert.deepEqual(parseCommand(`${A} ${B}`), { action: "on", prUrls: [A, B] });
  assert.deepEqual(parseCommand(`${A},\n${B}`), { action: "on", prUrls: [A, B] });
  assert.deepEqual(parseCommand(`off ${B}`), { action: "off", prUrls: [B] });
  for (const bad of ["nope", `${A} nope`, `now ${A}`, "off nope", "https://github.com/o/r/issues/7"]) {
    assert.throws(() => parseCommand(bad), /Usage/);
  }
});
