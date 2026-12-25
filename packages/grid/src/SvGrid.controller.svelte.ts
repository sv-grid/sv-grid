import {
    applyGroupAggregate,
    applyRowPredicate,
    compileExcelFilter,
    type CompiledExcelFilter,
    getAdvancedFilterEngine,
    type GridPredicateExpr,
    normalizeForFilter,
    createColumnVirtualizer,
    createCoreRowModel,
    createExpandedRowModel,
    createFilteredRowModel,
    createGroupedRowModel,
    createTreeRowModel,
    createSvelteVirtualizer,
    createSortedRowModel,
    createSvGrid,
    getGridCellDomId,
    sortFns,
    type CellEditorOption,
    type Column,
    type ColumnDef,
    type CustomFilterContext,
    type Row,
    type RowData,
    type TableFeatures,
    type ChartType,
    type ChartSpec,
    type ChartReducer,
    type ChartTimeBucket,
    type ChartValueFormat,
    type ChartZoomWindow,
    type ChartPanelIndicator,
    type ChartFormatState,
    type OhlcColumns,
  } from "./index";
import {
  createRowScrollScaling,
  resolveMaxDomHeight,
} from "./virtualization/scroll-scaling";
import { buildPreMeasureItems } from "./virtualization/virtualizer";
// Not on the public barrel: turns a lazy row list into a plain array before a full pass.
import { denseRows, type RowModelFactory } from "./core";
import { isWindowedData } from "./windowed-brand";
import { applyFieldColumns } from "./grid-extension.svelte";
import { DEV } from "esm-env";
import type { ColumnStat } from "./conditional-formatting";
import type {
    Props,
    SelectionRange,
    CellEditState,
    FilterOperator,
    MenuPosition,
    ContextMenuTarget,
    ChartingConfig,
  } from "./SvGrid.types";
import {
    rawToNumber,
  } from "./SvGrid.helpers";
import { createFeatures } from "./features";
import { pushHistory, type HistoryStep as SharedHistoryStep } from "./history";
import {
    createScrollSync,
  } from "./scroll-sync";
import {
    createKeyboard,
  } from "./keyboard-handlers";
import {
    createSummaries,
  } from "./summaries";

import {
    createMenus,
  } from "./menus";
import {
    createCellRender,
  } from "./cell-render";
import {
    createEditing,
  } from "./editing";
import {
    createSelection,
    headerSelectionStateOf,
    loadedRows,
    tickedCount,
    tickedOriginals,
  } from "./selection";
import {
    createColumns,
  } from "./columns";
import {
    resolveColumnTypes,
  } from "./column-types";
import {
    computeColumnGroupMeta,
    hiddenLeavesForCollapse,
  } from "./column-groups";
import { resolveColumnId } from "./column-id";
import { customFilterIsActive } from "./custom-filter";
import { buildAutoGroupColumns, insertGroupFooters, paginateGroupedRows } from "./group-display";
import {
    createGridApi,
  } from "./build-api";
import {
    createClipboard,
  } from "./clipboard";
import { resolveGridMessages } from "./grid-messages";
import { announce } from "./a11y/live-region";
import {
  filterAnnouncement,
  selectionAnnouncement,
} from "./a11y/grid-announcements";
import { getPivotEngine, hasPivotEngine } from "./pivot-view.svelte";
import {
    filterOperatorOptions,
    fallbackOperatorOption,
    TEXT_OPERATORS,
    NUMBER_OPERATORS,
    DATE_OPERATORS,
    CHECKBOX_OPERATORS,
    operatorOption,
    operatorsForColumn,
    defaultOperatorFor,
    operatorLabelFor,
    takesNoValue,
    addedOperator,
  } from "./filter-operators";
import {
    type FacetBucket,
    isBucketableColumn,
    buildBuckets,
    isInBucket,
  } from "./facet-buckets";
import {
    getColumnBaseValue,
    isGroupRow,
    toolPanelHeaderLabel,
    formatSummaryNumeric,
    getColumnAlign,
    getPinnedCellValue,
    getColumnAccessorValue,
    columnDefMatchesId,
  } from "./cell-values";
import { untrack, type Snippet } from "svelte";

/**
 * Conservative fallback for the browser's max element height, used during SSR
 * or if runtime detection fails. 8M is below every known engine cap (Firefox
 * ~17.9M, Chrome/Safari ~33.5M) so it is always safe, if coarser than needed.
 */
const MAX_DOM_SCROLL_HEIGHT_FALLBACK = 8_000_000;
/**
 * The tallest a list is drawn, whatever the browser would scroll. Paint runs on
 * 32-bit floats, which past 2^24 px lose whole pixels: rows draw in pairs, with
 * text out of line. This leaves room under that for a header and what follows.
 */
const MAX_DOM_PAINT_HEIGHT = 16_000_000;

/** Columns the column window moves by during a horizontal scroll. */
const COLUMN_WINDOW_STEP = 3;
/** The default `columnOverscan`. A margin of 2 measured 6% less scroll work,
 *  but the window at rest is `1 + columnOverscan` columns wide wherever the
 *  viewport measures 0 px - jsdom, where apps test their grids - and 2 left
 *  the fourth column out of tests that read it. */
const COLUMN_OVERSCAN = 3;
/** Rows past the viewport in the first paint; the rest of `overscan` follows a frame later. */
const MOUNT_OVERSCAN = 2;

/**
 * The same ids with the same values, as `JSON.stringify` equality meant. Maps
 * that tick a different number of rows differ, which the recorded counts say
 * without a pass over a million keys.
 */
function sameSelection(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
  if (a === b) return true;
  if (tickedCount(a) !== tickedCount(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (a[key] !== b[key] || !(key in b)) return false;
  return true;
}

/**
 * The grouping stage, kept while its input rows, grouping and columns are the
 * same. Expanding or collapsing a group changes `expanded`, which re-runs the
 * row pipeline, but not the groups: the filter and sort stages hand this
 * stage the same array again, and group rows read their expansion when
 * called. Re-bucketing every row per toggle made one expand ~400 ms at 100k
 * rows. Here rather than in core.ts, whose headless entry has no room.
 */
export function keepGroups<TData extends RowData>(stage: RowModelFactory<TData>): RowModelFactory<TData> {
  // Closure variables rather than an object: they minify, property names do not.
  let input: unknown, grouping: unknown, columns: unknown, output: Row<TData>[] | undefined;
  return (args) => {
    const g = args.table.getState().grouping;
    const c = args.table.getAllColumns();
    if (output && input === args.rows && grouping === g && columns === c) return output;
    const out = stage(args);
    // Nothing kept while ungrouped, so the last groups are not held.
    output = g?.length ? out : undefined;
    input = args.rows;
    grouping = g;
    columns = c;
    return out;
  };
}

/**
 * The browser's actual maximum *scrollable* element height in CSS px. Browsers
 * clamp how tall a single element may be, and the cap is lower on mobile /
 * high-DPR devices (the physical limit is in device px, so a 3x-DPR phone has
 * ~1/3 the CSS-px cap of a 1x desktop). Past that cap a scroll container
 * silently clamps its `scrollHeight` and the tail rows of a huge virtualized
 * grid become unreachable.
 *
 * We measure two signals from one offscreen probe and keep the smaller (see
 * `resolveMaxDomHeight`): the probe's clamped `offsetHeight`, AND the
 * `scrollHeight` a real `overflow:auto` container exposes for it. The second
 * matters because mobile WebKit/Blink can report a generous `offsetHeight` yet
 * expose a smaller scrollable range - trusting the layout height alone is what
 * stranded the last rows on phones. Using a real scroll container also folds in
 * DPR clamping for free. Cached, but re-probed when the device pixel ratio
 * changes (browser zoom) since the physical-pixel cap moves with it (#85).
 */
let detectedMaxDomHeight: number | null = null;
let detectedAtDpr = 0;
const currentDpr = () => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
/**
 * Seed the `hiddenColumns` map from any column def marked `visible: false`.
 * Walks groups so a hidden group hides all of its leaf columns. Keyed by the
 * same id `setColumnVisible` uses (`id ?? field`), so user toggles afterward
 * stay consistent. Run once at mount; prop changes don't re-apply it.
 */
function initialHiddenColumns<
  TFeatures extends TableFeatures,
  TData extends RowData,
>(
  defs: ReadonlyArray<ColumnDef<TFeatures, TData>>,
): Record<string, boolean> {
  const hidden: Record<string, boolean> = {};
  const walk = (
    cols: ReadonlyArray<ColumnDef<TFeatures, TData>>,
    inheritedHidden: boolean,
  ) => {
    for (const def of cols) {
      const hide = inheritedHidden || def.visible === false;
      if (def.columns?.length) {
        walk(def.columns, hide);
      } else if (hide) {
        const id = def.id ?? def.field;
        if (id) hidden[id] = true;
      }
    }
  };
  walk(defs, false);
  return hidden;
}

function getMaxDomScrollHeight(): number {
  // Escape hatch: a page may pin the cap via `window.__svgridMaxDomHeight`.
  // Checked before the cache so it always wins. Two uses: reproducing a
  // phone's lower element-height limit on desktop (and our e2e coverage of
  // the huge-list path), and overriding detection on a device where it reads
  // wrong. A non-positive / non-finite value is ignored.
  if (typeof window !== "undefined") {
    const forced = (window as unknown as { __svgridMaxDomHeight?: unknown })
      .__svgridMaxDomHeight;
    if (typeof forced === "number" && Number.isFinite(forced) && forced > 0) {
      return forced;
    }
  }
  if (detectedMaxDomHeight != null && detectedAtDpr === currentDpr()) return detectedMaxDomHeight;
  if (typeof document === "undefined" || !document.body) {
    return MAX_DOM_SCROLL_HEIGHT_FALLBACK;
  }
  try {
    // The wrapper is itself an `overflow:auto` scroll container (kept tiny and
    // offscreen so it never affects page layout or scroll), so we can read the
    // height it actually exposes as scrollable - not just the probe's layout
    // height. On high-DPR mobile the two diverge and the scrollable one is the
    // limit that matters.
    const wrap = document.createElement("div");
    wrap.style.cssText =
      "position:fixed;top:0;left:-9999px;width:1px;height:100px;overflow:auto;visibility:hidden;pointer-events:none;";
    const probe = document.createElement("div");
    probe.style.cssText = "width:1px;height:1000000000px;";
    wrap.appendChild(probe);
    document.body.appendChild(wrap);
    const layoutCap = probe.offsetHeight;
    const scrollCap = wrap.scrollHeight;
    document.body.removeChild(wrap);
    detectedMaxDomHeight = Math.min(
      resolveMaxDomHeight(layoutCap, scrollCap, MAX_DOM_SCROLL_HEIGHT_FALLBACK),
      MAX_DOM_PAINT_HEIGHT,
    );
  } catch {
    detectedMaxDomHeight = MAX_DOM_SCROLL_HEIGHT_FALLBACK;
  }
  detectedAtDpr = currentDpr();
  return detectedMaxDomHeight;
}

/**
 * Observe an element's size, but run the callback on the next animation frame
 * and coalesce bursts into a single call. This is what keeps the benign but
 * noisy "ResizeObserver loop completed with undelivered notifications" warning
 * out of the console: the browser emits it when an observer callback
 * synchronously mutates layout in a way that would require another notification
 * within the same delivery cycle - which our callbacks do (they bump reactive
 * versions / remeasure, driving a re-layout of the observed element). Deferring
 * the work to the next frame lets the current delivery finish cleanly, so the
 * loop never spans a single cycle. This is especially visible when swapping the
 * whole grid (e.g. switching demos), which remounts everything at once.
 * Returns a disconnect function suitable for an $effect cleanup.
 */
function observeSizeRaf(el: Element, cb: () => void): () => void {
  let frame = 0;
  const observer = new ResizeObserver(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      cb();
    });
  });
  observer.observe(el);
  return () => {
    if (frame) cancelAnimationFrame(frame);
    observer.disconnect();
  };
}

/**
 * SvGrid controller. The component's entire reactive core - every $state,
 * $derived, $effect and handler - lives here so SvGrid.svelte can stay a thin
 * view. Instantiated once during the component's init (so $effect attaches to
 * the component lifecycle) and consumed through the returned getters.
 */
export type SvGridController<
  TFeatures extends TableFeatures = TableFeatures,
  TData extends RowData = RowData,
> = ReturnType<typeof createSvGridController<TFeatures, TData>>;

/**
 * The grid's scrollbars (`<sv-grid-scrollbar>`, sv-grid-scrollbar.ts): a
 * custom element defined when its module loads, started by the first grid
 * that mounts. They are drawn only after the grid has measured itself, and
 * only once the element is defined, so it never meets an element it has not
 * upgraded yet.
 */
let scrollbarsDefined = $state(typeof customElements !== "undefined" && !!customElements.get("sv-grid-scrollbar"));

export function createSvGridController<
  TFeatures extends TableFeatures = TableFeatures,
  TData extends RowData = RowData,
