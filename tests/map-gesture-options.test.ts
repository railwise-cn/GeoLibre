import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cooperativeGesturesFromSearch,
  embedControlVisibilityFromSearch,
  initialCameraFromSearch,
  mapOnlyControlVisibilityFromSearch,
  NAVIGATION_CONTROL_OPTIONS,
} from "../packages/map/src/map-controller";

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

describe("map-only built-in controls", () => {
  it("keeps NavigationControl to zoom +/- because compass is mounted separately", () => {
    assert.deepEqual(NAVIGATION_CONTROL_OPTIONS, {
      showCompass: false,
      showZoom: true,
    });
  });

  it("keeps the native navigation controls available when the app chrome is hidden", () => {
    assert.deepEqual(mapOnlyControlVisibilityFromSearch("?maponly=1"), {
      navigation: true,
      fullscreen: true,
      compass: true,
      geolocate: true,
      globe: true,
      terrain: true,
      scale: true,
      attribution: true,
      logo: false,
      "maptoolkit-logo": false,
      "layer-control": true,
    });
  });

  it("accepts bare and case-insensitive truthy maponly values", () => {
    for (const search of ["?maponly", "?maponly=TRUE", "?maponly=yes", "?maponly=on"]) {
      assert.equal(mapOnlyControlVisibilityFromSearch(search)?.navigation, true, search);
    }
  });

  it("leaves standalone and explicitly false maponly URLs on normal defaults", () => {
    assert.equal(mapOnlyControlVisibilityFromSearch(""), undefined);
    assert.equal(mapOnlyControlVisibilityFromSearch("?maponly=false"), undefined);
    assert.equal(mapOnlyControlVisibilityFromSearch("?layout=viewer"), undefined);
  });

  it("returns independent control maps for separate iframe sessions", () => {
    const first = mapOnlyControlVisibilityFromSearch("?maponly=1")!;
    const second = mapOnlyControlVisibilityFromSearch("?maponly=1")!;
    assert.notEqual(first, second);
    first.navigation = false;
    assert.equal(second.navigation, true);
  });

  it("parses a host JSON control policy without accepting unknown fields", () => {
    assert.deepEqual(
      embedControlVisibilityFromSearch(
        `?hzControls=${encodeURIComponent(JSON.stringify({
          zoom: false,
          fullscreen: true,
          layerControl: false,
          attribution: false,
          madeUpControl: true,
        }))}`,
      ),
      {
        navigation: false,
        fullscreen: true,
        "layer-control": false,
        attribution: false,
      },
    );
  });

  it("accepts a compact allow/deny control list", () => {
    assert.deepEqual(embedControlVisibilityFromSearch("?hzControls=zoom,fullscreen,!layers,-compass"), {
      navigation: true,
      fullscreen: true,
      "layer-control": false,
      compass: false,
    });
  });

  it("ignores malformed policies and preserves map-only legal controls", () => {
    assert.deepEqual(mapOnlyControlVisibilityFromSearch("?maponly=1&hzControls={bad"), {
      navigation: true,
      fullscreen: true,
      compass: true,
      geolocate: true,
      globe: true,
      terrain: true,
      scale: true,
      attribution: true,
      logo: false,
      "maptoolkit-logo": false,
      "layer-control": true,
    });
    assert.equal(
      mapOnlyControlVisibilityFromSearch(
        `?maponly=1&hzControls=${encodeURIComponent(JSON.stringify({
          navigation: false,
          fullscreen: false,
          compass: false,
          layerControl: false,
          attribution: false,
          logo: true,
        }))}`,
      )?.navigation,
      true,
    );
    assert.equal(mapOnlyControlVisibilityFromSearch("?maponly=1&hzControls=attribution=false")?.attribution, true);
    assert.equal(mapOnlyControlVisibilityFromSearch("?hzControls=attribution=false")?.attribution, true);
  });
});

describe("host-provided initial camera", () => {
  it("accepts a bounded HZ center and optional camera fields", () => {
    assert.deepEqual(
      initialCameraFromSearch("?hzCenter=121.55,29.87&hzZoom=10.5&hzBearing=-18&hzPitch=55"),
      { center: [121.55, 29.87], zoom: 10.5, bearing: -18, pitch: 55 },
    );
  });

  it("keeps malformed optional values from entering the map constructor", () => {
    assert.deepEqual(initialCameraFromSearch("?hzCenter=121.55,29.87&hzZoom=bad&hzPitch=99"), {
      center: [121.55, 29.87],
    });
  });

  it("rejects an invalid center and leaves standalone URLs unchanged", () => {
    assert.equal(initialCameraFromSearch(""), undefined);
    assert.equal(initialCameraFromSearch("?hzCenter=-181,40&hzZoom=10"), undefined);
    assert.equal(initialCameraFromSearch("?hzCenter=121.55"), undefined);
  });
});
