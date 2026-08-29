import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { type RefObject, useEffect } from "react";
import { getLayerBounds, sourceId, type MapController } from "@geolibre/map";
import type { Geometry } from "geojson";
import type { MapMouseEvent } from "maplibre-gl";
import {
  GEO_EDITOR_PLUGIN_ID,
  cancelGeoEditorInteraction,
  startGeoEditorDraw,
  startGeoEditorLayerEdit,
  subscribeGeoEditorInteraction,
  type GeoEditorEmbedDrawMode,
} from "@geolibre/plugins";
import { captureMapImage } from "../lib/print-layout-export";
import { applyEmbedBasemapStyle } from "../lib/embed-basemap";
import {
  buildEmbedEvent,
  buildEmbedFeatureSelectionPayload,
  buildEmbedLayer,
  embedEventTargets,
  embedEventVersions,
  embedLayerSummaries,
  embedRequestVersion,
  isEmbedOriginAllowed,
  parseEmbedRequest,
  readEmbedOrigins,
  requireEmbedLayer,
  resolveHighlightIds,
  type EmbedCommand,
  type EmbedEventType,
} from "../lib/embed-api";
import { fetchProjectFromUrl, projectUrlFromLocation } from "../lib/project-url";
import { resolveProjectXyzLayers } from "../lib/xyz-url";
import { isKnownWhiteboxToolId } from "../lib/whitebox-tool-url";
import { loadDataUrl } from "./useDataUrlLoader";
import type { createAppAPI } from "./usePlugins";

// Runtime `postMessage` API for a host page that frames GeoLibre (issue #1462).
// Where `?url=`, `?maponly`, and `?tool=` configure the app once at load time,
// this lets the host keep talking to a live map: fly to a record the user just
// clicked in the host UI, highlight it, open a processing tool, and learn when
// the user selects a feature, moves the map, or finishes a tool — all without
// reloading the iframe and throwing away the session.
//
// Trust: unlike the Jupyter bridges (which trust the page that embeds them), the
// host here is a third party, so the API stays off until the deployment names
// the origins it trusts via GEOLIBRE_EMBED_ORIGINS. Every inbound message is
// checked against that list and every outbound message is scoped to a listed
// origin, never "*" (unless the operator configured the "*" wildcard).

/** Minimum gap between `viewChanged` events while the user drags the map. */
const VIEW_THROTTLE_MS = 250;

type EmbedIdentifyHit = ReturnType<MapController["identifyFeatures"]>[number];
type EmbedSelectableHit = Omit<EmbedIdentifyHit, "featureId"> & { featureId: string };

interface ClusterSource {
  getClusterLeaves?: (
    clusterId: number,
    limit: number,
    offset: number,
  ) => Promise<GeoJSON.Feature[]>;
  getClusterExpansionZoom?: (clusterId: number) => Promise<number>;
}