>(rawProps: Props<TFeatures, TData>, domIdBase?: string) {
  if (!scrollbarsDefined && typeof window !== "undefined") {
    void import("./sv-grid-scrollbar").then(() => (scrollbarsDefined = true));
  }

  /**
   * Base for every DOM id this grid mints (`<base>_cell_<row>_<col>`). The view
   * passes Svelte's per-instance `$props.id()`, which is stable across SSR and
   * hydration; two `<SvGrid>` instances on one page used to emit identical cell
   * ids, so `aria-activedescendant` on the second pointed into the first (#77).
   * Falls back to the historical literal for direct controller construction.
   */
  const gridDomId = domIdBase ?? "svgrid";

  // Detect the browser's element-height cap now, while this grid has no DOM.
  // The probe reads offsetHeight, which lays out the whole document; run
  // mid-render it laid out this grid's first frame too, and on a wide grid
  // that one layout was seconds. Cached, so later calls are free.
  if (typeof document !== "undefined") getMaxDomScrollHeight();

  // Runtime option overrides set via the imperative api (`api.setOption(key, value)`).
  // Every controller read of a prop goes through the `props` proxy below (and the view
  // reads controller-resolved gates like `_features` / `editingEnabled`, not the raw
  // prop), so an override wins over the incoming prop and re-renders reactively -
  // identical to the parent flipping that prop. A get-only Proxy (not a fresh spread)
  // preserves reference identity for non-overridden keys, which the columns-identity
  // column cache and the `data`/`columns` sync effects rely on.
  let optionOverrides = $state<Record<string, unknown>>({});

  /**
   * A `rowModel` answers for the props it can, so a server-backed grid is
   * one prop rather than a dozen.
   *
   * Bumped by the model itself through `subscribe` (see the effect below),
   * which is what makes `getRows()` and `isLoading()` - plain method calls,
   * invisible to the reactive system - re-read when the model changes.
   */
  let rowModelVersion = $state(0);
  const rowModelProps = $derived.by(function rowModelProps_d() {
    const model = rawProps.rowModel;
    if (!model) return null;
    rowModelVersion; // read, so a notification re-derives
    const paging = model.pagination;
    return {
      data: model.getRows(),
      loading: model.isLoading(),
      loadingOverlay: true,
      getRowId: model.getRowId,
      // A model that sorts or filters server-side is telling the grid not
      // to do it locally; one that does neither leaves the grid in charge.
      externalSort: model.setSort ? true : undefined,
      externalFilter: model.setFilter ? true : undefined,
      onSortingChange: model.setSort ? (s: any) => model.setSort!(s) : undefined,
      onFiltersChange: model.setFilter ? (f: any) => model.setFilter!(f) : undefined,
      onVisibleRangeChange: model.setViewport
        ? (r: { startIndex: number; endIndex: number }) =>
            model.setViewport!(r.startIndex, r.endIndex)
        : undefined,
      rowPlaceholder: model.rowPlaceholder,
      onRetryRow: model.retryRow,
      serverGroup: model.group,
      rowSelectionModel: model.selection,
      serverFilterValues: model.filterValues
        ? (columnId: string) => model.filterValues!(columnId)
        : undefined,
      pinnedTopRows: model.pinnedTopRows,
      pinnedBottomRows: model.pinnedBottomRows,
      pivotResultColumns: model.pivotResultColumns ?? undefined,
      externalPagination: paging ? true : undefined,
      rowCount: paging?.rowCount,
      pageIndex: paging?.pageIndex,
      pageSize: paging?.pageSize,
      pageSizeOptions: paging?.pageSizes,
      onPaginationChange: paging
        ? (p: { pageIndex: number; pageSize: number }) => {
            if (p.pageSize !== paging.pageSize) paging.setPageSize(p.pageSize);
            else paging.setPage(p.pageIndex);
          }
        : undefined,
    } as Partial<Props<TFeatures, TData>>;
  });

  const props = new Proxy(rawProps, {
    // Read the override as a PROPERTY (tracked by `$state`), not via `in` (the `has`
    // trap is not tracked) - so a reactive read of `props.X` re-runs when an override
    // is set. `undefined` means "no override" and falls back to the incoming prop;
    // `setOption(key, undefined)` clears by removing the key, which lands here as
    // undefined too. Whole-object reassignment on write makes the signal fire.
    get: (t, k) => {
      const v =
        typeof k === "string" ? optionOverrides[k] : undefined;
      if (v !== undefined) return v;
      // Pivot mode swaps the column list: `pivotResultColumns` (the prop, or
      // the row model's) stands in for `columns` while it is set, and
      // `columns` itself stays the app's own list for when pivot ends.
      if (k === "columns") {
        const pivot =
          Reflect.get(t, "pivotResultColumns") ??
          (rowModelProps as Record<string, unknown> | null)?.pivotResultColumns;
        if (pivot) return pivot;
      }
      const own = Reflect.get(t, k);
      // A prop written on the grid always beats the row model, so adopting
      // `rowModel` is never all-or-nothing.
      if (own !== undefined || typeof k !== "string") return own;
      return (rowModelProps as Record<string, unknown> | null)?.[k];
    },
  }) as Props<TFeatures, TData>;

  // Resolved capability gates. Capabilities are OFF by default - a bare
  // grid is a plain read-only table, and each power feature is opted into
  // via its shortcut (`editable` / `pageable` / `groupable`) or the matching
  // fine-grained prop (`enableInlineEditing` / `showPagination` /
  // `showGroupingControls`). The shortcut wins when set; otherwise the
  // fine-grained prop wins; otherwise the capability is off. (Sorting and
  // filtering follow the same opt-in model already - they require their
  // feature, injected by `sortable` / `filterable`.)
  const editingEnabled = $derived(
    props.editable ?? props.enableInlineEditing ?? false,
  );
  const paginationEnabled = $derived(
    props.pageable ?? props.showPagination ?? false,
  );
  const groupingControlsEnabled = $derived(
    props.groupable ?? props.showGroupingControls ?? false,
  );

  let globalFilter = $state("");
  let scrollContainer: HTMLDivElement | null = $state(null);
  let gridRootEl: HTMLElement | null = $state(null);
  // Advanced filter (Pro). Seeded once from `initialAdvancedFilter` and driven
  // thereafter through the API - deliberately NOT a live prop, so it cannot
  // repeat the `externalFilter` trap of looking controlled while being read
  // exactly once.
  let advancedFilter = $state<GridPredicateExpr | null>(
    props.initialAdvancedFilter ?? null,
  );
  // A filter the person reading picks for themself (a team's saved filter): with the advanced filter, never
  // part of what a view saves, so narrowing a shared view this way changes it for nobody else.
  let readerFilter = $state<GridPredicateExpr | null>(null);
  let filterRowValues = $state<Record<string, string>>({});
  let filterMenuValues = $state<
    Record<
      string,
      {
        operator: FilterOperator;
        value: string;
        valueTo?: string;
        // Optional second condition + join for multi-condition filtering
        // within a single column (AND / OR).
        operator2?: FilterOperator;
        value2?: string;
        valueTo2?: string;
        join?: "AND" | "OR";
      }
    >
  >({});
  // Models of columns with a `customFilter`, keyed by column id. A separate
  // store rather than a field on `filterMenuValues`: those entries are an
  // operator + value pair that every API reader (getFilters, onFiltersChange,
  // the server models) assumes, and a custom model is neither. `$state.raw`:
  // every writer replaces the whole object, and the model is handed back as
  // the caller gave it rather than as a deep proxy.
  let customFilterValues = $state.raw<Record<string, unknown>>({});
  let verticalScrollbarEl: HTMLElement | null = $state(null);
  let horizontalScrollbarEl: HTMLElement | null = $state(null);
  let scrollVersion = $state(0);
  /**
   * Separate state from `scrollVersion`: only bumped by the ResizeObserver
   * when the shell's CSS size changes. The virtualizer effects below depend
   * on this instead of `scrollVersion` so they DON'T re-run on every scroll
   * event - `scrollVersion` fires constantly during a drag.
   */
  let viewportVersion = $state(0);
  // The leaf column keys of the last column set; null before the first render.
  let lastColumnKeys: Set<string> | null = null;
  let pendingScrollTop = 0;
  let pendingScrollLeft = 0;
  let scrollSyncRaf: number | null = null;
  // `$state.raw`: every writer replaces the whole object, and every rendered
  // cell's selection derived reads it. Under a deep proxy each of those ~300
  // deriveds tracked the nested anchor/focus row/col signals separately (six
  // dependencies per cell to mark and re-check on every arrow key) where one
  // will do.
  let selectionRange = $state.raw<SelectionRange>({ anchor: null, focus: null });
  // Extra committed ranges for multi-range (Ctrl+drag) selection. The
  // `selectionRange` above is always the ACTIVE range being manipulated; these
  // are the finished ones. Full selection = these + the active range.
  let selectionRanges = $state.raw<SelectionRange[]>([]);
  let isDraggingSelection = $state(false);
  /** Excel-style fill handle drag state. While non-null we paint a "fill
   *  preview" overlay on cells between the source range and the pointer
   *  cell; on pointerup we extrapolate the source pattern into them. */
  let fillDrag = $state<{
    sourceMinRow: number;
    sourceMaxRow: number;
    sourceMinCol: number;
    sourceMaxCol: number;
    targetRow: number;
    targetCol: number;
  } | null>(null);
  /** An in-flight Excel-style range MOVE (drag the selection's border to
   *  relocate its values). Same source rectangle as `fillDrag`, plus where
   *  inside that rectangle the pointer grabbed it - the drop offset is
   *  `target - grab`, which is what lets a drag started on the range's LEFT
   *  edge land the range where the pointer is rather than jumping it.
   *  `copy` mirrors the Ctrl / Cmd key and is re-read on every move, so the
   *  user can change their mind mid-drag exactly as in a spreadsheet. */
  let moveDrag = $state<{
    sourceMinRow: number;
    sourceMaxRow: number;
    sourceMinCol: number;
    sourceMaxCol: number;
    grabRow: number;
    grabCol: number;
    targetRow: number;
    targetCol: number;
    copy: boolean;
  } | null>(null);
  /** True while the pointer hovers the grab strip on a selection border, so
   *  the root can switch to a move cursor. Kept as its own flag rather than
   *  recomputed per cell: it flips at most twice per border crossing and only
   *  one attribute on one element reads it. */
  let moveGrabHover = $state(false);
  let activeAtPointerDown: { rowIndex: number; colIndex: number } | null = null;
  let editingCell = $state<CellEditState>(null);
  // Full-row editing: the row currently in whole-row edit + its per-column
  // draft (keyed by column id). Null when not in full-row mode.
  let fullRowEdit = $state<{ rowId: string; draft: Record<string, unknown> } | null>(null);
  // `$state.raw`, not `$state`: every writer replaces the whole object, and
  // the render path asks `key in editedCellValues` once per rendered cell. On
  // a deep proxy that `in` check, run inside an effect, creates and keeps a
  // per-key signal for every cell that ever scrolls into view - a leak that
  // grows with rows x columns and a Map lookup per cell per render.
  let editedCellValues = $state.raw<Record<string, unknown>>({});

  // ---- Undo / redo (history + pointer model) ---------------------------
  // VSCode-style: one ordered history array, plus a pointer to the index
  // of the NEXT undo step. Avoids the dual-stack edge cases where
  // multiple undo-redo cycles can lose entries.
  // exported for the editing slice (undo/redo). The shape lives in history.ts
  // so the controller, editing.ts and clipboard.ts cannot drift apart - they
  // previously declared it twice and open-coded the push in three places.
  type HistoryStep = SharedHistoryStep
  const UNDO_LIMIT = 200
  // Raw: pushHistory always assigns a fresh array and nothing renders from a
  // step, so deep proxies would cost 200 wrapped objects for nothing. It also
  // keeps a consumer's `tag` the object it passed, which a proxy would not be:
  // the sheet shell compares tags by identity.
  let history    = $state.raw<HistoryStep[]>([])
  /** Index in `history` of the LAST applied step. -1 means "nothing applied".
   *  undo() decrements; redo() increments. New edits truncate everything
   *  past the pointer (the classic "you can't redo after editing" rule). */
  let historyPtr = $state(-1)
  /** Bumps on every undo / redo / record so $derived consumers can
   *  observe via the api without subscribing to history directly. */
  let historyVersion = $state(0)
  /** Set while a `runHistoryGroup` call is on the stack, so every step pushed
   *  inside one action shares a group id and undoes together. Deliberately not
   *  $state: it is written and read synchronously inside a single call and
   *  nothing renders from it. */
  let historyGroupId: string | undefined = undefined
  /** The consumer's mark for the steps recorded from now on (`api.setHistoryTag`);
   *  not $state for the same reason. */
  let historyTag: unknown = undefined

  // ---- Hover tooltip (custom popover, not native title=) ---------------
  // Triggered by per-column `tooltip` field OR per-cell `notes` prop.
  // Renders below / above the cell with smart edge clamping; opens on
  // pointerenter after a brief delay so it doesn't flash during scroll.
  type TooltipState = { text: string; x: number; y: number; below: boolean }
  let tooltip = $state<TooltipState | null>(null)
  let tooltipTimer: number | null = null

  // ---- Find-in-grid ----------------------------------------------------
  let findOpen  = $state(false)
  let findQuery = $state('')
  let findHitIndex = $state(0)
  type FindHit = { rowIndex: number; colIndex: number; columnId: string }
  const findHits = $derived.by<FindHit[]>(() => {
    const q = findQuery.trim().toLowerCase()
    if (!q || !findOpen) return []
    const out: FindHit[] = []
    for (let r = 0; r < allRows.length; r += 1) {
      const row = allRows[r]
      if (!row) continue
      for (let c = 0; c < allColumns.length; c += 1) {
        const col = allColumns[c]
        if (!col) continue
        const v = row.getCellValueByColumnId(col.id)
        if (v == null) continue
        // What the cell shows counts too: a user's name for its id, "$1,800"
        // for 1800, a date as the column writes it.
        const f = col.columnDef.formatter as ((x: { value: unknown; row: unknown; column: unknown }) => unknown) | undefined
        if (
          String(v).toLowerCase().includes(q) ||
          (typeof f === "function" && String(f({ value: v, row, column: col }) ?? "").toLowerCase().includes(q))
        )
          out.push({ rowIndex: r, colIndex: c, columnId: col.id })
      }
    }
    return out
  })
  let theadEl: HTMLElement | null = $state(null);
  let headerHeight = $state(0);
  /** When an edit starts: true selects all text, false places the caret at the end. */
  let editorSelectAll = true;
  /** Per-column width overrides set by the resize handles. */
  // Raw, like collapsedColumns and hiddenColumns below: every writer replaces
  // the object, and a deep proxy allocated a reactive source for each column
  // id anything asked about - every column, on every width rebuild, on a
  // 10,000-column grid.
  let columnWidths = $state.raw<Record<string, number>>({});
  /**
   * Columns folded to nothing, the way a sheet hides a column: the column
   * keeps its index, its cells and its width for later, and takes no room.
   * Distinct from `hiddenColumns`, which takes a column out of the model
   * and shifts every index after it; a spreadsheet's formulas and formats
   * are keyed by index and could not follow that.
   */
  let collapsedColumns = $state.raw<Record<string, boolean>>({});
  function setColumnCollapsed(columnId: string, collapsed: boolean): void {
    if (!!collapsedColumns[columnId] === collapsed) return;
    if (collapsed) {
      collapsedColumns = { ...collapsedColumns, [columnId]: true };
    } else {
      const next = { ...collapsedColumns };
      delete next[columnId];
      collapsedColumns = next;
    }
  }
  const MIN_COLUMN_WIDTH = 40;
  /** Columns pinned to the left or right edge of the grid (sticky positioning).
   *  Seeded from `props.initialColumnPinning` so demos / tests can show the
   *  feature on first render without driving the column menu in JS. */
  let columnPinning = $state<{ left: Array<string>; right: Array<string> }>({
    left: [...(props.initialColumnPinning?.left ?? [])],
    right: [...(props.initialColumnPinning?.right ?? [])],
  });
  let columnVirtualizerVersion = $state(0);
  let gridStateVersion = $state(0);
  // Bumps only when a row-model-affecting slice changes (see the store
  // subscription below) - the row-model derivation depends on THIS, not the
  // catch-all gridStateVersion, so navigation doesn't rebuild 1M rows.
  let dataStateVersion = $state(0);
  const selectionColumnWidth = 44;
  const detailToggleColumnWidth = 36;
  // Wide enough for the largest row number. A flat 56px leaves 39px for the
  // text, which at the default theme's 16px font holds four digits: from row
  // 10,000 the number was cut to "734..." - it was documented as fitting
  // "99,999". 9px per digit (a digit there measures ~8.6px) plus the 16px of
  // padding and a little slack; four digits or fewer keep the old 56.
  const rowNumberColumnWidth = $derived.by(function rowNumberColumnWidth_d() {
    if (props.rowNumberWidth != null) return props.rowNumberWidth;
    const largest = Math.max(props.data?.length ?? 0, props.rowCount ?? 0);
    return Math.max(56, 18 + 9 * String(largest).length);
  });
  const showDetailToggleEffective = $derived(props.showDetailToggle === true);
  /**
   * What the chevron on a row does, or null when the row has no detail to
   * open: a detail row itself, a group or placeholder on a server model, a
   * row `hasDetail` rules out, or a grid with nothing to call.
   */
  function detailToggleOf(row: Row<TData>, rowIndex: number): { open: boolean; toggle: () => void } | null {
    const data = row.original;
    if (props.isDetailRow?.(data, rowIndex)) return null;
    const sg = props.serverGroup;
    if (sg) {
      if (!sg.toggleDetail || sg.isGroup(data) || (sg.hasDetail && !sg.hasDetail(data))) return null;
      return { open: sg.detailOpen?.(data) ?? false, toggle: () => sg.toggleDetail!(data) };
    }
    if (!props.onDetailToggle || (props.hasDetail && !props.hasDetail(data))) return null;
    return { open: props.isDetailOpen?.(data) ?? false, toggle: () => props.onDetailToggle!(data, rowIndex) };
  }
  // A per-row `rowHeight` function already supplies heights, so auto-measuring
  // would fight it. Fixed numbers are fine - they become the pre-measure estimate.
  const autoRowHeightOn = $derived(
    props.autoRowHeight === true && typeof props.rowHeight !== "function",
  );
  // Auto height measures the row from its content, so a dragged height would be
  // overwritten on the next measurement pass. Let auto height win rather than
  // having the two fight.
  const rowResizeOn = $derived(props.rowResize === true && !autoRowHeightOn);
  /**
   * The row-number gutter. Explicit `showRowNumbers` always wins; otherwise
   * `rowResize` brings it in, because a resizable row needs a row header to
   * grab - that is where the drag strip lives, and it is where a spreadsheet
   * puts it. Dragging the edge of a data cell instead works but reads as an
   * accident.
   *
   * Both derived above are declared here rather than beside the rest of the
   * row-resize state further down: a `$derived` referenced before its
   * declaration in a .svelte.ts silently compiles to an empty getter, so this
   * gate would have read `undefined` and the gutter would never appear.
   */
  const showRowNumbersEffective = $derived(props.showRowNumbers ?? rowResizeOn);
  let columnMenuFor = $state<string | null>(null);
  let columnMenuTab = $state<"general" | "filter" | "columns">("general");
  let columnMenuPos = $state<MenuPosition>({ x: 0, y: 0 });
  let columnMenuSearch = $state("");
  let filterMenuFor = $state<string | null>(null);
  let filterMenuPos = $state<MenuPosition>({ x: 0, y: 0 });
  let operatorMenuFor = $state<string | null>(null);
  let operatorMenuPos = $state<MenuPosition>({ x: 0, y: 0 });
  // `in` / `notIn` value-suggestions dropdown: the column whose chip input is
  // active, its anchor position, and the current typed query (for filtering
  // the distinct-value list as the user types).
  let inSuggestFor = $state<string | null>(null);
  let inSuggestPos = $state<MenuPosition>({ x: 0, y: 0 });
  let inSuggestQuery = $state("");
  let chooseColumnsPos = $state<MenuPosition | null>(null);
  // Raw: the target carries the consumer's row object, and a deep `$state`
  // handed back a proxy of it, so `indexOf(target.row)` in Insert row / Remove
  // row (and in a consumer's own item action) never found the row.
  let contextMenuFor = $state.raw<ContextMenuTarget<TData> | null>(null);
  let contextMenuPos = $state<MenuPosition>({ x: 0, y: 0 });
  // Editable comments: internal overlay (rowId -> columnId -> note) merged on
  // top of props.notes for immediate feedback, plus the open-editor state.
  // Raw: writeNote replaces the object (and the row map) on every edit, and a
  // deep proxy made every cell that asked about a note it does not have
  // allocate a reactive source for that row id (0.3 ms of a far jump).
  let noteOverrides = $state.raw<Record<string, Record<string, string>>>({});
  let commentEditFor = $state<{ rowId: string; columnId: string; x: number; y: number } | null>(null);
  let commentDraft = $state("");
  let valueFilters = $state<Record<string, Set<string>>>({});
  const viewportWidth = $derived.by(function viewportWidth_d() {
    viewportVersion;
    return scrollContainer ? scrollContainer.clientWidth : 0;
  });
  const viewportHeight = $derived.by(function viewportHeight_d() {
    viewportVersion;
    return scrollContainer ? scrollContainer.clientHeight : 0;
  });

  // --- responsive (narrow-container) mode ---
  const responsiveBreakpoint = $derived(
    props.responsive && typeof props.responsive === "object" && props.responsive.breakpoint != null
      ? props.responsive.breakpoint
      : 640,
  );
  // Below the breakpoint: un-pin columns (pan the whole grid), suspend
  // fitColumns, and hide `hideBelow` columns. Guarded on width > 0 so it never
  // triggers before the grid has measured.
  const isNarrowResponsive = $derived(
    !!props.responsive && viewportWidth > 0 && viewportWidth < responsiveBreakpoint,
  );
  const EMPTY_PINNING = { left: [] as string[], right: [] as string[] };
  const effectivePinning = $derived(isNarrowResponsive ? EMPTY_PINNING : columnPinning);
  // A column with `hideBelow: N` is dropped while `responsive` is on and the
  // grid is narrower than N px (reads viewportWidth so it re-runs on resize).
  function isHiddenByResponsive(column: { columnDef?: { hideBelow?: number } }): boolean {
    if (!props.responsive) return false;
    const hb = column.columnDef?.hideBelow;
    return hb != null && viewportWidth > 0 && viewportWidth < hb;
  }
  /**
   * Live scroll geometry of the scroll container (feeds the custom
   * scrollbars and `hasVerticalOverflow`).
   *
   * Measured from a plain `$effect`, NOT inside a `$derived`, on purpose.
   * `scrollTop` / `scrollHeight` / `scrollWidth` reads force a synchronous
   * layout whenever the tree is dirty. As a derived this was pulled by the
   * shell's `class:sv-grid-has-vscroll` at the very start of every scroll
   * flush - before the recycled rows had been rewritten - so it forced a
   * full table layout that the row writes then invalidated again, and the
   * browser laid the table out a second time before painting. Two table
   * layouts per arrow key on a large grid. An effect runs after the flush
   * has written the DOM, so the reads below land on a tree the browser has
   * to lay out anyway, and the pre-paint pass is incremental.
   *
   * The version reads keep the same triggers the derived had: a scroll
   * tick, a shell resize, and either virtualizer's window/size change (data
   * load, row / column count change) - without those the scrollbar kept a
   * stale `content-size` ≈ 0, its hidden-check tripped, it set
   * `pointer-events: none`, and the user could not drag it.
   */
  let scrollMetrics = $state.raw({
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
  });
  // The four reads below need a clean layout. This effect runs right after a
  // scroll flush has written the new rows and columns, so reading here forced
  // a synchronous layout on every scroll frame (~8 ms a frame on a 10,000-
  // column grid). Instead the read waits for the start of the next frame,
  // when the browser has already laid out and painted; triggers in between
  // collapse into that one read.
  function readScrollMetrics() {
    const el = scrollContainer;
    if (!el) return;
    // The position comes from the scroll handler (applyKnownScrollPosition),
    // not from the element: a scroll set in an earlier rAF callback of this
    // frame is visible here before its `scroll` event, and reading it moved
    // the thumb a frame ahead of the rows, with its own style pass.
    const scrollTop = pendingScrollTop;
    const scrollLeft = pendingScrollLeft;
    const scrollHeight = el.scrollHeight;
    const scrollWidth = el.scrollWidth;
    const prev = scrollMetrics;
    if (
      prev.scrollTop === scrollTop &&
      prev.scrollLeft === scrollLeft &&
      prev.scrollHeight === scrollHeight &&
      prev.scrollWidth === scrollWidth
    ) {
      return;
    }
    scrollMetrics = { scrollTop, scrollLeft, scrollHeight, scrollWidth };
  }
  /**
   * The scroll position a scroll flush already knows (the `scroll` event
   * read it before anything was written), applied in that flush. Without it
   * the scrollbars learned the position from the next frame's
   * readScrollMetrics, so the thumb trailed the rows by a frame and moving
   * it took a second style pass and paint in a frame that had nothing else
   * to do: two style recalcs per scroll step against one for other grids.
   * Heights stay with readScrollMetrics; that rAF read then finds the
   * position unchanged and writes nothing.
   */
  function applyKnownScrollPosition(scrollTop: number, scrollLeft: number) {
    const prev = scrollMetrics;
    if (prev.scrollTop === scrollTop && prev.scrollLeft === scrollLeft) return;
    scrollMetrics = { ...prev, scrollTop, scrollLeft };
  }
  $effect(function scrollMetrics_e() {
    scrollVersion;
    viewportVersion;
    virtualizer.version;
    columnVirtualizerVersion;
    if (!scrollContainer) return;
    if (typeof requestAnimationFrame !== "function") {
      untrack(readScrollMetrics);
      return;
    }
    const raf = requestAnimationFrame(readScrollMetrics);
    return () => cancelAnimationFrame(raf);
  });
  /** Vertical overflow from the virtualizer's authoritative total size,
   *  NOT from `scrollMetrics.scrollHeight` alone. Reading DOM dimensions
   *  during a Svelte derived runs BEFORE the browser paints - the table
   *  hasn't laid out the new rows yet, so `scrollHeight` is briefly 0
   *  even after data loads. That made the overflow flag return false,
   *  hid the scrollbar, and broke dragging.
   *
   *  However, virtualizer.getTotalSize() uses rowHeight * numRows which
   *  underestimates when variable-height rows are present (e.g. master-detail
   *  expanded rows). We therefore take the MAX of the two sources:
   *  - virtualizer.getTotalSize(): correct at initial load (before first paint)
   *  - scrollMetrics.scrollHeight: correct after detail rows expand (DOM is live,
   *    ResizeObserver on gridRootEl already bumps scrollVersion at that point) */
  const hasVerticalOverflow = $derived.by(function hasVerticalOverflow_d() {
    virtualizer.version;
    const virtualizerSize = virtualizer.getTotalSize();
    // scrollMetrics.scrollHeight is 0 before initial paint; once the table
    // is in the DOM it reflects the true content height including expanded rows.
    const domSize = scrollMetrics.scrollHeight;
    return Math.max(virtualizerSize, domSize) > viewportHeight + 1;
  });

  // Effective filter-UI flags. Each show* prop wins when explicitly set;
  // otherwise the `filterMode` prop (default 'menu') picks exactly one surface.
  const showGlobalFilterEffective = $derived(
    props.showGlobalFilter ?? (props.filterMode ?? "menu") === "global",
  );
  const showFilterRowEffective = $derived(
    props.showFilterRow ?? (props.filterMode ?? "menu") === "row",
  );
  const showColumnFiltersEffective = $derived(
    props.showColumnFilters ?? (props.filterMode ?? "menu") === "menu",
  );

  // Effective selection-surface flags. `selectionMode` defaults to 'both' so
  // existing consumers keep their current behaviour.
  const showRowSelectionEffective = $derived(
    props.showRowSelection ??
      ((props.selectionMode ?? "both") === "row" ||
        (props.selectionMode ?? "both") === "both"),
  );
  /** The system columns to the left of the data: row numbers, selection, the detail toggle. */
  const systemColumnsWidth = $derived(
    (showRowNumbersEffective ? rowNumberColumnWidth : 0) +
      (showRowSelectionEffective ? selectionColumnWidth : 0) +
      (showDetailToggleEffective ? detailToggleColumnWidth : 0),
  );
  /** Where the detail-toggle column sticks: after the row numbers and the selection column. */
  const detailToggleColumnLeft = $derived(
    (showRowNumbersEffective ? rowNumberColumnWidth : 0) + (showRowSelectionEffective ? selectionColumnWidth : 0),
  );
  // `selectable` is the shortcut alias, so it wins over the fine-grained prop,
  // which in turn wins over `selectionMode` - the same precedence the other
  // shortcuts use. Unlike them it starts ON (selectionMode defaults to 'both'),
  // so its real work is `selectable={false}`.
  const enableCellSelectionEffective = $derived(
    props.selectable ??
      props.enableCellSelection ??
      ((props.selectionMode ?? "both") === "cell" ||
        (props.selectionMode ?? "both") === "both"),
  );

  // Range drag-and-drop rides on cell selection: there is no range to grab
  // without it, so it can never be on alone. Default ON, matching the fill
  // handle - both are spreadsheet affordances users arrive expecting, and
  // neither is reachable until something is actually selected.
  const moveCellsEffective = $derived(
    (props.moveCells ?? true) && enableCellSelectionEffective,
  );

  // The aggregate footer row. `summary` is the shortcut alias, so it wins over
  // the fine-grained prop - the same precedence `selectable` uses.
  //
  // It starts OFF. It used to default ON, which meant a plain
  // `<SvGrid {data} {columns} />` grew a totals row nobody asked for, and every
  // caller that did not want one had to say so: 375 call sites in this repo
  // passed `enableRowSummaries={false}` against 6 that opted in.
  const rowSummariesEnabled = $derived(
    props.summary ?? props.enableRowSummaries ?? false,
  );



  // Internal source-of-truth for data and column defs. Seeded from props and
  // re-synced whenever the parent passes a new array; the imperative API
  // mutates these so add/remove operations don't need a callback round-trip.
  // svelte-ignore state_referenced_locally
  // `data` is optional on the type (a `rowModel` may supply the rows
  // instead), so every read falls back to empty rather than to undefined.
  const EMPTY_DATA: ReadonlyArray<TData> = [];
  // The grid's own copy of `props.data`. A derived, not a `$state` an effect
  // writes: Svelte re-runs every `{#if}` / `{#each}` block reached from a
  // signal written inside an effect without checking whether its inputs
  // changed (eager block effects). Written from the sync effect this used to
  // be, a 10k-row live feed re-ran ~9,000 cell blocks per tick for the ~25
  // cells that moved, and vertical scrolling stuttered on every tick.
  //
  // A fresh array object, because `getRowModel` memoises on identity. The
  // elements are the same objects, so a row that did not move keeps its row
  // object and a field write still reaches its cell through the proxy.
  // Windowed data (a server row model's rows) is already a fresh array per
  // change and copying it would read every one of its `length` entries.
  // The array and length last copied: any `setOption` re-runs this, and a new copy
  // for the same rows would drop what the imperative API did to them.
  let copiedFrom: unknown;
  let copiedLength = -1;
  let copied: ReadonlyArray<TData> = EMPTY_DATA;
  const syncedData = $derived.by(() => {
    const next = props.data ?? EMPTY_DATA;
    // Reading `length` is what subscribes this to a `$state` array's own
    // length signal, so `rows.push(...)` and `rows.splice(...)` re-derive it.
    // Without this read nothing in the grid tracks the row count at all:
    // `getRowModel` reads `.length` only inside its cache miss, and the miss is
    // keyed on the array reference, which a mutation does not change.
    const length = next.length;
    if (length === 0) return EMPTY_DATA;
    if (isWindowedData(next)) return next;
    if (next === copiedFrom && length === copiedLength) return copied;
    copiedFrom = next;
    copiedLength = length;
    // Untracked: the copy reads every index of a `$state` array, and an index
    // write alone (same array, same length) never re-synced before either.
    return (copied = untrack(() => next.slice()));
  });
  // The imperative API (add / remove / move rows, paste, undo) replaces the
  // rows without a round-trip through the consumer. Its array stands until the
  // consumer passes data again: it is tied to the `syncedData` it was made
  // from, and a new one from the parent wins.
  let dataOverride = $state.raw<{ from: ReadonlyArray<TData>; data: ReadonlyArray<TData> } | null>(null);
  const internalData = $derived(
    dataOverride !== null && dataOverride.from === syncedData ? dataOverride.data : syncedData,
  );
  function setInternalData(next: ReadonlyArray<TData>) {
    dataOverride = { from: untrack(() => syncedData), data: next };
  }
  // What the last sync saw, so the edit-reset effect below can tell a
  // replacement (drop the cell edits) from a push or splice (keep them).
  // svelte-ignore state_referenced_locally
  let lastData: ReadonlyArray<TData> = props.data ?? EMPTY_DATA;
  // Resolve `cellDataType` / `inferColumnTypes` into concrete editorType +
  // format defaults once, up front, so every downstream reader sees a normal
  // column. Explicit fields on the ColumnDef always win.
  // svelte-ignore state_referenced_locally
  // Field-type columns are filled in by an opt-in module (grid-extension) first.
  // The sample row only matters when inferring, and as a derived it settles to
  // the same row object across data replacements, so the column sync below
  // re-runs when row 0 changes, not on every new array. Read straight from
  // `props.data` in the sync effect, it re-resolved and re-published every
  // column on every tick of a live feed.
  const inferSampleRow = $derived(props.inferColumnTypes === true ? props.data?.[0] : undefined);
  const resolveCols = (cols: Array<ColumnDef<TFeatures, TData>>) =>
    resolveColumnTypes(applyFieldColumns(cols), inferSampleRow, props.inferColumnTypes === true);
  // svelte-ignore state_referenced_locally
  let internalColumns = $state.raw<Array<ColumnDef<TFeatures, TData>>>(
    resolveCols(props.columns),
  );
  // svelte-ignore state_referenced_locally
  let hiddenColumns = $state.raw<Record<string, boolean>>(
    initialHiddenColumns(props.columns),
  );
  // The columns declared `visible: false` in the ColumnDefs. Kept separately so
  // applying a saved view (setState) can re-seed from these and never un-hide a
  // column the app declared hidden (#54).
  const declaredHiddenColumns = $derived(initialHiddenColumns(props.columns));

  // Collapsible column groups (columnGroupShow). Meta is derived from the tree;
  // `collapsedColumnGroups` is the live set of collapsed group ids, seeded once
  // from each collapsible group's `openByDefault` (default: collapsed).
  const columnGroupMeta = $derived(computeColumnGroupMeta(props.columns as unknown as Array<any>));
  // svelte-ignore state_referenced_locally
  let collapsedColumnGroups = $state<Set<string>>(
    (() => {
      const meta = computeColumnGroupMeta(props.columns as unknown as Array<any>);
      const s = new Set<string>();
      for (const id of meta.collapsibleGroupIds) if (!meta.defaultOpen.get(id)) s.add(id);
      return s;
    })(),
  );
  // Leaf ids hidden right now because their group is collapsed/expanded.
  const hiddenByGroupCollapse = $derived(
    hiddenLeavesForCollapse(columnGroupMeta, collapsedColumnGroups),
  );
  function toggleColumnGroup(groupId: string) {
    const next = new Set(collapsedColumnGroups);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    collapsedColumnGroups = next;
  }
  function isColumnGroupCollapsed(groupId: string) {
    return collapsedColumnGroups.has(groupId);
  }

  // When the consumer replaces `data` (e.g. a "Reset" button), drop any
  // accumulated cell-edit overrides - otherwise `getCellDisplayValue` would
  // keep returning the old edited values from `editedCellValues` even though
  // the underlying data has been replaced. Growing or shrinking the array is
  // not a reset, so it keeps them.
  //
  // Only when there is something to drop. Every rendered cell reads
  // `editedCellValues`, so writing a fresh `{}` re-ran all of them on each
  // replacement, and a write from inside an effect makes Svelte re-run every
  // block it reaches without a dirty check (see `syncedData` above). Read
  // untracked so the effect does not re-run on every cell edit. `.pre` so the
  // cells never paint the new rows under the old edits.
  $effect.pre(() => {
    const next = props.data ?? EMPTY_DATA;
    if (next === lastData) return;
    lastData = next;
    if (untrack(() => Object.keys(editedCellValues).length > 0)) editedCellValues = {};
  });
  $effect(() => {
    internalColumns = resolveCols(props.columns);
  });

  // Captured ONCE at mount: `externalSort` is a structural choice (tree vs
  // flat data) so toggling it after mount is not supported. Reading it here
  // - outside the getter below - guarantees the pass-through sort is wired
  // in before `createSvGrid` first reads `_rowModels`.
  // svelte-ignore state_referenced_locally
  const externalSortEnabled = props.externalSort === true;
  // External filtering is read live, as is external sorting once a row model
  // is in place: a `rowModel` that arrives after mount (one loaded on demand)
  // says it filters and sorts on the server, and the local passes over its
  // placeholder rows - a million of them - would cost seconds for nothing.
  // Server-side mode means the wrapper records filter state but does not
  // actually filter rows.
  const externalFilterOn = () => props.externalFilter === true;
  // Server-side pagination: the footer reads rowCount/pageIndex from props and
  // emits onPaginationChange instead of slicing locally. Controlled by the
  // consumer. Reactive (unlike sort/filter) so pageIndex/rowCount can change.
  const externalPaginationEnabled = $derived(props.externalPagination === true);
  const passthroughSortedRowModel = ({ rows }: { rows: Array<Row<TData>> }) =>
    rows;
  // A row model that groups on the server (it has group accessors) hands over
  // its group rows already: grouping them again here would bucket one page.
  // The grouping state stays, for whatever shows it (a view bar, a chip).
  const sortUnlessServer =
    (stage: RowModelFactory<TData>): RowModelFactory<TData> =>
    (args) => (rawProps.rowModel && props.externalSort === true ? args.rows : stage(args));
  const serverGroupsPass =
    (stage: RowModelFactory<TData>): RowModelFactory<TData> =>
    (args) => (props.serverGroup ? args.rows : stage(args));
  // Client tree data. Structural like external sort, so captured once at mount -
  // the row-model pipeline is read before any later prop change could apply.
  // svelte-ignore state_referenced_locally
  const treeDataConfig = props.treeData;

  // Pagination is intentionally NOT in the grid's row-model pipeline. The
  // wrapper applies its own filters (filterMenuValues, globalFilter,
  // valueFilters) on top of `grid.getRowModel().rows`. If pagination ran
  // first, those filters would only see the visible page. Instead the wrapper
  // paginates last - see `allRows` below.
  //
  // Built ONCE. Both inputs are captured at mount, and the stages keep state
  // between runs: the sorted and filtered stages hold their last output so a
  // data tick can repair it instead of recomputing (core.ts, `replacedRowsOf`).
  // This used to be a getter that built fresh stages on every read, which
  // threw that cache away on each run - a live feed re-sorted 100k rows on
  // every tick and the row-model memo's `cachedPipeline` never matched.
  const rowModels = {
    coreRowModel: createCoreRowModel<TData>(),
    filteredRowModel: createFilteredRowModel<TData>(),
    // External-sort mode: pass the rows through untouched so the consumer
    // controls ordering (e.g. tree data that must preserve hierarchy).
    sortedRowModel: externalSortEnabled
      ? passthroughSortedRowModel
      : sortUnlessServer(createSortedRowModel<TData>(sortFns)),
    // Tree nesting replaces grouping when `treeData` is set - a row cannot
    // be both a hierarchy node and bucketed under a group banner.
    groupedRowModel: treeDataConfig
      ? createTreeRowModel<TData>({
          parentField: treeDataConfig.parentField,
          idField: treeDataConfig.idField,
          keepAncestors: treeDataConfig.keepAncestors,
        })
      : serverGroupsPass(keepGroups(createGroupedRowModel<TData>())),
    expandedRowModel: createExpandedRowModel<TData>(),
  };

  const grid = createSvGrid({
    get _features() {
      return resolveEffectiveFeatures();
    },
    _rowModels: rowModels,
    get columns() {
      return internalColumns;
    },
    get data() {
      return internalData;
    },
    get getRowId() {
      return props.getRowId;
    },
    state: {
      columnFilters: [],
      // svelte-ignore state_referenced_locally
      grouping: treeDataConfig ? [] : [...(props.groupBy ?? [])],
      // svelte-ignore state_referenced_locally
      sorting: props.initialSorting ?? [],
      // svelte-ignore state_referenced_locally
      pagination: { pageIndex: 0, pageSize: props.pageSize ?? 10 },
      rowSelection: {},
      // svelte-ignore state_referenced_locally
      expanded: { ...(props.expanded ?? {}) },
      activeCell: { rowIndex: 0, colIndex: 0, cellId: null },
    },
  });

  // `gridStateVersion` bumps on EVERY store change (incl. moving the active
  // cell). `dataStateVersion` bumps ONLY when a slice that actually changes the
  // row model changes (sort / filter / pagination / grouping / expansion /
  // selection) - so the O(rows) row-model derivation does NOT re-run on plain
  // keyboard navigation. Without this, arrow-keying a 1,000,000-row grid re-ran
  // the entire core->filter->sort->group pipeline on every keystroke.
  let prevDataSlices:
    | { sorting: unknown; columnFilters: unknown; pagination: unknown; grouping: unknown; expanded: unknown; rowSelection: unknown }
    | null = null;
  $effect(() => {
    const unsubscribe = grid.store.subscribe(() => {
      gridStateVersion += 1;
      const s = grid.getState();
      if (
        !prevDataSlices ||
        prevDataSlices.sorting !== s.sorting ||
        prevDataSlices.columnFilters !== s.columnFilters ||
        prevDataSlices.pagination !== s.pagination ||
        prevDataSlices.grouping !== s.grouping ||
        prevDataSlices.expanded !== s.expanded ||
        prevDataSlices.rowSelection !== s.rowSelection
      ) {
        dataStateVersion += 1;
        prevDataSlices = {
          sorting: s.sorting,
          columnFilters: s.columnFilters,
          pagination: s.pagination,
          grouping: s.grouping,
          expanded: s.expanded,
          rowSelection: s.rowSelection,
        };
      }
    });
    return unsubscribe;
  });

  /**
   * The grid's columns reordered so left-pinned columns come first and
   * right-pinned columns come last. All other code (rendering, keyboard nav,
   * active cell) operates on this ordered view.
   */
  /**
   * User-driven column order (drag-to-reorder OR `api.setColumnOrder`).
   * Stored as a flat list of column ids. Empty = use the natural order
   * from the columns prop. The pin grouping is applied on top of this.
   */
  let userColumnOrder = $state<string[]>([...(props.columnOrder ?? [])]);
  // Re-seed on prop change so consumers can drive order from outside.
  let lastSeededOrder = "";
  $effect(() => {
    const incoming = props.columnOrder
      ? [...props.columnOrder].join("|")
      : "";
    if (incoming === lastSeededOrder) return;
    lastSeededOrder = incoming;
    userColumnOrder = props.columnOrder ? [...props.columnOrder] : [];
  });

  // `groupBy` prop -> engine grouping state. Same shape as the `columnOrder`
  // re-seed above: we only write when the PROP itself changes, so a group-by
  // set from the column menu or `api.setGroupBy()` is not clobbered on the next
  // unrelated re-render.
  let lastSeededGroupBy = (props.groupBy ?? []).join("|");
  $effect(() => {
    if (treeDataConfig) return;
    const incoming = (props.groupBy ?? []).join("|");
    if (incoming === lastSeededGroupBy) return;
    lastSeededGroupBy = incoming;
    grid.setGrouping(() => [...(props.groupBy ?? [])]);
  });

  // `expanded` prop -> engine expansion state, and the store -> the
  // `onExpandedChange` callback. `lastSeededExpanded` is written from BOTH
  // directions so a controlled parent that echoes the callback value straight
  // back into the prop does not trigger a redundant re-seed (and so no
  // prop -> state -> callback -> prop loop can form).
  let lastSeededExpanded = JSON.stringify(props.expanded ?? {});
  $effect(() => {
    // Not given: the open groups are the grid's own, and any other prop changing must not fold them.
    const given = props.expanded;
    if (!given) return;
    const incoming = JSON.stringify(given);
    if (incoming === lastSeededExpanded) return;
    lastSeededExpanded = incoming;
    grid.setExpanded(() => ({ ...given }));
  });
  $effect(() => {
    let previous = grid.getState().expanded ?? {};
    return grid.store.subscribe(() => {
      const next = grid.getState().expanded ?? {};
      if (next === previous) return;
      previous = next;
      lastSeededExpanded = JSON.stringify(next);
      props.onExpandedChange?.({ ...next });
    });
  });

  // Declared here rather than beside the other pagination/state derivations:
  // the auto-group column pipeline below reads it, and a `const` used above its
  // declaration is a type error even though `$derived` is lazy enough at runtime.
  const groupingColumns = $derived.by(function groupingColumns_d() {
    gridStateVersion;
    return grid.getState().grouping ?? [];
  });

  /**
   * Row-grouping display mode. `groupRows` (the default) renders a full-width
   * banner per group - the historical behaviour. `singleColumn` folds every
   * grouping level into one synthetic column; `multipleColumns` gives each
   * grouped field its own. Both hide the grouped SOURCE columns, since their
   * values now live in the auto column.
   */
  const groupDisplayMode = $derived(props.groupDisplayMode ?? "groupRows");
  const autoGroupSpec = $derived(
    buildAutoGroupColumns(groupingColumns, groupDisplayMode),
  );
  /** True when group state is shown in columns rather than banner rows. */
  const groupColumnMode = $derived(autoGroupSpec.autoColumns.length > 0);

  /**
   * The synthetic auto-group columns as real `Column` objects, so the rest of
   * the pipeline (widths, pinning, virtualization, headers) treats them like
   * any other column. They carry no `field` - their cell content is resolved
   * from the row's group state at render time.
   */
  const autoGroupColumns = $derived.by(function autoGroupColumns_d() {
    if (!groupColumnMode) return [] as Column<TData>[];
    const sourceById = new Map(grid.getAllColumns().map((c) => [c.id, c]));
    return autoGroupSpec.autoColumns.map((spec) => {
      const source = spec.field ? sourceById.get(spec.field) : undefined;
      const sourceHeader = source?.columnDef.header;
      const header =
        spec.field == null
          ? (props.autoGroupColumnHeader ?? "Group")
          : typeof sourceHeader === "string"
            ? sourceHeader
            : spec.field;
      const column: Column<TData> = {
        id: spec.id,
        depth: 0,
        columnDef: {
          header,
          width: props.autoGroupColumnWidth ?? 220,
          sortable: false,
          filterable: false,
        } as never,
        getCanSort: () => false,
        getCanFilter: () => false,
        getIsSorted: () => false,
        getToggleSortingHandler: () => () => {},
      };
      return column;
    });
  });

  /**
   * What an auto-group column shows for a given row.
   *
   * `singleColumn` puts every level in one column, so a group row renders its
   * own level (indented by depth) and leaf rows stay blank - the ancestry is
   * already visible in the banner rows above.
   *
   * `multipleColumns` gives each grouped field a column, so a group row only
   * writes into the column matching ITS level and leaves the others blank.
   *
   * Returns null when the cell should render nothing.
   */
  /**
   * Why a row has no data yet, or null when it does.
   *
   * Group rows are never placeholders, so the check is skipped for them:
   * their `original` is a synthetic bucket, not a row the consumer handed
   * us, and passing it to `rowPlaceholder` would ask a question about a row
   * that does not exist.
   */
  function placeholderStateOf(row: Row<TData>): "loading" | "failed" | null {
    const ask = props.rowPlaceholder;
    if (!ask || isGroupRow(row)) return null;
    return ask(row.original, row.index);
  }

  function autoGroupCell(
    row: Row<TData>,
    columnId: string,
  ): { label: string; count: number; depth: number } | null {
    if (!isGroupRow(row)) return null;
    const depth = row.depth ?? 0;
    if (columnId !== "__autoGroup") {
      // multipleColumns: only the column for this row's own level renders.
      const field = groupingColumns[depth];
      if (!field || `__group_${field}` !== columnId) return null;
    }
    const groupingColumnId = groupingColumns[depth] ?? "";
    const sourceColumn = grid
      .getAllColumns()
      .find((c) => c.id === groupingColumnId);
    const raw = row.getCellValueByColumnId(groupingColumnId);
    const label = sourceColumn
      ? formatCellValue(sourceColumn, raw, row)
      : String(raw ?? "");
    return {
      label,
      count: row.leafCount ?? row.subRows?.length ?? 0,
      // singleColumn indents by level; multipleColumns already separates them.
      depth: columnId === "__autoGroup" ? depth : 0,
    };
  }

  const allColumns = $derived.by(function allColumns_d() {
    // Read the hidden set and the responsive flag once, not once per column.
    // `hiddenColumns` is a deep proxy: asking it about an id it does not
    // hold allocated a reactive source for that id, 10,000 of them on a
    // 10,000-column mount, and `props.responsive` is a reactive read too.
    // Iterating the proxy's own keys tracks additions with one dependency.
    const hiddenIds = new Set<string>();
    for (const id in hiddenColumns) if (hiddenColumns[id]) hiddenIds.add(id);
    const responsiveOn = !!props.responsive;
    // Derived values read once too: a read inside the filter is a tracked
    // get per column.
    const groupHidden = hiddenByGroupCollapse;
    const foldedSources = autoGroupSpec.hiddenSourceIds;
    let raw = grid
      .getAllColumns()
      .filter(
        (column) =>
          !hiddenIds.has(column.id) &&
          !groupHidden[column.id] &&
          !(responsiveOn && isHiddenByResponsive(column)) &&
          // In a column display mode the grouped columns are folded into the
          // auto column(s), so showing them too would just duplicate the value.
          !foldedSources.has(column.id),
      );
    // Auto-group columns lead, like a row header.
    if (autoGroupColumns.length) raw = [...autoGroupColumns, ...raw];
    // Apply user reorder (if any). Unknown ids in userColumnOrder are
    // skipped; columns not in userColumnOrder keep their original
    // relative order after the user-ordered ones.
    if (userColumnOrder.length > 0) {
      const byId = new Map(raw.map((c) => [c.id, c]));
      const seen = new Set<string>();
      const ordered: Column<TData>[] = [];
      for (const id of userColumnOrder) {
        const c = byId.get(id);
        if (c && !seen.has(id)) { ordered.push(c); seen.add(id); }
      }
      for (const c of raw) {
        if (!seen.has(c.id)) ordered.push(c);
      }
      raw = ordered;
    }
    const leftIds = effectivePinning.left;
    const rightIds = effectivePinning.right;
    if (!leftIds.length && !rightIds.length) return raw;
    const pinned = new Set([...leftIds, ...rightIds]);
    const findById = (id: string) => raw.find((column) => column.id === id);
    const left = leftIds
      .map(findById)
      .filter((c): c is Column<TData> => Boolean(c));
    const right = rightIds
      .map(findById)
      .filter((c): c is Column<TData> => Boolean(c));
    const unpinned = raw.filter((column) => !pinned.has(column.id));
    return [...left, ...unpinned, ...right];
  });

  /** Header groups reordered to match {@link allColumns}. */
  const headerGroups = $derived.by(function headerGroups_d() {
    const base = grid.getHeaderGroups();
    if (!base.length) return base;
    const byId = new Map(
      base[0]!.headers.map((header) => [header.column.id, header]),
    );
    const headers: (typeof base)[number]["headers"] = [];
    for (const column of allColumns) {
      const header = byId.get(column.id);
      if (header) {
        headers.push(header);
        continue;
      }
      // Auto-group columns have no engine header. Synthesize one rather than
      // skipping: the header row indexes `headers` BY POSITION against the
      // rendered columns, so a gap would shift every later header by one.
      const synthetic = {
        id: column.id,
        isPlaceholder: false,
        colSpan: 1,
        column,
        getContext: () => ({ header: synthetic, column, table: grid }),
      } as (typeof base)[number]["headers"][number];
      headers.push(synthetic);
    }
    return [{ id: base[0]!.id, headers }];
  });

  /**
   * Group-header rows (PIVOT-style multi-level headers). When the
   * consumer's column tree has `columns: [...]` nesting, we render extra
   * header rows ABOVE the standard leaf-header row, each row showing one
   * level of group labels with a colSpan covering the leaves underneath.
   *
   * For flat column lists this returns [] and no extra rows render -
   * existing demos are unaffected.
   *
   * Each entry's `widthPx` precomputes the cell's pixel width as the sum
   * of its leaf widths so the cells line up exactly with the columns
   * below, even when the consumer mixes columns of different widths.
   */
  type GroupHeaderCell = {
    key: string;
    label: string;
    colSpan: number;
    widthPx: number;
    /** First leaf-column index this cell spans. */
    firstLeafIndex: number;
    /** True for the placeholder cells that fill the column above an
     *  early-bottoming leaf (e.g. the row-label column to the left of a
     *  multi-level value tree). They render as empty cells so the
     *  layout stays aligned without showing duplicate labels. */
    isPlaceholder: boolean;
    /** Set when this group cell has a collapse toggle. */
    groupId?: string;
    collapsible: boolean;
    collapsed: boolean;
    /** Width of the unrendered columns before this cell when column
     *  virtualization splits the window into pinned and centre runs; the
     *  template draws a spacer of this width first. */
    gapBefore?: number;
  };
  const groupHeaderRows = $derived.by(function groupHeaderRows_d() {
    const userCols: Array<ColumnDef<any, TData>> =
      (props.columns as unknown as Array<ColumnDef<any, TData>>) ?? [];

    // 1. Find max depth in the user-provided column tree.
    function maxDepth(defs: Array<ColumnDef<any, TData>>): number {
      let m = 0;
      for (const d of defs) {
        if (d.columns?.length) {
          m = Math.max(m, 1 + maxDepth(d.columns));
        }
      }
      return m;
    }
    const depth = maxDepth(userCols);
    if (depth === 0) return [] as Array<{ id: string; cells: GroupHeaderCell[] }>;

    // 2. Resolve each LEAF column def -> its id + leaf-column index in
    //    `allColumns`. Walks the same tree the engine walked. Used to
    //    compute pixel widths for group cells.
    type LeafEntry = { id: string; widthPx: number };
    const leafEntries: LeafEntry[] = [];
    // Leaves hidden by a collapsed/expanded group are skipped everywhere here,
    // so group colSpan + widthPx exclude them and stay aligned with the leaves
    // the body actually renders.
    const hiddenLeaf = hiddenByGroupCollapse;
    function collectLeaves(
      defs: Array<ColumnDef<any, TData>>,
      parentId: string | undefined,
      depthHere: number,
    ): void {
      defs.forEach((def, ix) => {
        const id = resolveColumnId(def, parentId, depthHere, ix);
        if (def.columns?.length) {
          collectLeaves(def.columns, id, depthHere + 1);
        } else if (!hiddenLeaf[id]) {
          leafEntries.push({ id, widthPx: getColumnWidth(id) });
        }
      });
    }
    collectLeaves(userCols, undefined, 0);

    // 3. Emit per-depth group cells. We walk the tree per row, summing
    //    leaf widths under each node for colSpan + widthPx.
    type NodeAt = { def: ColumnDef<any, TData>; id: string; leafStart: number; leafEnd: number };
    function indexTree(
      defs: Array<ColumnDef<any, TData>>,
      parentId: string | undefined,
      cursor: { leaf: number },
      depthHere: number,
    ): NodeAt[] {
      const nodes: NodeAt[] = [];
      // Walk by array index, not by a count of pushed nodes: the `continue`
      // below skips hidden leaves without pushing, so a counter would drift and
      // hand the next unnamed sibling a different id than `collectLeaves` and
      // the engine give it (#63).
      for (let ix = 0; ix < defs.length; ix += 1) {
        const def = defs[ix]!;
        const id = resolveColumnId(def, parentId, depthHere, ix);
        // Skip leaves the collapse state hides, so leaf indices/colSpans match
        // `leafEntries` (and the body's rendered columns) exactly.
        if (!def.columns?.length && hiddenLeaf[id]) continue;
        const leafStart = cursor.leaf;
        if (def.columns?.length) {
          indexTree(def.columns, id, cursor, depthHere + 1);
        } else {
          cursor.leaf += 1;
        }
        const leafEnd = cursor.leaf;
        nodes.push({ def, id, leafStart, leafEnd });
      }
      return nodes;
    }
    const cursor = { leaf: 0 };
    const topNodes = indexTree(userCols, undefined, cursor, 0);

    function nodesAtDepth(
      nodes: NodeAt[],
      currentDepth: number,
      targetDepth: number,
    ): NodeAt[] {
      if (currentDepth === targetDepth) return nodes;
      const out: NodeAt[] = [];
      for (const n of nodes) {
        if (n.def.columns?.length) {
          const childCursor = { leaf: n.leafStart };
          const children = indexTree(n.def.columns, n.id, childCursor, currentDepth + 1);
          out.push(...nodesAtDepth(children, currentDepth + 1, targetDepth));
        } else {
          // Leaf reached early - emit a placeholder at this row so the
          // column above it stays empty (the leaf itself renders in the
          // bottom leaf-header row, not here).
          out.push(n);
        }
      }
      return out;
    }

    function sumLeafWidths(from: number, to: number): number {
      let sum = 0;
      for (let i = from; i < to; i += 1) sum += leafEntries[i]?.widthPx ?? 0;
      return sum;
    }

    const rows: Array<{ id: string; cells: GroupHeaderCell[] }> = [];
    for (let d = 0; d < depth; d += 1) {
      const at = nodesAtDepth(topNodes, 0, d);
      const cells: GroupHeaderCell[] = at.map((n) => {
        const isLeafEarly = !n.def.columns?.length;
        const headerText =
          typeof n.def.header === 'string' ? n.def.header : '';
        const collapsible = columnGroupMeta.collapsibleGroupIds.has(n.id);
        return {
          key: `${n.id}_d${d}`,
          label: isLeafEarly ? '' : headerText,
          colSpan: Math.max(1, n.leafEnd - n.leafStart),
          widthPx: sumLeafWidths(n.leafStart, n.leafEnd),
          firstLeafIndex: n.leafStart,
          isPlaceholder: isLeafEarly,
          groupId: collapsible ? n.id : undefined,
          collapsible,
          collapsed: collapsible && collapsedColumnGroups.has(n.id),
        };
      });
      rows.push({ id: `gh_${d}`, cells });
    }
    return rows;
  });

  /** Cumulative pixel offsets for left- and right-pinned columns. */
  const pinnedOffsets = $derived.by(function pinnedOffsets_d() {
    const left: Record<string, number> = {};
    let leftAcc = systemColumnsWidth;
    for (const id of effectivePinning.left) {
      // Hidden pinned columns don't render, so they must contribute neither an
      // offset entry nor width - otherwise the next visible pinned column is
      // pushed out by a phantom gap (#75).
      if (hiddenColumns[id] || hiddenByGroupCollapse[id]) continue;
      left[id] = leftAcc;
      leftAcc += getColumnWidth(id);
    }
    const right: Record<string, number> = {};
    let rightAcc = 0;
    for (let i = effectivePinning.right.length - 1; i >= 0; i -= 1) {
      const id = effectivePinning.right[i];
      if (!id) continue;
      if (hiddenColumns[id] || hiddenByGroupCollapse[id]) continue;
      right[id] = rightAcc;
      rightAcc += getColumnWidth(id);
    }
    return { left, right, start: leftAcc, end: rightAcc };
  });



  // ---- Column reorder (drag headers) ----------------------------------
  // Live drag state for the built-in header drag-to-reorder. Only set
  // when `props.enableColumnReorder` is true.
  let colDragId    = $state<string | null>(null);
  let colDropOnId  = $state<string | null>(null);
  let colDropSide  = $state<"before" | "after" | null>(null);

  // Live drag state for managed row dragging. Only meaningful while a row is
  // being dragged (`props.rowDragManaged`). `rowDropIndex` is the visible row
  // index currently hovered; `rowDropSide` says which edge the drop line paints.
  let rowDragActive = $state<boolean>(false);
  let rowDropIndex  = $state<number | null>(null);
  let rowDropSide   = $state<"before" | "after" | "into" | null>(null);









  // ---- Conditional formatting --------------------------------------------
  // True when the feature is in use; gates the per-cell positioning context
  // (cells are otherwise non-relative for scroll performance).
  const hasConditionalFormats = $derived(!!props.conditionalFormats?.length);
  // The formatting engine loads with the first `conditionalFormats`, not with
  // the grid: until it lands, cells draw unformatted (one frame on a warm cache).
  let conditionalFormatting = $state.raw<typeof import("./conditional-formatting") | null>(null);
  $effect(() => {
    if (hasConditionalFormats && !conditionalFormatting)
      import("./conditional-formatting").then((m) => (conditionalFormatting = m));
  });
  // Per-column numeric min/max, needed only by colorScale / dataBar formats.
  // Lazy: this derived never runs unless `conditionalFormats` is set.
  const conditionalColumnStats = $derived.by(function conditionalColumnStats_d() {
    const map = new Map<string, ColumnStat>();
    const formats = props.conditionalFormats;
    const cf = conditionalFormatting;
    if (!formats?.length || !cf || !cf.formatsNeedingStats(formats)) return map;
    // Windowed data (a server row model) is mostly rows nobody has loaded;
    // its range is the server's to know. Scanning it would read every row of
    // the source. Give such formats `minValue` / `maxValue` instead.
    if (isWindowedData(internalData)) return map;
    // `filtered` (default): every row that survives the filters, ignoring the
    // page slice - so a value keeps the same colour as you page through (#61).
    // `visible`: only the rows on screen, rescaling per page. `all`: the full
    // unfiltered dataset, for a scale that stays put as you filter.
    const scope = props.conditionalStatScope ?? "filtered";
    const scanAll = scope === "all";
    const scanRows = scope === "visible" ? allRows : allRowsBeforePagination;
    for (const column of allColumns) {
      const needs = formats.some(
        (f) => cf.formatNeedsStats(f) && (!f.columns || f.columns.includes(column.id)),
      );
      if (!needs) continue;
      const def = column.columnDef;
      const fieldFn = def.fieldFn;
      const field = def.field;
      const stat = cf.computeColumnStat(
        scanAll
          ? (function* () {
              // Raw data objects (unfiltered); field/fieldFn only - no Row wrapper.
              for (const obj of internalData as ReadonlyArray<Record<string, unknown>>) {
                yield fieldFn ? fieldFn(obj as any) : field ? obj[field] : undefined;
              }
            })()
          : (function* () {
              for (const row of scanRows) {
                yield fieldFn
                  ? fieldFn(row.original)
                  : field
                    ? (row.original as Record<string, unknown>)[field]
                    : row.getCellValueByColumnId(column.id);
              }
            })(),
      );
      if (stat) map.set(column.id, stat);
    }
    return map;
  });






  const sortDirectionByColumn = $derived.by(function sortDirectionByColumn_d() {
    gridStateVersion;
    const directions: Record<string, false | "asc" | "desc"> = {};
    for (const column of allColumns)
      directions[column.id] = column.getIsSorted();
    return directions;
  });


  const paginationState = $derived.by(function paginationState_d() {
    gridStateVersion;
    return grid.getState().pagination ?? { pageIndex: 0, pageSize: 10 };
  });


  /**
   * Rows AFTER all filtering but BEFORE pagination. Used by the pager to
   * compute the correct "X to Y of Z" range and total page count when
   * filters reduce the dataset.
   */
  /**
   * The per-column filter stages: the menu's (up to two) conditions, then the
   * set-filter checklists. Split out of `allRowsBeforePagination` so the facet
   * list can run the SAME pipeline with its own column left out - a checklist
   * that offers values excluded by the other columns' filters sends you to an
   * empty grid. Re-implementing the stages beside the original would have let
   * the two drift.
   *
   * `excludeColumnId` omits that column's own filters, which is what "every
   * other filter" means for the column whose menu is open.
   */
  function applyColumnFilters(
    inputRows: Array<Row<TData>>,
    excludeColumnId?: string,
  ): Array<Row<TData>> {
    let rows = inputRows;
    /**
     * Resolve a column ONCE and return a reader for it.
     *
     * `getRowColumnValue` finds the column with a linear scan over every
     * column, which is fine for a one-off read and wrong inside a loop over
     * 100,000 rows - it made each filtered column cost O(rows x columns).
     * The id is fixed for the life of a filter, so the scan is hoisted here and
     * the row loop gets a closure that only reads.
     *
     * Falls back to the row's own accessor when the id names no column, which
     * is also what `getRowColumnValue` does - group rows override
     * `getCellValueByColumnId` to return their aggregate.
     */
    const makeColumnReader = (columnId: string) => {
      const column = allColumns.find((entry: any) => entry.id === columnId);
      return column
        ? (row: Row<TData>) => getColumnBaseValue(row, column)
        : (row: Row<TData>) => row.getCellValueByColumnId(columnId);
    };

    // A single condition is "active" if it has the value(s) it needs.
    const condActive = (op: FilterOperator, value: string, valueTo?: string): boolean => {
      if (takesNoValue(op)) return true;
      if (op === "between") return value.trim().length > 0 && (valueTo ?? "").trim().length > 0;
      return value.trim().length > 0;
    };
    // Compile a condition ONCE per filter change rather than once per row.
    // Folding the needle, splitting `in` tokens and building a regex all
    // depend only on the filter, so over 100k rows this used to be 100k
    // redundant passes.
    const compileCond = (
      columnId: string,
      op: FilterOperator,
      value: string,
      valueTo?: string,
    ): CompiledExcelFilter =>
      // An operator a module added filters with its own compiler.
      addedOperator(op)?.compile({ value, valueTo }) ??
      compileExcelFilter(
        { id: columnId, operator: op, value, valueTo: op === "between" ? valueTo : undefined },
        { locale: (props.filterLocale ?? props.localization?.locale) },
      );
    // A column filter is active if either of its (up to two) conditions is.
    const menuFilters = Object.entries(filterMenuValues).filter(([id, f]) => {
      if (id === excludeColumnId) return false;
      const a = condActive(f.operator, f.value, f.valueTo);
      const b = !!f.operator2 && condActive(f.operator2, f.value2 ?? "", f.valueTo2);
      return a || b;
    });
    if (menuFilters.length) {
      // Hoisted out of the row loop: each column's (up to two) conditions
      // become compiled predicates before a single row is tested.
      const compiledMenuFilters = menuFilters.map(([columnId, f]) => ({
        columnId,
        // The column, resolved once. `getRowColumnValue` looks it up with a
        // linear scan of every column, and the id is fixed per filter, so
        // leaving that inside the row loop made it O(rows x columns) per
        // filtered column for no reason.
        readValue: makeColumnReader(columnId),
        join: f.join,
        a: condActive(f.operator, f.value, f.valueTo)
          ? compileCond(columnId, f.operator, f.value, f.valueTo)
          : null,
        b: !!f.operator2 && condActive(f.operator2, f.value2 ?? "", f.valueTo2)
          ? compileCond(columnId, f.operator2 as FilterOperator, f.value2 ?? "", f.valueTo2)
          : null,
      }));
      const only = compiledMenuFilters.length === 1 ? compiledMenuFilters[0]! : null;
      if (only && !only.b && only.a) {
        // One column, one condition - the common case. A plain loop over
        // `test(read(row))`, without the per-row every() closure and the
        // destructure: 1M rows spent most of their time in that wrapper.
        const read = only.readValue;
        const test = only.a;
        const input = denseRows(rows);
        const kept: Array<Row<TData>> = [];
        for (let i = 0; i < input.length; i++) {
          const row = input[i]!;
          if (test(read(row))) kept.push(row);
        }
        rows = kept;
      } else {
        rows = denseRows(rows).filter((row) =>
          compiledMenuFilters.every(({ readValue, join, a, b }) => {
            const cellValue = readValue(row);
            const ra = a ? a(cellValue) : null;
            const rb = b ? b(cellValue) : null;
            if (ra === null) return rb ?? true;
            if (rb === null) return ra;
            return join === "OR" ? ra || rb : ra && rb;
          }),
        );
      }
    }

    // Custom filters: each column compiles its model once, then the row loop
    // only calls the compiled tests. A column whose `customFilter` was removed
    // (columns prop changed) keeps its stored model but filters nothing.
    const customStages: Array<{
      readValue: (row: Row<TData>) => unknown;
      test: (value: unknown, row: TData) => boolean;
    }> = [];
    for (const [columnId, model] of Object.entries(customFilterValues)) {
      if (columnId === excludeColumnId) continue;
      const column = allColumns.find((entry: any) => entry.id === columnId);
      const custom = column?.columnDef.customFilter;
      if (!custom || !customFilterIsActive(custom, model)) continue;
      customStages.push({
        readValue: makeColumnReader(columnId),
        test: custom.predicate(model),
      });
    }
    if (customStages.length) {
      rows = denseRows(rows).filter((row) =>
        customStages.every(({ readValue, test }) =>
          test(readValue(row), row.original),
        ),
      );
    }

    const valueFilterEntries = Object.entries(valueFilters).filter(
      ([id]) => id !== excludeColumnId,
    );
    if (valueFilterEntries.length) {
      // Resolve bucket defs up front so we don't re-hit the derived map
      // for every row × column combination. Columns without bucketing
      // map to `null` here and fall through to exact-value matching.
      const bucketEntries = valueFilterEntries.map(([columnId, allowed]) => ({
        columnId,
        allowed,
        readValue: makeColumnReader(columnId),
        buckets: facetBucketsByColumn.get(columnId) ?? null,
      }));
      rows = denseRows(rows).filter((row) =>
        bucketEntries.every(({ allowed, buckets, readValue }) => {
          const raw = readValue(row);
          if (buckets) {
            // Range-bucketed filter: find which bucket this row's value
            // falls into and check whether that bucket's label is allowed.
            const isDate = buckets[0]!.isDate;
            const num = rawToNumber(raw, isDate);
            if (!Number.isFinite(num)) return false;
            for (const bucket of buckets) {
              if (isInBucket(num, bucket)) return allowed.has(bucket.label);
            }
            return false;
          }
          return allowed.has(String(raw ?? ""));
        }),
      );
    }

    return rows;
  }

  // The advanced filter's test of one record, as the last pass compiled it. A
  // collapsed group's records are not in the list; the footer totals read
  // them through this. Plain, not $state: it changes only inside that pass.
  let advancedKeep: ((row: any) => boolean) | null = null;

  const allRowsBeforePagination = $derived.by(function allRowsBeforePagination_d() {
    // Depend on dataStateVersion (row-model-affecting store changes) NOT
    // gridStateVersion - so moving the active cell / selection does not force
    // this O(rows) pipeline to re-run. Filter-input state (globalFilter etc.)
    // and internalData are read below and tracked as their own dependencies.
    dataStateVersion;
    // Touch internalData + internalColumns so the row model re-derives when
    // the consumer replaces the data array (e.g. via a "Reset" button).
    void internalData;
    void internalColumns;
    const rawRows = grid.getRowModel().rows;
    // External-filter mode: the consumer fetched / pre-filtered the rows
    // themselves (server-side data sources). Skip every local filter pass
    // so the data isn't double-filtered against the visible page.
    advancedKeep = null;
    if (externalFilterOn()) return rawRows;

    // A tree that keeps a kept row's parents: the filters below test every
    // record of it, folded or not, and the tree is drawn again from the ones
    // they keep (filteredTree).
    const treeNodes = props.treeData?.keepAncestors ? everyTreeNode(rawRows) : null;
    let rows = treeNodes ?? rawRows;
    if (globalFilter.trim()) {
      const locale = props.filterLocale ?? props.localization?.locale;
      const needle = normalizeForFilter(globalFilter, locale);
      // Read the values, not the cells. `getAllCells()` built a cell object
      // with two closures per column on EVERY row and kept them on the row:
      // ten million objects for one keystroke over a million rows, and a
      // search that froze the page for seconds. `cell.getValue()` and
      // `getCellValueByColumnId` read the same per-row values array, so the
      // answer is the same. The columns are the ones the rows were built with.
      const columnIds = grid.getAllColumns().map((c) => c.id);
      rows = denseRows(rows).filter((row) => {
        for (const id of columnIds) {
          if (normalizeForFilter(String(row.getCellValueByColumnId(id) ?? ""), locale).includes(needle)) return true;
        }
        return false;
      });
    }

    rows = applyColumnFilters(rows);

    // --- Advanced filter (Pro) ---------------------------------------------
    // Runs LAST for two reasons: it evaluates over the smallest row set, and
    // its aggregates (`SUM(amount) > 1000`) fold over what the user is
    // currently looking at rather than the raw dataset. Composed with AND
    // against the three stages above.
    //
    // Fails OPEN throughout. No engine registered (enterprise absent), an
    // expression the engine cannot compile, or a throw from inside it all
    // leave `rows` untouched. A half-applied filter that quietly shows the
    // wrong rows is worse than one that visibly did nothing.
    if (advancedFilter) {
      const engine = getAdvancedFilterEngine();
      if (engine) {
        try {
          const predicate = engine(advancedFilter, {
            getValue: getRowColumnValue,
            locale: props.filterLocale ?? props.localization?.locale,
            rows,
          });
          if (predicate) {
            rows = applyRowPredicate(rows, predicate, isGroupRow);
            advancedKeep = predicate;
          }
        } catch {
          // Malformed expression: leave the rows alone.
        }
      }
    }

    if (readerFilter) {
      const engine = getAdvancedFilterEngine();
      if (engine) {
        try {
          const predicate = engine(readerFilter, {
            getValue: getRowColumnValue,
            locale: props.filterLocale ?? props.localization?.locale,
            rows,
          });
          if (predicate) {
            rows = applyRowPredicate(rows, predicate, isGroupRow);
            const before = advancedKeep;
            advancedKeep = before ? (row) => before(row) && predicate(row) : predicate;
          }
        } catch {
          // Malformed expression: leave the rows alone.
        }
      }
    }

    if (treeNodes) return rows.length === treeNodes.length ? rawRows : filteredTree(rawRows, new Set(rows));
    return rows;
  });

  /** Every row of a tree, folded or not: the roots and all that is under them. */
  function everyTreeNode(rows: ReadonlyArray<Row<TData>>): Array<Row<TData>> {
    const out: Array<Row<TData>> = [];
    const walk = (row: Row<TData>) => {
      out.push(row);
      for (const sub of row.subRows ?? []) walk(sub);
    };
    for (const row of rows) if ((row.depth ?? 0) === 0) walk(row);
    return out;
  }

  /**
   * The tree again with only the rows a filter kept, and the parents above
   * them, which stay as context (greyed, not counted): a match keeps its
   * place under what it belongs to. Folded rows stay folded.
   */
  function filteredTree(rows: ReadonlyArray<Row<TData>>, kept: ReadonlySet<Row<TData>>): Array<Row<TData>> {
    const prune = (row: Row<TData>): Row<TData> | null => {
      const subRows = (row.subRows ?? []).map(prune).filter((r): r is Row<TData> => r !== null);
      const match = kept.has(row);
      if (!match && !subRows.length) return null;
      const records = subRows.reduce((n, sub) => n + ((sub as { treeRecords?: number }).treeRecords ?? 1), match ? 1 : 0);
      return {
        ...row,
        subRows,
        leafCount: subRows.reduce((n, sub) => n + 1 + (sub.leafCount ?? 0), 0),
        treeRecords: records,
        __treeContext: !match,
        getCanExpand: () => subRows.length > 0,
      } as Row<TData>;
    };
    const out: Array<Row<TData>> = [];
    const flat = (row: Row<TData>) => {
      out.push(row);
      if (row.subRows?.length && row.getIsExpanded?.()) for (const sub of row.subRows) flat(sub);
    };
    for (const row of rows) {
      if ((row.depth ?? 0) !== 0) continue;
      const pruned = prune(row);
      if (pruned) flat(pruned);
    }
    return out;
  }

  /**
   * Visible rows for the current page. Applied last so filters operate on
   * the full dataset rather than the current page (see the comment above
   * `_rowModels`).
   */
  /**
   * Grouped pagination. `allRowsBeforePagination` interleaves group banners with
   * data rows, so a plain slice spends the page budget on banners - ten groups of
   * two at `pageSize: 10` used to show about three data rows (#73). When grouping
   * is active we page by DATA rows and reprint each page's ancestor banners.
   * Null when grouping is off, so the flat path stays a cheap slice.
   */
  const groupedPage = $derived.by(function groupedPage_d() {
    if (!paginationEnabled || externalPaginationEnabled) return null;
    if (!groupingColumns.length) return null;
    const { pageIndex, pageSize } = paginationState;
    return paginateGroupedRows(allRowsBeforePagination, {
      getDepth: (row: any) => row.depth ?? 0,
      isGroup: (row: any) => isGroupRow(row),
      // A collapsed group is the visible unit and takes a page slot; an expanded
      // one is a banner reprinted above its children.
      isExpanded: (row: any) => row.getIsExpanded?.() === true,
      pageIndex,
      pageSize,
    });
  });

  /**
   * The grand-total row: one synthetic row carrying each column's `aggregate`
   * over the whole filtered set. Shaped like a group footer so it renders
   * through the normal cell path - totals land under the columns they belong
   * to, and `getCanExpand`/`getIsExpanded` are off so nothing treats it as a
   * banner. Returns null when no column aggregates (nothing to total).
   *
   * Aggregates the LEAF rows: `allRowsBeforePagination` interleaves group
   * banners once grouping is on, and those carry per-group subtotals that
   * would otherwise be summed a second time.
   */
  const buildGrandTotalRow = () => {
    const leaves = allRowsBeforePagination.filter((row: any) => !isGroupRow(row));
    const columns = grid.getAllColumns();
    const original: Record<string, unknown> = {};
    let hasAggregate = false;
    for (const column of columns) {
      const field = column.columnDef.field;
      const agg = column.columnDef.aggregate;
      if (!field || !agg) continue;
      hasAggregate = true;
      original[field] = applyGroupAggregate(agg, column.id, leaves as any);
    }
    if (!hasAggregate) return null;
    return {
      id: "__grand_total__",
      index: -1,
      original,
      depth: 0,
      subRows: [],
      leafCount: leaves.length,
      __groupFooter: true,
      __grandTotal: true,
      getCanExpand: () => false,
      getIsExpanded: () => false,
      toggleExpanded: () => {},
      getIsSelected: () => false,
      toggleSelected: () => {},
      getAllCells: () => [],
      getCellValueByColumnId: (columnId: string) => {
        const col = columns.find((c) => c.id === columnId);
        const field = col?.columnDef.field;
        return field && field in original ? original[field] : undefined;
      },
    } as any;
  };

  /**
   * Visible rows for the current page. Applied last so filters operate on
   * the full dataset rather than the current page (see the comment above
   * `_rowModels`).
   */
  const allRows = $derived.by(function allRows_d() {
    const paged = (() => {
      const rows = allRowsBeforePagination;
      // External pagination: `data` already IS the current page - never slice.
      if (!paginationEnabled || externalPaginationEnabled) return rows;
      if (groupedPage) return groupedPage.rows;
      const { pageIndex, pageSize } = paginationState;
      const start = pageIndex * pageSize;
      return rows.slice(start, start + pageSize);
    })();
    const wantGroupFooters = Boolean(props.groupFooters) && groupingColumns.length > 0;
    // The grand total belongs at the END of the dataset, so it is appended only
    // on the last page - otherwise every page would end in a "total" that isn't
    // one. With pagination off (or external, where the consumer owns paging and
    // `data` is already the page) there is only one page to be last.
    const isLastPage = (() => {
      if (!paginationEnabled || externalPaginationEnabled) return true;
      const { pageIndex, pageSize } = paginationState;
      const total = groupedPage ? groupedPage.dataRowCount : allRowsBeforePagination.length;
      return pageIndex >= Math.ceil(total / pageSize) - 1;
    })();
    const wantGrandTotal = Boolean(props.grandTotalRow) && isLastPage;
    if (!wantGroupFooters && !wantGrandTotal) return paged;
    // Footers are inserted AFTER paging so they never eat page budget. A footer
    // is a clone of its group row, which already carries the group's aggregate
    // values - so it renders through the normal cell path and the totals land
    // under the columns they belong to, with `getCanExpand` off so nothing
    // treats it as a banner.
    return insertGroupFooters(paged, {
      getDepth: (row: any) => row.depth ?? 0,
      isGroup: (row: any) => isGroupRow(row),
      includeGroupFooter: wantGroupFooters,
      includeGrandTotalFooter: wantGrandTotal,
      makeGrandTotal: buildGrandTotalRow,
      makeFooter: (group: any) => ({
        ...group,
        id: `${group.id}__footer`,
        subRows: [],
        __groupFooter: true,
        getCanExpand: () => false,
        getIsExpanded: () => false,
      }),
    }) as typeof paged;
  });

  /** Rows the pager divides into pages: data rows only once grouping is on. */
  const paginatedRowTotal = $derived(
    groupedPage ? groupedPage.dataRowCount : allRowsBeforePagination.length,
  );

  // When a filter reduces the dataset, the stored pageIndex can point beyond
  // the last valid page. Reset to page 0 so the grid never shows a blank body.
  // Skipped for external pagination, where the consumer owns pageIndex.
  $effect(() => {
    if (!paginationEnabled || externalPaginationEnabled) return;
    const { pageIndex, pageSize } = paginationState;
    const pageCount = Math.ceil(paginatedRowTotal / pageSize);
    if (pageCount > 0 && pageIndex >= pageCount) {
      grid.setPagination({ pageIndex: 0, pageSize });
    }
  });

  // Footer-facing pagination values. In external mode they come from the
  // consumer-controlled props; otherwise from the local row model + state.
  const paginationTotalRows = $derived(
    externalPaginationEnabled ? (props.rowCount ?? 0) : paginatedRowTotal,
  );
  const paginationPageIndex = $derived(
    externalPaginationEnabled ? (props.pageIndex ?? 0) : paginationState.pageIndex,
  );
  const paginationPageSize = $derived(
    externalPaginationEnabled ? (props.pageSize ?? 10) : paginationState.pageSize,
  );
  // Tracks `dataStateVersion`, which the store subscription bumps when the
  // rowSelection slice (among others) changes - NOT the catch-all
  // `gridStateVersion`, which also bumps on every active-cell move. Every
  // rendered row and cell reads this (`sv-grid-row-selected`, `aria-selected`),
  // so on the catch-all each arrow key re-marked and re-checked ~400 effects
  // to find the same object.
  const rowSelectionState = $derived.by(function rowSelectionState_d() {
    dataStateVersion;
    return grid.getState().rowSelection ?? {};
  });

  // ---- Selection bar ----------------------------------------------------
  // The floating bulk-action bar. Off unless asked for: it overlaps a row, and
  // what belongs on it is app-specific. The RENDERER is Enterprise and arrives
  // through the selection-bar-view seam; everything here is free.
  const selectionBarOn = $derived(props.selectionBar !== undefined && props.selectionBar !== false);
  /** The prop in its three shapes - `true`, an action array, or a full config -
   *  normalised to the config object the renderer reads. */
  const selectionBarConfig = $derived.by(function selectionBarConfig_d() {
    const raw = props.selectionBar;
    if (Array.isArray(raw)) return { actions: raw };
    if (raw && typeof raw === "object") return raw as Record<string, unknown>;
    return {};
  });
  const selectionBarActions = $derived(
    (selectionBarConfig.actions as unknown[] | undefined) ?? [],
  );
  const selectionBarPosition = $derived(
    selectionBarConfig.position === "top" ? "top" : "bottom",
  );
  const selectionBarMaxVisible = $derived(
    typeof selectionBarConfig.maxVisible === "number" && selectionBarConfig.maxVisible > 0
      ? selectionBarConfig.maxVisible
      : 6,
  );
  const selectionBarHideClear = $derived(selectionBarConfig.hideClear === true);
  /** Selected rows in DISPLAY order, plus their ids - what every action on the
   *  bar receives, and what its count shows. Built from `allRows` rather than
   *  the selection map so the order matches what the user is looking at. */
  const selectionBarTarget = $derived.by(function selectionBarTarget_d() {
    const rows: TData[] = [];
    const ids: string[] = [];
    if (!selectionBarOn) return { rows, ids };
    // Under an external selection model the loaded rows are the ones the
    // model says are selected; rows that never loaded are not in `allRows`
    // and are counted by `selectionBarCount` below instead. This walks
    // every loaded row, so it runs on every block a row model delivers:
    // a model that can say "nothing is selected" spares the walk, and the
    // props it needs are read once, not through the proxy per row.
    const model = props.rowSelectionModel;
    if (model && model.selectedCount?.() === 0) return { rows, ids };
    const ask = props.rowPlaceholder;
    const isPlaceholder = ask
      ? (row: Row<TData>) => !isGroupRow(row) && !!ask(row.original as TData, row.index)
      : () => false;
    for (const row of loadedRows(allRows)) {
      if (isGroupRow(row) || isPlaceholder(row)) continue;
      const selected = model
        ? model.isSelected(row.id, row.original as TData)
        : !!rowSelectionState[row.id];
      if (selected) {
        rows.push(row.original as TData);
        ids.push(row.id);
      }
    }
    return { rows, ids };
  });
  /**
   * What the selection bar's count chip says. A model that stores the rule
   * ("everything except these") knows about rows the grid never loaded, so
   * its number wins over counting ticks on screen; `null` from it means it
   * cannot say, and the bar falls back to the loaded count.
   */
  const selectionBarCount = $derived.by(function selectionBarCount_d() {
    const fromModel = props.rowSelectionModel?.selectedCount?.();
    return fromModel ?? selectionBarTarget.ids.length;
  });
  /** Whether the bar has anything to show: the model's count when it has one, else the loaded ticks. */
  const selectionBarVisible = $derived(selectionBarOn && selectionBarCount > 0);

  // Forward selection changes to the consumer. The first run records the
  // starting selection instead of reporting it, so consumers don't get a
  // spurious callback on mount. (This was seeded with "", which never matched
  // "{}", so the mount call this comment always promised to skip was made.)
  // Compared key by key, not as JSON: the store replaces the object on every
  // change, and serializing 2.5 million selected ids built a string of tens
  // of megabytes per change.
  let lastSelection: Record<string, boolean> | null = null;
  $effect(() => {
    const selection = rowSelectionState;
    const previous = lastSelection;
    lastSelection = selection;
    if (previous === null || sameSelection(previous, selection)) return;
    const callback = props.onRowSelectionChange;
    if (!callback) return;
    // Resolve selected rows by row id (not numeric index) so this is correct
    // with a custom getRowId and after sorting (#45). Iterate the full filtered
    // model - not the paginated slice - so selections on other pages are kept.
    // The map is read once, not as a signal per row, and the rows dense, not
    // through the lazy list's Proxy: at a million rows those two were ~200 ms
    // of every checkbox click.
    const rows = tickedCount(selection) > 0 ? loadedRows(allRowsBeforePagination as Row<TData>[]) : [];
    callback(selection, tickedOriginals<TData>(rows, selection));
  });

  // Forward cell-selection rectangle changes to the consumer. Same
  // dedupe pattern - fires only when the serialized rectangle changes
  // so consumers don't see spurious callbacks during re-renders.
  // Every rectangle, the committed ones a Ctrl+click added and the active one
  // last, the order getSelectionRects gives: a consumer's status bar and
  // shading cover the whole selection, not only its last range.
  const currentCellRanges = (): Array<[number, number, number, number]> =>
    getSelectionRects().map(
      (r: { minRow: number; minCol: number; maxRow: number; maxCol: number }) =>
        [r.minRow, r.minCol, r.maxRow, r.maxCol] as [number, number, number, number],
    );
  // `null` until the first run, which records the starting selection rather
  // than reporting it: mounting is not a change. (Not seeded eagerly -
  // getSelectionRects is bound further down this file.)
  let lastCellRangeSerialized: string | null = null;
  $effect(() => {
    // Depend on selectionRanges so a change to the committed set re-runs this too.
    void selectionRanges;
    const ranges = currentCellRanges();
    const serialized = JSON.stringify(ranges);
    if (lastCellRangeSerialized === null) {
      lastCellRangeSerialized = serialized;
      return;
    }
    if (serialized === lastCellRangeSerialized) return;
    lastCellRangeSerialized = serialized;
    props.onCellSelectionChange?.(ranges);
  });

  // ---- Status bar: live aggregates of the selected cell range -----------
  const statusBarEnabled = $derived(
    props.statusBar != null && props.statusBar !== false,
  );
  const statusBarAggregates = $derived(
    typeof props.statusBar === "object" && props.statusBar.aggregates
      ? props.statusBar.aggregates
      : (["count", "sum", "avg", "min", "max"] as const),
  );
  const statusBarStats = $derived.by(function statusBarStats_d() {
    if (!statusBarEnabled) return null;
    const a = selectionRange.anchor;
    const f = selectionRange.focus;
    if (!a || !f) return null;
    const minR = Math.min(a.rowIndex, f.rowIndex);
    const maxR = Math.max(a.rowIndex, f.rowIndex);
    const minC = Math.min(a.colIndex, f.colIndex);
    const maxC = Math.max(a.colIndex, f.colIndex);
    let count = 0;
    let numericCount = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let r = minR; r <= maxR; r += 1) {
      const row = allRows[r];
      if (!row || isGroupRow(row)) continue;
      for (let c = minC; c <= maxC; c += 1) {
        const col = allColumns[c];
        if (!col) continue;
        count += 1;
        const base = getColumnBaseValue(row, col);
        const v = getCellDisplayValue(row.id, col.id, base);
        if (v == null || v === "") continue;
        const n = Number(v);
        if (!Number.isFinite(n)) continue;
        numericCount += 1;
        sum += n;
        if (n < min) min = n;
        if (n > max) max = n;
      }
    }
    if (count <= 1) return null;
    return {
      count,
      numericCount,
      sum,
      avg: numericCount ? sum / numericCount : 0,
      min: numericCount ? min : 0,
      max: numericCount ? max : 0,
    };
  });


  // ---- Tool panel (docked columns sidebar) -------------------------------
  // svelte-ignore state_referenced_locally
  let toolPanelOpen = $state(props.toolPanelDefaultOpen === true);
  // svelte-ignore state_referenced_locally
  let toolPanelTab = $state<"columns" | "filters">(props.toolPanelDefaultTab ?? "columns");
  const toolPanelEnabled = $derived(props.toolPanel === true);
  // Every column (including hidden ones) in the user's current order, so the
  // panel can toggle/reorder anything. Group columns are flagged live.
  const toolPanelColumns = $derived.by(function toolPanelColumns_d() {
    gridStateVersion;
    const all = grid.getAllColumns();
    if (!userColumnOrder.length) return all;
    const byId = new Map(all.map((c) => [c.id, c]));
    const ordered: Column<TData>[] = [];
    const seen = new Set<string>();
    for (const id of userColumnOrder) {
      const c = byId.get(id);
      if (c && !seen.has(id)) {
        ordered.push(c);
        seen.add(id);
      }
    }
    for (const c of all) if (!seen.has(c.id)) ordered.push(c);
    return ordered;
  });

  // ===================================================================
  // Integrated charting (the `charting` prop)
  // ===================================================================
  const chartCfg = $derived.by<ChartingConfig<TData> | null>(() => {
    const c = props.charting;
    if (!c) return null;
    return c === true ? ({} as ChartingConfig<TData>) : (c as ChartingConfig<TData>);
  });
  const chartingEnabled = $derived(!!chartCfg);
  // Resolved chrome messages (English defaults merged with `localeText`). One
  // map every consumer (SvGrid.svelte, GridFooter, menus, filter labels) reads.
  const gridMessages = $derived(resolveGridMessages(props.localization?.text));

  // ---- Screen-reader status announcements (WCAG 4.1.3) ----
  // Only genuine status messages belong here: information no focus change
  // reveals. `a11y/grid-announcements.ts` documents what is deliberately left
  // unsaid, and why saying it would make the grid talk over itself.

  /**
   * Records among `rows`: a group's header is none, and a closed group holds its
   * own. `keep`, the advanced filter: a closed group's `leafCount` was counted
   * before it, so the number would change as a group opens and closes.
   */
  function recordCount(rows: ReadonlyArray<any>, keep?: ((row: any) => boolean) | null): number {
    if (!groupingColumns.length) return rows.length;
    const kept = (r: any): number => (r.subRows ?? []).reduce((n: number, s: any) => n + (isGroupRow(s) ? kept(s) : keep!(s) ? 1 : 0), 0);
    return rows.reduce((n, r) => n + (!isGroupRow(r) ? 1 : r.getIsExpanded?.() ? 0 : keep ? kept(r) : (r.leafCount ?? 0)), 0);
  }
  /** Data rows before any local filtering - the denominator in "12 of 250". */
  const unfilteredRowTotal = $derived.by(function unfilteredRowTotal_d() {
    dataStateVersion;
    void internalData;
    return recordCount(grid.getRowModel().rows);
  });

  /** Whether any of the five filter surfaces is currently narrowing the rows. */
  const anyFilterActive = $derived(
    globalFilter !== "" ||
      advancedFilter !== null ||
      readerFilter !== null ||
      Object.keys(filterRowValues).length > 0 ||
      Object.keys(filterMenuValues).length > 0 ||
      Object.keys(customFilterValues).length > 0 ||
      Object.keys(valueFilters).length > 0,
  );

  let filtersWereActive = false;
  let filterAnnounceTimer: ReturnType<typeof setTimeout> | undefined;
  let filterSaid = "";
  let filterToSay: string | null = null;

  $effect(() => {
    // In external-filter mode the server decides what matched, so the local
    // counts describe only the page in hand. Announcing them would misreport
    // the result set, which is worse than staying silent.
    if (externalFilterOn()) return;

    const visible = groupingColumns.length ? recordCount(allRowsBeforePagination, advancedKeep) : paginatedRowTotal;
    const total = unfilteredRowTotal;
    const active = anyFilterActive;
    const messages = gridMessages;
    // Opening a group re-runs this, and nothing about the filter has changed.
    const said = JSON.stringify([visible, total, globalFilter, advancedFilter, filterRowValues, filterMenuValues, customFilterValues, valueFilters]);

    untrack(() => {
      // (The clean-up below has just stopped what was waiting to be said.)
      const message = said === filterSaid ? filterToSay : filterAnnouncement(
        visible,
        total,
        active,
        filtersWereActive,
        messages,
      );
      filterSaid = said;
      filtersWereActive = active;
      filterToSay = message;
      if (!message) return;
      // Typing in the global filter re-runs this per keystroke. A polite region
      // queues rather than replaces, so without a debounce the user hears the
      // count for every prefix they typed before the one they care about.
      clearTimeout(filterAnnounceTimer);
      filterAnnounceTimer = setTimeout(() => {
        filterToSay = null;
        announce(message);
      }, 400);
    });

    return () => clearTimeout(filterAnnounceTimer);
  });

  // Forward advanced-filter changes to the consumer. Same dedupe-and-skip-first
  // pattern as the selection forwarder: the panel that authors the expression
  // lives outside the grid, so a change the grid makes itself (the toolbar's
  // clear, clearAllFilters) is invisible to it otherwise.
  let lastAdvancedFilterSerialized = JSON.stringify(
    untrack(() => advancedFilter) ?? null,
  );
  $effect(() => {
    const serialized = JSON.stringify(advancedFilter ?? null);
    if (serialized === untrack(() => lastAdvancedFilterSerialized)) return;
    untrack(() => {
      lastAdvancedFilterSerialized = serialized;
      props.onAdvancedFilterChange?.(advancedFilter ?? null);
    });
  });

  let lastAnnouncedSelectionCount = 0;
  $effect(() => {
    const count = tickedCount(rowSelectionState);
    const messages = gridMessages;
    untrack(() => {
      const message = selectionAnnouncement(
        lastAnnouncedSelectionCount,
        count,
        messages,
      );
      lastAnnouncedSelectionCount = count;
      if (message) announce(message);
    });
  });

  // ---- In-grid pivot mode ----
  // The pivot ENGINE ships in @svgrid/enterprise (registered via the pivot-view
  // seam). When `pivot` is set and the engine is present, the grid runs it over
  // the already filtered + sorted leaf rows and renders the pivot result in
  // place. `pivotModeOn` is uncontrolled (seeded from the prop) so a toolbar
  // toggle can flip between the pivot and the flat table over the same data.
  const pivotConfig = $derived(props.pivot ?? null);
  // Controlled when `pivotMode` prop is provided; otherwise internal state
  // (seeded to on when `pivot` is set) drives it, flipped by the toolbar toggle.
  let pivotModeInternal = $state(props.pivotMode ?? (props.pivot != null));
  const pivotModeOn = $derived(props.pivotMode ?? pivotModeInternal);
  function togglePivotMode(): void {
    const next = !pivotModeOn;
    pivotModeInternal = next;
    props.onPivotModeChange?.(next);
  }
  const pivotActive = $derived(!!pivotConfig && pivotModeOn && hasPivotEngine());
  const pivotResult = $derived.by(function pivotResult_d() {
    if (!pivotActive || !pivotConfig) return null;
    const engine = getPivotEngine();
    if (!engine) return null;
    // Feed the pivot the filtered + sorted LEAF rows (drop any group rows); its
    // output must not be re-run through the column-filter pipeline.
    const leaves = allRowsBeforePagination
      .filter((r) => !r.subRows)
      .map((r) => r.original);
    return engine(leaves, pivotConfig as never);
  });

  const chartIsCustom = $derived(typeof chartCfg?.buildSpec === "function");
  const chartingConfig = $derived(
    chartCfg
      ? {
          position: chartCfg.position ?? "right",
          defaultOpen: chartCfg.defaultOpen === true,
          defaultType: chartCfg.defaultType ?? "bar",
          height: chartCfg.height ?? 300,
          width: chartCfg.width ?? 460,
          crossFilter: chartCfg.crossFilter !== false,
        }
      : null,
  );

  let chartPanelOpen = $state(
    !!props.charting && props.charting !== true && (props.charting as ChartingConfig).defaultOpen === true,
  );
  let chartSize = $state<number | null>(null);
  let chartFloating = $state(false);
  let chartMaximized = $state(false);
  let chartFloatRect = $state.raw<{ x: number; y: number; w: number; h: number } | null>(null);
  let chartAiHandler = $state<
    ((prompt: string) => Promise<Record<string, unknown> | null>) | null
  >(null);
  let chartExplainHandler = $state<(() => Promise<{ summary: string; insights: string[] } | null>) | null>(null);

  // Multiple charts, each an independently-configured working set switched by a
  // tab strip. Pickers / spec read the ACTIVE chart.
  type ChartTabState = {
    id: string;
    title: string;
    type: ChartType;
    reduce: ChartReducer;
    dimensionId: string | null;
    measureId: string | null;
    seriesId: string | null | undefined;
    /** Scatter only: the Y measure. The X measure reuses `measureId`. */
    measure2Id: string | null;
    // These four were config-only until the panel grew controls for them, so
    // an author could set them and a user could not. Null inherits the config.
    /** Bar orientation. */
    orientation: "vertical" | "horizontal" | null;
    /** Normalise each category to 100 percent. Implies stacked. */
    stacked100: boolean | null;
    /** Pie only: draw as a donut. */
    donut: boolean | null;
    /** Series colours chosen in the panel. */
    palette: string[] | null;
    stacked: boolean | null;
    dataLabels: boolean | null;
    logScale: boolean | null;
    timeAxis: boolean | null;
    valueFormat: ChartValueFormat | null;
    /** Calendar unit a date dimension is grouped by. Null = exact values. */
    bucket: ChartTimeBucket | null;
    /** Histogram bin count. Null = Sturges' rule. */
    bins: number | null;
    funnelShape: "trapezoid" | "pyramid" | "cone" | null;
    candleStyle: "classic" | "hollow" | "heikin-ashi" | null;
    /** The chart's zoom window (category index range), kept per tab. */
    zoom: ChartZoomWindow | null;
    /** Candlestick / OHLC: which columns hold the prices (column ids). Null
     *  guesses from the column names. */
    ohlc: { open: string | null; high: string | null; low: string | null; close: string | null; volume: string | null } | null;
    /** Indicators: panes under the price (volume, rsi, macd, stochastic,
     *  atr, obv) and overlays on it (sma, ema, bb, vwap). */
    indicators: ChartPanelIndicator[];
    /** The builder's Format tab: titles, axes, legend, per-series style. */
    format: ChartFormatState | null;
    /** An unlinked chart: the spec it was frozen with and when. */
    frozen: { spec: ChartSpec; at: string } | null;
  };
  let chartSeq = 0;
  const isZoomWindow = (v: unknown): v is ChartZoomWindow =>
    !!v && typeof v === "object" && Number.isInteger((v as ChartZoomWindow).i0) && Number.isInteger((v as ChartZoomWindow).i1);
  const makeChart = (title: string): ChartTabState => ({
    id: `chart-${chartSeq++}`,
    title,
    type:
      (props.charting && props.charting !== true && (props.charting as ChartingConfig).defaultType) || "bar",
    reduce:
      (props.charting && props.charting !== true && (props.charting as ChartingConfig).reduce) || "sum",
    dimensionId: null,
    measureId: null,
    seriesId: undefined,
    measure2Id: null,
    orientation: null,
    stacked100: null,
    donut: null,
    palette: null,
    stacked: null,
    dataLabels: null,
    logScale: null,
    timeAxis: null,
    valueFormat: null,
    bucket: null,
    bins: null,
    funnelShape: null,
    candleStyle: null,
    zoom: null,
    ohlc: null,
    indicators: [],
    format: null,
    frozen: null,
  });
  // The saved view (`GridState.charts[i]`) names four fields differently
  // from the tab; everything else is the tab's own key.
  const TAB_ALIASES: Record<string, string> = { dimensionId: "dimension", measureId: "measure", seriesId: "series", measure2Id: "measure2" };
  /** A tab as the saved view carries it, without the runtime id. */
  const tabToState = (c: ChartTabState): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k in c) if (k !== "id") out[TAB_ALIASES[k] ?? k] = k === "seriesId" ? (c.seriesId ?? null) : c[k as keyof ChartTabState];
    return out;
  };
  /** A tab from a saved-view snapshot: a fresh tab with every known field
   *  the snapshot carries, and the shape-checked ones dropped when malformed. */
  const tabFromState = (c: Record<string, unknown>, i: number): ChartTabState => {
    const t = makeChart(typeof c.title === "string" ? c.title : `Chart ${i + 1}`) as unknown as Record<string, unknown>;
    for (const k in t) {
      const v = c[TAB_ALIASES[k] ?? k];
      if (k !== "id" && k !== "title" && v !== undefined) t[k] = v;
    }
    if (!isZoomWindow(t.zoom)) t.zoom = null;
    if (!Array.isArray(t.indicators)) t.indicators = [];
    if (typeof t.bins !== "number") t.bins = null;
    if (!t.frozen || typeof t.frozen !== "object" || !(t.frozen as { spec?: unknown }).spec) t.frozen = null;
    return t as unknown as ChartTabState;
  };
  // svelte-ignore state_referenced_locally
  let charts = $state<ChartTabState[]>([makeChart("Chart 1")]);
  let activeChartIndex = $state(0);
  /**
   * Named chart configurations the user keeps: a tab's whole state under a
   * name, applied to any tab later. Part of the saved view (`GridState.savedCharts`)
   * only when there is one, so existing snapshots do not change.
   */
  type SavedChartEntry = { name: string; savedAt: string; tab: Record<string, unknown> };
  let savedCharts = $state<SavedChartEntry[]>([]);
  const activeChart = $derived(
    (charts[Math.min(activeChartIndex, charts.length - 1)] ?? charts[0])!,
  );
  const chartType = $derived(activeChart.type);
  const chartReduce = $derived(activeChart.reduce);
  const chartDimensionId = $derived(activeChart.dimensionId);
  const chartMeasureId = $derived(activeChart.measureId);
  const chartSeriesId = $derived(activeChart.seriesId);
  const chartStacked = $derived(activeChart.stacked);
  const chartDataLabels = $derived(activeChart.dataLabels);
  const chartLogScale = $derived(activeChart.logScale);
  const chartTimeAxis = $derived(activeChart.timeAxis);
  const chartBucket = $derived(activeChart.bucket);
  const chartBins = $derived(activeChart.bins);
  const chartFunnelShape = $derived(activeChart.funnelShape);
  const chartCandleStyle = $derived(activeChart.candleStyle);
  const chartValueFormat = $derived(activeChart.valueFormat);

  const asMeasureList = (m: string | string[] | undefined): string[] =>
    m == null ? [] : Array.isArray(m) ? m : [m];
  const isNumericColumn = (col: Column<TData>): boolean => {
    const dt = col.columnDef.cellDataType;
    if (dt === "number") return true;
    if (dt) return false;
    for (const row of allRows) {
      const v = row.getCellValueByColumnId(col.id);
      if (v == null || v === "") continue;
      return typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)));
    }
    return false;
  };
  const columnLabel = (col: Column<TData>): string => {
    const h = col.columnDef.header;
    return typeof h === "string" && h ? h : (col.columnDef.field ?? col.id);
  };
  const chartableColumns = $derived.by(function chartableColumns_d() {
    const dims: Array<{ id: string; field: string; label: string }> = [];
    const measures: Array<{ id: string; field: string; label: string }> = [];
    // Dates are a subset of dims, tracked separately so the panel can tell
    // whether a calendar chart is possible at all before the user picks
    // anything. Offering a type that can only render blank is worse than not
    // offering it.
    const dates: Array<{ id: string; field: string; label: string }> = [];
    for (const col of allColumns) {
      const field = col.columnDef.field;
      if (!field) continue;
      const entry = { id: col.id, field, label: columnLabel(col) };
      if (isNumericColumn(col)) measures.push(entry);
      else {
        dims.push(entry);
        if (columnIsDate(col)) dates.push(entry);
      }
    }
    return { dims, measures, dates };
  });
  const chartColumnDefaults = $derived.by(function chartColumnDefaults_d() {
    const { dims, measures } = chartableColumns;
    let dimId = dims[0]?.id ?? null;
    let seriesId: string | null = null;
    let measureIds = measures[0] ? [measures[0].id] : [];
    const rects = getSelectionRects();
    if (rects.length) {
      let minCol = Infinity;
      let maxCol = -Infinity;
      for (const r of rects) {
        minCol = Math.min(minCol, r.minCol);
        maxCol = Math.max(maxCol, r.maxCol);
      }
      const span = allColumns.slice(minCol, maxCol + 1);
      const spanDims = span.filter((c) => dims.some((d) => d.id === c.id));
      const spanMeasures = span.filter((c) => measures.some((m) => m.id === c.id));
      if (maxCol > minCol) {
        if (spanDims[0]) dimId = spanDims[0].id;
        if (spanDims[1]) seriesId = spanDims[1].id;
        if (spanMeasures.length) measureIds = spanMeasures.map((c) => c.id);
      } else {
        if (spanDims[0]) dimId = spanDims[0].id;
        if (spanMeasures[0]) measureIds = [spanMeasures[0].id];
      }
    }
    return { dimId, seriesId, measureIds, measureId: measureIds[0] ?? null };
  });
  const effectiveChartDimensionId = $derived(
    chartDimensionId ?? chartCfg?.dimension ?? chartColumnDefaults.dimId,
  );
  const effectiveChartMeasureId = $derived(
    chartMeasureId ?? asMeasureList(chartCfg?.measures)[0] ?? chartColumnDefaults.measureId,
  );
  const effectiveChartSeriesId = $derived(
    chartSeriesId !== undefined ? chartSeriesId : (chartCfg?.series ?? chartColumnDefaults.seriesId),
  );
  const effectiveChartMeasureIds = $derived.by<string[]>(() => {
    if (chartMeasureId) return [chartMeasureId];
    const configured = asMeasureList(chartCfg?.measures);
    if (configured.length) return configured;
    return chartColumnDefaults.measureIds;
  });
  /** Scatter's Y measure. Defaults to the second numeric column, so picking
   *  scatter plots something immediately rather than nothing. */
  const effectiveChartMeasure2Id = $derived(
    activeChart.measure2Id ??
      chartableColumns.measures.find((m) => m.id !== effectiveChartMeasureId)?.id ??
      null,
  );
  const effectiveChartOrientation = $derived(
    activeChart.orientation ?? chartCfg?.orientation ?? "vertical",
  );
  const effectiveChartStacked100 = $derived(
    activeChart.stacked100 ?? chartCfg?.stacked100 === true,
  );
  const effectiveChartDonut = $derived(activeChart.donut ?? !!chartCfg?.donut);
  const effectiveChartPalette = $derived(activeChart.palette ?? chartCfg?.palette ?? null);
  const effectiveChartStacked = $derived(chartStacked ?? chartCfg?.stacked ?? false);
  const effectiveChartDataLabels = $derived(chartDataLabels ?? chartCfg?.dataLabels ?? false);
  const effectiveChartLogScale = $derived(chartLogScale ?? chartCfg?.yScale === "log");
  const effectiveChartTimeAxis = $derived(chartTimeAxis ?? chartCfg?.timeAxis === true);
  const chartMeasureFormatDefault = $derived.by<ChartValueFormat | undefined>(() => {
    const col = allColumns.find((c) => c.id === effectiveChartMeasureId);
    const t = (col?.columnDef.format as { type?: string } | undefined)?.type;
    if (t === "currency") return "currency";
    if (t === "percent") return "percent";
    return undefined;
  });
  const effectiveChartValueFormat = $derived<ChartValueFormat | undefined>(
    chartValueFormat ?? chartCfg?.valueFormat ?? chartMeasureFormatDefault,
  );
  const chartAutoYAxisTitle = $derived.by<string | undefined>(() => {
    if (effectiveChartMeasureIds.length !== 1) return undefined;
    const col = allColumns.find((c) => c.id === effectiveChartMeasureId);
    const label = col ? columnLabel(col) : "";
    if (!label) return undefined;
    const word: Record<string, string> = {
      sum: "Sum", avg: "Average", min: "Min", max: "Max", median: "Median",
      first: "First", last: "Last", countDistinct: "Distinct",
    };
    if (chartReduce === "count") return "Count";
    const w = word[chartReduce] ?? (chartReduce.startsWith("p") ? `P${chartReduce.slice(1)}` : "Sum");
    return `${w} of ${label}`;
  });
  /**
   * Does this column hold dates? Declared type first, then a probe of the
   * first non-empty value. Lifted out of `chartDimensionIsDate` so the chart
   * panel can also ask it of columns the user has NOT picked yet, which is
   * what decides whether a calendar chart is offerable at all.
   */
  function columnIsDate(col: Column<TData> | undefined): boolean {
    if (!col) return false;
    if (col.columnDef.cellDataType === "date") return true;
    if (col.columnDef.cellDataType) return false;
    for (const row of allRows) {
      const v = row.getCellValueByColumnId(col.id);
      if (v == null || v === "") continue;
      if (v instanceof Date) return true;
      return typeof v === "string" && /^\d{4}-\d{2}(-\d{2})?/.test(v);
    }
    return false;
  }
  const chartDimensionIsDate = $derived.by<boolean>(() =>
    columnIsDate(allColumns.find((c) => c.id === effectiveChartDimensionId)),
  );
  // The chart derivation engine (rowsToChartSpec) is loaded lazily the first time
  // charting is enabled, keeping chart.ts (~11 KB gzip) out of the base <SvGrid>
  // bundle - it rides in the same lazy chunk as the chart panel. `chartSpec` stays
  // null until it resolves, a tick after the panel itself starts loading (which it
  // already does). The `getAggregate` server path uses the local bucketsToSpec and
  // does not need the engine.
  // The whole module, not just `rowsToChartSpec`: the panel can now reach
  // every chart type, and the ones that do not read a categories-by-series
  // grid (scatter, gauge, treemap, calendar, sankey) need their own builders
  // from the same lazy chunk. Same `import()`, same boundary.
  let chartEngine = $state<typeof import("./chart") | null>(null);
  $effect(() => {
    if (chartingEnabled && !chartEngine)
      import("./chart").then((m) => (chartEngine = m));
  });

  const chartIsOhlc = $derived(chartType === "candlestick" || chartType === "ohlc");
  /** The price columns: what the reader picked, else the engine's guess
   *  from the column names (nothing until the engine chunk has loaded). */
  const effectiveChartOhlc = $derived<OhlcColumns>(
    chartEngine
      ? chartEngine.guessOhlcColumns(chartableColumns.measures, activeChart.ohlc)
      : { open: null, high: null, low: null, close: null, volume: null, ...activeChart.ohlc },
  );
  /** The date column a candlestick reads: the picked dimension when it is a
   *  date, else the first date column. */
  const effectiveChartOhlcDateId = $derived(
    chartDimensionIsDate ? effectiveChartDimensionId : (chartableColumns.dates[0]?.id ?? null),
  );
  const chartIndicators = $derived(activeChart.indicators);
  /** The panes under a price chart and the overlay on it, split by the engine. */
  const chartIndicatorSplit = $derived(
    chartIsOhlc && chartEngine ? chartEngine.splitPanelIndicators(chartIndicators) : { panes: [], overlay: null },
  );
  const chartIndicatorPanes = $derived(chartIndicatorSplit.panes);
  const chartRows = $derived.by<TData[]>(() => {
    const rects = getSelectionRects();
    const pushLeaf = (out: TData[], row: Row<TData> | undefined) => {
      if (!row || (row.subRows && row.subRows.length > 0)) return;
      out.push(row.original as TData);
    };
    if (!rects.length) {
      const out: TData[] = [];
      for (const row of allRows) pushLeaf(out, row);
      return out;
    }
    const idx = new Set<number>();
    for (const r of rects) for (let i = r.minRow; i <= r.maxRow; i += 1) idx.add(i);
    const out: TData[] = [];
    for (const i of Array.from(idx).sort((a, b) => a - b)) pushLeaf(out, allRows[i]);
    return out;
  });
  const fieldOf = (id: string | null | undefined): string | undefined =>
    id ? allColumns.find((c) => c.id === id)?.columnDef.field : undefined;

  // ---- Server-side aggregation (charting.getAggregate) ----
  let chartServerBuckets = $state.raw<ReadonlyArray<{ category: string; series?: string; value: number }> | null>(null);
  let chartReqSeq = 0;
  $effect(() => {
    const fn = chartCfg?.getAggregate;
    if (!fn) return;
    const category = fieldOf(effectiveChartDimensionId);
    const measure = fieldOf(effectiveChartMeasureIds[0]) ?? null;
    const series = fieldOf(effectiveChartSeriesId);
    // Read valueFilters + filterMenuValues so the fetch re-runs when either
    // changes; hand the model the facet checklists + operator filters + global.
    const facets = Object.fromEntries(
      Object.entries(valueFilters).map(([k, set]) => [k, Array.from(set)]),
    );
    const custom = activeCustomFilters();
    const filterModel = {
      facets,
      columns: { ...filterMenuValues },
      global: globalFilter,
      ...(custom ? { custom } : {}),
    } as Record<string, unknown>;
    void chartCfg?.refreshKey;
    const seq = ++chartReqSeq;
    Promise.resolve(fn({ dimension: category, measure, series, reduce: chartReduce, filterModel }))
      .then((buckets) => {
        if (seq === chartReqSeq) chartServerBuckets = buckets;
      })
      .catch(() => {
        if (seq === chartReqSeq) chartServerBuckets = [];
      });
  });
  /** Put the chart's numbers in the same locale as the grid's. A grid that set
   *  `localization.locale` has already said which locale its data is in, and a
   *  chart of that data reading in a different one is a bug nobody would think
   *  to look for; `charting.locale` overrides when they really should differ.
   *  Currency has no such default - only the app knows what the numbers are. */
  const applyChartLocale = (spec: ChartSpec) => {
    const locale = chartCfg?.locale ?? props.localization?.locale;
    if (locale) spec.locale = locale;
    if (chartCfg?.currency) spec.currency = chartCfg.currency;
  };

  const chartSpecLive = $derived.by<ChartSpec | null>(() => {
    if (!chartingEnabled || !chartCfg) return null;
    if (chartCfg.getAggregate) {
      if (!chartServerBuckets || !chartEngine) return null;
      const spec = chartEngine.bucketsToChartSpec(chartServerBuckets, chartType, !!effectiveChartSeriesId);
      if (effectiveChartStacked || chartCfg.stacked100) spec.stacked = true;
      if (chartCfg.stacked100) spec.stacked100 = true;
      if (chartCfg.palette) spec.palette = chartCfg.palette;
      if (effectiveChartTimeAxis) spec.xType = "time";
    else if (chartBucket && chartDimensionIsDate) spec.xType = "ordinal-time";
      if (effectiveChartLogScale) spec.yScale = "log";
      if (effectiveChartValueFormat) spec.valueFormat = effectiveChartValueFormat;
      applyChartLocale(spec);
      return spec;
    }
    if (chartCfg.buildSpec) return chartCfg.buildSpec(chartRows) ?? null;
    // Engine not loaded yet (lazy): render nothing until it resolves.
    if (!chartEngine) return null;
    // Shared by the direct and aggregated paths so the two cannot drift apart
    // again - which is how these came to be skipped for scatter, gauge and
    // boxplot in the first place. Declared here, at the derived's own scope:
    // a function declaration inside the `else` block below is block-scoped,
    // and the aggregated path calls it after that block has closed.
    function applyChartValueSettings<T extends {
      xType?: string; yScale?: string; valueFormat?: unknown;
    }>(spec: T): T {
      if (effectiveChartTimeAxis) spec.xType = "time";
      if (effectiveChartLogScale) spec.yScale = "log";
      if (effectiveChartValueFormat) spec.valueFormat = effectiveChartValueFormat;
      applyChartLocale(spec as never);
      return spec;
    }

    // Pivot mode: the pivot on screen is the chart, rows as categories and
    // columns as series; the pickers have nothing to choose.
    let spec: ChartSpec;
    if (pivotResult) {
      spec = chartEngine.pivotResultToChartSpec(pivotResult, {
        type: chartType, stacked: effectiveChartStacked, stacked100: effectiveChartStacked100,
        measures: pivotConfig!.values,
        ...(effectiveChartPalette ? { palette: effectiveChartPalette } : {}),
      });
    } else {
    const category = fieldOf(effectiveChartDimensionId);
    const values = effectiveChartMeasureIds.map((id) => fieldOf(id)).filter((f): f is string => !!f);
    if (!chartIsOhlc && (!category || !values.length)) return null;
    const seriesField = fieldOf(effectiveChartSeriesId);
    const rowsForChart = chartRows as Array<Record<string, unknown>>;

    // Some types read the rows directly rather than a grouped grid: a scatter
    // point is one row, a gauge has no category axis at all, and a box plot
    // needs the whole sample per group rather than one reduced number. The
    // engine owns that dispatch - naming each type here would put them in the
    // base bundle, which every grid pays for whether or not it ever charts.
    // Everything else falls through to the aggregation below and is reshaped
    // afterwards, so reduce / sort / topN / "Other" keep working for all of it.
    const ohlcOpts = chartIsOhlc
      ? chartEngine.ohlcDirectOptions(fieldOf, effectiveChartOhlcDateId, effectiveChartOhlc, { bucket: chartBucket, candleStyle: chartCandleStyle })
      : null;
    const direct = chartEngine.rowsToDirectSpec(chartType, rowsForChart, {
      ...(ohlcOpts ?? {}),
      category: ohlcOpts?.category ?? (category as string),
      ...(values[0] ? { value: values[0] } : {}),
      ...(fieldOf(effectiveChartMeasure2Id) ? { value2: fieldOf(effectiveChartMeasure2Id)! } : {}),
      ...(seriesField ? { series: seriesField } : {}),
      reduce: chartReduce,
      ...(chartBins ? { bins: chartBins } : {}),
      ...(effectiveChartPalette ? { palette: effectiveChartPalette } : {}),
    });
    // Number formatting and the scale/axis-type settings are about how values
    // READ, so they apply to a scatter or a gauge exactly as they do to a bar
    // chart. They used to live only on the aggregated path below, so setting
    // `valueFormat` or `logScale` on a direct type silently did nothing.
    //
    // The series-shaped settings (trend, averageLine, seriesTypes) stay on the
    // aggregated path: a direct spec does not have the series shape they read.
    if (direct) {
      if (chartIsOhlc) {
        // Overlays ride on the price series; the panes are composed by the
        // panel body from `chartIndicatorPanes`.
        const overlay = chartIndicatorSplit.overlay;
        if (overlay && direct.series[0]) direct.series[0].overlay = overlay;
      }
      return applyChartValueSettings(direct);
    }
    // A direct type that could not build (scatter with no Y picked yet, for
    // instance) must not fall through to the bar-chart path and draw the wrong
    // chart - it renders the panel's empty state instead.
    if (
      chartType === "scatter" || chartType === "gauge" || chartType === "boxplot" ||
      chartType === "histogram" || chartType === "range-bar" || chartType === "range-area" ||
      chartType === "dumbbell" || chartType === "bullet" || chartIsOhlc
    ) return null;

    spec = chartEngine.rowsToChartSpec<Record<string, unknown>>(rowsForChart, {
      type: chartType,
      category: category as string,
      value: values.length === 1 ? values[0]! : values,
      ...(seriesField ? { series: seriesField } : {}),
      reduce: chartReduce,
      ...(chartBucket && chartDimensionIsDate ? { bucket: chartBucket } : {}),
      stacked: effectiveChartStacked || effectiveChartStacked100,
      stacked100: effectiveChartStacked100,
      ...(effectiveChartPalette ? { palette: effectiveChartPalette } : {}),
      ...(chartCfg.topN ? { topN: chartCfg.topN } : {}),
      ...(chartCfg.otherLabel ? { otherLabel: chartCfg.otherLabel } : {}),
      ...(chartCfg.sort ? { sort: chartCfg.sort } : {}),
    });

    }
    // Reshape the aggregated grid into whatever this type actually reads.
    // These run AFTER the aggregation so grouping, reduce, sort, topN and the
    // "Other" bucket apply to them exactly as they do to a bar chart.
    if (chartType === "treemap" || chartType === "sunburst") spec.treemap = chartEngine.specToTreemap(spec);
    else if (chartType === "chord") {
      const flow = chartEngine.specToSankey(spec);
      spec.sankeyNodes = flow.nodes;
      spec.sankeyLinks = flow.links;
    }
    else if (chartType === "calendar") spec.calendarValues = chartEngine.specToCalendar(spec);
    else if (chartType === "sankey") {
      const flow = chartEngine.specToSankey(spec);
      spec.sankeyNodes = flow.nodes;
      spec.sankeyLinks = flow.links;
    }

    if (effectiveChartOrientation === "horizontal") spec.orientation = "horizontal";
    applyChartValueSettings(spec);
    if (chartType !== "pie" && spec.orientation !== "horizontal" && !spec.yAxisTitle && chartAutoYAxisTitle) {
      spec.yAxisTitle = chartAutoYAxisTitle;
    }
    if (effectiveChartValueFormat && activeChart.valueFormat === null) { /* inherited default */ }
    if (chartType === "pie") {
      if (effectiveChartDonut) spec.innerRadius = typeof chartCfg.donut === "number" ? chartCfg.donut : 0.6;
    }
    if (chartCfg.annotations) spec.annotations = chartCfg.annotations;
    if (chartCfg.patternFallback) spec.patternFallback = true;
    if (chartFunnelShape && chartType === "funnel") spec.funnelShape = chartFunnelShape;
    if (chartCandleStyle && (chartType === "candlestick" || chartType === "ohlc")) spec.candleStyle = chartCandleStyle;
    // A stream is a stacked area on a wiggle baseline; the picker's Stacked
    // box has nothing to add, so the offset is applied here outright.
    if (chartType === "stream") { spec.stacked = true; spec.stackOffset = "wiggle"; }
    const refLines = [...(chartCfg.referenceLines ?? [])];
    if (chartCfg.averageLine && spec.series[0]?.values.length) {
      const vals = spec.series[0].values;
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      refLines.push({ value: avg, label: "Average", dashed: true });
    }
    if (refLines.length) spec.referenceLines = refLines;
    for (const s of spec.series) {
      if (chartCfg.trend) {
        const t = chartCfg.trend;
        s.overlay = t === "sma" || t === "ema" ? `${t}:7` : t === "poly" ? "poly:2" : t;
      }
      if (chartCfg.smooth) s.smooth = true;
      if (chartCfg.seriesTypes?.[s.label]) s.type = chartCfg.seriesTypes[s.label];
      if (chartCfg.seriesAxes?.[s.label]) s.axis = chartCfg.seriesAxes[s.label];
    }
    return spec;
  });

  /**
   * What the panel renders: an unlinked chart's frozen snapshot, else the live
   * derivation with the builder's format applied. The format runs through
   * the lazy engine so its code stays out of the base bundle.
   */
  const chartSpec = $derived.by<ChartSpec | null>(() => {
    if (activeChart.frozen) return activeChart.frozen.spec;
    const live = chartSpecLive;
    if (!live || !activeChart.format || !chartEngine) return live;
    return chartEngine.applyChartFormat(live, activeChart.format);
  });
  let announcedFirstChart = false;
  $effect(() => {
    if (!chartPanelOpen || announcedFirstChart || !chartCfg?.onChartCreated) return;
    announcedFirstChart = true;
    const c = charts[0]!;
    untrack(() => chartCfg?.onChartCreated?.({ index: 0, title: c.title, type: c.type, spec: null }));
  });
  // Lifecycle: one `onChartChanged` per burst of spec changes.
  let chartChangeTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const cb = chartCfg?.onChartChanged;
    const spec = chartSpec;
    const index = activeChartIndex;
    if (!cb) return;
    untrack(() => {
      if (chartChangeTimer) clearTimeout(chartChangeTimer);
      chartChangeTimer = setTimeout(() => {
        chartChangeTimer = null;
        const c = charts[index] ?? activeChart;
        cb({ index, title: c.title, type: c.type, spec });
      }, 150);
    });
    return () => {
      if (chartChangeTimer) { clearTimeout(chartChangeTimer); chartChangeTimer = null; }
    };
  });
  /**
   * Can a click on this chart be turned back into a grid filter?
   *
   * Only where a clicked mark maps to exactly one value of the charted
   * dimension. It does not for a sankey (clicking a TARGET would filter the
   * SOURCE column by a target value and empty the grid), a gauge (no category
   * at all), or a scatter (the mark carries a point label, not a group).
   */
  const chartCrossFilterable = $derived(
    chartType !== "sankey" && chartType !== "gauge" && chartType !== "scatter" &&
      // A chord's arcs are both ends of a flow, a sunburst's are a hierarchy
      // and a histogram's are bins: none maps a click back to one dimension value.
      chartType !== "chord" && chartType !== "sunburst" && chartType !== "histogram",
  );

  /** The column a chart click filters: the picked dimension, or in pivot mode the innermost row dimension when it is a grid column. */
  const chartFilterDimId = $derived(
    pivotResult ? (chartEngine?.pivotFilterColumn(pivotConfig!.rows, chartableColumns.dims, fieldOf) ?? null) : effectiveChartDimensionId,
  );
  function applyChartCrossFilter(category: string) {
    if (!chartCrossFilterable) return;
    const dimId = chartFilterDimId;
    if (!dimId) return;
    const existing = valueFilters[dimId];
    const next = new Set(existing && existing.has(category) ? existing : []);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    valueFilters = { ...valueFilters, [dimId]: next };
  }
  function clearChartCrossFilter() {
    const dimId = chartFilterDimId;
    if (!dimId) return;
    const next = { ...valueFilters };
    delete next[dimId];
    valueFilters = next;
  }


  // Forward sort-clause changes to the consumer. Same dedupe pattern as the
  // selection callback above - fires only when the serialized clauses change.
  // Seeded from the starting sort, so mounting is not reported as a change:
  // it used to be, and a consumer that keeps the sort in the URL (reset the
  // page on a new sort) navigated away from ?page=2 on every load, while a
  // server data source refetched page 0 for nothing.
  const currentSorting = () =>
    (grid.getState().sorting ?? []) as Array<{ id: string; desc: boolean }>;
  let lastSortingSerialized = JSON.stringify(untrack(currentSorting));
  $effect(() => {
    gridStateVersion;
    const sorting = currentSorting();
    const serialized = JSON.stringify(sorting);
    if (serialized === lastSortingSerialized) return;
    lastSortingSerialized = serialized;
    props.onSortingChange?.(sorting);
  });

  // Hiding and pinning report the same way: deduped on the serialized value,
  // seeded at mount so mounting is not a change. Every writer (menu, chooser,
  // api, setState) replaces the state, so one effect per slice sees them all.
  function reportChanges<T>(read: () => T, report: (value: T) => void): void {
    let last = JSON.stringify(untrack(read));
    $effect(() => {
      const value = read();
      const serialized = JSON.stringify(value);
      if (serialized === last) return;
      last = serialized;
      report(value);
    });
  }
  reportChanges(
    () => Object.keys(hiddenColumns).filter((id) => hiddenColumns[id]),
    (hidden) => props.onColumnVisibilityChange?.(hidden),
  );
  reportChanges(
    () => ({ left: columnPinning.left.slice(), right: columnPinning.right.slice() }),
    (pinning) => props.onColumnPinningChange?.(pinning),
  );

  // A row model starts unsorted and takes no initial sort of its own. It
  // learned `initialSorting` from the mount report above; now that there is
  // none, hand the starting sort over directly - to each model the grid is
  // given, and only when there is a sort to hand over.
  $effect(() => {
    const model = rawProps.rowModel;
    untrack(() => {
      const sorting = currentSorting();
      if (model?.setSort && sorting.length) model.setSort(sorting);
    });
  });

  // Forward filter-state changes to the consumer. Consolidates the three
  // wrapper-managed filter stores (global text, per-column operator filters,
  // facet checklists) into one shape so server-side consumers can build a
  // single query. Skipped entirely when no callback is registered to avoid
  // serializing on every keystroke.
  function currentFilters() {
    const menuEntries = Object.entries(filterMenuValues)
      .filter(([, f]) => {
        if (takesNoValue(f.operator)) return true;
        if (f.operator === "between") {
          return f.value.trim().length > 0 && (f.valueTo ?? "").trim().length > 0;
        }
        return f.value.trim().length > 0;
      })
      .map(([id, f]) => ({
        id,
        operator: f.operator,
        value: f.value,
        ...(f.operator === "between" && f.valueTo
          ? { valueTo: f.valueTo }
          : {}),
      }));
    const valueEntries = Object.entries(valueFilters).map(([id, allowed]) => ({
      id,
      operator: "equals" as FilterOperator,
      value: "",
      selectedValues: Array.from(allowed).sort(),
    }));
    const merged = new Map<
      string,
      {
        id: string;
        operator: FilterOperator;
        value: string;
        selectedValues?: Array<string>;
      }
    >();
    for (const entry of menuEntries) merged.set(entry.id, entry);
    for (const entry of valueEntries) {
      const existing = merged.get(entry.id);
      merged.set(
        entry.id,
        existing
          ? { ...existing, selectedValues: entry.selectedValues }
          : entry,
      );
    }
    const custom = activeCustomFilters();
    return {
      global: globalFilter,
      columns: Array.from(merged.values()),
      // Only when a custom filter is active, so payloads from grids without
      // one serialize exactly as before.
      ...(custom ? { custom } : {}),
    };
  }

  /** Active custom-filter models keyed by column id, or null when none is. */
  function activeCustomFilters(): Record<string, unknown> | null {
    let out: Record<string, unknown> | null = null;
    for (const [columnId, model] of Object.entries(customFilterValues)) {
      const column = allColumns.find((entry: any) => entry.id === columnId);
      if (!customFilterIsActive(column?.columnDef.customFilter, model)) continue;
      (out ??= {})[columnId] = model;
    }
    return out;
  }
  // Seeded from the starting filters (empty), so mounting is not a change.
  let lastFiltersSerialized = JSON.stringify(untrack(currentFilters));
  $effect(() => {
    if (!props.onFiltersChange) return;
    const payload = currentFilters();
    const serialized = JSON.stringify(payload);
    if (serialized === lastFiltersSerialized) return;
    lastFiltersSerialized = serialized;
    props.onFiltersChange(payload);
  });

  const virtualizer = createSvelteVirtualizer({
    count: 0,
    estimateSize: 36,
    overscan: 8,
    overscanLead: true,
    viewportHeight: 520,
    scrollOffset: 0,
  });
  const columnVirtualizer = createColumnVirtualizer({
    count: 0,
    viewportWidth: 0,
    overscan: 3,
    estimateSize: () => 140,
  });
  columnVirtualizer.subscribe(() => {
    columnVirtualizerVersion += 1;
  });

  const rowVirtualizationEnabled = $derived(
    (props.virtualization ?? true) && allRows.length > 0,
  );
  const columnVirtualizationEnabled = $derived(
    (props.columnVirtualization ?? true) && allColumns.length > 0,
  );
  // Row height / viewport as they can be known WITHOUT measuring the DOM. Used
  // only for the pre-measurement window below; once the measuring effect runs,
  // the virtualizer's own (real) numbers take over.
  const preMeasureRowHeight = $derived(
    typeof props.rowHeight === "number" ? props.rowHeight : 30,
  );
  const preMeasureViewport = $derived(
    typeof props.containerHeight === "number" ? props.containerHeight : 520,
  );

  // The first paint draws the rows on screen and MOUNT_OVERSCAN more; the
  // rest of `overscan` follows in the frame after that paint. The overscan
  // rows are below the fold at mount, and a 520 px grid built 26 rows to
  // show 14; a row costs about the same to build whether or not it is on
  // screen. Two frames, not one:
  // a rAF queued during mount runs before the first paint, so the rows it
  // added would still have delayed it.
  let fullRowOverscan = $state(false);
  $effect(() => {
    if (fullRowOverscan) return;
    if (typeof requestAnimationFrame !== "function") {
      fullRowOverscan = true;
      return;
    }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        fullRowOverscan = true;
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  });
  const rowOverscan = $derived(
    fullRowOverscan
      ? (props.overscan ?? 8)
      : Math.min(props.overscan ?? 8, MOUNT_OVERSCAN),
  );

  const virtualRows = $derived.by(function virtualRows_d() {
    virtualizer.version;
    const items = virtualizer.getVirtualItems();
    if (items.length || allRows.length === 0) return items;
    // No measurement yet. On a server that is permanent (effects never run), so
    // without this the grid emits an empty <tbody> and its content is invisible
    // to crawlers and no-JS clients. On the client this is the first render
    // only, and it matches what the server produced, so hydration is clean.
    return buildPreMeasureItems(
      allRows.length,
      preMeasureRowHeight,
      preMeasureViewport,
      rowOverscan,
    );
  });
  const virtualRowTotalSize = $derived.by(function virtualRowTotalSize_d() {
    virtualizer.version;
    const size = virtualizer.getTotalSize();
    // Keep the scroll height honest during the pre-measurement render, so the
    // spacers below do not collapse the body to the height of one window.
    if (size === 0 && allRows.length > 0) {
      return allRows.length * preMeasureRowHeight;
    }
    return size;
  });
  const virtualRowStart = $derived.by(() => virtualRows[0]?.start ?? 0);
  const virtualRowEnd = $derived.by(
    () => virtualRows[virtualRows.length - 1]?.end ?? 0,
  );
  const virtualRowBottomSpacer = $derived.by(() =>
    Math.max(virtualRowTotalSize - virtualRowEnd, 0),
  );

  // A row model tells us when to re-read it. Subscribing here (rather than
  // polling, or asking the consumer to wrap the model in a rune) is what lets
  // `getRows()` be a plain method call on a plain object.
  $effect(() => {
    const model = rawProps.rowModel;
    if (!model) return;
    return model.subscribe(() => {
      rowModelVersion += 1;
    });
  });

  // The index range on screen, for data sources that fetch by block.
  // `virtualRowStart` / `virtualRowEnd` above are PIXEL offsets; a fetcher
  // needs row numbers, and needs them whether or not virtualization is on.
  const visibleRowRange = $derived.by(function visibleRowRange_d() {
    if (!rowVirtualizationEnabled) {
      return { startIndex: 0, endIndex: Math.max(0, allRows.length - 1) };
    }
    const first = virtualRows[0];
    const last = virtualRows[virtualRows.length - 1];
    if (!first || !last) return { startIndex: 0, endIndex: 0 };
    return { startIndex: first.index, endIndex: last.index };
  });
  // Emitted from an effect rather than the derived so a consumer that
  // fetches (and therefore changes `data`) cannot re-enter the derivation.
  let lastReportedRange = "";
  $effect(() => {
    const report = props.onVisibleRangeChange;
    if (!report) return;
    const range = visibleRowRange;
    const key = range.startIndex + ":" + range.endIndex;
    if (key === lastReportedRange) return;
    lastReportedRange = key;
    report(range);
  });

  // A paging row model that asks for `autoPageSize` gets as many rows as
  // the body shows without scrolling, re-measured as the viewport changes.
  $effect(() => {
    rowModelVersion;
    const paging = rawProps.rowModel?.pagination;
    if (!paging?.autoPageSize) return;
    const height = viewportHeight;
    if (height <= 0) return;
    const rowPx = rowSizePxOf(0) || 30;
    const fit = Math.max(1, Math.floor(height / rowPx));
    if (fit !== paging.pageSize) paging.setPageSize(fit);
  });

  // --- Huge-list scroll scaling -----------------------------------------
  // Browsers cap how tall a single element may be, and mobile caps sit well
  // below desktop. Past a few hundred thousand rows the true content height
  // (count * rowHeight) exceeds that cap, the scroll container silently
  // clamps its scrollHeight, and the last rows become unreachable - e.g. a
  // 1,000,000-row grid that only scrolls to ~994,000 on a phone.
  //
  // When the true height exceeds the browser's max element height we cap the
  // DOM scroll height and map between the limited DOM scroll range and the
  // full logical range (the "scaling" technique from react-virtualized): the
  // spacers are sized in the capped DOM space, while the virtualizer keeps
  // working in true logical pixels. We detect the real per-browser cap at
  // runtime (Chrome ~33.5M, Firefox ~17.9M, mobile lower) rather than guess a
  // constant, so scaling activates only when genuinely needed and stays as
  // fine-grained as the browser allows. For normal-sized grids scaling is
  // inert and every value below reduces to the original behavior.
  // Build the scaling mapping from the current true height + detected browser
  // cap + viewport. The pure, unit-tested math lives in
  // ./virtualization/scroll-scaling; here we only feed it reactive inputs.
  // Inert (identity) for normal-sized grids.
  const rowScrollScaling = $derived(
    createRowScrollScaling(
      virtualRowTotalSize,
      getMaxDomScrollHeight(),
      // The rows' own view: the sticky header takes its height off the container's.
      viewportHeight - headerHeight,
    ),
  );
  const rowDomTotalSize = $derived(rowScrollScaling.domTotal);
  const rowScrollScalingActive = $derived(rowScrollScaling.active);
  // Map a DOM scrollTop to the virtualizer's logical scroll offset, and back.
  function domToLogicalRowOffset(domTop: number): number {
    return rowScrollScaling.domToLogical(domTop);
  }
  function logicalToDomRowOffset(logical: number): number {
    return rowScrollScaling.logicalToDom(logical);
  }
  // px the logical row positions must shift to land inside the capped DOM
  // coordinate space (0 when not scaling). Derived from the virtualizer's
  // OWN committed scroll offset - not the live DOM scrollTop - so the spacer
  // shift and the rendered window are always computed from the same state and
  // can never skew by a frame (which would jitter at extreme scale).
  const rowOffsetAdjustment = $derived.by(function rowOffsetAdjustment_d() {
    if (!rowScrollScalingActive) return 0;
    virtualizer.version;
    const logical = virtualizer.getState().scrollOffset;
    return logical - rowScrollScaling.logicalToDom(logical);
  });
  /**
   * The first `frozenRows` rows are rendered ahead of the virtual window
   * and stick under the header. The virtualizer still counts them, so its
   * offsets stay in row-index space and nothing downstream has to translate;
   * the window skips them, and the top spacer gives back the height they
   * already occupy in the flow.
   */
  const frozenRowCount = $derived(
    Math.max(0, Math.min(Math.floor(props.frozenRows ?? 0), allRows.length)),
  );
  const frozenRowList = $derived(frozenRowCount ? allRows.slice(0, frozenRowCount) : []);
  /** The merged cells, indexed; null (the usual case) costs nothing. */
  // Merged cells load with the first `mergedCells`, not with the grid, as the
  // formatting engine does: until the chunk lands the cells draw unmerged.
  let merges = $state.raw<typeof import("./merges") | null>(null);
  $effect(() => {
    if (props.mergedCells?.length && !merges) import("./merges").then((m) => (merges = m));
  });
  const mergeIndex = $derived(merges ? merges.buildMergeIndex(props.mergedCells) : null);
  /**
   * Rows laid out as flex lines rather than table rows (SvGrid.css,
   * `.sv-grid-table-flex`): a change to one row's cells no longer lays out
   * every other row. A merged cell spanning rows needs the table algorithm,
   * so any such merge, or `rowLayout: 'table'`, keeps table layout.
   */
  const flexRows = $derived(
    props.rowLayout !== "table" &&
      !(props.mergedCells ?? []).some((m: { rowSpan?: number }) => (m.rowSpan ?? 1) > 1),
  );
  // The spreadsheetLayout action (a use: directive on a wrapper, outside this
  // component) switches the table back to table layout on the DOM, with
  // data-row-layout="table". Watch for it, so the shortcuts that only hold
  // under flex rows (no right spacer) switch off with it.
  let tableLayoutForced = $state(false);
  $effect(() => {
    const el = gridRootEl;
    if (!el || typeof MutationObserver === "undefined") return;
    const read = () => {
      tableLayoutForced = el.getAttribute("data-row-layout") === "table";
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(el, { attributes: true, attributeFilter: ["data-row-layout"] });
    return () => observer.disconnect();
  });
  /** Rows really are flex lines: flexRows, and no spreadsheetLayout forcing table layout. */
  const flexLayoutActive = $derived(flexRows && !tableLayoutForced);
  const frozenBandHeight = $derived.by(() => {
    if (!frozenRowCount) return 0;
    rowResizeVersion;
    autoRowHeightVersion;
    let total = 0;
    for (let i = 0; i < frozenRowCount; i += 1) total += rowSizePxOf(i);
    return total;
  });
  /** The declared or dragged height of one row; measured under auto height. */
  /** A detail row's declared height, or null when the row is not one (or none is declared). */
  function detailRowHeightPx(i: number): number | null {
    const dh = props.detailRowHeight;
    if (dh == null || !props.isDetailRow) return null;
    const row = allRows[i];
    if (!row || !props.isDetailRow(row.original as TData, i)) return null;
    return typeof dh === "function" ? dh(row.original as TData) : dh;
  }
  function rowSizePxOf(i: number): number {
    if (isRowCollapsed(i)) return 0;
    if (autoRowHeightOn) return measuredRowHeights.get(i) ?? autoRowHeightFallback;
    const own = rowResizeHeightPx(i);
    if (own != null) return own;
    const detail = detailRowHeightPx(i);
    if (detail != null) return detail;
    const rh = props.rowHeight;
    return typeof rh === "function" ? rh(i) : (rh ?? 30);
  }
  /** Where frozen row i sticks: under the header and the frozen rows above it. */
  function frozenRowTop(i: number): number {
    let top = headerHeight;
    for (let k = 0; k < i; k += 1) top += rowSizePxOf(k);
    return top;
  }
  // --- Sticky group rows --------------------------------------------------
  // The group a row belongs to, kept under the header while its rows scroll
  // past. The ancestors of the first row under the header are the nearest
  // group rows above it at each shallower level; under virtualization they
  // are usually outside the rendered window, so the band renders a copy of
  // each (its height taken off the top spacer, like the frozen band), and
  // without virtualization the rows themselves are made sticky.
  type StickyGroupRow = { row: Row<TData>; rowIndex: number; top: number; size: number };
  const NO_STICKY: StickyGroupRow[] = [];
  /** Whether a row is a group and how deep it sits, for any of the three tree sources. */
  function rowGroupLevel(row: Row<TData>): { group: boolean; level: number } {
    const sg = props.serverGroup;
    if (sg) {
      const data = row.original as TData;
      return { group: sg.isGroup(data), level: sg.level(data) };
    }
    // Client grouping and tree data: an expandable row is the group (a tree
    // row is a data row too, which is why isGroupRow() excludes it, but for
    // the band it is the parent its children scroll under).
    if (typeof row.getCanExpand === "function" && row.getCanExpand()) return { group: true, level: row.depth ?? 0 };
    return { group: false, level: row.depth ?? 0 };
  }
  /**
   * The first row whose bottom edge is under the header, in row-index space;
   * `whole`: the first row whose top edge is, so all of it is on screen.
   */
  function firstRowFrom(whole: boolean): number {
    if (allRows.length === 0) return -1;
    if (rowVirtualizationEnabled) {
      virtualizer.version;
      const offset = virtualizer.getState().scrollOffset;
      const hit = virtualRows.find((it) => (whole ? it.start >= offset : it.end > offset));
      return hit ? hit.index : -1;
    }
    rowResizeVersion;
    autoRowHeightVersion;
    const top = scrollMetrics.scrollTop;
    let acc = 0;
    let i = 0;
    while (i < allRows.length - 1 && (whole ? acc < top : acc + rowSizePxOf(i) <= top)) {
      acc += rowSizePxOf(i);
      i += 1;
    }
    return i;
  }
  const firstRowUnderHeader = $derived.by(() => firstRowFrom(false));
  const firstWholeRow = $derived.by(() => firstRowFrom(true));
  const stickyGroupRows = $derived.by(function stickyGroupRows_d(): StickyGroupRow[] {
    if (!props.stickyGroupRows) return NO_STICKY;
    const first = firstRowUnderHeader;
    if (first < 0) return NO_STICKY;
    const head = allRows[first];
    if (!head) return NO_STICKY;
    // A group row at level L, or a leaf at level L, has its ancestors at
    // levels L-1 .. 0, each the nearest group row above at that level.
    let want = rowGroupLevel(head).level - 1;
    if (want < 0) return NO_STICKY;
    const found: Array<{ row: Row<TData>; rowIndex: number }> = [];
    for (let i = first - 1; i >= frozenRowCount && want >= 0; i -= 1) {
      const row = allRows[i]!;
      const info = rowGroupLevel(row);
      if (info.group && info.level === want) {
        found.push({ row, rowIndex: i });
        want -= 1;
      }
    }
    if (found.length === 0) return NO_STICKY;
    found.reverse();
    rowResizeVersion;
    autoRowHeightVersion;
    let top = headerHeight + frozenBandHeight;
    return found.map((f) => {
      const at = top;
      const size = rowSizePxOf(f.rowIndex);
      top += size;
      return { ...f, top: at, size };
    });
  });
  /** The band's height under virtualization, taken off the top spacer. */
  const stickyBandHeight = $derived(
    rowVirtualizationEnabled ? stickyGroupRows.reduce((sum, s) => sum + s.size, 0) : 0,
  );
  /** Without virtualization the real row sticks: its top, or undefined. */
  function stickyTopOfRow(rowIndex: number): number | undefined {
    if (rowVirtualizationEnabled || stickyGroupRows.length === 0) return undefined;
    return stickyGroupRows.find((s) => s.rowIndex === rowIndex)?.top;
  }

  // Spacer heights in DOM space. With scaling inert these equal the original
  // virtualRowStart / virtualRowBottomSpacer. The frozen band and the sticky
  // group band are in the flow before the spacer whatever the window shows,
  // so they come off the spacer.
  const rowTopSpacer = $derived(Math.max(virtualRowStart - rowOffsetAdjustment - frozenBandHeight - stickyBandHeight, 0));
  const rowBottomSpacer = $derived(
    Math.max(rowDomTotalSize - (virtualRowEnd - rowOffsetAdjustment), 0),
  );
  const virtualColumns = $derived.by(function virtualColumns_d() {
    columnVirtualizerVersion;
    return columnVirtualizer.getVirtualItems();
  });
  const virtualColumnTotalSize = $derived.by(function virtualColumnTotalSize_d() {
    columnVirtualizerVersion;
    return columnVirtualizer.getTotalSize();
  });
  /** Every column, laid out left to right. The non-virtualized layout, and the
   *  fallback while no measurement exists. */
  const allColumnItems = () => {
    let start = 0;
    return allColumns.map((column, index) => {
      const size = getColumnWidth(column.id);
      const item = { index, key: index, size, start, end: start + size };
      start += size;
      return item;
    });
  };

  /**
   * The column window before any measurement: the columns that fit an
   * estimated viewport (the measured width once known, else 1,920 px) plus the
   * overscan, anchored at column 0. Deterministic, so a server render and the
   * first client render agree. It used to be every column, which put 10,000
   * columns' cells in the DOM for one frame and cost most of a wide mount.
   */
  const preMeasureColumnItems = () => {
    const viewport = viewportWidth > 0 ? viewportWidth : 1920;
    let extra = Math.max(props.columnOverscan ?? COLUMN_OVERSCAN, 0);
    const items: Array<{ index: number; key: number; size: number; start: number; end: number }> = [];
    let start = 0;
    for (let i = 0; i < allColumns.length; i += 1) {
      if (start >= viewport && extra-- <= 0) break;
      const size = getColumnWidth(allColumns[i]!.id);
      items.push({ index: i, key: i, size, start, end: start + size });
      start += size;
    }
    return items;
  };

  const renderedColumnItems = $derived.by(function renderedColumnItems_d() {
    if (!columnVirtualizationEnabled) return allColumnItems();
    // Column virtualization is ON by default and its virtualizer, like the row
    // one, only learns `count` from an effect - which never runs on a server.
    // Without this the server emitted rows containing no data cells. Before a
    // measurement the window is the columns that fit an estimated viewport.
    if (virtualColumns.length === 0 && allColumns.length > 0 && effectivePinning.left.length === 0 && effectivePinning.right.length === 0) {
      return preMeasureColumnItems();
    }
    // Pinned columns are position:sticky, so they only stay pinned while their
    // cell is in the DOM. allColumns is ordered [pinnedLeft, unpinned,
    // pinnedRight], so the rendered set is three runs: the pinned-left prefix,
    // the virtualizer's window, and the pinned-right suffix. Each run keeps its
    // real offsets, and the templates draw a spacer cell for the columns
    // between two runs (`gap` on `renderedColumns`), so the centre stays
    // virtualized however many columns sit between the pinned edges.
    const window = virtualColumns.length > 0 ? virtualColumns : preMeasureColumnItems();
    const leftCount = effectivePinning.left.length;
    const rightCount = effectivePinning.right.length;
    if ((leftCount === 0 && rightCount === 0) || window.length === 0) return window;

    const total = allColumns.length;
    type PinnedItem = { index: number; key: number; size: number; start: number; end: number };
    const items: Array<(typeof window)[number] | PinnedItem> = [];
    // Pinned-left prefix: offsets from 0.
    let offset = 0;
    for (let i = 0; i < Math.min(leftCount, total); i += 1) {
      const size = getColumnWidth(allColumns[i]!.id);
      items.push({ index: i, key: i, size, start: offset, end: offset + size });
      offset += size;
    }
    // The window, minus any pinned column it already covers.
    const firstRight = total - rightCount;
    for (const item of window) {
      if (item.index < leftCount || item.index >= firstRight) continue;
      items.push(item);
    }
    // Pinned-right suffix: offsets measured back from the virtualizer's total,
    // the same total the right spacer is computed against.
    const right: PinnedItem[] = [];
    let end = virtualColumnTotalSize;
    if (end <= 0) {
      // Not measured yet: the virtualizer has no total until its effect runs.
      for (const column of allColumns) end += getColumnWidth(column.id);
    }
    for (let i = total - 1; i >= Math.max(firstRight, leftCount); i -= 1) {
      const size = getColumnWidth(allColumns[i]!.id);
      right.push({ index: i, key: i, size, start: end - size, end });
      end -= size;
    }
    for (let i = right.length - 1; i >= 0; i -= 1) items.push(right[i]!);
    return items;
  });
  /**
   * The rendered columns, each with `gap`: the width of the columns NOT
   * rendered between it and the previous rendered column. Non-zero only at the
   * seams of the pinned/centre runs above; every row template draws a spacer
   * cell of that width before the column, so all rows keep the same slots.
   */
  // The entries handed out last time, by column id. A horizontal scroll moves
  // the window by a column or two per frame; an entry whose column, offset,
  // width and gap are unchanged is handed out again as the SAME object, so
  // the keyed `{#each}` in every row leaves those cells alone and only the
  // columns that entered the window are rendered. A fresh object per column
  // per frame re-ran every visible cell's effects on every scroll frame.
  let renderedColumnsPrev = new Map<string, { item: { index: number; start: number; size: number; end: number }; column: unknown; gap: number; key: string; pinned: "left" | "right" | null }>();
  // The body cells' {#each} key. A virtualized window column is keyed by a
  // slot, not by its id: a column keeps its slot (and so its <td>) while it
  // stays in the window, and a column entering the window takes a slot a
  // leaving column freed. A one-column scroll then hands one cell per row to
  // the new column, and a thumb drag that jumps to columns far away updates
  // every cell in place instead of destroying the window's cells and creating
  // new ones (~800 at a time on a wide grid). There are as many slots as the
  // widest window so far. Pinned columns, and every column without column
  // virtualization, keep their id.
  let columnSlots = new Map<string, number>();
  let columnSlotOrder: number[] = [];
  let columnSlotCount = 0;
  const renderedColumns = $derived.by(() => {
    const out: Array<{ item: (typeof renderedColumnItems)[number]; column: NonNullable<(typeof allColumns)[number]>; gap: number; key: string; pinned: "left" | "right" | null }> = [];
    const next = new Map<string, (typeof out)[number]>();
    const total = allColumns.length;
    const leftCount = effectivePinning.left.length;
    const firstRight = total - effectivePinning.right.length;
    const inWindow = (index: number) => columnVirtualizationEnabled && index >= leftCount && index < firstRight;
    // Window columns already holding a slot keep it; the others take the
    // slots nobody kept, in the order those cells sat in the row, then new
    // ones. In that order a jump to an unrelated window keeps the cells where
    // they are, and a step moves only the cells that changed column: Svelte
    // reorders keyed cells by key order.
    const slots = new Map<string, number>();
    const taken = new Set<number>();
    for (const item of renderedColumnItems) {
      const id = allColumns[item.index]?.id;
      if (id === undefined || !inWindow(item.index)) continue;
      const slot = columnSlots.get(id);
      if (slot !== undefined) {
        slots.set(id, slot);
        taken.add(slot);
      }
    }
    const free = columnSlotOrder.filter((slot) => !taken.has(slot));
    let nextFree = 0;
    const order: number[] = [];
    for (const item of renderedColumnItems) {
      const id = allColumns[item.index]?.id;
      if (id === undefined || !inWindow(item.index)) continue;
      let slot = slots.get(id);
      if (slot === undefined) {
        slot = nextFree < free.length ? free[nextFree++]! : columnSlotCount++;
        slots.set(id, slot);
      }
      order.push(slot);
    }
    // Slots nobody took this time stay at the end, for the next window.
    for (let i = nextFree; i < free.length; i += 1) order.push(free[i]!);
    columnSlots = slots;
    columnSlotOrder = order;
    // What isColumnPinned answers, once per column here instead of once per
    // cell in the template.
    const pinnedLeft = new Set(effectivePinning.left);
    const pinnedRight = new Set(effectivePinning.right);
    let prevEnd: number | null = null;
    for (const item of renderedColumnItems) {
      const column = allColumns[item.index];
      if (column === undefined) continue;
      let gap = 0;
      if (prevEnd !== null && item.start - prevEnd >= 0.5) gap = item.start - prevEnd;
      prevEnd = item.end;
      const slot = slots.get(column.id);
      const key = slot !== undefined ? `s:${slot}` : `c:${column.id}`;
      const pinned: "left" | "right" | null = pinnedLeft.has(column.id) ? "left" : pinnedRight.has(column.id) ? "right" : null;
      const prev = renderedColumnsPrev.get(column.id) as (typeof out)[number] | undefined;
      const entry =
        prev &&
        prev.column === column &&
        prev.gap === gap &&
        prev.key === key &&
        prev.pinned === pinned &&
        prev.item.index === item.index &&
        prev.item.start === item.start &&
        prev.item.size === item.size
          ? prev
          : { item, column, gap, key, pinned };
      next.set(column.id, entry);
      out.push(entry);
    }
    renderedColumnsPrev = next;
    return out;
  });
  /**
   * The contiguous runs of rendered column indices, for whoever must not span
   * across a seam: a merged cell or a column-group header is clipped to the
   * run it starts in. One run unless pinned columns split the window.
   */
  const renderedColumnRuns = $derived.by(function renderedColumnRuns_d() {
    const runs: Array<{ first: number; last: number; gap: number }> = [];
    for (const rendered of renderedColumns) {
      const i = rendered.item.index;
      const run = runs[runs.length - 1];
      if (run && i === run.last + 1 && rendered.gap === 0) run.last = i;
      else runs.push({ first: i, last: i, gap: runs.length === 0 ? 0 : rendered.gap });
    }
    return runs;
  });
  /** The run holding column `colIndex`, or the whole window if none does. */
  function columnRunOf(colIndex: number): { firstCol: number; lastCol: number } {
    const runs = renderedColumnRuns;
    for (const run of runs) {
      if (colIndex >= run.first && colIndex <= run.last) return { firstCol: run.first, lastCol: run.last };
    }
    return { firstCol: runs[0]?.first ?? 0, lastCol: runs[runs.length - 1]?.last ?? -1 };
  }
  const totalColumnWidth = $derived.by(function totalColumnWidth_d() {
    if (columnVirtualizationEnabled) return virtualColumnTotalSize;
    let total = 0;
    for (const column of allColumns) total += getColumnWidth(column.id);
    return total;
  });
  /** Horizontal overflow derived from the SOURCE OF TRUTH (column widths
   *  + leading sticky columns) compared to the viewport. We can't use
   *  `totalColumnWidth` here when column virtualization is on - that
   *  returns the column virtualizer's cached total, which only updates
   *  on `setOptions()` / scroll, NOT when `fittedColumnWidths` finishes
   *  scaling on first measure. Reading `getColumnWidth(c.id)` for every
   *  column instead is reactive to both `columnWidths` and
   *  `fittedColumnWidths`, so the overflow decision settles in the same
   *  render where fit-scaling lands - no race, no scrollbar flash. */
  const hasHorizontalOverflow = $derived.by(function hasHorizontalOverflow_d() {
    let total = systemColumnsWidth;
    for (const column of allColumns) total += getColumnWidth(column.id);
    // +1 to tolerate sub-pixel rounding residue from `fitColumns`.
    return total > viewportWidth + 1;
  });
  const columnWindowStart = $derived.by(
    () => renderedColumnItems[0]?.start ?? 0,
  );
  const columnWindowEnd = $derived.by(
    () => renderedColumnItems[renderedColumnItems.length - 1]?.end ?? 0,
  );
  const columnWindowRightSpacer = $derived.by(() =>
    Math.max(totalColumnWidth - columnWindowEnd, 0),
  );

  /**
   * `groupHeaderRows` clipped to the rendered column window. The multi-level
   * group-header band must virtualize in lock-step with the leaf-header row
   * and the body: otherwise a group cell spanning off-window leaves renders a
   * header over empty space (its cells were dropped by body virtualization),
   * so wide grouped/pivot grids show group headers with no cells beneath.
   *
   * We reuse each cell's `firstLeafIndex` + `colSpan` (leaf-index range) to
   * clip against the rendered leaf window, dropping fully-off-window cells and
   * shrinking partially-visible ones to their visible leaves. The template
   * frames the result with the SAME left/right spacers the leaf row uses, so
   * everything stays pixel-aligned. When virtualization is off this is a
   * pass-through.
   */
  const groupHeaderRowsWindowed = $derived.by(function groupHeaderRowsWindowed_d() {
    const base = groupHeaderRows;
    if (!columnVirtualizationEnabled || base.length === 0) return base;
    const runs = renderedColumnRuns;
    if (runs.length === 0) return base;
    // Clip each cell to every run it overlaps. With pinned columns the window
    // is several runs, so a group spanning a seam becomes one cell per run,
    // and the first cell of each later run carries the seam's gap.
    return base.map((row) => {
      const cells: GroupHeaderCell[] = [];
      runs.forEach((run, runIndex) => {
        let first = true;
        for (const cell of row.cells) {
          const start = cell.firstLeafIndex;
          const end = start + cell.colSpan; // exclusive
          const from = Math.max(start, run.first);
          const to = Math.min(end, run.last + 1);
          if (to <= from) continue; // cell is entirely outside this run
          let widthPx = 0;
          for (let i = from; i < to; i += 1) widthPx += getColumnWidth(allColumns[i]!.id);
          cells.push({
            ...cell,
            key: runIndex === 0 ? cell.key : `${cell.key}@${runIndex}`,
            colSpan: to - from,
            widthPx,
            firstLeafIndex: from,
            gapBefore: first && runIndex > 0 ? run.gap : 0,
          });
          first = false;
        }
      });
      return { ...row, cells };
    });
  });

  const activeCell = $derived.by(function activeCell_d() {
    gridStateVersion;
    return (
      grid.getState().activeCell ?? { rowIndex: 0, colIndex: 0, cellId: null }
    );
  });

  const activeDescendantId = $derived.by(function activeDescendantId_d() {
    const active = activeCell;
    const inRows = active.rowIndex >= 0 && active.rowIndex < allRows.length;
    const inCols = active.colIndex >= 0 && active.colIndex < allColumns.length;
    if (!inRows || !inCols) return null;
    return getGridCellDomId(gridDomId, active.rowIndex, active.colIndex);
  });



  // Above this many cells (rows x columns) the summary aggregation is
  // deferred one animation frame so it never blocks first paint - a
  // 100k x 50 grid would otherwise spend seconds summing reactive cells
  // before the grid ever appears. Smaller grids compute inline so the
  // footer is correct on the first frame (no flicker).
  const SUMMARY_DEFER_CELL_LIMIT = 50_000;

  /** Deferred summaries for a grid too big to total inline. A grid under the
   *  cell limit is handled by `eagerSummaries` below - synchronously, so the
   *  totals are in the SERVER-rendered footer too. */
  let deferredSummaries = $state<Record<string, string>>({});

  /**
   * The aggregator, handed over once `createSummaries(ctx)` has run - it needs
   * `ctx`, which cannot exist this early. Held in `$state` so `eagerSummaries`
   * recomputes when it lands.
   *
   * The whole dance is to keep the declaration ABOVE `ctx`: a `$derived`
   * referenced before its declaration is mis-compiled (the binding is dropped
   * and the `ctx` getter comes out with an empty body, so the footer read
   * `undefined` and threw on the first column id).
   */
  let summarize = $state<
    | null
    | ((rows: ReadonlyArray<Row<TData>>, columns: ReadonlyArray<Column<TData>>) => Record<string, string>)
  >(null);

  /**
   * Footer totals for a grid small enough to aggregate inline, derived rather
   * than assigned from an `$effect`.
   *
   * Effects never run during SSR, so when the totals lived only in the effect
   * the server emitted a summary row of EMPTY cells: the numbers appeared only
   * after hydration (a visible pop-in), and never at all for a reader with
   * JavaScript off - while the row still took up space and drew its border.
   * A `$derived` runs on the server too, so the totals ship with the HTML.
   *
   * `null` above the cell limit - that case stays on the rAF-deferred effect,
   * which keeps a huge grid painting before it totals.
   */
  const eagerSummaries = $derived.by(function eagerSummaries_d() {
    if (!summarize) return null;
    if (!rowSummariesEnabled) return null;
    const rows = allRows;
    const columns = allColumns;
    if (rows.length * columns.length > SUMMARY_DEFER_CELL_LIMIT) return null;
    // `computeSummaries` reads `editedCellValues` through `ctx`, so an inline
    // edit re-runs this too.
    return summarize(rows, columns);
  });

  /** What the footer renders: the inline totals when the grid is small enough,
   *  otherwise the rAF-deferred ones. */
  const summaryByColumn = $derived(eagerSummaries ?? deferredSummaries);
  $effect(() => {
    // Re-aggregate whenever the data / columns / edits change. We depend on
    // `allRows` / `allColumns` / `editedCellValues` DIRECTLY - not the
    // catch-all `gridStateVersion` - because that version bumps on EVERY store
    // change, including moving the active cell or selection. `allRows` stays
    // referentially stable across those (sort/filter/paginate produce a new
    // rows array; navigation does not), so this now skips the
    // O(rows x cols) aggregation on plain keyboard navigation - which was
    // making arrow-key movement crawl on huge grids (e.g. 1,000,000 rows).
    void editedCellValues;
    const rows = allRows;
    const columns = allColumns;
    if (!rowSummariesEnabled) {
      deferredSummaries = {};
      return;
    }
    if (
      rows.length * columns.length <= SUMMARY_DEFER_CELL_LIMIT ||
      typeof requestAnimationFrame === "undefined"
    ) {
      // Small enough to total inline - `eagerSummaries` already did, and it
      // wins in the getter, so there is nothing to recompute here.
      return;
    }
    // Large grid: paint first, total a frame later.
    let cancelled = false;
    const handle = requestAnimationFrame(() => {
      if (!cancelled) deferredSummaries = computeSummaries(rows, columns);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(handle);
    };
  });

  $effect(() => {
    if (!theadEl) return;
    headerHeight = theadEl.offsetHeight;
    return observeSizeRaf(theadEl, () => {
      headerHeight = theadEl?.offsetHeight ?? 0;
    });
  });

  // Bump scrollVersion when the table's layout size changes so scrollbar
  // visibility (and the thumb math that depends on scroll metrics) updates
  // after column resize / show-hide / add-remove.
  $effect(() => {
    if (!gridRootEl) return;
    return observeSizeRaf(gridRootEl, () => {
      scrollVersion += 1;
    });
  });

  $effect(() => {
    if (!allRows.length || !allColumns.length) return;
    const active = grid.getState().activeCell;
    if (active?.cellId) return;
    grid.setActiveCell({
      rowIndex: 0,
      colIndex: 0,
      cellId: getGridCellDomId(gridDomId, 0, 0),
    });
  });

  $effect(() => {
    // Only reset scroll + selection + editing when the COLUMN SCHEMA
    // changes. Data length is too weak a signal:
    //   - Streaming inserts grow the length and shouldn't move scroll.
    //   - Filter / delete events shrink the length and shouldn't either
    //     (the user's spot in the data is what they care about).
    //   - Sort changes preserve length but mean "start from the top",
    //     so callers who want that should drive it explicitly via
    //     api.scrollToTop() (or the equivalent).
    // A REPLACED column set is a schema change: existing scroll/selection
    // coordinates are no longer meaningful, so we reset there. Adding,
    // removing or reordering columns keeps any of them, and keeps the user
    // where they were: the old `cols:<count>` signature reset on every added
    // field and threw the view back to the first column.
    const keys = new Set<string>();
    const walk = (defs: ReadonlyArray<Record<string, unknown>>) => {
      for (const d of defs) {
        if (Array.isArray(d.columns)) walk(d.columns as Record<string, unknown>[]);
        else {
          const k = d.id ?? d.field ?? d.accessorKey;
          if (k != null) keys.add(String(k));
        }
      }
    };
    walk(props.columns as unknown as Record<string, unknown>[]);
    const previous = lastColumnKeys;
    lastColumnKeys = keys;
    if (!previous) return;
    let shared = false;
    for (const k of keys) if (previous.has(k)) { shared = true; break; }
    if (shared || (keys.size === 0 && previous.size === 0)) return;

    selectionRange = { anchor: null, focus: null };
    selectionRanges = [];
    editingCell = null;
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollContainer.scrollLeft = 0;
      scrollVersion += 1;
    }
    virtualizer.setScrollOffset(0);
    columnVirtualizer.setHorizontalOffset(0);
  });

  // Wire scroll-change listeners SEPARATELY for each scrollbar - bundling
  // them in one effect with `if (!vertical || !horizontal) return` was
  // the bug behind "vertical scrollbar can't be dragged": with overflow
  // gating, demos without horizontal overflow never mount the horizontal
  // scrollbar, the combined guard tripped, and the vertical listener
  // never got attached either. Each scrollbar is now independent.
  $effect(() => {
    if (!scrollContainer || !verticalScrollbarEl) return;
    const el = verticalScrollbarEl;
    const onVertical = (event: Event) => {
      const container = scrollContainer;
      if (!container) return;
      const customEvent = event as CustomEvent<{ value: number }>;
      container.scrollTop = customEvent.detail.value;
      scheduleScrollSync(container.scrollTop, container.scrollLeft);
    };
    el.addEventListener("scroll-change", onVertical as EventListener);
    return () =>
      el.removeEventListener("scroll-change", onVertical as EventListener);
  });

  $effect(() => {
    if (!scrollContainer || !horizontalScrollbarEl) return;
    const el = horizontalScrollbarEl;
    const onHorizontal = (event: Event) => {
      const container = scrollContainer;
      if (!container) return;
      const customEvent = event as CustomEvent<{ value: number }>;
      container.scrollLeft = customEvent.detail.value;
      scheduleScrollSync(container.scrollTop, container.scrollLeft);
    };
    el.addEventListener("scroll-change", onHorizontal as EventListener);
    return () =>
      el.removeEventListener("scroll-change", onHorizontal as EventListener);
  });

  // --- Auto row height -------------------------------------------------
  // Measured natural heights, keyed by row index. A plain Map (not $state):
  // it is written from a ResizeObserver during layout, and making it reactive
  // would re-run the render that is doing the measuring. `autoRowHeightVersion`
  // is the reactive signal instead, bumped only when a height actually changes.
  const measuredRowHeights = new Map<number, number>();
  let autoRowHeightVersion = $state(0);
  const autoRowHeightFallback = $derived(
    typeof props.rowHeight === "number" ? props.rowHeight : 30,
  );

  // ----- Interactive row resize (`rowResize` prop) -----
  // Heights the user has dragged, or set through `api.setRowHeight`, keyed
  // by ROW ID so they belong to the row rather than to a slot: the height
  // follows its row through a sort or a filter and survives the data being
  // replaced. They used to be keyed by index and wiped on every data change,
  // which in a spreadsheet meant every keystroke, so a row dragged taller
  // snapped back the moment the next cell was typed. A plain Map plus a
  // version counter, like `measuredRowHeights` above: the readers touch the
  // version, and the Map itself stays out of the reactive graph.
  const rowResizeHeights = new Map<string, number>();
  let rowResizeVersion = $state(0);
  /**
   * Rows folded to nothing, the row-side twin of `collapsedColumns`: the
   * row keeps its index and its cells and takes no height. Keyed by row id
   * like the heights and announced through the same version counter, so
   * every reader of a row's size sees the change.
   */
  const collapsedRows = new Set<string>();
  function isRowCollapsed(index: number): boolean {
    rowResizeVersion;
    const id = allRows[index]?.id;
    return id != null && collapsedRows.has(id);
  }
  function setRowCollapsed(index: number, collapsed: boolean): void {
    const id = allRows[index]?.id;
    if (id == null) return;
    if (collapsed === collapsedRows.has(id)) return;
    if (collapsed) collapsedRows.add(id);
    else collapsedRows.delete(id);
    rowResizeVersion += 1;
  }

  /**
   * A size the user changed by hand is one undo step, as it is in a
   * spreadsheet: Ctrl+Z after a column drag puts the width back. Recorded
   * only for the user's gestures; the api's own setters record nothing, so
   * a consumer restoring saved sizes does not fill the history.
   */
  function recordSizeUndo(undo: () => void, redo: () => void): void {
    pushHistory(ctx, [
      { rowId: "", columnId: "", field: "", before: undefined, after: undefined, custom: { undo, redo } },
    ]);
  }
  // The undo and redo of a size step report through the same callbacks as
  // the gesture did: a consumer keeping the sizes (a sheet saving its
  // document) would otherwise hold the width the user dragged to while the
  // grid showed the one Ctrl+Z put back.
  function resizeColumnByUser(columnId: string, width: number, before: number): void {
    const apply = (w: number) => {
      columnWidths = { ...columnWidths, [columnId]: w };
      props.onColumnResize?.({ columnId, width: w });
    };
    apply(width);
    if (before !== width) recordSizeUndo(() => apply(before), () => apply(width));
  }
  function autosizeColumnByUser(columnId: string): void {
    const before = getColumnWidth(columnId);
    autosizeColumn(columnId);
    const width = getColumnWidth(columnId);
    const apply = (w: number) => {
      columnWidths = { ...columnWidths, [columnId]: w };
      props.onColumnResize?.({ columnId, width: w });
    };
    if (before !== width) recordSizeUndo(() => apply(before), () => apply(width));
    else props.onColumnResize?.({ columnId, width });
  }
  function resizeRowByUser(index: number, height: number | null): void {
    const before = rowResizeHeightPx(index) ?? null;
    const apply = (h: number | null) => {
      setRowResizeHeight(index, h);
      props.onRowResize?.({ rowIndex: index, height: h });
    };
    apply(height);
    if (before !== height) recordSizeUndo(() => apply(before), () => apply(height));
  }

  function setRowResizeHeight(index: number, height: number | null): void {
    const id = allRows[index]?.id;
    if (id == null) return;
    if (height == null) {
      if (!rowResizeHeights.delete(id)) return;
    } else {
      if (!Number.isFinite(height) || height <= 0) return;
      rowResizeHeights.set(id, Math.round(height));
    }
    rowResizeVersion += 1;
  }
  /** A row's own height, or undefined when it has none. Read by the view AND
   *  by the virtualizer's `estimateSize`. Auto height wins over it: the
   *  content decides the height there, and a manual one would be overwritten
   *  by the next measurement. */
  function rowResizeHeightPx(index: number): number | undefined {
    const id = allRows[index]?.id;
    if (id == null) return undefined;
    // A collapsed row is 0 whatever else it has, under auto height too.
    if (collapsedRows.has(id)) return 0;
    if (autoRowHeightOn) return undefined;
    return rowResizeHeights.get(id);
  }

  /** Report a row's measured height. Called by the view's measuring action.
   *  Sub-pixel churn is ignored so a fractional layout can't loop. */
  function reportRowHeight(index: number, height: number): void {
    if (!autoRowHeightOn || height <= 0) return;
    const prev = measuredRowHeights.get(index);
    if (prev !== undefined && Math.abs(prev - height) < 1) return;
    measuredRowHeights.set(index, height);
    autoRowHeightVersion += 1;
  }

  /**
   * Svelte action for a `<tr>` under `autoRowHeight`. Measures the row once on
   * mount and again whenever its content reflows (a resized column rewraps
   * text), reporting the natural height back to the virtualizer.
   *
   * Uses the shared rAF-deferred observer: the callback bumps state that
   * re-lays-out the observed element, which is exactly the pattern that trips
   * "ResizeObserver loop completed with undelivered notifications" when handled
   * synchronously.
   */
  function measureRowHeight(node: HTMLElement, index: number) {
    let current = index;
    let stop: (() => void) | null = null;
    // Read the rect only under autoRowHeight. `getBoundingClientRect` forces a
    // synchronous layout, and the virtualizer's slot keys hand every rendered
    // <tr> a new index on each one-row scroll, so measuring unconditionally
    // meant ~30 forced layouts per arrow key on a fixed-height grid whose
    // measurement `reportRowHeight` then threw away.
    const measure = () => {
      if (!autoRowHeightOn) return;
      reportRowHeight(current, node.getBoundingClientRect().height);
    };
    const attach = () => {
      stop?.();
      stop = autoRowHeightOn ? observeSizeRaf(node, measure) : null;
      measure();
    };
    attach();
    return {
      update(next: number) {
        if (next === current) return;
        current = next;
        // A recycled row now shows different data - re-measure under its new index.
        measure();
      },
      destroy() {
        stop?.();
      },
    };
  }

  // Row index -> row identity changes when the data does, so stale measurements
  // would size new rows by the old ones. Drop them when the row set changes.
  $effect(() => {
    void allRows.length;
    void internalData;
    if (!autoRowHeightOn || measuredRowHeights.size === 0) return;
    measuredRowHeights.clear();
    autoRowHeightVersion += 1;
  });

  $effect(() => {
    // When containerHeight is a string (e.g. "100%") the actual pixel height
    // depends on the parent layout - read it from the live scroll container.
    // We track `viewportVersion` (only bumped by the ResizeObserver below)
    // instead of `scrollVersion` so this effect does NOT re-run on every
    // scroll event - which would otherwise re-call setOptions hundreds of
    // times during a drag.
    // The measured height comes from the `viewportHeight` derived, which
    // reads clientHeight only when viewportVersion moves. Reading it here
    // directly did so on every run of this effect - each filter, sort or
    // data change - in the middle of the DOM update, forcing a layout the
    // frame then repeated (6 ms of a 100k-row filter).
    const measuredHeight =
      typeof props.containerHeight === "string"
        ? (scrollContainer ? viewportHeight : 520)
        : (props.containerHeight ?? 520);
    const rh = props.rowHeight;
    // Auto height: read measured sizes, falling back to the fixed rowHeight as
    // the estimate for rows that have not rendered yet. Touch the version so a
    // new measurement re-runs this effect (the Map itself is not reactive).
    autoRowHeightVersion;
    // Touch the version so a resize re-runs this effect: the virtualizer has to
    // know the new size or every row below the resized one is positioned
    // against a stale offset.
    rowResizeVersion;
    const base = autoRowHeightOn
      ? (index: number) => measuredRowHeights.get(index) ?? autoRowHeightFallback
      : typeof rh === "function"
        ? rh
        : (rh ?? 30);
    // Detail rows have their own height; only when the props say so does
    // the per-index lookup replace the uniform fast path.
    const detailOn = props.detailRowHeight != null && !!props.isDetailRow;
    const estimateSize = rowResizeHeights.size > 0 || collapsedRows.size > 0 || detailOn
      ? (index: number) =>
          rowResizeHeightPx(index) ??
          detailRowHeightPx(index) ??
          (typeof base === "function" ? base(index) : base)
      : base;
    virtualizer.setOptions({
      count: allRows.length,
      estimateSize,
      // The full overscan stays behind a scroll too, unlike columns. Rows
      // are positioned, so the ones a scroll has passed keep their recorded
      // paint and cost next to nothing; keeping two behind saved no
      // measurable work, and on a grid with slow cells a reversal showed
      // a blank strip before the rows behind were built.
      overscan: rowOverscan,
      viewportHeight: measuredHeight,
    });
  });

  // Track size changes of the shell so the virtualizer's viewport, the
  // fit-columns scale, and anything else that depends on the container
  // width/height stays in sync. Always attached (window resize / parent
  // layout shift / sidebar collapse can change the size whether the
  // consumer passed a numeric or "100%" containerHeight).
  /** True once the grid has measured its real container size and `fitColumns`
   *  has had a chance to scale the columns to that width. Gates the scrollbar
   *  visibility, the scrollbar gutter on a trailing right-aligned column and
   *  the top pager: rendering those before this flips paints a horizontal
   *  scrollbar for ONE frame (based on the base column widths summing larger
   *  than the viewport), then immediately hides it once fit scaling kicks in -
   *  visible as a "flashing horizontal scrollbar" every time a demo first
   *  loads. */
  let hasMeasured = $state(false);

  $effect(() => {
    if (!scrollContainer) return;
    // Measure SYNCHRONOUSLY here, not just from the observer below. Effects run
    // after the DOM is in place but before the browser paints, so reading the
    // container now lets the very first painted frame already carry the
    // scrollbars, the fit-scaled column widths, the 16px gutter on a trailing
    // right-aligned column and the top pager (which has a `border-top`).
    // `observeSizeRaf` has to defer its callback by a frame (or the
    // ResizeObserver re-notifies within one delivery cycle), so relying on it
    // alone guarantees one painted frame in the unmeasured state - a visible
    // flash on EVERY mount, and therefore on every navigation in an app that
    // recreates the grid (e.g. a `{#key}` around it, or a route that remounts).
    // `untrack` keeps the writes below from making this effect depend on
    // `viewportVersion` (it would then re-run and re-attach the observer).
    untrack(() => {
      // A zero-height container means the grid is not laid out yet (hidden
      // ancestor, `display: none`); leave it unmeasured and let the observer
      // flip it when the box becomes real.
      if (scrollContainer && scrollContainer.clientHeight > 0) {
        viewportVersion += 1;
        hasMeasured = true;
      }
    });
    return observeSizeRaf(scrollContainer, () => {
      viewportVersion += 1;
      if (!hasMeasured) hasMeasured = true;
    });
  });

  $effect(() => {
    // Reading columnWidths here registers it as a reactive dependency so
    // the effect re-runs when the user resizes a column. The widths are read
    // once into an array and the size function reads that: passing a size
    // function makes the virtualizer rebuild every column's offset, and
    // resolving each width through getColumnWidth inside that rebuild cost
    // several reactive reads per column - 10,000 times on a wide grid.
    // getColumnWidth's rules, with the maps read once: collapsed is 0, a
    // fitted width wins unless the user resized the column, then the user's
    // width, and otherwise getColumnBaseWidth (the definition or the default,
    // exactly as the cells are sized).
    const resized = columnWidths;
    const collapsed = collapsedColumns;
    const fitted = fittedColumnWidths;
    const widths = new Float64Array(allColumns.length);
    for (let i = 0; i < widths.length; i++) {
      const id = allColumns[i]!.id;
      const own = resized[id];
      widths[i] = collapsed[id]
        ? 0
        : capPinned(id, own !== undefined
          ? own
          : (fitted?.[id] ?? getColumnBaseWidth(id)));
    }
    // `columnOverscan` columns stay rendered ahead of a scroll at all times.
    // The window does not move on every column boundary: it stays put while
    // that many columns are left ahead, then moves COLUMN_WINDOW_STEP
    // columns at once (overscanMin). A move costs about the same whatever
    // the number of columns entering, in every rendered row, so moving four
    // at a time did the same scroll for about half the work (1,000 columns,
    // 120 px per frame, interleaved A/B), and the frames in between change
    // nothing. Three, not four: a move is one longer frame, and three gave
    // the shortest longest frame of a wheel scroll (production build: 8.0 ms
    // against 10.2 at four and 9.4 at two) for about the same total work.
    const minAhead = Math.max(props.columnOverscan ?? COLUMN_OVERSCAN, 0);
    columnVirtualizer.setOptions({
      count: widths.length,
      estimateSize: (index: number) => widths[index] ?? (props.columnWidth ?? 140),
      overscan: minAhead + COLUMN_WINDOW_STEP - 1,
      // One column behind the scroll: the columns the scroll is leaving were
      // just passed, and a reversal needs one at most for the frame before
      // the window turns around.
      overscanBehind: Math.min(1, minAhead),
      overscanMin: minAhead,
    });
  });
  // The viewport on its own: a width change re-windows the columns without
  // rebuilding their offsets.
  $effect(() => {
    columnVirtualizer.setViewportWidth(viewportWidth);
  });

  // Re-sync the virtualizers to the scroll position. This effect re-runs on
  // anything domToLogicalRowOffset reads (the row count among them), and
  // reading scrollTop / scrollLeft in the middle of that update forced a
  // layout the frame then did again (5 ms of a 100k-row filter). The live
  // position is read once per container; after that the last position the
  // scroll handler or a programmatic scroll recorded (pendingScrollTop /
  // pendingScrollLeft) is the same number without the layout.
  let scrollSyncedContainer: HTMLDivElement | null = null;
  $effect(() => {
    const el = scrollContainer;
    if (!el) return;
    if (el !== scrollSyncedContainer) {
      scrollSyncedContainer = el;
      // A container the grid has just rendered sits at 0. Reading it here
      // ran in the middle of the first render, after the shell was written
      // and before the rows were, and forced a layout of the grid on every
      // mount. The next frame reads it where the read is free, and syncs if
      // something scrolled it first (an app scrolling to a row from
      // onApiReady, a user scrolling server-rendered markup).
      pendingScrollTop = 0;
      pendingScrollLeft = 0;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (scrollSyncedContainer !== el) return;
          const top = el.scrollTop;
          const left = el.scrollLeft;
          if (top !== pendingScrollTop || left !== pendingScrollLeft) syncScrollNow(top, left);
        });
      } else {
        pendingScrollTop = el.scrollTop;
        pendingScrollLeft = el.scrollLeft;
      }
    }
    if (rowVirtualizationEnabled)
      virtualizer.setScrollOffset(domToLogicalRowOffset(pendingScrollTop));
    if (columnVirtualizationEnabled)
      columnVirtualizer.setHorizontalOffset(pendingScrollLeft);
  });

  // Re-arms once the user scrolls away from the bottom, so a long lazy-load
  // run only fires `onScrollBottomReached` once per arrival at the end.
  let scrollBottomArmed = true;













  /** Cached normalized options keyed by columnId - only used when the column
   *  has a static (non-function) `editorOptions`. Dynamic (per-row) options
   *  are resolved on every call because they can change as other cells in
   *  the same row change (the whole point of cascading editors). */
  const editorOptionsCache: Record<string, CellEditorOption[]> = {};
  // Resolved async `editorOptions`, keyed by column id (static source) or
  // `columnId::rowId` (per-row cascade). Reactive so a fetch landing re-renders
  // the open editor; `...Pending` both drives the loading state and dedupes the
  // request across the many synchronous render calls.
  let asyncEditorOptions = $state<Record<string, CellEditorOption[]>>({});
  // Deliberately NOT reactive: this is written during render (the resolver runs
  // inside the template), and mutating $state there is a Svelte 5 error that
  // takes the whole editor down with it. Only the resolved result needs to be
  // reactive; the loading flag is derived from "thenable source, no result yet".
  const asyncEditorOptionsPending = new Set<string>();
  // Columns whose per-row `editorOptions` has been observed returning a Promise.
  // Lets the resolver answer from cache without re-invoking the source, so an
  // async source fires one request per row instead of one per render.
  const asyncEditorColumns = new Set<string>();














  // Depends on `allRows` and `rowSelectionState` only. It used to read the
  // catch-all `gridStateVersion` too, which made every arrow key walk all the
  // rows (10k iterations on the large-dataset demo, 100k on its top tier) to
  // recount a selection that had not changed.
  const headerSelectionState = $derived.by(function headerSelectionState_d() {
    // An external model knows about rows the grid has never seen, so it is
    // the only thing that can answer honestly once the data is a window
    // onto a server.
    if (props.rowSelectionModel) return props.rowSelectionModel.headerState();
    // Nothing checked is the common case and needs no walk: this derived
    // re-runs on every data change, and on a 100k-row live feed the walk
    // below was 30 ms per tick spent to conclude "none".
    if (!tickedCount(rowSelectionState)) return "none";
    // `loadedRows`: with no sort or filter, `allRows` is the lazy row list,
    // and reading it through its Proxy cost ~0.7 us per row, up to 0.9 s per
    // tick at 1M rows; the backing array is the same rows, without the trap.
    // On a server model only the loaded rows are read, not 10M placeholders.
    return headerSelectionStateOf(loadedRows(allRows), rowSelectionState, props.rowPlaceholder);
  });


  /** True once a real interaction (click, keyboard nav, or a public-API
   *  call) has activated a cell. Distinct from `activeCell.cellId`, which
   *  the on-mount seed effect populates straight on the grid state without
   *  going through `setActiveCell` - so it can't tell a seeded (0,0) apart
   *  from a user-focused (0,0). The fill handle keys off this flag so it
   *  stays hidden until the user actually selects something. */
  let userHasActivatedCell = $state(false);
  /** The column a run of Tabs began in, so the Enter that ends the run goes
   *  down from there (`getEntryStep`). Plain, not state: nothing renders
   *  it. `setActiveCell` clears it; the Tab and Enter paths set it back. */
  let tabRunOrigin: number | null = null;




  /**
   * Per-column fitted widths when `fitColumns` is on. Computed in one pass
   * so the LAST auto-sized column can absorb the rounding residue and make
   * the total match the target viewport width exactly. Without this the
   * per-column `Math.round` calls leave a 2-6 px residue and the user sees
   * a small horizontal scrollbar even though every column is "fitted".
   *
   * User-resized columns (entries in `columnWidths`) are taken at face
   * value and only the auto-sized columns share the scale + residue.
   *
   * Returns `null` when fit scaling is not in effect (off, no room, total
   * already >= target). Callers then fall back to the base width.
   */
  const fittedColumnWidths = $derived.by(function fittedColumnWidths_d() {
    // Track viewport size (not scrollVersion) so we don't recompute on
    // every scroll - only when the container actually resizes.
    viewportVersion;
    // Narrow responsive mode pans instead of scaling, so skip fit scaling.
    if (!props.fitColumns || isNarrowResponsive) return null;
    // Exclude columns hidden by a collapsed group too (#57) - otherwise their
    // widths stay in the fit distribution and leave a blank gap at the edge.
    // Same for `hideBelow` columns the responsive mode has dropped.
    const responsiveOn = !!props.responsive;
    const cols = grid
      .getAllColumns()
      .filter(
        (c) =>
          !hiddenColumns[c.id] &&
          !hiddenByGroupCollapse[c.id] &&
          !collapsedColumns[c.id] &&
          !(responsiveOn && isHiddenByResponsive(c)),
      );
    if (!cols.length) return null;
    // Reserve the custom vertical scrollbar's width when it's visible. It
    // overlays the right 16px of the viewport (absolute, z-index 40) and
    // does NOT shrink clientWidth, so without this the last fitted column
    // slides under it and its right-aligned content (e.g. a number column)
    // is hidden behind the opaque scrollbar.
    const scrollbarWidth = hasVerticalOverflow ? 16 : 0;
    const target =
      (scrollContainer?.clientWidth ?? 0) -
      systemColumnsWidth -
      scrollbarWidth;
    if (target <= 0) return null;

    // Split base widths into pinned (user-resized) and scalable.
    let pinnedTotal = 0;
    let scalableBase = 0;
    const scalableIds: string[] = [];
    for (const c of cols) {
      const w = getColumnBaseWidth(c.id);
      if (columnWidths[c.id] !== undefined) pinnedTotal += w;
      else {
        scalableBase += w;
        scalableIds.push(c.id);
      }
    }
    const scalableTarget = target - pinnedTotal;
    if (scalableTarget <= 0 || scalableBase <= 0) return null;
    // Within 1px of target - no scaling needed.
    if (Math.abs(scalableBase - scalableTarget) <= 1) return null;
    // Shrink only by a modest amount (≥85% of natural). Beyond that, leave
    // natural widths and let the user scroll - squashing every column
    // tighter would hide content.
    const scale = scalableTarget / scalableBase;
    if (scale < 0.85) return null;

    const widths: Record<string, number> = {};
    let runningSum = 0;
    for (let i = 0; i < scalableIds.length - 1; i += 1) {
      const id = scalableIds[i]!;
      const w = Math.max(
        MIN_COLUMN_WIDTH,
        Math.round(getColumnBaseWidth(id) * scale),
      );
      widths[id] = w;
      runningSum += w;
    }
    // The last scalable column absorbs whatever the previous rounding left
    // behind, so `sum(widths) === scalableTarget` exactly.
    const lastId = scalableIds[scalableIds.length - 1]!;
    widths[lastId] = Math.max(MIN_COLUMN_WIDTH, scalableTarget - runningSum);
    return widths;
  });










  /** Where the fill handle should render: the bottom-right cell of the
   *  selection range (or the active cell if there's no range). Returns
   *  null when cell selection is off or there is no anchored selection. */
  const fillHandleCell = $derived.by(function fillHandleCell_d() {
    if (!(props.enableCellSelection ?? false)) return null;
    const anchor = selectionRange.anchor;
    const focus = selectionRange.focus;
    if (anchor && focus) {
      return {
        rowIndex: Math.max(anchor.rowIndex, focus.rowIndex),
        colIndex: Math.max(anchor.colIndex, focus.colIndex),
      };
    }
    const a = activeCell;
    // Only show the handle once the user (or the public API) has actually
    // activated a cell. The on-mount seed writes activeCell (0,0) directly
    // to the grid state, so `cellId` alone can't gate this - see
    // `userHasActivatedCell`.
    if (!userHasActivatedCell || !a) return null;
    return { rowIndex: a.rowIndex, colIndex: a.colIndex };
  });












































  /**
   * Lazily-created canvas used to measure text width via the 2D context.
   * Canvas measurement bypasses the cell's `overflow: hidden; white-space:
   * nowrap` constraint, which makes the body's `scrollWidth` useless here.
   */
  let measureCanvas: HTMLCanvasElement | null = null;












  /**
   * Range buckets for the value-facet list.
   *
   * Numeric and date columns with many distinct values would otherwise
   * paint thousands of single-value checkboxes in the filter menu -
   * unusable. When a column's `editorType` is `'number' | 'date' |
   * 'datetime'` AND it has more than BUCKET_THRESHOLD distinct values,
   * we collapse the facet list into BUCKET_COUNT equal-width ranges
   * (e.g. "1,000 - 1,500") and let the user check those.
   *
   * The bucket structure carries the numeric bounds so the row filter
   * can re-test each row's value against the selected ranges without
   * re-doing the bucket math.
   */







  /** Buckets for every column that should be bucketed, computed once and
   *  reused by both the facet UI and the row filter. Computing them lazily
   *  in a $derived means columns with no filter menu open and no active
   *  filter never pay the iteration cost. */
  const facetBucketsByColumn = $derived.by(function facetBucketsByColumn_d() {
    const map = new Map<string, Array<FacetBucket>>();
    for (const column of allColumns) {
      const meta = isBucketableColumn(column);
      if (!meta) continue;
      const buckets = buildBuckets(
        column,
        meta.isDate,
        props.data ?? EMPTY_DATA,
        getColumnAccessorValue,
      );
      if (buckets) map.set(column.id, buckets);
    }
    return map;
  });

  // Server-side set-filter values: when a column's filter menu opens and the
  // consumer provides `serverFilterValues`, fetch the distinct values from the
  // server once (cached per column) instead of deriving them from the loaded
  // page - so the checklist shows every value, not just what's on screen.
  let serverFacetValues = $state<Record<string, Array<string>>>({});
  let serverFacetLoading = $state<string | null>(null);
  $effect(() => {
    const columnId = filterMenuFor ?? columnMenuFor;
    const fetcher = props.serverFilterValues;
    if (!columnId || !fetcher || serverFacetValues[columnId]) return;
    serverFacetLoading = columnId;
    let cancelled = false;
    void fetcher(columnId)
      .then((values) => {
        if (cancelled) return;
        serverFacetValues = { ...serverFacetValues, [columnId]: values };
        serverFacetLoading = null;
      })
      .catch(() => {
        if (!cancelled) serverFacetLoading = null;
      });
    return () => {
      cancelled = true;
    };
  });

  /**
   * Distinct values for a column, for the set-filter checklist and the
   * `in` / `notIn` suggestions dropdown. Server-provided values win; numeric /
   * date columns with many values collapse into range buckets; otherwise the
   * distinct raw values are collected and sorted naturally. Callable for any
   * column id (not just the open menu) so the filter row can drive it too.
   */
  function facetValuesForColumn(columnId: string): Array<string> {
    return facetEntriesForColumn(columnId).map((entry) => entry.value);
  }

  /**
   * What a column's `customFilter` control is rendered with. Built in the
   * template, so reading `model` here ties the render to this column's entry.
   * `values` is untracked: it scans every row, and a control that lists the
   * values should not re-render on each data tick for it.
   */
  /**
   * The snippet a column's `customFilter` renders on a surface, falling back
   * to the other surface's, or null for the built-in UI. Typed here so the
   * templates need no cast: the column def holds it as a plain function.
   */
  function customFilterSlot(
    column: Column<TData> | undefined,
    surface: CustomFilterContext<TData>["surface"],
  ): Snippet<[CustomFilterContext<TData>]> | null {
    const custom = column?.columnDef.customFilter;
    if (!custom) return null;
    // The tool panel is as wide as the menu, so it takes the menu control.
    const slot =
      surface === "floating"
        ? (custom.floating ?? custom.menu)
        : (custom.menu ?? custom.floating);
    return (slot as Snippet<[CustomFilterContext<TData>]> | undefined) ?? null;
  }

  function customFilterContext(
    column: Column<TData>,
    surface: CustomFilterContext<TData>["surface"],
  ): CustomFilterContext<TData> {
    const columnId = column.id;
    return {
      column,
      model: customFilterValues[columnId],
      setModel: (next) => setCustomFilter(columnId, next),
      surface,
      values: () => untrack(() => facetValuesForColumn(columnId)),
      close: () => {
        if (surface === "menu") closeMenus();
      },
    };
  }

  /**
   * The values a column's checklist offers, with the row count behind each.
   *
   * Scoped to the rows passing every OTHER column's filters, not to the whole
   * dataset. Offering the full set means a checklist full of values that
   * cannot appear: filter Country to Germany and the City list still showed
   * every city on file, most of them a one-click route to an empty grid.
   * The column's OWN filter is excluded, so unticking a value never makes the
   * rest of the list vanish underneath the pointer.
   */
  function facetEntriesForColumn(
    columnId: string,
  ): Array<{ value: string; count: number | null }> {
    if (!columnId) return [];
    // Server-provided distinct values win (fetched + cached above). The grid
    // has not seen the rows behind them, so there is nothing to count.
    if (props.serverFilterValues)
      return (serverFacetValues[columnId] ?? []).map((value) => ({
        value,
        count: null,
      }));
    const column = allColumns.find((entry) => entry.id === columnId);
    if (!column) return [];

    const scope = applyColumnFilters(grid.getRowModel().rows, columnId);
    const buckets = facetBucketsByColumn.get(columnId);
    if (buckets) {
      // Range-bucketed facets for numeric / date columns with many values.
      const counts = new Map<string, number>(buckets.map((b) => [b.label, 0]));
      for (const row of scope) {
        const num = rawToNumber(getColumnBaseValue(row, column), buckets[0]!.isDate);
        if (!Number.isFinite(num)) continue;
        for (const bucket of buckets) {
          if (isInBucket(num, bucket)) {
            counts.set(bucket.label, (counts.get(bucket.label) ?? 0) + 1);
            break;
          }
        }
      }
      return buckets.map((b) => ({ value: b.label, count: counts.get(b.label) ?? 0 }));
    }

    // Default: distinct-value facets.
    const counts = new Map<string, number>();
    for (const row of scope) {
      const value = String(getColumnBaseValue(row, column) ?? "");
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return Array.from(counts.keys())
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((value) => ({ value, count: counts.get(value) ?? 0 }));
  }

  /**
   * Facet values for the open menu, SNAPSHOTTED when it opens.
   *
   * `facetValuesForColumn` walks every row and natural-sorts the distinct
   * values, so deriving it live re-ran that whole scan on every data change.
   * On a streaming grid (the trading-desk demo replaces its row array a couple
   * of times a second) that meant rebuilding a 10k-entry set + sort - and
   * re-keying the rendered value list - continuously for as long as the menu
   * sat open. The offered values are frozen for the life of the popover
   * instead, which is also what a spreadsheet's filter checklist does.
   * Filtering itself is unaffected: `valueFilters` matches live row values.
   *
   * The cache is a plain local, not `$state`, so writing it here can't feed
   * back into this derived.
   */
  // Stable identities for the closed-menu case, so the derives below don't hand
  // out a fresh empty array/set on every read.
  const EMPTY_FACETS: Array<string> = [];
  const EMPTY_FACET_SET: ReadonlySet<string> = new Set<string>();
  const EMPTY_FACET_ENTRIES: Array<{ value: string; count: number | null }> = [];
  let facetCache: {
    columnId: string;
    source: Array<string> | null;
    values: Array<string>;
    counts: Map<string, number>;
  } | null = null;
  const columnMenuFacetValues = $derived.by(function columnMenuFacetValues_d() {
    // The funnel popover drives via `filterMenuFor`; the column menu's Filter
    // tab drives via `columnMenuFor`. Support whichever is open.
    const columnId = filterMenuFor ?? columnMenuFor;
    if (!columnId) return EMPTY_FACETS;
    // Server-provided values land asynchronously, so they stay TRACKED and
    // re-snapshot when they arrive. Locally derived values are read untracked
    // so a live data tick can't retrigger the scan.
    const source = props.serverFilterValues
      ? (serverFacetValues[columnId] ?? null)
      : null;
    if (facetCache?.columnId === columnId && facetCache.source === source) {
      return facetCache.values;
    }
    const entries = untrack(() => facetEntriesForColumn(columnId));
    facetCache = {
      columnId,
      source,
      values: entries.map((e) => e.value),
      counts: new Map(
        entries.flatMap((e) => (e.count == null ? [] : [[e.value, e.count] as const])),
      ),
    };
    return facetCache.values;
  });

  // Drop the snapshot when the menu closes, so reopening the SAME column
  // re-scans and picks up whatever the data has become meanwhile. This has to
  // be an effect rather than a branch in the derived above: the derived is
  // lazy, and nothing reads it while the menu is shut.
  $effect(() => {
    if (!(filterMenuFor ?? columnMenuFor)) facetCache = null;
  });

  const columnMenuVisibleFacets = $derived.by(function columnMenuVisibleFacets_d() {
    const query = columnMenuSearch.trim().toLowerCase();
    if (!query) return columnMenuFacetValues;
    return columnMenuFacetValues.filter((value) =>
      value.toLowerCase().includes(query),
    );
  });

  /** Visible facets as listbox options ((Blanks) label for the empty value). */
  const columnMenuFacetOptions = $derived.by(function columnMenuFacetOptions_d() {
    // Reading the values first materializes the snapshot (and its counts).
    const values = columnMenuVisibleFacets;
    const counts = facetCache?.counts;
    return values.map((value) => {
      const count = counts?.get(value);
      return {
        value,
        label: value === "" ? "(Blanks)" : value,
        // How many rows this value would keep, given the other columns'
        // filters. Absent in server-values mode, where the grid never sees
        // the rows behind the list.
        hint: count == null ? undefined : String(count),
      };
    });
  });

  /**
   * Checked facets for the open menu. An ABSENT `valueFilters` entry means
   * "everything checked", so that case materializes the set once here rather
   * than every consumer re-deriving it.
   */
  const columnMenuSelectedFacets = $derived.by(function columnMenuSelectedFacets_d() {
    const columnId = filterMenuFor ?? columnMenuFor;
    if (!columnId) return EMPTY_FACET_SET;
    return valueFilters[columnId] ?? new Set(columnMenuFacetValues);
  });

  /**
   * The offered values, in their own derived so the QUERY does not re-run the
   * scan. It used to sit in `inSuggestValues` beside the `inSuggestQuery`
   * read, so every keystroke in a chip input rebuilt the distinct-value set -
   * and once the scan started narrowing itself against the other columns'
   * filters, every keystroke ran the filter pipeline too. Split out, it
   * re-runs only when the dropdown moves to another column.
   */
  const inSuggestEntries = $derived.by(function inSuggestEntries_d() {
    const columnId = inSuggestFor;
    if (!columnId) return EMPTY_FACET_ENTRIES;
    return untrack(() => facetEntriesForColumn(columnId));
  });

  // Distinct values offered in the `in` / `notIn` suggestions dropdown for the
  // active chip input, narrowed by whatever the user has typed. Uncapped - the
  // dropdown windows its rows, so a high-cardinality column costs a list of
  // strings, not thousands of nodes.
  const inSuggestValues = $derived.by(function inSuggestValues_d() {
    const query = inSuggestQuery.trim().toLowerCase();
    const all = inSuggestEntries;
    return (
      query ? all.filter((e) => e.value.toLowerCase().includes(query)) : all
    ).map((e) => e.value);
  });

  /** `in` / `notIn` suggestions as listbox options. */
  const inSuggestOptions = $derived.by(function inSuggestOptions_d() {
    const query = inSuggestQuery.trim().toLowerCase();
    const shown = query
      ? inSuggestEntries.filter((e) => e.value.toLowerCase().includes(query))
      : inSuggestEntries;
    return shown.map((e) => ({
      value: e.value,
      label: e.value === "" ? "(Blanks)" : e.value,
      // Same match count the menu's checklist shows.
      hint: e.count == null ? undefined : String(e.count),
    }));
  });









  // Fire onApiReady exactly once when the grid is first ready. Wrapping in
  // an effect that tracks `props.onApiReady` was racy - every parent render
  // creates a new inline arrow, the effect re-fired, and any synchronous
  // state mutation inside the callback (e.g. `api.setGroupBy(...)`) created
  // an infinite update loop. Now it's a true mount-once notification.
  let apiNotified = false;
  // Memoized: `buildApi()` builds a fresh object each call, and a feature pack
  // that keys per-grid state on the api (a WeakMap in @svgrid/enterprise) needs
  // the object the consumer received and the object a command handler sees to
  // be the same one. Every method reads through `ctx`, so one instance stays
  // correct for the life of the grid.
  let apiInstance: ReturnType<typeof buildApi> | null = null;
  function api() {
    if (!apiInstance) apiInstance = buildApi();
    return apiInstance;
  }
  $effect(() => {
    if (apiNotified) return;
    const cb = props.onApiReady;
    if (!cb) return;
    apiNotified = true;
    cb(api());
  });

  const ctx = {
    get props() { return props; },
    get advancedKeep() { return advancedKeep; },
    get optionOverrides() { return optionOverrides; },
    set optionOverrides(v) { optionOverrides = v as never; },
    get editingEnabled() { return editingEnabled; },
    get paginationEnabled() { return paginationEnabled; },
    get groupingControlsEnabled() { return groupingControlsEnabled; },
    get globalFilter() { return globalFilter; },
    get anyFilterActive() { return anyFilterActive; },
    set globalFilter(v) { globalFilter = v as never; },
    get scrollContainer() { return scrollContainer; },
    set scrollContainer(v) { scrollContainer = v as never; },
    get gridRootEl() { return gridRootEl; },
    set gridRootEl(v) { gridRootEl = v as never; },
    get filterRowValues() { return filterRowValues; },
    set filterRowValues(v) { filterRowValues = v as never; },
    get filterMenuValues() { return filterMenuValues; },
    set filterMenuValues(v) { filterMenuValues = v as never; },
    get customFilterValues() { return customFilterValues; },
    set customFilterValues(v) { customFilterValues = v as never; },
    get advancedFilter() { return advancedFilter; },
    set advancedFilter(v) { advancedFilter = v as never; },
    get readerFilter() { return readerFilter; },
    set readerFilter(v) { readerFilter = v as never; },
    get verticalScrollbarEl() { return verticalScrollbarEl; },
    set verticalScrollbarEl(v) { verticalScrollbarEl = v as never; },
    get horizontalScrollbarEl() { return horizontalScrollbarEl; },
    set horizontalScrollbarEl(v) { horizontalScrollbarEl = v as never; },
    get scrollVersion() { return scrollVersion; },
    set scrollVersion(v) { scrollVersion = v as never; },
    get viewportVersion() { return viewportVersion; },
    set viewportVersion(v) { viewportVersion = v as never; },
    get pendingScrollTop() { return pendingScrollTop; },
    set pendingScrollTop(v) { pendingScrollTop = v as never; },
    get pendingScrollLeft() { return pendingScrollLeft; },
    set pendingScrollLeft(v) { pendingScrollLeft = v as never; },
    get scrollSyncRaf() { return scrollSyncRaf; },
    set scrollSyncRaf(v) { scrollSyncRaf = v as never; },
    get selectionRange() { return selectionRange; },
    set selectionRange(v) { selectionRange = v as never; },
    get selectionRanges() { return selectionRanges; },
    set selectionRanges(v) { selectionRanges = v as never; },
    get isDraggingSelection() { return isDraggingSelection; },
    set isDraggingSelection(v) { isDraggingSelection = v as never; },
    get fillDrag() { return fillDrag; },
    set fillDrag(v) { fillDrag = v as never; },
    get moveDrag() { return moveDrag; },
    set moveDrag(v) { moveDrag = v as never; },
    get moveGrabHover() { return moveGrabHover; },
    set moveGrabHover(v) { moveGrabHover = v as never; },
    get activeAtPointerDown() { return activeAtPointerDown; },
    set activeAtPointerDown(v) { activeAtPointerDown = v as never; },
    get editingCell() { return editingCell; },
    set editingCell(v) { editingCell = v as never; },
    get fullRowEdit() { return fullRowEdit; },
    set fullRowEdit(v) { fullRowEdit = v as never; },
    get editedCellValues() { return editedCellValues; },
    set editedCellValues(v) { editedCellValues = v as never; },
    get UNDO_LIMIT() { return UNDO_LIMIT; },
    get history() { return history; },
    set history(v) { history = v as never; },
    get historyPtr() { return historyPtr; },
    set historyPtr(v) { historyPtr = v as never; },
    get historyGroupId() { return historyGroupId; },
    set historyGroupId(v) { historyGroupId = v as never; },
    get historyTag() { return historyTag; },
    set historyTag(v) { historyTag = v; },
    get historyVersion() { return historyVersion; },
    set historyVersion(v) { historyVersion = v as never; },
    get tooltip() { return tooltip; },
    set tooltip(v) { tooltip = v as never; },
    get tooltipTimer() { return tooltipTimer; },
    set tooltipTimer(v) { tooltipTimer = v as never; },
    get showTooltipFor() { return showTooltipFor; },
    get hideTooltip() { return hideTooltip; },
    get findOpen() { return findOpen; },
    set findOpen(v) { findOpen = v as never; },
    get findQuery() { return findQuery; },
    set findQuery(v) { findQuery = v as never; },
    get findHitIndex() { return findHitIndex; },
    set findHitIndex(v) { findHitIndex = v as never; },
    get findHits() { return findHits; },
    get theadEl() { return theadEl; },
    set theadEl(v) { theadEl = v as never; },
    get headerHeight() { return headerHeight; },
    set headerHeight(v) { headerHeight = v as never; },
    get editorSelectAll() { return editorSelectAll; },
    set editorSelectAll(v) { editorSelectAll = v as never; },
    get columnWidths() { return columnWidths; },
    get collapsedColumns() { return collapsedColumns; },
    get mergeIndex() { return mergeIndex; },
    get merges() { return merges; },
    get flexRows() { return flexRows; },
    get flexLayoutActive() { return flexLayoutActive; },
    get setColumnCollapsed() { return setColumnCollapsed; },
    set columnWidths(v) { columnWidths = v as never; },
    get MIN_COLUMN_WIDTH() { return MIN_COLUMN_WIDTH; },
    get columnPinning() { return columnPinning; },
    set columnPinning(v) { columnPinning = v as never; },
    get effectivePinning() { return effectivePinning; },
    get isNarrowResponsive() { return isNarrowResponsive; },
    get columnVirtualizerVersion() { return columnVirtualizerVersion; },
    set columnVirtualizerVersion(v) { columnVirtualizerVersion = v as never; },
    get gridStateVersion() { return gridStateVersion; },
    get dataStateVersion() { return dataStateVersion; },
    set gridStateVersion(v) { gridStateVersion = v as never; },
    get selectionColumnWidth() { return selectionColumnWidth; },
    get detailToggleColumnWidth() { return detailToggleColumnWidth; },
    get detailToggleColumnLeft() { return detailToggleColumnLeft; },
    get showDetailToggleEffective() { return showDetailToggleEffective; },
    get systemColumnsWidth() { return systemColumnsWidth; },
    get detailToggleOf() { return detailToggleOf; },
    get rowNumberColumnWidth() { return rowNumberColumnWidth; },
    get showRowNumbersEffective() { return showRowNumbersEffective; },
    get filterOperatorOptions() { return filterOperatorOptions; },
    get TEXT_OPERATORS() { return TEXT_OPERATORS; },
    get NUMBER_OPERATORS() { return NUMBER_OPERATORS; },
    get DATE_OPERATORS() { return DATE_OPERATORS; },
    get CHECKBOX_OPERATORS() { return CHECKBOX_OPERATORS; },
    get columnMenuFor() { return columnMenuFor; },
    get columnMenuTab() { return columnMenuTab; },
    set columnMenuTab(v) { columnMenuTab = v as never; },
    set columnMenuFor(v) { columnMenuFor = v as never; },
    get columnMenuPos() { return columnMenuPos; },
    set columnMenuPos(v) { columnMenuPos = v as never; },
    get columnMenuSearch() { return columnMenuSearch; },
    set columnMenuSearch(v) { columnMenuSearch = v as never; },
    get filterMenuFor() { return filterMenuFor; },
    set filterMenuFor(v) { filterMenuFor = v as never; },
    get filterMenuPos() { return filterMenuPos; },
    set filterMenuPos(v) { filterMenuPos = v as never; },
    get operatorMenuFor() { return operatorMenuFor; },
    set operatorMenuFor(v) { operatorMenuFor = v as never; },
    get operatorMenuPos() { return operatorMenuPos; },
    set operatorMenuPos(v) { operatorMenuPos = v as never; },
    get inSuggestFor() { return inSuggestFor; },
    set inSuggestFor(v) { inSuggestFor = v as never; },
    get inSuggestPos() { return inSuggestPos; },
    set inSuggestPos(v) { inSuggestPos = v as never; },
    get inSuggestQuery() { return inSuggestQuery; },
    set inSuggestQuery(v) { inSuggestQuery = v as never; },
    get inSuggestValues() { return inSuggestValues; },
    get inSuggestOptions() { return inSuggestOptions; },
    get facetValuesForColumn() { return facetValuesForColumn; },
    get chooseColumnsPos() { return chooseColumnsPos; },
    set chooseColumnsPos(v) { chooseColumnsPos = v as never; },
    get contextMenuFor() { return contextMenuFor; },
    set contextMenuFor(v) { contextMenuFor = v as never; },
    get contextMenuPos() { return contextMenuPos; },
    set contextMenuPos(v) { contextMenuPos = v as never; },
    get noteOverrides() { return noteOverrides; },
    set noteOverrides(v) { noteOverrides = v as never; },
    get commentEditFor() { return commentEditFor; },
    set commentEditFor(v) { commentEditFor = v as never; },
    get commentDraft() { return commentDraft; },
    set commentDraft(v) { commentDraft = v as never; },
    get valueFilters() { return valueFilters; },
    set valueFilters(v) { valueFilters = v as never; },
    get viewportWidth() { return viewportWidth; },
    get viewportHeight() { return viewportHeight; },
    get scrollMetrics() { return scrollMetrics; },
    get applyKnownScrollPosition() { return applyKnownScrollPosition; },
    get hasVerticalOverflow() { return hasVerticalOverflow; },
    get showGlobalFilterEffective() { return showGlobalFilterEffective; },
    get showFilterRowEffective() { return showFilterRowEffective; },
    get showColumnFiltersEffective() { return showColumnFiltersEffective; },
    get showRowSelectionEffective() { return showRowSelectionEffective; },
    get rowSummariesEnabled() { return rowSummariesEnabled; },
    get enableCellSelectionEffective() { return enableCellSelectionEffective; },
    get moveCellsEffective() { return moveCellsEffective; },
    get flushScheduledScrollSync() { return flushScheduledScrollSync; },
    get scheduleScrollSync() { return scheduleScrollSync; },
    get syncScrollNow() { return syncScrollNow; },
    get internalData() { return internalData; },
    set internalData(v) { setInternalData(v as never); },
    get internalColumns() { return internalColumns; },
    set internalColumns(v) { internalColumns = v as never; },
    get hiddenColumns() { return hiddenColumns; },
    set hiddenColumns(v) { hiddenColumns = v as never; },
    get declaredHiddenColumns() { return declaredHiddenColumns; },
    get toggleColumnGroup() { return toggleColumnGroup; },
    get isColumnGroupCollapsed() { return isColumnGroupCollapsed; },
    get externalSortEnabled() { return externalSortEnabled || (!!rawProps.rowModel && props.externalSort === true); },
    get externalFilterEnabled() { return externalFilterOn(); },
    get passthroughSortedRowModel() { return passthroughSortedRowModel; },
    get resolveEffectiveFeatures() { return resolveEffectiveFeatures; },
    get grid() { return grid; },
    get userColumnOrder() { return userColumnOrder; },
    set userColumnOrder(v) { userColumnOrder = v as never; },
    get lastSeededOrder() { return lastSeededOrder; },
    set lastSeededOrder(v) { lastSeededOrder = v as never; },
    get allColumns() { return allColumns; },
    get headerGroups() { return headerGroups; },
    get groupHeaderRows() { return groupHeaderRows; },
    get groupHeaderRowsWindowed() { return groupHeaderRowsWindowed; },
    get pinnedOffsets() { return pinnedOffsets; },
    get cellPinStyle() { return cellPinStyle; },
    get isColumnPinned() { return isColumnPinned; },
    get colDragId() { return colDragId; },
    set colDragId(v) { colDragId = v as never; },
    get colDropOnId() { return colDropOnId; },
    set colDropOnId(v) { colDropOnId = v as never; },
    get colDropSide() { return colDropSide; },
    set colDropSide(v) { colDropSide = v as never; },
    get rowDragActive() { return rowDragActive; },
    set rowDragActive(v) { rowDragActive = v as never; },
    get rowDropIndex() { return rowDropIndex; },
    set rowDropIndex(v) { rowDropIndex = v as never; },
    get rowDropSide() { return rowDropSide; },
    set rowDropSide(v) { rowDropSide = v as never; },
    get onRowDragStart() { return onRowDragStart; },
    get onRowDragOver() { return onRowDragOver; },
    get onRowDragLeave() { return onRowDragLeave; },
    get onRowDrop() { return onRowDrop; },
    get onRowsContainerDragOver() { return onRowsContainerDragOver; },
    get onRowsContainerDrop() { return onRowsContainerDrop; },
    get onRowDragEnd() { return onRowDragEnd; },
    get onRowPointerDown() { return onRowPointerDown; },
    get broadcastAlignedScroll() { return broadcastAlignedScroll; },
    get getCurrentColumnOrder() { return getCurrentColumnOrder; },
    get emitColumnOrder() { return emitColumnOrder; },
    get setColumnOrderInternal() { return setColumnOrderInternal; },
    get moveColumnsByUser() { return moveColumnsByUser; },
    get applyColumnDrop() { return applyColumnDrop; },
    get onColumnHeaderDragStart() { return onColumnHeaderDragStart; },
    get onColumnHeaderDragOver() { return onColumnHeaderDragOver; },
    get onColumnHeaderDragLeave() { return onColumnHeaderDragLeave; },
    get onColumnHeaderDrop() { return onColumnHeaderDrop; },
    get onColumnHeaderDragEnd() { return onColumnHeaderDragEnd; },
    get pinColumnLeft() { return pinColumnLeft; },
    get pinColumnRight() { return pinColumnRight; },
    get unpinColumn() { return unpinColumn; },
    get getColumnBaseValue() { return getColumnBaseValue; },
    get hasConditionalFormats() { return hasConditionalFormats; },
    get conditionalColumnStats() { return conditionalColumnStats; },
    get conditionalFormatting() { return conditionalFormatting; },
    get cellConditionalFormat() { return cellConditionalFormat; },
    get isGroupRow() { return isGroupRow; },
    get isCellEditable() { return isCellEditable; },
    get isCellEditableAt() { return isCellEditableAt; },
    get sortDirectionByColumn() { return sortDirectionByColumn; },
    get groupingColumns() { return groupingColumns; },
    get groupDisplayMode() { return groupDisplayMode; },
    get groupColumnMode() { return groupColumnMode; },
    get autoGroupCell() { return autoGroupCell; },
    get paginationState() { return paginationState; },
    get externalPaginationEnabled() { return externalPaginationEnabled; },
    get paginationTotalRows() { return paginationTotalRows; },
    get paginationPageIndex() { return paginationPageIndex; },
    get paginationPageSize() { return paginationPageSize; },
    get getRowColumnValue() { return getRowColumnValue; },
    get allRowsBeforePagination() { return allRowsBeforePagination; },
    get allRows() { return allRows; },
    get rowSelectionState() { return rowSelectionState; },
    get selectionBarOn() { return selectionBarOn; },
    get selectionBarActions() { return selectionBarActions; },
    get selectionBarPosition() { return selectionBarPosition; },
    get selectionBarMaxVisible() { return selectionBarMaxVisible; },
    get selectionBarHideClear() { return selectionBarHideClear; },
    get selectionBarTarget() { return selectionBarTarget; },
    get selectionBarCount() { return selectionBarCount; },
    get selectionBarVisible() { return selectionBarVisible; },
    get lastCellRangeSerialized() { return lastCellRangeSerialized; },
    set lastCellRangeSerialized(v) { lastCellRangeSerialized = v as never; },
    get statusBarEnabled() { return statusBarEnabled; },
    get statusBarAggregates() { return statusBarAggregates; },
    get statusBarStats() { return statusBarStats; },
    get toolPanelOpen() { return toolPanelOpen; },
    set toolPanelOpen(v) { toolPanelOpen = v as never; },
    get toolPanelTab() { return toolPanelTab; },
    set toolPanelTab(v) { toolPanelTab = v as never; },
    get toolPanelEnabled() { return toolPanelEnabled; },
    get toolPanelColumns() { return toolPanelColumns; },
    get toolPanelHeaderLabel() { return toolPanelHeaderLabel; },
    get toggleColumnVisibleInPanel() { return toggleColumnVisibleInPanel; },
    get moveColumnInPanel() { return moveColumnInPanel; },
    // ---- Localized chrome strings ----
    get messages() { return gridMessages; },
    /** The raw `localization.text` map, for the lazy chart panel's own strings. */
    get localizationText() { return props.localization?.text; },
    // ---- In-grid pivot mode ----
    get pivotConfig() { return pivotConfig; },
    get pivotActive() { return pivotActive; },
    get pivotResult() { return pivotResult; },
    get pivotModeOn() { return pivotModeOn; },
    get hasPivotEngine() { return hasPivotEngine(); },
    togglePivotMode,
    // ---- Integrated charting ----
    get chartingEnabled() { return chartingEnabled; },
    get chartingConfig() { return chartingConfig; },
    get chartCfg() { return chartCfg; },
    get chartIsCustom() { return chartIsCustom; },
    get chartPanelOpen() { return chartPanelOpen; },
    set chartPanelOpen(v) { chartPanelOpen = v as never; },
    get chartType() { return chartType; },
    set chartType(v) { activeChart.type = v as never; },
    get chartReduce() { return chartReduce; },
    set chartReduce(v) { activeChart.reduce = v as never; },
    get chartDimensionId() { return effectiveChartDimensionId; },
    set chartDimensionId(v) { activeChart.dimensionId = v as never; },
    get chartMeasureId() { return effectiveChartMeasureId; },
    set chartMeasureId(v) { activeChart.measureId = v as never; },
    get chartSeriesId() { return effectiveChartSeriesId; },
    set chartSeriesId(v) { activeChart.seriesId = v as never; },
    get chartStacked() { return effectiveChartStacked; },
    set chartStacked(v) { activeChart.stacked = v as never; },
    get chartDataLabels() { return effectiveChartDataLabels; },
    set chartDataLabels(v) { activeChart.dataLabels = v as never; },
    get chartLogScale() { return effectiveChartLogScale; },
    set chartLogScale(v) { activeChart.logScale = v as never; },
    get chartTimeAxis() { return effectiveChartTimeAxis; },
    set chartTimeAxis(v) { activeChart.timeAxis = v as never; },
    get chartBucket() { return chartBucket; },
    set chartBucket(v) { activeChart.bucket = v as never; },
    get chartBins() { return chartBins; },
    set chartBins(v) { activeChart.bins = v as never; },
    get chartFunnelShape() { return chartFunnelShape; },
    set chartFunnelShape(v) { activeChart.funnelShape = v as never; },
    get chartCandleStyle() { return chartCandleStyle; },
    set chartCandleStyle(v) { activeChart.candleStyle = v as never; },
    get chartFormat() { return activeChart.format; },
    set chartFormat(v) { activeChart.format = v as never; },
    get chartFrozen() { return activeChart.frozen; },
    get chartIsOhlc() { return chartIsOhlc; },
    get chartOhlc() { return effectiveChartOhlc; },
    set chartOhlc(v) { activeChart.ohlc = v as never; },
    get chartOhlcDateId() { return effectiveChartOhlcDateId; },
    get chartIndicators() { return chartIndicators; },
    set chartIndicators(v) { activeChart.indicators = v as never; },
    get chartIndicatorPanes() { return chartIndicatorPanes; },
    get chartZoom() { return activeChart.zoom; },
    // The panel keeps one chart component across tabs, so "tabs share a
    // window" is simply every tab carrying the same window: a zoom on one is
    // written to all, and switching tabs hands the component the same value.
    set chartZoom(v) {
      if (chartCfg?.syncTabs) for (const c of charts) c.zoom = v as never;
      else activeChart.zoom = v as never;
    },
    get chartValueFormat() { return effectiveChartValueFormat ?? "number"; },
    set chartValueFormat(v) { activeChart.valueFormat = v as never; },
    get chartDimensionIsDate() { return chartDimensionIsDate; },
    get chartSize() { return chartSize; },
    set chartSize(v) { chartSize = v as never; },
    get chartFloating() { return chartFloating; },
    set chartFloating(v) { chartFloating = v as never; },
    get chartMaximized() { return chartMaximized; },
    set chartMaximized(v) { chartMaximized = v as never; },
    get chartFloatRect() { return chartFloatRect; },
    set chartFloatRect(v) { chartFloatRect = v as never; },
    get chartableColumns() { return chartableColumns; },
    get chartSpec() { return chartSpec; },
    applyChartCrossFilter,
    clearChartCrossFilter,
    // Multiple charts (tab strip)
    get charts() { return charts.map((c) => ({ id: c.id, title: c.title })); },
    get activeChartIndex() { return Math.min(activeChartIndex, charts.length - 1); },
    set activeChartIndex(v) { activeChartIndex = Math.max(0, Math.min(charts.length - 1, v as number)); },
    addChart() {
      const next = makeChart(`Chart ${charts.length + 1}`);
      if (chartCfg?.syncTabs) next.zoom = activeChart.zoom;
      charts = [...charts, next];
      activeChartIndex = charts.length - 1;
      chartCfg?.onChartCreated?.({ index: activeChartIndex, title: next.title, type: next.type, spec: null });
    },
    /** Unlink the active chart from the grid: it keeps the spec it has now. */
    freezeChart() {
      const spec = chartSpec;
      if (!spec) return;
      activeChart.frozen = { spec: JSON.parse(JSON.stringify(spec)) as ChartSpec, at: new Date().toISOString() };
    },
    /** Link the active chart back to the grid's rows. */
    unfreezeChart() {
      activeChart.frozen = null;
    },
    removeChart(index?: number) {
      if (charts.length <= 1) return;
      const idx = index ?? activeChartIndex;
      charts = charts.filter((_, k) => k !== idx);
      if (activeChartIndex >= charts.length) activeChartIndex = charts.length - 1;
    },
    renameChart(index: number, title: string) {
      const c = charts[index];
      if (c) c.title = title;
    },
    getChartsState() {
      return charts.map(tabToState);
    },
    applyChartsState(list: ReadonlyArray<Record<string, unknown>>, active?: number) {
      const restored = list.map(tabFromState);
      charts = restored.length ? restored : [makeChart("Chart 1")];
      activeChartIndex = Math.max(0, Math.min(charts.length - 1, active ?? 0));
    },
    // ---- Saved charts ----
    get savedCharts() { return savedCharts; },
    /** Keep the active tab's configuration under a name (replacing a same-named one). */
    saveChart(name: string) {
      const entry: SavedChartEntry = { name, savedAt: new Date().toISOString(), tab: tabToState(activeChart) };
      savedCharts = [...savedCharts.filter((s) => s.name !== name), entry];
    },
    /** Apply a saved chart to the active tab; the tab keeps its id and title. */
    applySavedChart(name: string): boolean {
      const entry = savedCharts.find((s) => s.name === name);
      if (!entry) return false;
      const { id: _id, title: _title, ...rest } = tabFromState(entry.tab, activeChartIndex);
      Object.assign(activeChart, rest);
      return true;
    },
    removeSavedChart(name: string) {
      savedCharts = savedCharts.filter((s) => s.name !== name);
    },
    getSavedCharts() {
      return savedCharts.map((s) => ({ ...s, tab: { ...s.tab } }));
    },
    applySavedCharts(list: ReadonlyArray<Record<string, unknown>>) {
      savedCharts = list
        .filter((s) => typeof s?.name === "string" && s.tab && typeof s.tab === "object")
        .map((s) => ({ name: s.name as string, savedAt: String(s.savedAt ?? ""), tab: s.tab as Record<string, unknown> }));
    },
    get chartCrossFilterable() { return chartCrossFilterable; },
    get chartOrientation() { return effectiveChartOrientation; },
    set chartOrientation(v) { activeChart.orientation = v as never; },
    get chartStacked100() { return effectiveChartStacked100; },
    set chartStacked100(v) { activeChart.stacked100 = v as never; },
    get chartDonut() { return effectiveChartDonut; },
    set chartDonut(v) { activeChart.donut = v as never; },
    get chartPalette() { return effectiveChartPalette; },
    set chartPalette(v) { activeChart.palette = v as never; },
    get chartMeasure2Id() { return activeChart.measure2Id; },
    set chartMeasure2Id(v) { activeChart.measure2Id = v as never; },
    get effectiveChartMeasure2Id() { return effectiveChartMeasure2Id; },
    get chartAiHandler() { return chartAiHandler; },
    set chartAiHandler(v) { chartAiHandler = v as never; },
    get chartExplainHandler() { return chartExplainHandler; },
    set chartExplainHandler(v) { chartExplainHandler = v as never; },
    applyChartConfig(config: {
      open?: boolean;
      type?: ChartType;
      dimension?: string | null;
      series?: string | null;
      measure?: string | null;
      reduce?: ChartReducer;
      stacked?: boolean;
      dataLabels?: boolean;
      logScale?: boolean;
      timeAxis?: boolean;
      valueFormat?: ChartValueFormat;
      bucket?: ChartTimeBucket | null;
      bins?: number | null;
      funnelShape?: "trapezoid" | "pyramid" | "cone" | null;
      candleStyle?: "classic" | "hollow" | "heikin-ashi" | null;
      /** Second measure: scatter Y, range high end, bullet target. */
      measure2?: string | null;
      /** Candlestick / OHLC price columns (ids or fields). */
      ohlc?: { open?: string | null; high?: string | null; low?: string | null; close?: string | null; volume?: string | null } | null;
      /** Indicators: panes (volume, rsi, macd, stochastic, atr, obv) and
       *  overlays (sma, ema, bb, vwap). */
      indicators?: ChartPanelIndicator[];
      /** The builder's format (titles, axes, legend, series style); `null` resets it. */
      format?: ChartFormatState | null;
      /** Unlink the chart from the grid (true) or link it back (false). */
      frozen?: boolean;
      /** A saved chart's name: applied to the active tab first, then the
       *  other keys on top. */
      saved?: string;
    }) {
      if (config.saved) this.applySavedChart(config.saved);
      const cols = [...chartableColumns.dims, ...chartableColumns.measures];
      const resolve = (v: string | null | undefined): string | null => {
        if (v == null) return null;
        const byId = cols.find((c) => c.id === v);
        if (byId) return byId.id;
        const byField = cols.find((c) => c.field === v);
        return byField ? byField.id : v;
      };
      if (config.open !== false) chartPanelOpen = true;
      if (config.type) activeChart.type = config.type;
      if ("dimension" in config) activeChart.dimensionId = resolve(config.dimension);
      if ("series" in config) activeChart.seriesId = config.series == null ? null : resolve(config.series);
      if ("measure" in config) activeChart.measureId = resolve(config.measure);
      if (config.reduce) activeChart.reduce = config.reduce;
      if (typeof config.stacked === "boolean") activeChart.stacked = config.stacked;
      if (typeof config.dataLabels === "boolean") activeChart.dataLabels = config.dataLabels;
      if (typeof config.logScale === "boolean") activeChart.logScale = config.logScale;
      if (typeof config.timeAxis === "boolean") activeChart.timeAxis = config.timeAxis;
      if (config.valueFormat) activeChart.valueFormat = config.valueFormat;
      if ("bucket" in config) activeChart.bucket = config.bucket ?? null;
      if ("bins" in config) activeChart.bins = config.bins ?? null;
      if ("funnelShape" in config) activeChart.funnelShape = config.funnelShape ?? null;
      if ("candleStyle" in config) activeChart.candleStyle = config.candleStyle ?? null;
      if ("measure2" in config) activeChart.measure2Id = resolve(config.measure2);
      if ("ohlc" in config) {
        const o = config.ohlc;
        activeChart.ohlc = o
          ? { open: resolve(o.open), high: resolve(o.high), low: resolve(o.low), close: resolve(o.close), volume: resolve(o.volume) }
          : null;
      }
      if (config.indicators) activeChart.indicators = [...config.indicators];
      if ("format" in config) activeChart.format = config.format ?? null;
      if (config.frozen === false) activeChart.frozen = null;
      else if (config.frozen === true && !activeChart.frozen) {
        const spec = chartSpec;
        if (spec) activeChart.frozen = { spec: JSON.parse(JSON.stringify(spec)) as ChartSpec, at: new Date().toISOString() };
      }
    },
    get toggleGroupInPanel() { return toggleGroupInPanel; },
    get lastSortingSerialized() { return lastSortingSerialized; },
    set lastSortingSerialized(v) { lastSortingSerialized = v as never; },
    get lastFiltersSerialized() { return lastFiltersSerialized; },
    set lastFiltersSerialized(v) { lastFiltersSerialized = v as never; },
    get virtualizer() { return virtualizer; },
    get columnVirtualizer() { return columnVirtualizer; },
    get rowVirtualizationEnabled() { return rowVirtualizationEnabled; },
    get columnVirtualizationEnabled() { return columnVirtualizationEnabled; },
    get virtualRows() { return virtualRows; },
    get firstWholeRow() { return firstWholeRow; },
    get autoRowHeightOn() { return autoRowHeightOn; },
    /** Svelte action: measure this row and report its natural height. */
    get measureRowHeight() { return measureRowHeight; },
    /** A row's measured height, or undefined before it has been measured.
     *  The non-virtualized body reads this directly (it has no virtual item). */
    get measuredRowHeightPx() {
      autoRowHeightVersion;
      return (index: number): number | undefined => measuredRowHeights.get(index);
    },
    /** True when the `rowResize` prop is on and nothing overrides it. */
    get rowResizeOn() { return rowResizeOn; },
    get frozenRowCount() { return frozenRowCount; },
    get frozenRowList() { return frozenRowList; },
    get frozenBandHeight() { return frozenBandHeight; },
    get frozenRowTop() { return frozenRowTop; },
    get stickyGroupRows() { return stickyGroupRows; },
    get stickyTopOfRow() { return stickyTopOfRow; },
    /** Record the height the user dragged a row to. */
    get setRowResizeHeight() { return setRowResizeHeight; },
    get isRowCollapsed() { return isRowCollapsed; },
    get setRowCollapsed() { return setRowCollapsed; },
    get resizeRowByUser() { return resizeRowByUser; },
    get resizeColumnByUser() { return resizeColumnByUser; },
    get autosizeColumnByUser() { return autosizeColumnByUser; },
    /** A row's dragged height, or undefined when it has not been resized. */
    get rowResizeHeightPx() {
      rowResizeVersion;
      return rowResizeHeightPx;
    },
    /** The height row i is drawn at: dragged, measured, detail, declared or default. */
    get rowSizePxOf() {
      rowResizeVersion;
      autoRowHeightVersion;
      return rowSizePxOf;
    },
    get virtualRowTotalSize() { return virtualRowTotalSize; },
    get virtualRowStart() { return virtualRowStart; },
    get virtualRowEnd() { return virtualRowEnd; },
    get virtualRowBottomSpacer() { return virtualRowBottomSpacer; },
    get rowDomTotalSize() { return rowDomTotalSize; },
    get rowScrollScalingActive() { return rowScrollScalingActive; },
    get rowTopSpacer() { return rowTopSpacer; },
    get rowBottomSpacer() { return rowBottomSpacer; },
    get domToLogicalRowOffset() { return domToLogicalRowOffset; },
    get logicalToDomRowOffset() { return logicalToDomRowOffset; },
    get virtualColumns() { return virtualColumns; },
    get virtualColumnTotalSize() { return virtualColumnTotalSize; },
    get renderedColumnItems() { return renderedColumnItems; },
    get hasRenderedColumn() { return hasRenderedColumn; },
    get renderedColumns() { return renderedColumns; },
    get renderedColumnRuns() { return renderedColumnRuns; },
    get columnRunOf() { return columnRunOf; },
    get totalColumnWidth() { return totalColumnWidth; },
    get hasHorizontalOverflow() { return hasHorizontalOverflow; },
    get columnWindowStart() { return columnWindowStart; },
    get columnWindowEnd() { return columnWindowEnd; },
    get columnWindowRightSpacer() { return columnWindowRightSpacer; },
    get activeCell() { return activeCell; },
    get activeDescendantId() { return activeDescendantId; },
    get gridDomId() { return gridDomId; },
    get formatSummaryNumeric() { return formatSummaryNumeric; },
    get computeSummaries() { return computeSummaries; },
    get SUMMARY_DEFER_CELL_LIMIT() { return SUMMARY_DEFER_CELL_LIMIT; },
    get summaryByColumn() { return summaryByColumn; },
    get hasMeasured() { return hasMeasured; },
    set hasMeasured(v) { hasMeasured = v as never; },
    get scrollBottomArmed() { return scrollBottomArmed; },
    set scrollBottomArmed(v) { scrollBottomArmed = v as never; },
    get onBodyScroll() { return onBodyScroll; },
    get computeRowClass() { return computeRowClass; },
    get computeCellClass() { return computeCellClass; },
    get computeCellTooltip() { return computeCellTooltip; },
    get computeCellValidity() { return computeCellValidity; },
    get computeCellNote() { return computeCellNote; },
    get getCellDisplayValue() { return getCellDisplayValue; },
    get getColumnAlign() { return getColumnAlign; },
    get editorOptionsCache() { return editorOptionsCache; },
    get asyncEditorOptions() { return asyncEditorOptions; },
    set asyncEditorOptions(v) { asyncEditorOptions = v as never; },
    get asyncEditorOptionsPending() { return asyncEditorOptionsPending; },
    get asyncEditorColumns() { return asyncEditorColumns; },
    get getColumnEditorOptions() { return getColumnEditorOptions; },
    get areEditorOptionsLoading() { return areEditorOptionsLoading; },
    get formatListCellValue() { return formatListCellValue; },
    get formatCellValue() { return formatCellValue; },
    get getPinnedCellValue() { return getPinnedCellValue; },
    get formatPinnedValue() { return formatPinnedValue; },
    get computePinnedCellClass() { return computePinnedCellClass; },
    get isRowSelected() { return isRowSelected; },
    get toggleRowSelectionById() { return toggleRowSelectionById; },
    get headerSelectionState() { return headerSelectionState; },
    get visibleRowRange() { return visibleRowRange; },
    placeholderStateOf,
    /** Retry a failed placeholder row. No-op without `onRetryRow`. */
    retryRow(row: Row<TData>) {
      props.onRetryRow?.(row.original, row.index);
    },
    get toggleSelectAllRows() { return toggleSelectAllRows; },
    get setSelectAllRows() { return setSelectAllRows; },
    get userHasActivatedCell() { return userHasActivatedCell; },
    set userHasActivatedCell(v) { userHasActivatedCell = v as never; },
    get tabRunOrigin() { return tabRunOrigin; },
    set tabRunOrigin(v) { tabRunOrigin = v; },
    get setActiveCell() { return setActiveCell; },
    get scrollActiveCellIntoView() { return scrollActiveCellIntoView; },
    get getColumnBaseWidth() { return getColumnBaseWidth; },
    get fittedColumnWidths() { return fittedColumnWidths; },
    get getColumnWidth() { return getColumnWidth; },
    get setSelection() { return setSelection; },
    get extendSelection() { return extendSelection; },
    get isCellInSelectedRange() { return isCellInSelectedRange; },
    get getCellRangeEdges() { return getCellRangeEdges; },
    get activeRangeRect() { return activeRangeRect; },
    get cellSelectionState() { return cellSelectionState; },
    get getSelectionRects() { return getSelectionRects; },
    get fillHandleCell() { return fillHandleCell; },
    get isInFillPreview() { return isInFillPreview; },
    get dragPreviewRect() { return dragPreviewRect; },
    get fillMarqueeEdges() { return fillMarqueeEdges; },
    get findColumnById() { return findColumnById; },
    /**
     * Whether this column may be resized by the user, from its
     * `ColumnDef.resizable`. Defaults to true, so a column only opts out by
     * saying so; the grid-wide `columnResize` prop gates all of them above
     * this. Used by the resize action and by the column menu's Autosize item.
     */
    columnResizable(columnId: string): boolean {
      return findColumnById(columnId)?.columnDef?.resizable !== false;
    },
    get readCellRaw() { return readCellRaw; },
    get writeCellRaw() { return writeCellRaw; },
    get writeCellsRaw() { return writeCellsRaw; },
    get applyFillPattern() { return applyFillPattern; },
    get clearSelectedCellValues() { return clearSelectedCellValues; },
    get startFillDrag() { return startFillDrag; },
    get onFillPointerMove() { return onFillPointerMove; },
    get onFillPointerUp() { return onFillPointerUp; },
    get fillDownToNeighbour() { return fillDownToNeighbour; },
    get fillHandlePressedTwice() { return fillHandlePressedTwice; },
    get isOnMoveGrabStrip() { return isOnMoveGrabStrip; },
    get startMoveDrag() { return startMoveDrag; },
    get onMovePointerMove() { return onMovePointerMove; },
    get onMovePointerUp() { return onMovePointerUp; },
    get trackEdgeScroll() { return trackEdgeScroll; },
    get stopEdgeScroll() { return stopEdgeScroll; },
    get applyMoveRange() { return applyMoveRange; },
    get moveDestRect() { return moveDestRect; },
    get toggleBooleanCell() { return toggleBooleanCell; },
    get onCellPointerDown() { return onCellPointerDown; },
    get onCellPointerEnter() { return onCellPointerEnter; },
    get endDragSelection() { return endDragSelection; },
    get onWindowPointerMove() { return onWindowPointerMove; },
    get onCellClick() { return onCellClick; },
    get emitCellDoubleClick() { return emitCellDoubleClick; },
    get copySelectionToClipboard() { return copySelectionToClipboard; },
    get cutSelectionToClipboard() { return cutSelectionToClipboard; },
    get pasteFromClipboard() { return pasteFromClipboard; },
    /** Paste this text at the selection, as Ctrl+V pastes the clipboard's: one history step. */
    get pasteText() { return applyPastedText; },
    get onGridPaste() { return onGridPaste; },
    get armPasteFallback() { return armPasteFallback; },
    get clearSelectedCells() { return clearSelectedCells; },
    get onCellDoubleClick() { return onCellDoubleClick; },
    get startEditingWithChar() { return startEditingWithChar; },
    get startEditing() { return startEditing; },
    get stopEditing() { return stopEditing; },
    get startFullRowEdit() { return startFullRowEdit; },
    get setFullRowDraft() { return setFullRowDraft; },
    get commitFullRowEdit() { return commitFullRowEdit; },
    get cancelFullRowEdit() { return cancelFullRowEdit; },
    get saveEditingCell() { return saveEditingCell; },
    get applyHistoryStep() { return applyHistoryStep; },
    get updateEditingCellValue() { return updateEditingCellValue; },
    get onEditorKeyDown() { return onEditorKeyDown; },
    get commitAndMoveByTab() { return commitAndMoveByTab; },
    get commitAndMoveByEnter() { return commitAndMoveByEnter; },
    get focusOnMount() { return focusOnMount; },
    get onHeaderSortClick() { return onHeaderSortClick; },
    get onGridKeyDown() { return onGridKeyDown; },
    get changePage() { return changePage; },
    get goToPage() { return goToPage; },
    get setPageSize() { return setPageSize; },
    get openContextMenu() { return openContextMenu; },
    get openActiveCellMenu() { return openActiveCellMenu; },
    get updateFilterRow() { return updateFilterRow; },
    get updateFilterOperator() { return updateFilterOperator; },
    get updateFilterMenuValue() { return updateFilterMenuValue; },
    get updateFilterMenuValueTo() { return updateFilterMenuValueTo; },
    get toggleCheckboxWithKeyboard() { return toggleCheckboxWithKeyboard; },
    get getColumnAccessorValue() { return getColumnAccessorValue; },
    get fallbackOperatorOption() { return fallbackOperatorOption; },
    get operatorOption() { return operatorOption; },
    get operatorsForColumn() { return operatorsForColumn; },
    get defaultOperatorFor() { return defaultOperatorFor; },
    get operatorLabelFor() { return operatorLabelFor; },
    get isColumnFiltered() { return isColumnFiltered; },
    get setCustomFilter() { return setCustomFilter; },
    get customFilterContext() { return customFilterContext; },
    get customFilterSlot() { return customFilterSlot; },
    get closeMenus() { return closeMenus; },
    get measureCanvas() { return measureCanvas; },
    set measureCanvas(v) { measureCanvas = v as never; },
    get measureText() { return measureText; },
    get autosizeColumn() { return autosizeColumn; },
    get autosizeAllColumns() { return autosizeAllColumns; },
    get resetColumns() { return resetColumns; },
    get openColumnMenu() { return openColumnMenu; },
    get openFilterMenu() { return openFilterMenu; },
    get openOperatorMenu() { return openOperatorMenu; },
    get openInSuggest() { return openInSuggest; },
    get closeInSuggest() { return closeInSuggest; },
    get addFilterToken() { return addFilterToken; },
    get removeFilterToken() { return removeFilterToken; },
    get toggleFilterToken() { return toggleFilterToken; },
    get setFilterTokens() { return setFilterTokens; },
    get isBucketableColumn() { return isBucketableColumn; },
    get buildBuckets() { return buildBuckets; },
    get isInBucket() { return isInBucket; },
    get facetBucketsByColumn() { return facetBucketsByColumn; },
    get scrollbarsDefined() { return scrollbarsDefined; },
    get serverFacetLoading() { return serverFacetLoading; },
    get columnMenuFacetValues() { return columnMenuFacetValues; },
    get columnMenuVisibleFacets() { return columnMenuVisibleFacets; },
    get columnMenuFacetOptions() { return columnMenuFacetOptions; },
    get columnMenuSelectedFacets() { return columnMenuSelectedFacets; },
    get clearColumnFilter() { return clearColumnFilter; },
    get onWindowKeydown() { return onWindowKeydown; },
    get columnDefMatchesId() { return columnDefMatchesId; },
    get buildApi() { return api; },
    get apiNotified() { return apiNotified; },
    set apiNotified(v) { apiNotified = v as never; },
  };
  const { resolveEffectiveFeatures } = createFeatures<TFeatures, TData>(ctx);
  const { showTooltipFor, hideTooltip, flushScheduledScrollSync, scheduleScrollSync, syncScrollNow, onBodyScroll } = createScrollSync<TFeatures, TData>(ctx);
  const { onGridKeyDown, onWindowKeydown, onHeaderSortClick } = createKeyboard<TFeatures, TData>(ctx);
  const { computeSummaries, hasRenderedColumn } = createSummaries<TFeatures, TData>(ctx);
  // Hand the aggregator to `eagerSummaries` (declared above `ctx`, which this
  // needs). Plain assignment during init - no effect, so SSR gets it too.
  summarize = computeSummaries;

  const { updateFilterRow, updateFilterOperator, updateFilterMenuValue, updateFilterMenuValueTo, addFilterToken, removeFilterToken, toggleFilterToken, toggleCheckboxWithKeyboard, isColumnFiltered, setCustomFilter, closeMenus, openInSuggest, closeInSuggest, openColumnMenu, openFilterMenu, openOperatorMenu, setFilterTokens, clearColumnFilter, changePage, goToPage, setPageSize, openContextMenu, openActiveCellMenu } = createMenus<TFeatures, TData>(ctx);
  const { cellConditionalFormat, computeRowClass, computeCellClass, computeCellTooltip, computeCellValidity, computeCellNote, getColumnEditorOptions, areEditorOptionsLoading, formatListCellValue, formatCellValue, formatPinnedValue, computePinnedCellClass } = createCellRender<TFeatures, TData>(ctx);
  const { isCellEditable, isCellEditableAt, getRowColumnValue, getCellDisplayValue, startEditingWithChar, startEditing, stopEditing, startFullRowEdit, setFullRowDraft, commitFullRowEdit, cancelFullRowEdit, saveEditingCell, applyHistoryStep, updateEditingCellValue, onEditorKeyDown, commitAndMoveByTab, commitAndMoveByEnter, focusOnMount, onCellDoubleClick, pasteFromClipboard, applyPastedText, onGridPaste, armPasteFallback } = createEditing<TFeatures, TData>(ctx);
  const { isRowSelected, toggleRowSelectionById, toggleSelectAllRows, setSelectAllRows, setActiveCell, scrollActiveCellIntoView, setSelection, extendSelection, isCellInSelectedRange, getCellRangeEdges, activeRangeRect, cellSelectionState, getSelectionRects, isInFillPreview, dragPreviewRect, fillMarqueeEdges, findColumnById, onCellPointerDown, onCellPointerEnter, endDragSelection, onWindowPointerMove, onCellClick, emitCellDoubleClick } = createSelection<TFeatures, TData>(ctx);
  const { cellPinStyle, isColumnPinned, getCurrentColumnOrder, emitColumnOrder, setColumnOrderInternal, moveColumnsByUser, applyColumnDrop, onColumnHeaderDragStart, onColumnHeaderDragOver, onColumnHeaderDragLeave, onColumnHeaderDrop, onColumnHeaderDragEnd, pinColumnLeft, pinColumnRight, unpinColumn, toggleColumnVisibleInPanel, moveColumnInPanel, toggleGroupInPanel, getColumnBaseWidth, getColumnWidth, capPinned, measureText, autosizeColumn, autosizeAllColumns, resetColumns } = createColumns<TFeatures, TData>(ctx);
  // Managed row dragging loads with the first `rowDragManaged`, not with the
  // grid: SvGrid.svelte attaches these handlers only when the prop is on, they
  // do nothing until the module lands (a frame on a warm cache), and a grid
  // that never drags rows never downloads it. rowDropZone imports the same
  // module, so the cross-grid bus is still one instance.
  let rowDrag = $state.raw<ReturnType<typeof import("./row-drag").createRowDrag> | null>(null);
  $effect(() => {
    if (props.rowDragManaged === true && !rowDrag)
      import("./row-drag").then((m) => {
        if (!rowDrag) rowDrag = m.createRowDrag<TFeatures, TData>(ctx);
      });
  });
  const onRowDragStart = (e: DragEvent, rowIndex: number) => rowDrag?.onRowDragStart(e, rowIndex);
  const onRowDragOver = (e: DragEvent, rowIndex: number) => rowDrag?.onRowDragOver(e, rowIndex);
  const onRowDragLeave = (rowIndex: number) => rowDrag?.onRowDragLeave(rowIndex);
  const onRowDrop = (e: DragEvent, rowIndex: number) => rowDrag?.onRowDrop(e, rowIndex);
  const onRowsContainerDragOver = (e: DragEvent) => rowDrag?.onRowsContainerDragOver(e);
  const onRowsContainerDrop = (e: DragEvent) => rowDrag?.onRowsContainerDrop(e);
  const onRowDragEnd = () => rowDrag?.onRowDragEnd();
  const onRowPointerDown = (e: PointerEvent, rowIndex: number) => rowDrag?.onRowPointerDown(e, rowIndex);
  const destroyRowDrag = () => rowDrag?.destroyRowDrag();
  // Aligned grids load with the first `alignedGridGroup`, as row drag does:
  // the module is only the shared group bus, and a grid outside a group never
  // downloads it. Every grid of a group imports the same instance.
  let aligned = $state.raw<ReturnType<typeof import("./aligned-grids").createAlignedGrids> | null>(null);
  $effect(() => {
    if (props.alignedGridGroup != null && !aligned)
      import("./aligned-grids").then((m) => {
        if (!aligned) aligned = m.createAlignedGrids<TFeatures, TData>(ctx);
      });
  });
  const broadcastAlignedScroll = (left: number) => aligned?.broadcastScroll(left);
  const { buildApi } = createGridApi<TFeatures, TData>(ctx);
  const { readCellRaw, writeCellRaw, writeCellsRaw, applyFillPattern, clearSelectedCellValues, startFillDrag, onFillPointerMove, onFillPointerUp, fillDownToNeighbour, fillHandlePressedTwice, isOnMoveGrabStrip, startMoveDrag, onMovePointerMove, onMovePointerUp, applyMoveRange, moveDestRect, trackEdgeScroll, stopEdgeScroll, toggleBooleanCell, copySelectionToClipboard, clearSelectedCells, cutSelectionToClipboard } = createClipboard(ctx);

  // Dev-time configuration checks. Silent misconfiguration was the grid's
  // biggest usability gap - a misspelled `field` rendered a column of blank
  // cells and printed nothing, and an inert `pageSize` was simply ignored.
  //
  // `validateGridConfig` is pure (see validate.ts) so it can be unit-tested;
  // this only decides when to run it, and prints each distinct message once.
  //
  // It is loaded with `import()` rather than a static import so the checks live
  // in a lazy chunk. The base bundle is size-budgeted and already sits at its
  // limit, so a static import cost ~1 KB gzip that a production app would carry
  // and never execute.
  //
  // `DEV` comes from `esm-env` because the alternatives do not work here:
  // `process.env.NODE_ENV` is undefined in Vite's browser runtime (the checks
  // silently never ran), and Vite's own flag makes svelte-package warn that it
  // only works for Vite consumers. esm-env resolves through export conditions,
  // so it is correct in dev and folds to `false` in a production build. It is
  // already a direct dependency of Svelte, so it adds nothing to an install.
  if (DEV) {
    const warnedConfig = new Set<string>();
    $effect(() => {
      // Read the reactive values synchronously so the effect tracks them; the
      // module load below is async and would otherwise register no dependencies.
      const snapshot = {
        data: internalData,
        columns: internalColumns,
        features: resolveEffectiveFeatures() as Record<string, unknown>,
        sortable: props.sortable,
        pageable: props.pageable,
        showPagination: props.showPagination,
        pageSize: props.pageSize,
        groupBy: props.groupBy,
        treeData: props.treeData,
        gantt: props.gantt,
        serverGroup: props.serverGroup,
        initialColumnPinning: props.initialColumnPinning,
        columnVirtualization: props.columnVirtualization,
        externalPagination: props.externalPagination,
        rowCount: props.rowCount,
        externalSort: props.externalSort,
        onSortingChange: props.onSortingChange,
        externalFilter: props.externalFilter,
        onFiltersChange: props.onFiltersChange,
      };
      void import("./validate").then(({ validateGridConfig }) => {
        for (const message of validateGridConfig(snapshot as never)) {
          if (warnedConfig.has(message)) continue;
          warnedConfig.add(message);
          console.warn(message);
        }
      });
    });
  }

  // Aligned grids: register in the shared group on mount, and mirror column
  // resizes to peers whenever columnWidths changes. Horizontal-scroll mirroring
  // is driven from onBodyScroll (via ctx.broadcastAlignedScroll).
  $effect(() => {
    if (props.alignedGridGroup == null || !aligned) return;
    return aligned.register();
  });
  $effect(() => {
    // Track columnWidths reactively, then broadcast to aligned peers.
    void columnWidths;
    aligned?.broadcastWidths();
  });

  // Unmount teardown. Reads no reactive state, so the cleanup runs once on
  // destroy - tearing down an in-flight column resize (its document pointer
  // listeners, #58), a pending tooltip timer (#64), and any managed row drag
  // this grid still owns (#68). Each of these is a no-op when idle.
  $effect(() => {
    return () => {
      hideTooltip();
      destroyRowDrag();
    };
  });

  return ctx;
}
