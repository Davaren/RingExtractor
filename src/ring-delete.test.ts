import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deleteRingDing, deleteRingDings } from "./ring-delete.js";
import type { RingRestClient } from "ring-client-api/rest-client";

function mockRestClient(
  handler: (options: { method?: string; url: string }) => Promise<unknown>,
): RingRestClient {
  return {
    request: handler,
  } as unknown as RingRestClient;
}

describe("deleteRingDing", () => {
  it("treats a successful DELETE as deleted", async () => {
    const client = mockRestClient(async () => undefined);
    const result = await deleteRingDing(client, "123");
    assert.equal(result.status, "deleted");
  });

  it("treats HTTP 404 as already gone", async () => {
    const client = mockRestClient(async () => {
      const err = new Error("Not found") as Error & {
        response: { status: number };
      };
      err.response = { status: 404 };
      throw err;
    });
    const result = await deleteRingDing(client, "123");
    assert.equal(result.status, "already_gone");
  });

  it("falls back to clients_api when evm delete fails", async () => {
    const urls: string[] = [];
    const client = mockRestClient(async (options) => {
      urls.push(options.url);
      if (options.url.includes("/evm/")) {
        const err = new Error("Server error") as Error & {
          response: { status: number };
        };
        err.response = { status: 500 };
        throw err;
      }
      return undefined;
    });
    const result = await deleteRingDing(client, "abc");
    assert.equal(result.status, "deleted");
    assert.equal(urls.length, 2);
    assert.match(urls[0]!, /evm\/v2\/dings\/abc/);
    assert.match(urls[1]!, /clients_api\/dings\/abc/);
  });
});

describe("deleteRingDings", () => {
  it("partitions successes and failures", async () => {
    const client = mockRestClient(async (options) => {
      if (options.url.includes("bad")) {
        throw new Error("nope");
      }
      return undefined;
    });
    const summary = await deleteRingDings(client, ["good", "bad"]);
    assert.deepEqual(summary.deleted, ["good"]);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0]!.dingId, "bad");
  });
});
