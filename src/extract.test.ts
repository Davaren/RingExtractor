import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterCameras } from "./extract.js";

describe("filterCameras", () => {
  const cameras = [
    { id: 1, name: "Front" },
    { id: 2, name: "Back" },
    { id: 3, name: "Garage" },
  ];

  it("returns all cameras when no filters are set", () => {
    assert.deepEqual(filterCameras(cameras, {}), cameras);
  });

  it("includes only selected camera IDs", () => {
    assert.deepEqual(filterCameras(cameras, { cameraIds: [2, 3] }), [
      { id: 2, name: "Back" },
      { id: 3, name: "Garage" },
    ]);
  });

  it("excludes listed camera IDs", () => {
    assert.deepEqual(filterCameras(cameras, { excludeCameraIds: [1] }), [
      { id: 2, name: "Back" },
      { id: 3, name: "Garage" },
    ]);
  });

  it("applies exclude after include", () => {
    assert.deepEqual(
      filterCameras(cameras, { cameraIds: [1, 2], excludeCameraIds: [2] }),
      [{ id: 1, name: "Front" }],
    );
  });
});
