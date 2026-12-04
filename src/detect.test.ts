import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeCropBox,
  cropPathFor,
  decodeYoloPoseOutput,
  detectSidecarPathFor,
  isCropThumbnail,
  nonMaxSuppression,
  scorePeople,
  type LetterboxInfo,
  type PersonDetection,
} from "./detect.js";
import {
  isSampleThumbnail,
  sampleFramePath,
  screenshotNameFor,
} from "./thumb-samples.js";

function person(
  box: [number, number, number, number],
  score = 0.9,
): PersonDetection {
  return {
    box,
    score,
    keypoints: Array.from({ length: 17 }, () => ({
      x: (box[0] + box[2]) / 2,
      y: (box[1] + box[3]) / 2,
      confidence: 0.1,
    })),
  };
}

describe("path helpers", () => {
  it("builds crop and sidecar paths", () => {
    const thumb = "/data/cam/thumbs/clip.jpg";
    assert.equal(cropPathFor(thumb), "/data/cam/thumbs/clip.crop.jpg");
    assert.equal(
      detectSidecarPathFor(thumb),
      "/data/cam/thumbs/clip.detect.json",
    );
    assert.equal(isCropThumbnail("clip.crop.jpg"), true);
    assert.equal(isCropThumbnail("clip.jpg"), false);
    assert.equal(sampleFramePath(thumb, "25"), "/data/cam/thumbs/clip.p25.jpg");
    assert.equal(isSampleThumbnail("clip.p01.jpg"), true);
    assert.equal(isSampleThumbnail("clip.p50.crop.jpg"), true);
    assert.equal(isSampleThumbnail("clip.jpg"), false);
  });
});

describe("screenshotNameFor", () => {
  it("uses the UTC capture time from the thumbnail name", () => {
    assert.equal(
      screenshotNameFor(
        "/data/Game Room/2026-12-03/thumbs/2026-12-03T02-24-05-000Z_7714897901705028801.p20.jpg",
      ),
      "Screenshot 2026-12-03 022405.png",
    );
  });

  it("numbers later copies from the same second", () => {
    assert.equal(
      screenshotNameFor("/data/cam/thumbs/2026-12-01T02-54-02-000Z_1.jpg", 2),
      "Screenshot 2026-12-01 025402 (2).png",
    );
  });

  it("rejects names without a capture timestamp", () => {
    assert.throws(() => screenshotNameFor("/data/cam/thumbs/clip.jpg"));
  });
});

describe("scorePeople", () => {
  it("ranks larger confident detections higher", () => {
    const small = person([10, 10, 30, 40], 0.5);
    const large = person([10, 10, 200, 400], 0.9);
    assert.ok(scorePeople([large]) > scorePeople([small]));
  });
});

describe("nonMaxSuppression", () => {
  it("keeps the higher-scoring overlapping box", () => {
    const kept = nonMaxSuppression(
      [person([10, 10, 50, 50], 0.6), person([12, 12, 52, 52], 0.9)],
      0.5,
    );
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.score, 0.9);
  });

  it("keeps non-overlapping boxes", () => {
    const kept = nonMaxSuppression(
      [person([0, 0, 10, 10], 0.8), person([100, 100, 120, 120], 0.7)],
      0.5,
    );
    assert.equal(kept.length, 2);
  });
});

