<script lang="ts" generics="TFeatures extends TableFeatures = TableFeatures, TData extends RowData = RowData">
  import {
    splitInTokens,
    trailingInToken,
    type CellEditorType,
    type Column,
    type RowData,
    type TableFeatures,
  } from "./index";
  import { createDismissableLayer, onScrollOutside } from "./a11y/dismissable";
  import { menuFocus } from "./a11y/menu-focus";
  import { keepFocus } from "./a11y/focus-trap";
  import { resolveGridMenuMessages } from "./grid-menu-messages";
  import type { Snippet } from "svelte";
  import type { GridIconName } from "./grid-icons";
  import SvListBox from "./SvListBox.svelte";
  import type {
    FilterOperator,
    MenuPosition,
  } from "./SvGrid.types";
  import {
    getEditorInputType,
    usesRichDateFilter,
    toIsoDateLocal,
    fromIsoDateLocal,
  } from "./SvGrid.helpers";

  import type { SvGridController } from "./SvGrid.controller.svelte";
  import { createMenuActions } from "./menu-actions";
  import { customFilterIsActive } from "./custom-filter";
  import { takesNoValue } from "./filter-operators";
  import { getGridExtension } from "./grid-extension.svelte";
  import { columnDataType, isDateDataType } from "./column-types";
  import { popoverSheets, SHEET_MAX_WIDTH } from "./popover-sheets.svelte";

  let { ctrl, icon }: { ctrl: SvGridController<TFeatures, TData>; icon: Snippet<[GridIconName]> } = $props();

  // A phone, when the page asked for sheets (setPopoverSheets('phone')): the column, filter and
  // cell menus open from the bottom of the screen, the screen's width, over a dimmed page.
  let menuWindowW = $state(typeof window !== "undefined" ? window.innerWidth : 1024);
  const sheetMenus = $derived(popoverSheets() === "phone" && menuWindowW > 0 && menuWindowW <= SHEET_MAX_WIDTH);

  // The menus' own actions (menu-actions.ts) load with this component, not
  // with the grid: it is imported on the first menu open.
  const {
    openChooseColumns, sortColumnFromMenu, clearColumnSort, groupByColumnFromMenu, clearGroupingFromMenu, setFacetSelection, isAllFacetsChecked, toggleAllFacets, contextMenuItems, closeContextMenu, saveComment, removeComment, closeCommentEditor,
  } = createMenuActions<TFeatures, TData>(ctrl);

  const m = $derived(resolveGridMenuMessages(ctrl.props.localization?.text));
  // View facade: re-bind the controller's reactive members so the markup
  // (moved verbatim from SvGrid.svelte) stays identical.
  const groupingControlsEnabled = $derived(ctrl.groupingControlsEnabled);
  const filterMenuValues = $derived(ctrl.filterMenuValues);
  const tooltip = $derived(ctrl.tooltip);
  // Escape puts a tooltip away with the pointer still on what it explains.
  const tooltipLayer = createDismissableLayer({ element: () => null, closeOnOutside: false, onDismiss: () => ctrl.hideTooltip() });
  $effect(() => {
    if (!tooltip) return;
    tooltipLayer.activate();
    return () => tooltipLayer.release();
  });
  const columnMenuFor = $derived(ctrl.columnMenuFor);
  const columnMenuPos = $derived(ctrl.columnMenuPos);
  const filterMenuFor = $derived(ctrl.filterMenuFor);
  const filterMenuPos = $derived(ctrl.filterMenuPos);
  const operatorMenuFor = $derived(ctrl.operatorMenuFor);
  const operatorMenuPos = $derived(ctrl.operatorMenuPos);
  const chooseColumnsPos = $derived(ctrl.chooseColumnsPos);
  const showColumnFiltersEffective = $derived(ctrl.showColumnFiltersEffective);
  const columnMenuTabsEnabled = $derived(ctrl.props.columnMenuTabs === true);
  const grid = $derived(ctrl.grid);
  const allColumns = $derived(ctrl.allColumns);
  const isColumnPinned = $derived(ctrl.isColumnPinned);
  const pinColumnLeft = $derived(ctrl.pinColumnLeft);
  const pinColumnRight = $derived(ctrl.pinColumnRight);
  const unpinColumn = $derived(ctrl.unpinColumn);
  const sortDirectionByColumn = $derived(ctrl.sortDirectionByColumn);
  const groupingColumns = $derived(ctrl.groupingColumns);
  const updateFilterOperator = $derived(ctrl.updateFilterOperator);
  const updateFilterMenuValue = $derived(ctrl.updateFilterMenuValue);
  const updateFilterMenuValueTo = $derived(ctrl.updateFilterMenuValueTo);
  // Plus the operators a module added (Enterprise's relative dates), for the
  // column's type and before Blank / Not blank. Done here, in the menu chunk,
  // so the base bundle carries none of it.
  const operatorsForColumn = $derived((column: any) => {
    const options = ctrl.operatorsForColumn(column);
    const added = getGridExtension()?.filterOperators;
    if (!added) return options;
    const type = columnDataType(column?.columnDef);
    const kind = type === "number" ? "number" : isDateDataType(type) ? "date" : type === "boolean" ? "boolean" : "text";
    const extra = Object.entries(added)
      .filter(([, op]) => op.types.includes(kind))
      .map(([value, op]) => ({ value: value as FilterOperator, label: op.label, iconName: "op-between" as const }));
    return extra.length ? [...options.slice(0, -2), ...extra, ...options.slice(-2)] : options;
  });
  const defaultOperatorFor = $derived(ctrl.defaultOperatorFor);
  const operatorLabelFor = $derived(ctrl.operatorLabelFor);
  const filterRowValues = $derived(ctrl.filterRowValues);
  const inSuggestFor = $derived(ctrl.inSuggestFor);
  const inSuggestPos = $derived(ctrl.inSuggestPos);

  // Patch a column's menu filter (used for the optional 2nd condition + join
  // of multi-condition filtering). Merges into the existing entry, creating a
  // base entry from the column's default operator when none exists yet.
  function patchFilter(columnId: string, patch: Record<string, unknown>) {
    const col = allColumns.find((c) => c.id === columnId);
    const cur = ctrl.filterMenuValues[columnId] ?? { operator: defaultOperatorFor(col), value: "" };
    ctrl.filterMenuValues = { ...ctrl.filterMenuValues, [columnId]: { ...cur, ...patch } };
  }
  const isColumnFiltered = $derived(ctrl.isColumnFiltered);
  const closeMenus = $derived(ctrl.closeMenus);
  // An item that is off stays in the arrow-key order (aria-disabled, not
  // disabled, as the ARIA menu pattern has it), so its click stops here.
  const offItem = (e: MouseEvent) => {
    if ((e.target as Element).closest?.('[role="menuitem"][aria-disabled="true"]')) e.stopPropagation();
  };

  // Column/filter/operator menus are position:fixed and anchored to their
  // trigger by a one-time measurement taken when they open. On scroll they'd
  // otherwise detach and float over the wrong place (#88), so close them when
  // anything OUTSIDE them scrolls, or on resize. Scrolling the menu's own body
  // or its facet list has to keep it open - hence onScrollOutside rather than a
  // bare capture-phase listener.
  //
  // The cell context menu and the comment editor were missing from this gate.
  // Both are positioned from a one-time cursor measurement and rendered
  // `position: fixed`, so after a scroll they float over unrelated cells - the
  // exact defect the effect exists to prevent. Their backdrop swallows a wheel
  // over the grid, but it does not stop the PAGE scrolling underneath them, and
  // it does not stop a programmatic scroll.
  //
  // The comment editor is dismissed by SAVING rather than discarding. Clicking
  // the backdrop or pressing Escape throws the draft away, and that is fine -
  // both are the user saying "away with this". A scroll is not a dismissal
  // gesture, so it must not destroy text the user has typed.
  $effect(() => {
    if (
      !(
        columnMenuFor ||
        filterMenuFor ||
        operatorMenuFor ||
        chooseColumnsPos ||
        contextMenuFor ||
        commentEditFor
      )
    )
      return;
    const close = () => {
      closeMenus();
      closeContextMenu();
      if (ctrl.commentEditFor) saveComment();
    };
    const offScroll = onScrollOutside(
      // Scoped to THIS grid's menus. A bare document query treats a second
      // grid's open menu as "inside", so scrolling in that other menu would
      // leave this one stranded at its stale coordinates.
      () =>
        Array.from(
          document.querySelectorAll<HTMLElement>(
            `.sv-grid-menu[data-svgrid-menu="${ctrl.gridDomId}"]`,
          ),
        ),
      close,
    );
    window.addEventListener('resize', close);
    return () => {
      offScroll();
      window.removeEventListener('resize', close);
    };
  });

  const autosizeColumn = $derived(ctrl.autosizeColumn);
  const autosizeAllColumns = $derived(ctrl.autosizeAllColumns);
  const resetColumns = $derived(ctrl.resetColumns);
  const columnMenuFacetValues = $derived(ctrl.columnMenuFacetValues);
  const columnMenuVisibleFacets = $derived(ctrl.columnMenuVisibleFacets);

  /**
   * How many value rows the checklist shows. It was pinned at 7 regardless of
   * the window, so a tall screen left most of the space under the menu empty
   * while the list stayed a 7-row porthole over a few hundred values.
   *
   * Read once per open rather than on resize: the popover is transient, and
   * the menu is already capped by its own `max-height`.
   */
  const FACET_ROW_HEIGHT = 24;
  const facetRows = $derived.by(function facetRows_d() {
    if (typeof window === "undefined") return 7;
    const top = (filterMenuFor ? filterMenuPos.y : columnMenuPos.y) || 0;
    // What is left under the menu's top edge once the condition block, the
    // search row and the action bar have taken their share.
    const room = window.innerHeight - top - 320;
    return Math.max(7, Math.min(16, Math.floor(room / FACET_ROW_HEIGHT)));
  });

  /**
   * The same date controls the filter ROW uses. Without them a date column
   * offered two different date UIs depending on which surface you touched:
   * a rich picker under the header, a bare `<input type="date">` in the menu.
   *
   * Lazy even though GridMenus is itself a lazy chunk - the picker drags in
   * the date-format engine, and most grids that open a column menu have no
   * date column at all.
   */
  let MenuDatePicker = $state<typeof import("./SvDateTimePicker.svelte").default | null>(null);
  let MenuRangePicker = $state<typeof import("./SvDateRangeInput.svelte").default | null>(null);
  $effect(() => {
    const colId = filterMenuFor ?? columnMenuFor;
    if (!colId) return;
    const column = allColumns.find((c) => c.id === colId);
    if (!usesRichDateFilter(column?.columnDef)) return;
    if (!MenuDatePicker)
      import("./SvDateTimePicker.svelte").then((m) => (MenuDatePicker = m.default));
    if (!MenuRangePicker)
      import("./SvDateRangeInput.svelte").then((m) => (MenuRangePicker = m.default));
  });

  /**
   * The context menu is placed on a guessed height (280px, flipped above the
   * click when that would not fit) before it exists. A consumer's menu can be
   * far taller - the spreadsheet shell's has thirteen entries - and then the
   * guess leaves its tail below the viewport. Once the menu is in the DOM its
   * real box is measured and the position pulled back inside: up when it runs
   * off the bottom, left when it runs off the right. The style reads
   * `contextMenuPos`, so writing it moves the menu; the action's `update`
   * runs on every position change and settles in one pass.
   */
  function keepInViewport(node: HTMLElement, _pos: MenuPosition) {
    const fit = () => {
      const pos = ctrl.contextMenuPos;
      const box = node.getBoundingClientRect();
      if (!box.width && !box.height) return;
      const x = Math.max(8, Math.min(pos.x, window.innerWidth - box.width - 8));
      const y = Math.max(8, Math.min(pos.y, window.innerHeight - box.height - 8));
      if (x !== pos.x || y !== pos.y) ctrl.contextMenuPos = { x, y };
    };
    fit();
    return { update: fit };
  }

  /**
   * Opening the filter popover used to leave focus on the funnel button
   * outside it, so a keyboard user landed nowhere and had to tab in past the
   * whole menu. Focus the first control instead - the condition value if the
   * column has one, else the value search. Its controls come and go ("Add
   * condition" is replaced by what it adds), and closing it goes back to the funnel.
   */
  function focusFilterPanel(node: HTMLElement) {
    const opener = document.activeElement as HTMLElement | null;
    const kept = keepFocus(node);
    requestAnimationFrame(() => {
      const first = node.querySelector<HTMLElement>(
        ".sv-grid-menu-condition-value, .sv-dtp__input, .sv-dri__input, .sv-grid-menu-search",
      );
      first?.focus({ preventScroll: true });
    });
    return {
      destroy() {
        kept.destroy();
        queueMicrotask(() => {
          const now = document.activeElement;
          if ((!now || now === document.body || !now.isConnected) && opener?.isConnected) opener.focus({ preventScroll: true });
        });
      },
    };
  }

  /**
   * Whether a column's active filter operator is one of the set operators,
   * read at event time from component state: the condition input's focus
   * and blur handlers cannot depend on a template `@const`, because blur
   * also fires while the popover is being torn down, after that const's
   * effect is gone.
   */
  function isSetOperatorFor(colId: string): boolean {
    const column = allColumns.find((c) => c.id === colId);
    const op = filterMenuValues[colId]?.operator ?? defaultOperatorFor(column);
    return op === "in" || op === "notIn";
  }

  /** Enter anywhere in the panel means "done" - filtering is already live. */
  function onFilterPanelKeydown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    // Let the listbox and real buttons keep Enter for their own activation.
    if (target?.closest(".sv-listbox") || target?.tagName === "BUTTON") return;
    event.preventDefault();
    closeMenus();
  }
  // A module may label and reorder a checklist (Enterprise's cell-text
  // labels). Here, in the menu chunk, so the base bundle carries none of it.
  type FacetOption = { value: string; label: string; hint?: string };
  function relabel(columnId: string | null | undefined, options: Array<FacetOption>): Array<FacetOption> {
    const hook = getGridExtension()?.facetOptions;
    const column = hook && columnId ? allColumns.find((c) => c.id === columnId) : null;
    return hook && column ? hook(ctrl, column, options) : options;
  }
  const columnMenuFacetOptions = $derived(relabel(filterMenuFor ?? columnMenuFor, ctrl.columnMenuFacetOptions));
  const columnMenuSelectedFacets = $derived(ctrl.columnMenuSelectedFacets);
  const setFilterTokens = $derived(ctrl.setFilterTokens);
  const inSuggestOptions = $derived(relabel(inSuggestFor, ctrl.inSuggestOptions));
  const openInSuggest = $derived(ctrl.openInSuggest);
  const closeInSuggest = $derived(ctrl.closeInSuggest);

  /**
   * Above this many rows the checklists switch to the windowed listbox. Short
   * lists stay fully rendered so the popover hugs its content instead of
   * reserving a fixed `rows`-tall box.
   */
  const FACET_VIRTUAL_THRESHOLD = 40;

  // The filter panel's `in` / `notIn` box holds the WHOLE token list
  // ("AAPL, MSFT"), so the suggestion query is the trailing fragment being
  // typed - not the full value, which would match nothing.
  function onSetOpFilterFocus(input: HTMLInputElement, columnId: string) {
    openInSuggest(input, columnId);
    ctrl.inSuggestQuery = trailingInToken(input.value);
  }

  function onSetOpFilterInput(input: HTMLInputElement, columnId: string) {
    ctrl.inSuggestQuery = trailingInToken(input.value);
    if (ctrl.inSuggestFor !== columnId) openInSuggest(input, columnId);
  }

  /** Columns as checklist options, labelled by their header when it's a string. */
  function columnVisibilityOptions(columns: Array<Column<TData>>) {
    return columns.map((column) => ({
      value: column.id,
      label: typeof column.columnDef.header === "string" ? column.columnDef.header : column.id,
    }));
  }

  /** Currently visible column ids - the checklist's selection set. */
  function visibleColumnIds(columns: Array<Column<TData>>) {
    const set = new Set<string | number>();
    for (const column of columns) if (!ctrl.hiddenColumns[column.id]) set.add(column.id);
    return set;
  }

  /** Write a checklist selection back as the complementary `hiddenColumns` map. */
  function applyColumnVisibility(columns: Array<Column<TData>>, visible: Set<string>) {
    const next: Record<string, boolean> = { ...ctrl.hiddenColumns };
    for (const column of columns) {
      if (visible.has(column.id)) delete next[column.id];
      else next[column.id] = true;
    }
    ctrl.hiddenColumns = next;
  }
  const clearColumnFilter = $derived(ctrl.clearColumnFilter);
  const contextMenuFor = $derived(ctrl.contextMenuFor);
  const contextMenuPos = $derived(ctrl.contextMenuPos);
  const commentEditFor = $derived(ctrl.commentEditFor);

  function onContextMenuKeydown(event: KeyboardEvent) {
    // Escape closes the context menu, the way every spreadsheet and desktop
    // app does. The backdrop closes it on a click, but a keyboard user who
    // opened it (Shift+F10, the Menu key) otherwise has no way out, and the
    // menu sits over the sheet swallowing every other key. Handled at the
    // window so it works whatever holds focus while the menu is open.
    if (contextMenuFor && (event.key === "Escape" || event.key === "Esc")) {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu();
    }
  }
