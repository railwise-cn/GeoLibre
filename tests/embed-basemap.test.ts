import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEmbedBasemapStyle } from "../apps/geolibre-desktop/src/lib/embed-basemap";

type StyleListener = () => void;

function fixture(initialStyle = "/styles/old.json") {
  const listeners = new Set<StyleListener>();
  const setCalls: string[] = [];
  const state = {
    basemapStyleUrl: initialStyle,
    setBasemapStyleUrl(url: string) {
      setCalls.push(url);
      state.basemapStyleUrl = url;
    },
  };
  const map = {
    isStyleLoaded: () => false,
    once: (_event: "style.load", listener: StyleListener) => listeners.add(listener),
    off: (_event: "style.load", listener: StyleListener) => listeners.delete(listener),
  };
  const emitStyleLoad = () => {
    for (const listener of [...listeners]) listener();
  };
  return { emitStyleLoad, listeners, map, setCalls, state };
}

describe("applyEmbedBasemapStyle", () => {
  it("immediately accepts an already-selected style even while tiles are still loading", async () => {
    const test = fixture("/styles/city.json");
    test.map.isStyleLoaded = () => false;

    await applyEmbedBasemapStyle({
      map: test.map,
      styleUrl: "/styles/city.json",
      getState: () => test.state,
      timeoutMs: 5,
    });

    assert.deepEqual(test.setCalls, []);
    assert.equal(test.listeners.size, 0);
  });

  it("resolves only after the requested style is rendered", async () => {
    const test = fixture();
    const pending = applyEmbedBasemapStyle({
      map: test.map,
      styleUrl: "/styles/city.json",
      getState: () => test.state,
      timeoutMs: 50,
    });

    assert.deepEqual(test.setCalls, ["/styles/city.json"]);
    assert.equal(test.listeners.size, 1);
    test.emitStyleLoad();
    await pending;

    assert.equal(test.state.basemapStyleUrl, "/styles/city.json");
    assert.equal(test.listeners.size, 0);
  });

  it("restores and renders the previous style before rejecting a timed-out swap", async () => {
    const test = fixture();
    const pending = applyEmbedBasemapStyle({
      map: test.map,
      styleUrl: "/styles/missing.json",
      getState: () => test.state,
      timeoutMs: 5,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(test.setCalls, ["/styles/missing.json", "/styles/old.json"]);
    assert.equal(test.state.basemapStyleUrl, "/styles/old.json");
    test.emitStyleLoad();

    await assert.rejects(pending, /Timed out while loading the basemap style/);
    assert.equal(test.listeners.size, 0);
  });

  it("does not overwrite a newer user selection when the host swap times out", async () => {
    const test = fixture();
    const pending = applyEmbedBasemapStyle({
      map: test.map,
      styleUrl: "/styles/missing.json",
      getState: () => test.state,
      timeoutMs: 5,
    });
    test.state.basemapStyleUrl = "/styles/user-choice.json";

    await assert.rejects(pending, /Timed out while loading the basemap style/);
    assert.deepEqual(test.setCalls, ["/styles/missing.json"]);
    assert.equal(test.state.basemapStyleUrl, "/styles/user-choice.json");
    assert.equal(test.listeners.size, 0);
  });
});
