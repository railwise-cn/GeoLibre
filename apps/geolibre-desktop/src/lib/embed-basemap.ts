type EmbedBasemapMap = {
  once: (event: "style.load", listener: () => void) => void;
  off: (event: "style.load", listener: () => void) => void;
};

type EmbedBasemapState = {
  basemapStyleUrl: string;
  setBasemapStyleUrl: (url: string) => void;
};

type ApplyEmbedBasemapOptions = {
  map: EmbedBasemapMap;
  styleUrl: string;
  getState: () => EmbedBasemapState;
  timeoutMs?: number;
};

const BASEMAP_STYLE_TIMEOUT_MS = 12_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Applies an embed-requested basemap as a transaction.
 *
 * A rejected command must not leave either the Zustand store or the rendered
 * MapLibre style pointing at the failed selection. When the request still owns
 * the selection, restore the previous style and wait for its `style.load`
 * before returning the original failure to the host. A newer user selection
 * remains authoritative and is never overwritten by the rollback.
 */
export async function applyEmbedBasemapStyle({
  map,
  styleUrl,
  getState,
  timeoutMs = BASEMAP_STYLE_TIMEOUT_MS,
}: ApplyEmbedBasemapOptions): Promise<void> {
  const state = getState();
  const previousStyleUrl = state.basemapStyleUrl;
  const styleAlreadySelected = previousStyleUrl === styleUrl;
  // `isStyleLoaded()` also waits for style-owned images and every tile manager,
  // while `style.load` fires once the stylesheet itself is ready. Terrain or
  // slow tiles can therefore make it false after the only style.load event has
  // already fired. A same-URL request is an idempotent selection, so waiting
  // here would time out despite the requested style already being rendered.
  if (styleAlreadySelected) return;

  const waitForStyleLoad = (
    trigger: (() => void) | null,
    timeoutMessage: string,
  ): Promise<void> => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timeout);
      map.off("style.load", onStyleLoad);
      if (error) reject(error);
      else resolve();
    };
    const onStyleLoad = () => finish();
    const timeout = globalThis.setTimeout(
      () => finish(new Error(timeoutMessage)),
      timeoutMs,
    );
    map.once("style.load", onStyleLoad);
    if (trigger) {
      trigger();
    }
  });

  try {
    await waitForStyleLoad(
      () => state.setBasemapStyleUrl(styleUrl),
      "Timed out while loading the basemap style",
    );
  } catch (error) {
    const latest = getState();
    if (!styleAlreadySelected && latest.basemapStyleUrl === styleUrl) {
      try {
        await waitForStyleLoad(
          () => latest.setBasemapStyleUrl(previousStyleUrl),
          "Timed out while restoring the previous basemap style",
        );
      } catch (rollbackError) {
        throw new Error(`${errorMessage(error)}; ${errorMessage(rollbackError)}`);
      }
    }
    throw error;
  }
}
