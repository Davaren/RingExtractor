import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CameraEvent, CameraEventResponse } from "ring-client-api";
import {
  eventInRange,
  fetchCameraEvents,
  shouldStopPagination,
  type CameraLike,
} from "./history.js";

function makeEvent(overrides: Partial<CameraEvent> & { created_at: string }): CameraEvent {
  return {
    ding_id: 1,
    ding_id_str: "1",
    doorbot_id: 100,
    favorite: false,
    kind: "motion",
    recorded: false,
    recording_status: "ready",
    state: "completed",
    cv_properties: {
      detection_type: null,
      person_detected: null,
      stream_broken: null,
    },
    ...overrides,
  };
}

describe("eventInRange", () => {
  it("keeps events inside the range", () => {
    const event = makeEvent({ created_at: "2024-06-15T12:00:00.000Z" });
    assert.equal(
      eventInRange(event, {
        from: new Date("2024-06-01T00:00:00.000Z"),
        to: new Date("2024-06-30T23:59:59.000Z"),
      }),
      true,
    );
  });

  it("excludes events before from", () => {
    const event = makeEvent({ created_at: "2024-05-31T23:59:59.000Z" });
    assert.equal(
      eventInRange(event, { from: new Date("2024-06-01T00:00:00.000Z") }),
      false,
    );
  });

  it("excludes events after to", () => {
    const event = makeEvent({ created_at: "2024-07-01T00:00:00.000Z" });
    assert.equal(
      eventInRange(event, { to: new Date("2024-06-30T23:59:59.000Z") }),
      false,
    );
  });
});

describe("shouldStopPagination", () => {
  it("stops when an event is older than from", () => {
    const event = makeEvent({ created_at: "2024-05-01T00:00:00.000Z" });
    assert.equal(
      shouldStopPagination(event, { from: new Date("2024-06-01T00:00:00.000Z") }),
      true,
    );
  });

  it("does not stop when from is unset", () => {
    const event = makeEvent({ created_at: "2020-01-01T00:00:00.000Z" });
    assert.equal(shouldStopPagination(event, {}), false);
  });
});

describe("fetchCameraEvents", () => {
  it("pages until pagination_key is empty and filters by date range", async () => {
    const pages: CameraEventResponse[] = [
      {
        events: [
          makeEvent({ ding_id_str: "3", created_at: "2024-06-20T10:00:00.000Z" }),
          makeEvent({ ding_id_str: "2", created_at: "2024-06-10T10:00:00.000Z" }),
        ],
        meta: { pagination_key: "page-2" },
      },
      {
        events: [
          makeEvent({ ding_id_str: "1", created_at: "2024-05-20T10:00:00.000Z" }),
        ],
        meta: { pagination_key: "" },
      },
    ];

    const camera: CameraLike = {
      id: 1,
      name: "Front Door",
      async getEvents(options) {
        if (!options?.pagination_key) {
          return pages[0];
        }
        if (options.pagination_key === "page-2") {
          return pages[1];
        }
        throw new Error(`Unexpected pagination_key: ${options.pagination_key}`);
      },
    };

    const events = await fetchCameraEvents(camera, {
      range: {
        from: new Date("2024-06-01T00:00:00.000Z"),
        to: new Date("2024-06-30T23:59:59.000Z"),
      },
    });

    assert.deepEqual(
      events.map((e) => e.ding_id_str),
      ["3", "2"],
    );
  });

  it("stops paging once an event older than from is reached", async () => {
    let calls = 0;
    const camera: CameraLike = {
      id: 1,
      name: "Front Door",
      async getEvents() {
        calls += 1;
        if (calls > 1) {
          throw new Error("Should not request another page after stop");
        }
        return {
          events: [
            makeEvent({ ding_id_str: "2", created_at: "2024-06-10T10:00:00.000Z" }),
            makeEvent({ ding_id_str: "1", created_at: "2024-05-01T10:00:00.000Z" }),
          ],
          meta: { pagination_key: "should-not-use" },
        };
      },
    };

    const events = await fetchCameraEvents(camera, {
      range: { from: new Date("2024-06-01T00:00:00.000Z") },
    });

    assert.deepEqual(
      events.map((e) => e.ding_id_str),
      ["2"],
    );
    assert.equal(calls, 1);
  });
});