function featureIdFromGeoJsonFeature(feature: GeoJSON.Feature): string | null {
  if (feature.id !== undefined && feature.id !== null) return String(feature.id);
  const properties = (feature.properties ?? {}) as Record<string, unknown>;
  for (const key of [
    "featureId",
    "projectId",
    "lineId",
    "stationId",
    "boreholeId",
    "controlPointId",
    "id",
  ]) {
    const value = properties[key];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return null;
}

function isClusterHit(hit: EmbedIdentifyHit): boolean {
  const properties = hit.properties ?? {};
  return properties.cluster_id !== undefined && properties.point_count !== undefined;
}

/**
 * Bridges a framed GeoLibre with an arbitrary host page over a versioned
 * `postMessage` protocol.
 *
 * Host → app: `loadProject`, `setView`, `highlightFeature`, `openTool`.
 * App → host: `ready`, `ack`, `projectLoaded`, `selectionChanged`,
 * `viewChanged`, `toolCompleted`, `serverFileWritten`.
 *
 * The hook is an inert no-op unless the app is framed AND the deployment
 * configured an origin allowlist (see {@link readEmbedOrigins}); a public build
 * with no allowlist can never be driven by the page that frames it.
 *
 * @param mapControllerRef - Ref to the live map controller (shared with
 *   MapCanvas and the other bridges), used to drive and read the camera.
 */
export function useEmbedApi(
  mapControllerRef: RefObject<MapController | null>,
  mapAppAPI: ReturnType<typeof createAppAPI> | null,
): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    // `ready` promises that every command is usable. Plugin-backed data loaders
    // join the API only after the map has initialized, so do not advertise the
    // bridge during the earlier render where that API is still absent.
    if (!mapAppAPI) return;
    const allowedOrigins = readEmbedOrigins();
    if (allowedOrigins.length === 0) return;
    const host = window.parent;
    // Not framed: there is no host to talk to (the app is the top-level page).
    if (!host || host === window) return;

    // Both learned from the host's first allowed message, and both pinned for
    // the rest of the session; see `embedEventTargets` / `embedEventVersions`
    // for what each is null until then.
    let hostOrigin: string | null = null;
    let hostVersion: 1 | 2 | null = null;
    let disposed = false;
    // A map click updates the shared store and the outbound event together.
    // Keeping the enriched payload here lets the store subscription publish a
    // single `selectionChanged` event instead of first publishing an empty
    // intermediate selection and then the feature details.
    let pendingFeatureSelection: {
      layerId: string;
      featureIds: string[];
      payload: Record<string, unknown>;
    } | null = null;

    const emit = (type: EmbedEventType, payload: Record<string, unknown>, version?: 1 | 2) => {
      if (disposed) return;
      const targets = embedEventTargets(hostOrigin, allowedOrigins);
      const versions = embedEventVersions(version, hostVersion);
      for (const eventVersion of versions) {
        const message = buildEmbedEvent(type, payload, eventVersion);
        for (const target of targets) {
          try {
            host.postMessage(message, target);
          } catch (error) {
            console.error("[GeoLibre] Failed to post embed event", error);
          }
        }
      }
    };

    const ack = (
      requestId: string | null,
      version: 1 | 2,
      ok: boolean,
      error?: string,
      result?: unknown,
    ) => {
      if (!requestId) return;
      emit(
        "ack",
        {
          requestId,
          ok,
          ...(error ? { error } : {}),
          ...(result === undefined ? {} : { result }),
        },
        version,
      );
    };

    const controller = () => mapControllerRef.current;
    const unsubscribeGeoEditor = subscribeGeoEditorInteraction((event) => {
      emit(event.type, event.payload as unknown as Record<string, unknown>);
    });

    // -- verbs ---------------------------------------------------------------

    // The URL the current project came from, echoed in `projectLoaded` so the
    // host can tell its own load from one the user triggered.
    let projectSourceUrl: string | null = projectUrlFromLocation();
    // A host can enlarge the click target for touch UIs without changing the
    // legacy store shape. Zero keeps the historical exact-point behavior.
    let identifyTolerancePx = 0;
    let loadAbort: AbortController | null = null;
    const dataLoadAborts = new Set<AbortController>();
    let dataLoadQueue: Promise<void> = Promise.resolve();
    let basemapLoadQueue: Promise<void> = Promise.resolve();

    const queueDataLoad = <T>(operation: () => Promise<T>): Promise<T> => {
      const next = dataLoadQueue.then(operation, operation);
      dataLoadQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const loadProjectFromUrl = async (url: string) => {
      // A second load supersedes the first; otherwise a slow fetch could land
      // after a newer one and leave the map showing the wrong project.
      loadAbort?.abort();
      const abort = new AbortController();
      loadAbort = abort;
      const project = await fetchProjectFromUrl(url, { signal: abort.signal });
      const resolved = await resolveProjectXyzLayers(project, abort.signal);
      if (abort.signal.aborted) return;
      projectSourceUrl = url;
      // Host-driven loads are transient deep links, like `?url=`: they are not
      // added to the recent-projects list.
      useAppStore.getState().loadProject(resolved, null, { rememberRecent: false });
    };

    const applySetView = (command: Extract<EmbedCommand, { type: "setView" }>) => {
      const map = controller();
      if (!map) throw new Error("The map is not ready yet");
      if (command.target.kind === "bbox") {
        const { kind: _kind, bbox, ...camera } = command.target;
        map.fitBounds(bbox, camera);
      }
      else {
        const { kind: _kind, ...camera } = command.target;
        map.flyTo(camera);
      }
    };

    const applySetBasemapNow = async (
      command: Extract<EmbedCommand, { type: "setBasemap" }>,
    ): Promise<void> => {
      const map = controller()?.getMap();
      if (!map) throw new Error("The map is not ready yet");
      await applyEmbedBasemapStyle({
        map,
        styleUrl: command.styleUrl,
        getState: () => useAppStore.getState(),
      });
    };

    const applySetBasemap = (
      command: Extract<EmbedCommand, { type: "setBasemap" }>,
    ): Promise<void> => {
      // MapLibre's style.load event does not identify the setStyle request that
      // produced it. Serialize host-driven swaps so an older load can never ACK
      // a newer command (or let a newer command ACK the wrong rendered style).
      const next = basemapLoadQueue.then(
        () => applySetBasemapNow(command),
        () => applySetBasemapNow(command),
      );
      basemapLoadQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const applyHighlight = (command: Extract<EmbedCommand, { type: "highlightFeature" }>) => {
      const { target } = command;
      const state = useAppStore.getState();
      const layer = state.layers.find((item) => item.id === target.layerId);
      if (!layer) throw new Error(`No layer with id "${target.layerId}"`);
      const ids = resolveHighlightIds(layer.geojson?.features ?? [], target);
      // A request that names nothing is the documented "clear the highlight"
      // form. A request that DOES name features but resolves to none is a
      // failure, not a clear: the id may be a typo, or the layer may keep its
      // features in its MapLibre source rather than `geojson` (vector tiles,
      // source-owned layers), where nothing can be resolved here. Report that
      // instead of wiping the user's selection behind an `ok` ack.
      const askedForFeatures = target.featureIds.length > 0 || target.filter !== null;
      if (askedForFeatures && ids.length === 0) {
        throw new Error(
          `highlightFeature matched no features in layer "${target.layerId}"` +
            (layer.geojson ? "" : " (the layer's features are not readable from the store)"),
        );
      }
      // Drive the store as well as the map so the Attribute table and Layers
      // panel agree with what the host highlighted, exactly as a map click does.
      state.selectLayer(target.layerId);
      state.selectFeatures(ids);
      controller()?.highlightFeature(layer, ids, { fit: target.fit });
      return ids;
    };

    const applyOpenTool = (command: Extract<EmbedCommand, { type: "openTool" }>) => {
      const state = useAppStore.getState();
      if (!isKnownWhiteboxToolId(command.id)) {
        // Mirror `?tool=<unknown>`: open Processing without a preselection
        // rather than silently doing nothing.
        state.setProcessingInitialTool(null);
        state.setProcessingOpen(true);
        throw new Error(`Unknown tool "${command.id}"`);
      }
      if (Object.keys(command.params).length > 0) {
        state.setProcessingRerun({
          kind: "whitebox",
          toolId: command.id,
          parameters: command.params,
        });
      }
      state.setProcessingInitialTool(command.id);
      state.setProcessingOpen(true);
    };

    const requireLayer = (layerId: string) =>
      requireEmbedLayer(useAppStore.getState().layers, layerId);

    const ensureGeoEditor = async () => {
      // Activation is idempotent at the plugin-manager boundary. Some builds
      // report false when the plugin was already active, so the requested
      // interaction remains the authoritative readiness check.
      await mapAppAPI.activatePlugin?.(GEO_EDITOR_PLUGIN_ID);
    };

    const runCommand = async (command: EmbedCommand): Promise<unknown> => {
      switch (command.type) {
        case "loadProject":
          await loadProjectFromUrl(command.url);
          return;
        case "setBasemap":
          await applySetBasemap(command);
          return;
        case "setView":
          applySetView(command);
          return;
        case "setTerrain": {
          const map = controller();
          if (!map) throw new Error("The map is not ready yet");
          if (command.exaggeration !== null) {
            map.setTerrainExaggeration(command.exaggeration);
          }
          if (!map.setTerrainEnabled(command.enabled)) {
            throw new Error("The terrain renderer is not ready yet");
          }
          return;
        }
        case "setIdentifyLayer": {
          if (command.layerId !== null) requireLayer(command.layerId);
          identifyTolerancePx = command.layerId === null ? 0 : command.tolerancePx ?? 0;
          useAppStore.getState().setIdentifyLayer(command.layerId);
          return;
        }
        case "highlightFeature":
          applyHighlight(command);
          return;
        case "openTool":
          applyOpenTool(command);
          return;
        case "startDraw": {
          await ensureGeoEditor();
          const mode: GeoEditorEmbedDrawMode =
            command.geometryType === "Point"
              ? "marker"
              : command.geometryType === "LineString"
                ? "line"
                : "polygon";
          if (!startGeoEditorDraw(mode)) throw new Error("GeoEditor is not available for drawing");
          return;
        }
        case "startEdit":
          requireLayer(command.layerId);
          await ensureGeoEditor();
          if (!(await startGeoEditorLayerEdit(mapAppAPI, command.layerId))) {
            throw new Error(`Layer "${command.layerId}" cannot be edited`);
          }
          return;
        case "cancelInteraction":
          await cancelGeoEditorInteraction(mapAppAPI);
          return;
        case "setLayerVisibility":
          requireLayer(command.layerId);
          useAppStore.getState().setLayerVisibility(command.layerId, command.visible);
          return;
        case "updateLayer": {
          const layer = requireLayer(command.layerId);
          const patch = { ...command.spec };
          // The id is addressed out-of-band. Ignore a redundant matching id so
          // it cannot accidentally become a new logical layer identity.
          delete patch.id;
          if (patch.name !== undefined && !patch.name.trim()) {
            throw new Error("updateLayer: name must be a non-empty string");
          }
          useAppStore.getState().updateLayer(layer.id, patch as Partial<GeoLibreLayer>);
          return;
        }
        case "removeLayer":
          requireLayer(command.layerId);
          useAppStore.getState().removeLayer(command.layerId);
          return;
        case "listLayers":
          return embedLayerSummaries(useAppStore.getState().layers);
        case "setFilter":
          requireLayer(command.layerId);
          useAppStore.getState().updateLayer(command.layerId, {
            embedFilter: command.expression ?? undefined,
          });
          return;
        case "getViewport": {
          const view = controller()?.readView();
          if (!view) throw new Error("The map is not ready yet");
          return view;
        }
        case "addLayer": {
          const state = useAppStore.getState();
          const layer = buildEmbedLayer(command.spec, state.layers);
          state.addLayer(layer, command.spec.beforeId);
          return layer.id;
        }
        case "addData": {
          const abort = new AbortController();
          dataLoadAborts.add(abort);
          const result = await queueDataLoad(() =>
            loadDataUrl(mapAppAPI, command.url, {
              styleUrl: command.styleUrl,
              signal: abort.signal,
              fit: command.fit,
            }),
          ).finally(() => dataLoadAborts.delete(abort));
          if (command.fit) {
            const bounds = useAppStore
              .getState()
              .layers.filter((layer) => result.fitLayerIds.includes(layer.id))
              .map(getLayerBounds)
              .filter((value) => value !== null);
            if (bounds.length) {
              controller()?.fitBounds([
                Math.min(...bounds.map((value) => value[0])),
                Math.min(...bounds.map((value) => value[1])),
                Math.max(...bounds.map((value) => value[2])),
                Math.max(...bounds.map((value) => value[3])),
              ]);
            }
          }
          return result.layerIds;
        }
        case "exportImage": {
          const map = controller()?.getMap();
          if (!map) throw new Error("The map is not ready yet");
          return captureMapImage(map).image.toDataURL("image/png");
        }
      }
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== host) return;
      if (!isEmbedOriginAllowed(event.origin, allowedOrigins)) return;
      const request = parseEmbedRequest(event.data);
      if (!request) return;
      // A valid, allowed message identifies the host: scope every later event to
      // exactly this origin. ("null" is an opaque origin, only reachable under
      // the wildcard, and cannot be used as a postMessage target.)
      if (!hostOrigin && event.origin && event.origin !== "null") hostOrigin = event.origin;
      const requestVersion = embedRequestVersion(event.data);
      hostVersion ??= requestVersion;
      if ("error" in request) {
        ack(request.requestId, requestVersion, false, request.error);
        return;
      }
      void runCommand(request.command).then(
        (result) => ack(request.requestId, requestVersion, true, undefined, result),
        (error: unknown) => {
          ack(
            request.requestId,
            requestVersion,
            false,
            error instanceof Error ? error.message : String(error),
          );
        },
      );
    };

    window.addEventListener("message", handleMessage);

    // -- events --------------------------------------------------------------

    const store = useAppStore.getState();
    let prevGeneration = store.projectGeneration;
    let prevSelectedLayer = store.selectedLayerId;
    let prevSelection = store.selectedFeatureIds.join(" ");
    const emittedRuns = new Set(store.processingHistory.map((run) => run.id));

    const unsubscribe = useAppStore.subscribe((state) => {
      if (state.projectGeneration !== prevGeneration) {
        prevGeneration = state.projectGeneration;
        emit("projectLoaded", {
          url: projectSourceUrl,
          name: state.projectName,
          layerIds: state.layers.map((layer) => layer.id),
        });
      }
      const selection = state.selectedFeatureIds.join(" ");
      if (selection !== prevSelection || state.selectedLayerId !== prevSelectedLayer) {
        prevSelection = selection;
        prevSelectedLayer = state.selectedLayerId;
        const pending = pendingFeatureSelection;
        const pendingMatches = Boolean(
          pending &&
            pending.layerId === state.selectedLayerId &&
            pending.featureIds.length === state.selectedFeatureIds.length &&
            pending.featureIds.every((id, index) => id === state.selectedFeatureIds[index]),
        );
        pendingFeatureSelection = null;
        emit(
          "selectionChanged",
          pendingMatches
            ? pending!.payload
            : {
                layerId: state.selectedLayerId,
                featureIds: [...state.selectedFeatureIds],
              },
        );
        if (pendingMatches) emit("featureSelected", pending!.payload);
      }
      for (const run of state.processingHistory) {
        if (emittedRuns.has(run.id)) continue;
        emittedRuns.add(run.id);
        emit("toolCompleted", {
          id: run.toolId,
          name: run.toolName,
          status: run.status,
          engine: run.engine,
          durationMs: run.durationMs,
          outputLayerNames: run.outputLayerNames ?? [],
          ...(run.error ? { error: run.error } : {}),
        });
        // File-based tools (the sidecar's conversion/Whitebox jobs) record where
        // they wrote; surface that as its own event so a host can pick the file
        // up server-side.
        if (run.status === "success" && run.outputPath) {
          emit("serverFileWritten", { path: run.outputPath, toolId: run.toolId });
        }
      }
    });

    // Camera events. The controller and its map appear asynchronously, so poll
    // animation frames until the map exists (same pattern as useCommandBridge).
    let viewMap: ReturnType<MapController["getMap"]> | null = null;
    let lastViewAt = 0;
    let trailingTimer: number | null = null;
    const postView = () => {
      const view = controller()?.readView();
      if (!view) return;
      lastViewAt = Date.now();
      emit("viewChanged", {
        bbox: view.bbox ?? null,
        center: view.center,
        zoom: view.zoom,
        bearing: view.bearing,
        pitch: view.pitch,
      });
    };

    const clearMapSelection = () => {
      pendingFeatureSelection = null;
      const state = useAppStore.getState();
      if (
        state.selectedLayerId === null &&
        state.selectedFeatureId === null &&
        state.selectedFeatureIds.length === 0
      ) {
        return;
      }
      useAppStore.setState({
        selectedLayerId: null,
        selectedFeatureId: null,
        selectedFeatureIds: [],
      });
    };

    const sourceForLayer = (
      map: ReturnType<MapController["getMap"]>,
      layerId: string,
    ): ClusterSource | null => {
      if (!map) return null;
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      const sourceIds = new Set<string>([sourceId(layerId)]);
      const metadataSourceId = layer?.metadata.sourceId;
      if (typeof metadataSourceId === "string") sourceIds.add(metadataSourceId);
      const metadataSourceIds = layer?.metadata.sourceIds;
      if (Array.isArray(metadataSourceIds)) {
        for (const value of metadataSourceIds) {
          if (typeof value === "string") sourceIds.add(value);
        }
      }
      for (const id of sourceIds) {
        try {
          const source = map.getSource(id) as unknown as ClusterSource | undefined;
          if (
            source &&
            (typeof source.getClusterLeaves === "function" ||
              typeof source.getClusterExpansionZoom === "function")
          ) {
            return source;
          }
        } catch {
          // A layer can be removed during a style reload. Keep looking at the
          // remaining source ids rather than turning a click into an error.
        }
      }
      return null;
    };

    const publishFeatureSelection = (hit: EmbedIdentifyHit) => {
      if (!hit.featureId) return;
      const layerId = String(hit.layerId);
      const featureId = String(hit.featureId);
      const properties = { ...(hit.properties ?? {}) };
      const geometry = (hit.geometry ?? null) as Geometry | null;
      const payload = buildEmbedFeatureSelectionPayload({
        layerId,
        featureId,
        properties,
        geometry,
      });
      const state = useAppStore.getState();
      const unchanged =
        state.selectedLayerId === layerId &&
        state.selectedFeatureIds.length === 1 &&
        state.selectedFeatureIds[0] === featureId;
      if (unchanged) {
        emit("selectionChanged", payload);
        emit("featureSelected", payload);
        return;
      }
      pendingFeatureSelection = {
        layerId,
        featureIds: [featureId],
        payload,
      };
      // Update all selection fields in one Zustand transaction. Calling the
      // public `selectLayer` and `selectFeatures` actions separately would
      // briefly publish an empty selection to an embedded host.
      useAppStore.setState({
        selectedLayerId: layerId,
        selectedFeatureId: featureId,
        selectedFeatureIds: [featureId],
      });
    };

    const clickSequence = { value: 0 };
    const handleClusterClick = async (
      map: NonNullable<ReturnType<MapController["getMap"]>>,
      hit: EmbedIdentifyHit,
      event: MapMouseEvent,
      sequence: number,
    ) => {
      const clusterId = Number(hit.properties?.cluster_id);
      const pointCount = Math.max(1, Number(hit.properties?.point_count) || 1);
      const source = Number.isFinite(clusterId) ? sourceForLayer(map, hit.layerId) : null;
      if (source?.getClusterLeaves) {
        try {
          // HZ project layers are small, but cap the request so a generic
          // embed cannot make a click allocate an unbounded leaf array.
          const leaves = await source.getClusterLeaves(clusterId, Math.min(pointCount, 1000), 0);
          if (disposed || sequence !== clickSequence.value) return;
          const identified: EmbedSelectableHit[] = [];
          for (const feature of leaves) {
            const featureId = featureIdFromGeoJsonFeature(feature);
            if (!featureId) continue;
            identified.push({
              layerId: hit.layerId,
              featureId,
              properties: (feature.properties ?? {}) as Record<string, unknown>,
              geometry: (feature.geometry ?? null) as Geometry | null,
            });
          }
          // A one-feature cluster is effectively an ordinary point (this can
          // occur when a source has a very small cluster radius), so select it
          // immediately and let the host navigate to its workbench.
          if (identified.length === 1) {
            publishFeatureSelection(identified[0]);
            return;
          }
        } catch (error) {
          console.warn("[GeoLibre] Could not read cluster leaves", error);
        }
      }

      // Multiple leaves cannot be mapped to one project without guessing. Use
      // MapLibre's expansion zoom when available, then let the user click the
      // now-separated project point. This keeps the selection semantically
      // correct while making clustered HZ points usable on the first click.
      let targetZoom: number | null = null;
      if (source?.getClusterExpansionZoom && Number.isFinite(clusterId)) {
        try {
          targetZoom = await source.getClusterExpansionZoom(clusterId);
        } catch {
          targetZoom = null;
        }
      }
      if (disposed || sequence !== clickSequence.value) return;
      if (targetZoom === null || !Number.isFinite(targetZoom)) {
        const currentZoom = typeof map.getZoom === "function" ? map.getZoom() : 10;
        targetZoom = currentZoom + 2;
      }
      const maxZoom = typeof map.getMaxZoom === "function" ? map.getMaxZoom() : 24;
      map.easeTo({
        center: [event.lngLat.lng, event.lngLat.lat],
        zoom: Math.min(maxZoom, targetZoom),
        duration: 320,
      });
      clearMapSelection();
    };

    const onMapClick = (event: MapMouseEvent) => {
      const map = controller()?.getMap();
      if (!map) return;
      const sequence = ++clickSequence.value;
      const identifyLayerId = useAppStore.getState().identifyLayerId ?? undefined;
      const hits =
        controller()?.identifyFeatures(
          [event.lngLat.lng, event.lngLat.lat],
          identifyLayerId,
          identifyTolerancePx,
        ) ?? [];
      // Project points are the primary HZ target. Prefer them over an
      // intersecting rail line, then prefer any other point feature over a
      // polygon/line hit so a click remains useful for station layers too.
      const hit =
        hits.find(
          (candidate) =>
            candidate.properties?.entityType === "project" &&
            (Boolean(candidate.featureId) || isClusterHit(candidate)),
        ) ??
        hits.find(
          (candidate) =>
            candidate.geometry?.type === "Point" &&
            (Boolean(candidate.featureId) || isClusterHit(candidate)),
        ) ??
        hits.find((candidate) => Boolean(candidate.featureId) || isClusterHit(candidate));
      if (!hit) {
        clearMapSelection();
        return;
      }
      if (isClusterHit(hit)) {
        void handleClusterClick(map, hit, event, sequence);
        return;
      }
      publishFeatureSelection(hit);
    };

    const onMapMove = () => {
      const elapsed = Date.now() - lastViewAt;
      if (elapsed >= VIEW_THROTTLE_MS) {
        if (trailingTimer !== null) {
          window.clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        postView();
        return;
      }
      // Within the throttle window: schedule the trailing edge so the host still
      // gets the final position of a drag.
      if (trailingTimer !== null) return;
      trailingTimer = window.setTimeout(() => {
        trailingTimer = null;
        postView();
      }, VIEW_THROTTLE_MS - elapsed);
    };
    let rafId: number | null = null;
    const attach = () => {
      const map = controller()?.getMap();
      if (!map) {
        rafId = requestAnimationFrame(attach);
        return;
      }
      viewMap = map;
      map.on("move", onMapMove);
      map.on("moveend", onMapMove);
      map.on("click", onMapClick);
    };
    rafId = requestAnimationFrame(attach);

    emit("ready", { version: __GEOLIBRE_VERSION__ });

    return () => {
      disposed = true;
      unsubscribeGeoEditor();
      window.removeEventListener("message", handleMessage);
      unsubscribe();
      loadAbort?.abort();
      for (const abort of dataLoadAborts) abort.abort();
      dataLoadAborts.clear();
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (trailingTimer !== null) window.clearTimeout(trailingTimer);
      viewMap?.off("move", onMapMove);
      viewMap?.off("moveend", onMapMove);
      viewMap?.off("click", onMapClick);
    };
  }, [mapControllerRef, mapAppAPI]);
}
