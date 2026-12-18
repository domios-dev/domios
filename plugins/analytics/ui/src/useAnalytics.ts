import { useCallback, useEffect, useRef, useState } from "react";
import type { AnalyticsGroupBy } from "@codeterm/plugin-sdk";
import { createRefreshGate, type RefreshGate } from "../../../../src/lib/refreshGate";
import type { CompareOutcome, QueryOutcome } from "../../src/plugin";
import { compareAnalytics, onHostNotice, queryAnalytics } from "./bridge";
import {
  buildCompareQuery,
  compareNeedsClass,
  type CompareFilterState,
} from "./model/compare";
import type { Catalog } from "./model/options";
import { activeFilterCount, buildQuery, GROUP_BY_OPTIONS, NO_FILTERS, type FilterState } from "./model/query";
import { localTimeZone, rangeFor, type LocalRange, type RangePreset } from "./model/range";

export interface AnalyticsRequest {
  preset: RangePreset;
  groupBy: AnalyticsGroupBy;
  filters: FilterState;
}

export interface AnalyticsData {
  outcome: QueryOutcome | null;
  catalog: Catalog;
  nowMs: number;
  range: LocalRange;
  refreshing: boolean;
  refresh: () => void;
}

interface Loaded {
  outcome: QueryOutcome | null;
  catalog: Catalog;
  nowMs: number;
  range: LocalRange;
}

/**
 * Unfiltered readings per grouping give filter choices and stable tones; a filtered reading is fetched only
 * when a filter is set. Figures already on screen stay until the newer answer lands, and a stale answer is dropped.
 */
export function useAnalytics({ preset, groupBy, filters }: AnalyticsRequest): AnalyticsData {
  const [nonce, setNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const [loaded, setLoaded] = useState<Loaded>(() => ({
    outcome: null,
    catalog: {},
    nowMs: Date.now(),
    range: rangeFor(preset, new Date()),
  }));
  const gate = useRef<RefreshGate | null>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const filtersKey = JSON.stringify(filters);

  useEffect(() => {
    let cancelled = false;
    const now = new Date();
    const range = rangeFor(preset, now);
    const tz = localTimeZone();
    const current = filtersRef.current;
    setRefreshing(true);
    const catalog: Catalog = {};
    let selectionLoaded = false;
    const unfiltered = new Map(GROUP_BY_OPTIONS.map(({ value: group }) => [
      group,
      queryAnalytics(buildQuery(range, tz, group, NO_FILTERS)).then((outcome) => {
        if (!cancelled && outcome.kind === "snapshot") {
          catalog[group] = outcome.snapshot;
          if (selectionLoaded) setLoaded((current) => ({ ...current, catalog: { ...catalog } }));
        }
        return outcome;
      }),
    ]));
    const selected = activeFilterCount(current) > 0
      ? queryAnalytics(buildQuery(range, tz, groupBy, current))
      : unfiltered.get(groupBy) ?? Promise.resolve({ kind: "unavailable" } as const);
    void selected.then((outcome) => {
      if (cancelled) return;
      selectionLoaded = true;
      setLoaded({ outcome, catalog: { ...catalog }, nowMs: now.getTime(), range });
      setRefreshing(false);
    });
    void Promise.all([selected, ...unfiltered.values()]).then(() => {
      if (!cancelled) gate.current?.settled();
    });
    return () => { cancelled = true; };
  }, [preset, groupBy, filtersKey, nonce]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  // KPI notices re-read only while shown; being shown again after a hide is the single catch-up read.
  useEffect(() => {
    const freshness = createRefreshGate(refresh);
    gate.current = freshness;
    let shown = true;
    const stop = onHostNotice((notice) => {
      if (notice === "hidden") {
        shown = false;
        freshness.cancel();
        return;
      }
      if (notice === "shown") {
        if (shown) return;
        shown = true;
      } else if (!shown) {
        return;
      }
      freshness.request();
    });
    return () => {
      stop();
      freshness.cancel();
      if (gate.current === freshness) gate.current = null;
    };
  }, [refresh]);

  return { ...loaded, refreshing, refresh };
}

export interface CompareRequest {
  preset: RangePreset;
  filters: CompareFilterState;
  enabled: boolean;
}

export interface CompareData {
  outcome: CompareOutcome | null;
  nowMs: number;
  range: LocalRange;
  refreshing: boolean;
  refresh: () => void;
  classMissing: boolean;
}

/** Host compare projection only; medians and money stay as the host returned them. */
export function useCompareAnalytics({ preset, filters, enabled }: CompareRequest): CompareData {
  const [nonce, setNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(enabled);
  const [loaded, setLoaded] = useState<{ outcome: CompareOutcome | null; nowMs: number; range: LocalRange }>(() => ({
    outcome: null,
    nowMs: Date.now(),
    range: rangeFor(preset, new Date()),
  }));
  const sequence = useRef(0);
  const gate = useRef<RefreshGate | null>(null);
  const filtersKey = JSON.stringify(filters);
  const classMissing = compareNeedsClass(filters);

  useEffect(() => {
    if (!enabled || classMissing) {
      setRefreshing(false);
      if (classMissing) setLoaded((prev) => ({ ...prev, outcome: null, range: rangeFor(preset, new Date()) }));
      return;
    }
    const id = ++sequence.current;
    const now = new Date();
    const range = rangeFor(preset, now);
    const tz = localTimeZone();
    setRefreshing(true);
    void compareAnalytics(buildCompareQuery(range, tz, filters)).then((outcome) => {
      if (id !== sequence.current) return;
      setLoaded({ outcome, nowMs: now.getTime(), range });
      setRefreshing(false);
      gate.current?.settled();
    });
  }, [preset, filtersKey, nonce, enabled, classMissing, filters]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const freshness = createRefreshGate(refresh);
    gate.current = freshness;
    let shown = true;
    const stop = onHostNotice((notice) => {
      if (notice === "hidden") {
        shown = false;
        freshness.cancel();
        return;
      }
      if (notice === "shown") {
        if (shown) return;
        shown = true;
      } else if (!shown) {
        return;
      }
      freshness.request();
    });
    return () => {
      stop();
      freshness.cancel();
      if (gate.current === freshness) gate.current = null;
    };
  }, [refresh, enabled]);

  return { ...loaded, refreshing, refresh, classMissing };
}
