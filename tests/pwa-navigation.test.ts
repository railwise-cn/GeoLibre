import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  navigationFallbackDenylistForBase,
  normalizeAppBasePath,
} from "../apps/geolibre-desktop/vite-pwa-navigation";

function matches(denylist: readonly RegExp[], pathname: string): boolean {
  return denylist.some((entry) => entry.test(pathname));
}

describe("PWA navigation fallback paths", () => {
  it("normalizes absolute sub-path bases", () => {
    assert.equal(normalizeAppBasePath("/gis/"), "/gis/");
    assert.equal(normalizeAppBasePath(" /demo "), "/demo/");
    assert.equal(normalizeAppBasePath("/nested/app///"), "/nested/app/");
  });

  it("does not guess a path for relative or cross-origin bases", () => {
    for (const value of [undefined, null, "", ".", "./", "/", "demo/", "//cdn.example/gis/", "https://example.com/gis/"]) {
      assert.equal(normalizeAppBasePath(value), null, String(value));
    }
  });

  it("excludes the HZ root for both bare and embedded navigations", () => {
    const denylist = navigationFallbackDenylistForBase("/gis/");
    // Workbox applies these expressions to URL.pathname, not the query string.
    assert.equal(matches(denylist, "/gis/"), true);
    assert.equal(matches(denylist, new URL("https://hz.example/gis/?embed=1").pathname), true);
    assert.equal(matches(denylist, "/gis/assets/index.js"), true);
    assert.equal(matches(denylist, "/gis/other/path"), false);
    assert.equal(matches(denylist, "/demo/"), false);
  });

  it("handles nested absolute deployment prefixes without matching child routes", () => {
    const denylist = navigationFallbackDenylistForBase("/tools/geolibre/");
    assert.equal(matches(denylist, "/tools/geolibre/"), true);
    assert.equal(matches(denylist, "/tools/geolibre/project"), false);
    assert.equal(matches(denylist, "/tools/geolibre/assets/app.js"), true);
  });

  it("keeps the static sidecar and asset guards when no base is configured", () => {
    const denylist = navigationFallbackDenylistForBase();
    assert.equal(matches(denylist, "/sidecar/health"), true);
    assert.equal(matches(denylist, "/__geolibre_session"), true);
    assert.equal(matches(denylist, "/assets/index.js"), true);
    assert.equal(matches(denylist, "/"), false);
  });
});