describe("decodeYoloPoseOutput", () => {
  it("decodes a synthetic [1,56,N] tensor into source pixels", () => {
    const anchors = 2;
    const channels = 56;
    const data = new Float32Array(channels * anchors);

    // Anchor 0: person at letterbox coords cx=320, cy=320, w=100, h=200, score=0.95
    data[0 * anchors + 0] = 320;
    data[1 * anchors + 0] = 320;
    data[2 * anchors + 0] = 100;
    data[3 * anchors + 0] = 200;
    data[4 * anchors + 0] = 0.95;
    // One visible keypoint at (320, 300)
    data[5 * anchors + 0] = 320;
    data[6 * anchors + 0] = 300;
    data[7 * anchors + 0] = 0.9;

    // Anchor 1: below threshold
    data[4 * anchors + 1] = 0.01;

    const info: LetterboxInfo = {
      scale: 0.25,
      padX: 0,
      padY: 140,
      width: 2560,
      height: 1440,
    };

    const people = decodeYoloPoseOutput(data, [1, 56, anchors], info, 0.4);
    assert.equal(people.length, 1);
    const [x1, y1, x2, y2] = people[0]!.box;
    // mapX = x / 0.25, mapY = (y - 140) / 0.25
    assert.ok(Math.abs(x1 - (320 - 50) / 0.25) < 1e-6);
    assert.ok(Math.abs(y1 - (320 - 100 - 140) / 0.25) < 1e-6);
    assert.ok(Math.abs(x2 - (320 + 50) / 0.25) < 1e-6);
    assert.ok(Math.abs(y2 - (320 + 100 - 140) / 0.25) < 1e-6);
    assert.equal(people[0]!.keypoints.length, 17);
    assert.ok(people[0]!.keypoints[0]!.confidence > 0.8);
  });
});

describe("computeCropBox", () => {
  it("returns null when there are no detections", () => {
    assert.equal(computeCropBox([], 2560, 1440), null);
  });

  it("pads the subject union to portrait 3:4 when possible", () => {
    const crop = computeCropBox(
      [person([100, 100, 300, 400])],
      2560,
      1440,
      { pad: 0, minFrac: 0 },
    );
    assert.ok(crop);
    assert.ok(crop!.x >= 0);
    assert.ok(crop!.y >= 0);
    assert.ok(crop!.x + crop!.width <= 2560);
    assert.ok(crop!.y + crop!.height <= 1440);
    // 200x300 subject → portrait 3:4 => 225x300
    assert.ok(Math.abs(crop!.width / crop!.height - 0.75) < 0.02);
    assert.ok(crop!.width >= 200);
    assert.ok(crop!.height >= 300);
  });

  it("keeps a tight box when aspect is disabled", () => {
    const crop = computeCropBox(
      [person([100, 100, 300, 400]), person([400, 150, 600, 450])],
      2560,
      1440,
      { pad: 0.05, aspect: null, minFrac: 0 },
    );
    assert.ok(crop);
    assert.ok(crop!.width < 700);
    assert.ok(crop!.height < 500);
  });

  it("can expand to a landscape aspect when requested", () => {
    const crop = computeCropBox(
      [person([100, 100, 300, 400])],
      2560,
      1440,
      { pad: 0, aspect: 1.6, minFrac: 0 },
    );
    assert.ok(crop);
    assert.ok(
      crop!.width / crop!.height > 1.55 && crop!.width / crop!.height < 1.65,
    );
  });

  it("clamps to image bounds", () => {
    const crop = computeCropBox(
      [person([0, 0, 50, 50])],
      200,
      100,
      { pad: 0.5, aspect: 1.6, minFrac: 0 },
    );
    assert.ok(crop);
    assert.equal(crop!.x, 0);
    assert.equal(crop!.y, 0);
    assert.ok(crop!.x + crop!.width <= 200);
    assert.ok(crop!.y + crop!.height <= 100);
  });

  it("enforces a minimum crop fraction", () => {
    const crop = computeCropBox(
      [person([1000, 600, 1050, 680])],
      2560,
      1440,
      { pad: 0, aspect: 1.6, minFrac: 0.35 },
    );
    assert.ok(crop);
    assert.ok(crop!.width >= 2560 * 0.35 - 1);
  });

  it("includes confident keypoints outside the box", () => {
    const det = person([200, 200, 400, 400]);
    det.keypoints[0] = { x: 50, y: 50, confidence: 0.9 };
    const crop = computeCropBox([det], 2560, 1440, {
      pad: 0,
      aspect: 1.6,
      minFrac: 0,
      keypointMinConf: 0.3,
    });
    assert.ok(crop);
    assert.ok(crop!.x <= 50);
    assert.ok(crop!.y <= 50);
  });
});