</script>

<svelte:window onkeydown={onContextMenuKeydown} bind:innerWidth={menuWindowW} />

  {#if tooltip}
    <!-- Custom hover tooltip. Floats above the grid; positioned by
         showTooltipFor(). Notes and column tooltips both surface here. -->
    <div
      class="sv-grid-tooltip"
      class:sv-grid-tooltip-above={!tooltip.below}
      style={`left: ${tooltip.x}px; top: ${tooltip.y}px; ${tooltip.below ? '' : 'transform: translateY(-100%);'}`}
      role="tooltip"
    >{tooltip.text}</div>
  {/if}

  {#if columnMenuFor || filterMenuFor || operatorMenuFor || chooseColumnsPos}
    <div
      class="sv-grid-menu-backdrop"
      class:sv-grid-menu-backdrop--dim={sheetMenus}
      role="presentation"
      onclick={closeMenus}
    ></div>
  {/if}

  <!-- Shared filter UI: rendered both in the funnel popover and in the column
       menu's Filter tab, so the two never diverge. -->
  {#snippet filterPanelBody(colId: string)}
    {@const menuColumn = allColumns.find((c) => c.id === colId)}
    {@const menuOperatorOptions = operatorsForColumn(menuColumn)}
    {@const menuActiveOperator = filterMenuValues[colId]?.operator ?? defaultOperatorFor(menuColumn)}
    {@const menuInputType = getEditorInputType((menuColumn?.columnDef.editorType ?? "text") as CellEditorType)}
    {@const richDate =
      usesRichDateFilter(menuColumn?.columnDef) &&
      !takesNoValue(menuActiveOperator) &&
      menuActiveOperator !== "regex" &&
      menuActiveOperator !== "in" &&
      menuActiveOperator !== "notIn"}
    {@const searching =
      columnMenuVisibleFacets.length !== columnMenuFacetValues.length}
    {@const menuSlot = ctrl.customFilterSlot(menuColumn, "menu")}
    {@const showValues = !menuSlot || menuColumn?.columnDef.customFilter?.showValues !== false}
    {@const conditionActive = menuSlot
      ? customFilterIsActive(menuColumn?.columnDef.customFilter, ctrl.customFilterValues[colId])
      : takesNoValue(menuActiveOperator) ||
        (filterMenuValues[colId]?.value ?? "").trim().length > 0}
    {@const pickedCount = columnMenuSelectedFacets.size}
    {@const totalCount = columnMenuFacetValues.length}
    <div class="sv-grid-menu-filter">
      {#if menuSlot && menuColumn}
      <!-- The column's own control, in place of the operator condition. -->
      <div class="sv-grid-menu-filter-head">
        <span class="sv-grid-header-icon">{@render icon("filter")}</span> Filter
      </div>
      <div class="sv-grid-menu-custom-filter">
        {@render menuSlot(ctrl.customFilterContext(menuColumn, "menu"))}
      </div>
      {:else}
      <div class="sv-grid-menu-filter-head">
        <span class="sv-grid-header-icon">{@render icon("filter")}</span> {m.filterCondition}
      </div>
      <select
        class="sv-grid-menu-operator-select"
        aria-label={m.filterCondition}
        value={menuActiveOperator}
        onchange={(event) =>
          updateFilterOperator(colId, (event.currentTarget as HTMLSelectElement).value as FilterOperator)}
      >
        {#each menuOperatorOptions as option (option.value)}
          <option value={option.value}>{operatorLabelFor(option, menuColumn)}</option>
        {/each}
      </select>
      {#if !takesNoValue(menuActiveOperator)}
      {#if richDate}
        <!-- Same controls the filter row uses, so a date column behaves the
             same wherever you touch it: a picker, or a range field for
             `between`. `regex` and the set operators keep the text box - a
             pattern and a token list are not dates. -->
        {#if menuActiveOperator === "between"}
          {#if MenuRangePicker}
            {@const RangePicker = MenuRangePicker}
            {@const from = fromIsoDateLocal(filterMenuValues[colId]?.value)}
            {@const to = fromIsoDateLocal(filterMenuValues[colId]?.valueTo)}
            <RangePicker
              value={from && to ? [from, to] : null}
              formatString="yyyy-MM-dd"
              block
              placeholder={m.filterPickRange}
              onChange={(range) => {
                updateFilterMenuValue(colId, range ? toIsoDateLocal(range[0]) : "");
                updateFilterMenuValueTo(colId, range ? toIsoDateLocal(range[1]) : "");
              }}
            />
          {/if}
        {:else if MenuDatePicker}
          {@const DatePicker = MenuDatePicker}
          <DatePicker
            value={(filterMenuValues[colId]?.value ?? "") || null}
            formatString="yyyy-MM-dd"
            dropDownDisplayMode="calendar"
            block
            nullable
            placeholder={m.filterValue}
            onChange={(d) => updateFilterMenuValue(colId, toIsoDateLocal(d))}
          />
        {/if}
      {:else}
        {@const isSetOp =
          menuActiveOperator === "in" || menuActiveOperator === "notIn"}
        <!-- in/notIn drives the shared value-suggestions dropdown (a windowed
             checklist) rather than a native datalist, which capped at 200
             values and couldn't show which are already selected. -->
        <input
          class="sv-grid-menu-condition-value"
          type={menuActiveOperator === "regex" ? "text" : menuInputType}
          value={filterMenuValues[colId]?.value ?? ""}
          placeholder={menuActiveOperator === "between"
            ? m.filterFrom
            : isSetOp
              ? m.filterValues
              : menuActiveOperator === "regex"
                ? m.filterPattern
                : m.filterValue}
          onfocus={(event) => {
            if (isSetOperatorFor(colId)) onSetOpFilterFocus(event.currentTarget as HTMLInputElement, colId);
          }}
          onblur={() => {
            if (isSetOperatorFor(colId)) closeInSuggest();
          }}
          oninput={(event) => {
            const input = event.currentTarget as HTMLInputElement;
            updateFilterMenuValue(colId, input.value);
            if (isSetOp) onSetOpFilterInput(input, colId);
          }}
        />
        {#if menuActiveOperator === "between"}
          <input
            class="sv-grid-menu-condition-value"
            type={menuInputType}
            value={filterMenuValues[colId]?.valueTo ?? ""}
            placeholder={m.filterTo}
            oninput={(event) => updateFilterMenuValueTo(colId, (event.currentTarget as HTMLInputElement).value)}
          />
        {/if}
      {/if}
        <!-- A second condition is offered for every column type, date
             included, so this sits outside the value-control branch. -->
        {@const mf = filterMenuValues[colId]}
        {#if mf?.operator2}
          {@const op2 = mf.operator2 ?? defaultOperatorFor(menuColumn)}
          <div class="sv-grid-menu-join" role="radiogroup" aria-label={m.filterCombine}>
            <button type="button" class:is-on={(mf.join ?? "AND") === "AND"}
              onclick={() => patchFilter(colId, { join: "AND" })}>{m.filterAnd}</button>
            <button type="button" class:is-on={mf.join === "OR"}
              onclick={() => patchFilter(colId, { join: "OR" })}>{m.filterOr}</button>
            <button type="button" class="sv-grid-menu-join-x" title={m.filterRemoveSecond}
              aria-label={m.filterRemoveSecond}
              onclick={() => patchFilter(colId, { operator2: undefined, value2: undefined, valueTo2: undefined, join: undefined })}>{@render icon("remove")}</button>
          </div>
          <select
            class="sv-grid-menu-operator-select"
            aria-label={m.filterSecondCondition}
            value={op2}
            onchange={(event) =>
              patchFilter(colId, { operator2: (event.currentTarget as HTMLSelectElement).value as FilterOperator })}
          >
            {#each menuOperatorOptions as option (option.value)}
              <option value={option.value}>{operatorLabelFor(option, menuColumn)}</option>
            {/each}
          </select>
          {#if !takesNoValue(op2)}
            <input
              class="sv-grid-menu-condition-value"
              type={menuInputType}
              value={mf.value2 ?? ""}
              placeholder={op2 === "between" ? m.filterFrom : m.filterValue}
              oninput={(event) => patchFilter(colId, { value2: (event.currentTarget as HTMLInputElement).value })}
            />
            {#if op2 === "between"}
              <input
                class="sv-grid-menu-condition-value"
                type={menuInputType}
                value={mf.valueTo2 ?? ""}
                placeholder={m.filterTo}
                oninput={(event) => patchFilter(colId, { valueTo2: (event.currentTarget as HTMLInputElement).value })}
              />
            {/if}
          {/if}
        {:else}
          <button type="button" class="sv-grid-menu-add-cond"
            onclick={() => patchFilter(colId, { operator2: defaultOperatorFor(menuColumn), value2: "", join: "AND" })}>
            {m.filterAddCondition}
          </button>
        {/if}
      {/if}
      {/if}
      {#if showValues}
      <div class="sv-grid-menu-sep"></div>
      <div class="sv-grid-menu-filter-head">
        Values
        <!-- The condition above and this checklist are ANDed. Nothing said so,
             so a row could vanish for a reason neither half showed on its own. -->
        {#if conditionActive}
          <span class="sv-grid-menu-head-note">and the condition above</span>
        {:else if pickedCount < totalCount}
          <span class="sv-grid-menu-head-note">{pickedCount} of {totalCount}</span>
        {/if}
      </div>
      <!-- The magnifier used to be a background-image data URI in SvGrid.css
           with a hard-coded stroke colour, so it ignored every theme and could
           not be overridden. It is markup now, and the input keeps its own
           class: focusFilterPanel() and a test both resolve `.sv-grid-menu-search`. -->
      <span class="sv-grid-menu-search-wrap">
        {@render icon("search")}
        <input
          class="sv-grid-menu-search"
          placeholder={m.filterSearchValues}
          bind:value={ctrl.columnMenuSearch}
        />
      </span>
      <label class="sv-grid-facet sv-grid-facet-all">
        <input type="checkbox" checked={isAllFacetsChecked(colId)} onchange={() => toggleAllFacets(colId)} />
        <!-- Says what it will actually do: with a query typed it acts on the
             matches only, leaving the rest of the selection untouched. -->
        <span class="sv-grid-facet-label"
          >{searching ? m.filterSelectAllResults : m.filterSelectAll}</span
        >
      </label>
      <!-- Windowed checklist. A high-cardinality column (10k distinct symbols
           on a live feed) would otherwise mount a label + checkbox per value -
           and 10k focusable checkboxes are 10k tab stops. SvListBox renders
           only the visible rows and is one roving-tabindex stop. -->
      {#if columnMenuFacetOptions.length}
        <SvListBox
          block
          checkbox
          multiple
          virtual={columnMenuFacetOptions.length > FACET_VIRTUAL_THRESHOLD}
          rows={facetRows}
          rowHeight={24}
          size="sm"
          ariaLabel={m.filterValuesLabel}
          options={columnMenuFacetOptions}
          value={columnMenuSelectedFacets}
          onChange={(next) => setFacetSelection(colId, next as Set<string>)}
        />
      {:else}
        <div class="sv-grid-facet-empty">{m.filterNoValues}</div>
      {/if}
      {#if columnMenuFacetValues.length > columnMenuVisibleFacets.length}
        <div class="sv-grid-facet-note">
          {m.filterShowing.replace("{shown}", String(columnMenuVisibleFacets.length)).replace("{total}", String(columnMenuFacetValues.length))}
        </div>
      {/if}
      {/if}
      <div class="sv-grid-menu-actions">
        <button
          type="button"
          class="sv-grid-menu-btn"
          disabled={!isColumnFiltered(colId)}
          onclick={() => clearColumnFilter(colId)}
        >
          {ctrl.messages.clearFilter}
        </button>
        <button type="button" class="sv-grid-menu-btn sv-grid-menu-btn-primary" onclick={closeMenus}>
          {m.filterDone}
        </button>
      </div>
    </div>
  {/snippet}

  {#if columnMenuFor}
    {@const menuColumnId = columnMenuFor}
    {@const menuCol = allColumns.find((c) => c.id === menuColumnId)}
    {@const menuCanSort = menuCol?.getCanSort?.() ?? false}
    {@const menuSortLabels = menuCol ? getGridExtension()?.sortLabels?.(menuCol.columnDef) : null}
    {@const menuLock = getGridExtension()?.lockColumn?.(ctrl, menuColumnId)}
    {@const menuLocked = menuLock === true}
    {@const menuCanFilter = (menuCol?.columnDef.field != null || menuCol?.columnDef.customFilter != null) && (menuCol?.columnDef.filterable !== false)}
    {@const menuTab = ctrl.columnMenuTab}
    <div
      class="sv-grid-menu sv-grid-column-menu"
      class:sv-grid-menu--sheet={sheetMenus}
      data-svgrid-menu={ctrl.gridDomId}
      role="menu"
      tabindex="-1"
      style={`left: ${columnMenuPos.x}px; top: ${columnMenuPos.y}px; max-height: calc(100vh - ${columnMenuPos.y}px - 12px);`}
      use:menuFocus={{ close: closeMenus }}
      onclickcapture={offItem}
    >
      {#if columnMenuTabsEnabled}
        <div class="sv-grid-menu-tabs" role="tablist">
          <button type="button" class="sv-grid-menu-tab" class:is-active={menuTab === "general"}
            role="tab" aria-selected={menuTab === "general"}
            onclick={() => (ctrl.columnMenuTab = "general")}>{m.menuTabGeneral}</button>
          {#if menuCanFilter && showColumnFiltersEffective}
            <button type="button" class="sv-grid-menu-tab" class:is-active={menuTab === "filter"}
              role="tab" aria-selected={menuTab === "filter"}
              onclick={() => (ctrl.columnMenuTab = "filter")}>{m.menuTabFilter}</button>
          {/if}
          <button type="button" class="sv-grid-menu-tab" class:is-active={menuTab === "columns"}
            role="tab" aria-selected={menuTab === "columns"}
            onclick={() => (ctrl.columnMenuTab = "columns")}>{m.menuTabColumns}</button>
        </div>
      {/if}
      {#if columnMenuTabsEnabled && menuTab === "filter" && menuCanFilter && showColumnFiltersEffective}
        {@render filterPanelBody(menuColumnId)}
      {:else if columnMenuTabsEnabled && menuTab === "columns"}
        {@const tabColumns = grid.getAllColumns()}
        <div class="sv-grid-menu-filter-head">{m.menuVisibleColumns}</div>
        <SvListBox
          block
          checkbox
          multiple
          virtual={tabColumns.length > FACET_VIRTUAL_THRESHOLD}
          rows={9}
          rowHeight={24}
          size="sm"
          ariaLabel={m.menuVisibleColumns}
          options={columnVisibilityOptions(tabColumns)}
          value={visibleColumnIds(tabColumns)}
          onChange={(next) => applyColumnVisibility(tabColumns, next as Set<string>)}
        />
      {:else}
      {#if menuCanSort}
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          onclick={() => sortColumnFromMenu(menuColumnId, false)}
        >
          <span class="sv-grid-header-icon">{@render icon("sort-asc")}</span>
          {menuSortLabels ? m.menuSortBy.replace("{label}", menuSortLabels[0]) : m.menuSortAscending}
        </button>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          onclick={() => sortColumnFromMenu(menuColumnId, true)}
        >
          <span class="sv-grid-header-icon">{@render icon("sort-desc")}</span>
          {menuSortLabels ? m.menuSortBy.replace("{label}", menuSortLabels[1]) : m.menuSortDescending}
        </button>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={!sortDirectionByColumn[menuColumnId]}
          onclick={() => clearColumnSort(menuColumnId)}
        >
          <span class="sv-grid-header-icon">{@render icon("x")}</span> {m.menuRemoveSort}
        </button>
      {/if}
      <!-- Pinning works with column virtualization on: the pinned columns render
           as their own runs either side of the virtual window. -->
      {#if menuColumnId}
        {@const menuPinSide = isColumnPinned(menuColumnId)}
        <div class="sv-grid-menu-sep"></div>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={menuPinSide === "left" || menuLocked}
          onclick={() => pinColumnLeft(menuColumnId)}
        >
          <span class="sv-grid-header-icon"
            >{@render icon("pin-left")}</span
          > {m.menuPinLeft}
        </button>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={menuPinSide === "right" || !!menuLock}
          onclick={() => pinColumnRight(menuColumnId)}
        >
          <span class="sv-grid-header-icon"
            >{@render icon("pin-right")}</span
          > {m.menuPinRight}
        </button>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={!menuPinSide || menuLocked}
          onclick={() => unpinColumn(menuColumnId)}
        >
          <span class="sv-grid-header-icon">{@render icon("unpin")}</span> {m.menuUnpin}
        </button>
      {/if}
      <!-- Items an opt-in module adds (grid-extension columnMenuItems), e.g. the
           fields module's Edit field / Insert / Duplicate / Delete. -->
      {#if menuColumnId && getGridExtension()?.columnMenuItems}
        {@const extItems = getGridExtension()?.columnMenuItems?.(ctrl, menuColumnId) ?? []}
        <div class="sv-grid-menu-sep"></div>
        {#each extItems as item (item.key)}
          {#if item.separatorBefore}<div class="sv-grid-menu-sep"></div>{/if}
          <button
            type="button"
            class="sv-grid-menu-item"
            role="menuitem"
            aria-disabled={!!item.disabled}
            onclick={() => {
              closeMenus();
              item.run();
            }}
          >
            <span class="sv-grid-header-icon">
              {#if item.icon}<svg class="sv-grid-menu-icon-own" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d={item.icon} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>{/if}
            </span> {item.label}
          </button>
        {/each}
      {/if}
      <div class="sv-grid-menu-sep"></div>
      <!-- `resizable: false` means the width is part of the layout, so the
           menu must not offer to change it either - otherwise removing the
           drag handle just moves the same action one click away. -->
      {#if ctrl.columnResizable(menuColumnId)}
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          onclick={() => {
            autosizeColumn(menuColumnId);
            closeMenus();
          }}
        >
          <span class="sv-grid-header-icon">{@render icon("autosize")}</span> {m.menuAutosize}
        </button>
      {/if}
      <button
        type="button"
        class="sv-grid-menu-item"
        role="menuitem"
        onclick={() => {
          autosizeAllColumns();
          closeMenus();
        }}
      >
        <span class="sv-grid-header-icon">{@render icon("autosize")}</span> {m.menuAutosizeAll}
      </button>
      {#if groupingControlsEnabled}
        <div class="sv-grid-menu-sep"></div>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={groupingColumns.includes(menuColumnId)}
          onclick={() => groupByColumnFromMenu(menuColumnId)}
        >
          <span class="sv-grid-header-icon">{@render icon("group")}</span> {m.menuGroupBy}
        </button>
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitem"
          aria-disabled={!groupingColumns.includes(menuColumnId)}
          onclick={() => clearGroupingFromMenu(menuColumnId)}
        >
          <span class="sv-grid-header-icon">{@render icon("x")}</span> {m.menuRemoveGrouping}
        </button>
      {/if}
      <div class="sv-grid-menu-sep"></div>
      {#if !columnMenuTabsEnabled}
        <!-- Flat menu: reach the column chooser via a submenu (tabbed mode has
             a Columns tab instead). -->
        <button
          type="button"
          class="sv-grid-menu-item"
          class:is-open={chooseColumnsPos !== null}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={chooseColumnsPos !== null}
          onclick={(event) => openChooseColumns(event)}
        >
          <span class="sv-grid-header-icon">{@render icon("columns")}</span>
          {m.menuChooseColumns}
          <span class="sv-grid-header-icon sv-grid-menu-item-chevron">{@render icon("chevron-down")}</span>
        </button>
      {/if}
      <button
        type="button"
        class="sv-grid-menu-item"
        role="menuitem"
        onclick={() => {
          resetColumns();
          closeMenus();
        }}
      >
        <span class="sv-grid-header-icon">{@render icon("reset")}</span> {m.menuResetColumns}
      </button>
      {/if}
    </div>
  {/if}

  {#if filterMenuFor && showColumnFiltersEffective}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="sv-grid-menu sv-grid-filter-menu"
      class:sv-grid-menu--sheet={sheetMenus}
      data-svgrid-menu={ctrl.gridDomId}
      role="menu"
      style={`left: ${filterMenuPos.x}px; top: ${filterMenuPos.y}px; max-height: calc(100vh - ${filterMenuPos.y}px - 12px);`}
      tabindex="-1"
      use:focusFilterPanel
      onkeydown={onFilterPanelKeydown}
    >
      {@render filterPanelBody(filterMenuFor)}
    </div>
  {/if}

  {#if chooseColumnsPos}
    {@const everyColumn = grid.getAllColumns()}
    <div
      class="sv-grid-menu sv-grid-choose-columns-menu"
      class:sv-grid-menu--sheet={sheetMenus}
      data-svgrid-menu={ctrl.gridDomId}
      role="menu"
      tabindex="-1"
      style={`left: ${chooseColumnsPos.x}px; top: ${chooseColumnsPos.y}px;`}
      use:menuFocus={{ close: closeMenus }}
    >
      <div class="sv-grid-menu-filter-head">{m.menuVisibleColumns}</div>
      <SvListBox
        block
        checkbox
        multiple
        virtual={everyColumn.length > FACET_VIRTUAL_THRESHOLD}
        rows={11}
        rowHeight={24}
        size="sm"
        ariaLabel={m.menuVisibleColumns}
        options={columnVisibilityOptions(everyColumn)}
        value={visibleColumnIds(everyColumn)}
        onChange={(next) => applyColumnVisibility(everyColumn, next as Set<string>)}
      />
    </div>
  {/if}

  {#if operatorMenuFor}
    {@const opColumnId = operatorMenuFor}
    {@const opColumn = allColumns.find((c) => c.id === opColumnId)}
    {@const opOptions = operatorsForColumn(opColumn)}
    {@const opActive =
      filterMenuValues[opColumnId]?.operator ?? defaultOperatorFor(opColumn)}
    <div
      class="sv-grid-menu sv-grid-operator-menu"
      class:sv-grid-menu--sheet={sheetMenus}
      data-svgrid-menu={ctrl.gridDomId}
      role="menu"
      style={`left: ${operatorMenuPos.x}px; top: ${operatorMenuPos.y}px;`}
    >
      {#each opOptions as option (option.value)}
        <button
          type="button"
          class="sv-grid-menu-item"
          role="menuitemradio"
          aria-checked={opActive === option.value}
          onclick={() => {
            updateFilterOperator(opColumnId, option.value);
            closeMenus();
          }}
        >
          <span class="sv-grid-header-icon"
            >{@render icon(option.iconName)}</span
          >
          {operatorLabelFor(option, opColumn)}
        </button>
      {/each}
    </div>
  {/if}

  {#if inSuggestFor}
    {@const suggestColId = inSuggestFor}
    {@const selectedTokens = new Set<string | number>(
      splitInTokens(filterRowValues[suggestColId] ?? ""),
    )}
    <!-- Value suggestions for an `in` / `notIn` input. The wrapper swallows
         `mousedown` so clicking a row keeps focus in the input and the
         dropdown stays open for multi-select; the input's own blur handler
         closes it when focus truly leaves. The list still picks on `click`.
         Tokens the query is currently hiding ride along in the set, so a
         click never silently drops them. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="sv-grid-menu sv-grid-in-suggest"
      data-svgrid-menu={ctrl.gridDomId}
      style={`left: ${inSuggestPos.x}px; top: ${inSuggestPos.y}px;`}
      onmousedown={(event) => event.preventDefault()}
    >
      {#if inSuggestOptions.length}
        <SvListBox
          block
          checkbox
          multiple
          virtual={inSuggestOptions.length > FACET_VIRTUAL_THRESHOLD}
          rows={8}
          rowHeight={26}
          size="sm"
          ariaLabel={m.filterValuesLabel}
          options={inSuggestOptions}
          value={selectedTokens}
          onChange={(next) => {
            const picked = new Set(next as Set<string>);
            // Boxes that hold the whole list ("AAPL, MS") leave a half-typed
            // fragment in the token set. The pick REPLACES that fragment
            // rather than landing beside it as a stray filter value. The chip
            // input keeps its fragment out of `filterRowValues`, so this is a
            // no-op there.
            const fragment = trailingInToken(filterRowValues[suggestColId] ?? "");
            if (fragment) picked.delete(fragment);
            setFilterTokens(suggestColId, [...picked]);
            ctrl.inSuggestQuery = "";
          }}
        />
      {:else}
        <div class="sv-grid-facet-empty">{m.filterNoValues}</div>
      {/if}
    </div>
  {/if}

  {#if contextMenuFor}
    {@const items = contextMenuItems()}
    {@const gutter = items.some((it) => it.icon)}
    <div
      class="sv-grid-menu-backdrop"
      class:sv-grid-menu-backdrop--dim={sheetMenus}
      role="presentation"
      oncontextmenu={(e) => { e.preventDefault(); closeContextMenu(); }}
      onclick={closeContextMenu}
    ></div>
    <div
      class="sv-grid-menu sv-grid-context-menu"
      class:sv-grid-menu--sheet={sheetMenus}
      data-svgrid-menu={ctrl.gridDomId}
      role="menu"
      tabindex="-1"
      style={`left: ${contextMenuPos.x}px; top: ${contextMenuPos.y}px;`}
      use:keepInViewport={contextMenuPos}
      use:menuFocus={{ close: closeContextMenu, returnTo: () => ctrl.gridRootEl }}
      onclickcapture={offItem}
      oncontextmenu={(e) => e.preventDefault()}
    >
      {#each items as item (item.key)}
        {#if item.separator}
          <div class="sv-grid-menu-sep"></div>
        {:else}
          <button
            type="button"
            class="sv-grid-menu-item"
            role="menuitem"
            aria-disabled={!!item.disabled}
            onclick={() => { item.run?.(); closeContextMenu(); }}
          >
            <!-- Every item keeps the gutter once one has an icon, so the labels
                 line up. The label is its own span with no whitespace text
                 around it, so the button reads exactly its label. -->
            {#if gutter}<span class="sv-grid-menu-icon" aria-hidden="true">
                {#if typeof item.icon === "string"}
                  {@render icon(item.icon)}
                {:else if item.icon}
                  <svg class="sv-grid-menu-icon-own" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" focusable="false">
                    {#each item.icon.paths as path, i (i)}
                      <path d={path.d} fill={path.fill ? "currentColor" : "none"} stroke-width={path.width} stroke-dasharray={path.dash} />
                    {/each}
                  </svg>
                {/if}
              </span>{/if}<span class="sv-grid-menu-label">{item.label}</span>
          </button>
        {/if}
      {/each}
    </div>
  {/if}

  {#if commentEditFor}
    <div
      class="sv-grid-menu-backdrop"
      class:sv-grid-menu-backdrop--dim={sheetMenus}
      role="presentation"
      onclick={closeCommentEditor}
    ></div>
    <div
      class="sv-grid-menu sv-grid-comment-editor"
      data-svgrid-menu={ctrl.gridDomId}
      role="dialog"
      aria-label={ctrl.messages.menuEditComment}
      style={`left: ${commentEditFor.x}px; top: ${commentEditFor.y}px;`}
    >
      <!-- svelte-ignore a11y_autofocus -->
      <textarea
        class="sv-grid-comment-textarea"
        rows="3"
        placeholder={m.commentPlaceholder}
        autofocus
        bind:value={ctrl.commentDraft}
        onkeydown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") { e.preventDefault(); closeCommentEditor(); }
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveComment(); }
        }}
      ></textarea>
      <div class="sv-grid-comment-actions">
        <button type="button" class="sv-grid-comment-remove" onclick={removeComment}>{m.commentRemove}</button>
        <span class="sv-grid-comment-spacer"></span>
        <button type="button" class="sv-grid-comment-cancel" onclick={closeCommentEditor}>{m.commentCancel}</button>
        <button type="button" class="sv-grid-comment-save" onclick={saveComment}>{m.commentSave}</button>
      </div>
    </div>
  {/if}
