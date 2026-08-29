import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cooperativeGesturesFromSearch } from "../packages/map/src/map-controller";

describe("embed mobile gesture options", () => {
  it("enables native cooperative gestures for the preferred URL parameter", () => {
    assert.equal(cooperativeGesturesFromSearch("?gestureMode=cooperative"), true);
    assert.equal(cooperativeGesturesFromSearch("?gestureMode=COOPERATIVE"), true);
  });

  it("accepts the mobileGestures compatibility alias", () => {
    assert.equal(cooperativeGesturesFromSearch("?mobileGestures=cooperative"), true);
  });

  it("keeps direct and missing modes on the historical single-pointer path", () => {
    assert.equal(cooperativeGesturesFromSearch("?gestureMode=direct"), false);
    assert.equal(cooperativeGesturesFromSearch(""), false);
    assert.equal(cooperativeGesturesFromSearch("?mobileGestures=direct"), false);
  });

  it("gives the preferred gestureMode parameter precedence over its alias", () => {
    assert.equal(
      cooperativeGesturesFromSearch("?gestureMode=direct&mobileGestures=cooperative"),
      false,
    );
    assert.equal(
      cooperativeGesturesFromSearch("?gestureMode=cooperative&mobileGestures=direct"),
      true,
    );
  });
});
