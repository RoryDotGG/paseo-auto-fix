/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

test("every RPC and subscription name is valid for the Paseo plugin host", async () => {
  // defineRpc/defineSubscription throw on invalid names at import time, which fails plugin load.
  const rpc = await import("../shared/rpc");
  for (const contract of Object.values(rpc)) assert.match(contract.name, /^[a-z][a-z0-9._-]*$/);
});
