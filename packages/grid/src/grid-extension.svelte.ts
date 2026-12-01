/**
 * grid-extension registry - the seam an opt-in Enterprise module uses to add
 * whole field families to `<SvGrid>` without growing the free grid: cells
 * drawn by field type, a component after the last header cell and after the
 * last body row, and a mark on each row's header. Same shape as
 * `board-view` and `selection-bar-view`: a reactive holder the module fills
 * at load, read by the grid. Unset, each slot is one null check.
 *
 * ```ts
 * // in @svgrid/enterprise/fields, from enableFields():
 * import { registerGridExtension } from '@svgrid/grid'
 * registerGridExtension({ cell: FieldCell, headerEnd: ColumnAdder })
 * ```
 */
import type { Component } from 'svelte'
import { isValuelessOperator } from './filtering/filter-operator-catalogue'
import { addedFilterOperators } from './filter-operator-registry'

export type GridExtension = {
  /**
   * Fills in a column that sets `fieldType` (editor, alignment, width...) before
   * the grid reads it. `columns` is every leaf column, for types that refer to
   * other fields by name (a formula).
   */
  column?: (def: any, columns: ReadonlyArray<any>) => any
  /** Draws the body cell of a column that sets `fieldType` (and no `cell`). Props: `{ ctrl, row, column, value }`. */
  cell?: Component<any>
  /** Whether `cell` draws this column (its type has a cell of its own); the grid draws it otherwise. */
  hasCell?: (def: any) => boolean
  /**
   * Drawn after a body cell's content, inside the cell, for this cell (null:
   * nothing). For a mark that must not replace the cell: a proposed value
   * beside a select or a rating. Props: `{ ctrl, row, column, value }`.
   */
  cellDecor?: (ctrl: any, row: any, column: any) => Component<any> | null | undefined
  /** Rendered as the last child of the header row; it draws its own `<th>`. Props: `{ ctrl }`. */
  headerEnd?: Component<any>
  /** An icon before a column's header label (24x24 SVG path data), e.g. a field's type; null for none. */
  headerIcon?: (def: any) => string | null | undefined
  /** A note after a column's header label (a field's description): its text, shown on hover, and its icon (SVG path data). */
  headerNote?: (def: any) => { text: string; icon: string } | null | undefined
  /**
   * Draws the row-number cell's content in place of the number, for this
   * grid (null: the number). Props: `{ ctrl, row, rowIndex }`.
   */
  rowHeader?: (ctrl: any) => Component<any> | null | undefined
  /**
   * Draws a footer summary cell's content (the `summary` row) in place of
   * the computed text, for this grid (null: the text). Props:
   * `{ ctrl, column, text }`, `text` being what the grid computed.
   */
  summaryCell?: (ctrl: any) => Component<any> | null | undefined
  /**
   * Draws a group header's content after its toggle (the value, the count,
   * what else it shows), for this grid (null: the grid's label and count).
   * Props: `{ ctrl, row, column, value, count }`, `column` being the grouped one.
   */
  groupRow?: (ctrl: any) => Component<any> | null | undefined
  /** Rendered after the last body row; it draws its own `<tr>`. Props: `{ ctrl }`. */
  bodyEnd?: Component<any>
  /** Rendered in the footer under the summary row (`rowSummaries` on); it draws its own `<tr>`. Props: `{ ctrl }`. */
  footEnd?: Component<any>
  /**
   * Drawn over the table, inside the box that holds it (it does not scroll
   * with the rows), for this grid (null: nothing). Props: `{ ctrl }`.
   */
  overlay?: (ctrl: any) => Component<any> | null | undefined
  /** A color for a row's mark, set as `--sv-row-mark` on the row; null for none. */
  rowMarkColor?: (ctrl: any, row: unknown, rowIndex: number) => string | null | undefined
  /** Text for the row-number cell's `title`, so a mark is never color alone. */
  rowMarkLabel?: (ctrl: any, row: unknown, rowIndex: number) => string | null | undefined
  /**
   * Called after a cell's value was written by an edit, a checkbox toggle, a
   * paste, a fill or a clear, with the row object as it now is (e.g. to stamp
   * a "last modified" field). `rowId` is the row's id: asking the grid for it
   * walks the rows, so a bulk writer pays that per change. `offGrid`: a record
   * the grid may not hold, written from outside it.
   */
  cellEdited?: (ctrl: any, info: { row: unknown; columnId: string; rowId?: string; offGrid?: boolean }) => void
  /**
   * A copy, cut, clear, fill, move or Ctrl+Enter over the selection, asked before
   * the grid does it. True: the extension did it or refused it, and the grid does
   * nothing. Rows a row model has not loaded are out of the grid's reach.
   */
  rangeAction?: (ctrl: any, action: { kind: 'copy' | 'cut' | 'clear' | 'fill' | 'fillDown' | 'move' | 'entry'; drag?: any; toggled?: boolean; value?: unknown }) => boolean
  /** The column menu's sort labels for a column, e.g. ['1 → 9', '9 → 1'] (null: "ascending" / "descending"). */
  sortLabels?: (def: any) => readonly [string, string] | null | undefined
  /**
   * A column the menu may not pin, unpin or move to the other edge. `'right'`:
   * only the right edge is closed to it, it pins left and unpins (a table's
   * primary field, which leads whatever is pinned).
   */
  lockColumn?: (ctrl: any, columnId: string) => boolean | 'right'
  /** Items added to a column's menu (the menu loads on demand, so this costs the base nothing). */
  columnMenuItems?: (ctrl: any, columnId: string) => ReadonlyArray<GridExtensionMenuItem>
  /** Extra classes for the grid root, e.g. where marks are painted. */
  rootClass?: (ctrl: any) => string | null | undefined
  /**
   * A column's filter checklist (and its in / not-in suggestions) as shown:
   * relabel or reorder `options`, keeping each `value`, which is what the
   * filter matches. Runs in the menu chunk.
   */
  facetOptions?: (ctrl: any, column: any, options: Array<{ value: string; label: string; hint?: string }>) => Array<{ value: string; label: string; hint?: string }>
  /**
   * Drawn at the start of the status bar while `statusBar.rows` is on, outside
   * its live region (null: nothing). Props: `{ ctrl }`.
   */
  statusBarRows?: (ctrl: any) => Component<any> | null | undefined
  /**
   * Filter operators added to every grid, by id: the filter menu offers each
   * on columns of its `types`, the rows are filtered with its `compile`, and a
   * server data source receives what its `toServer` returns.
   */
  filterOperators?: Record<string, GridFilterOperator>
}

/** A filter operator a module adds (Enterprise's relative date operators). */
export type GridFilterOperator = {
  /** The filter menu label. */
  label: string
  /** Column data types whose filter menu offers it. */
  types: ReadonlyArray<'text' | 'number' | 'date' | 'boolean'>
  /** Takes no value, like Blank: the menu shows no value box. */
  valueless?: boolean
  /** The filter's own work once, then a test per cell. */
  compile: (filter: { value?: unknown; valueTo?: unknown }) => (cellValue: unknown) => boolean
  /**
   * The filter a backend receives in its place, in built-in operators, for an
   * operator a server cannot know (one measured from the browser's today).
   */
  toServer?: <T extends { operator: string; value?: unknown; valueTo?: unknown }>(filter: T) => T
}


/** One column-menu item from an extension. `icon` is SVG path data (24x24, stroked). */
export type GridExtensionMenuItem = {
  key: string
  label: string
  icon?: string
  disabled?: boolean
  /** Draw a separator above this item. */
  separatorBefore?: boolean
  run: () => void
}

let extension = $state.raw<GridExtension | null>(null)

/** Register (or extend) the grid extension. Enterprise modules call this. */
export function registerGridExtension(ext: GridExtension): void {
  extension = { ...extension, ...ext }
  if (ext.filterOperators) Object.assign(addedFilterOperators, ext.filterOperators)
}

/**
 * Columns as the grid should see them: every column with a `fieldType` passed
 * through the extension's `column`, header groups included. Returns the same
 * array when there is nothing to do.
 */
export function applyFieldColumns<A extends readonly unknown[]>(cols: A, leaves?: ReadonlyArray<any>): A {
  const fill = extension?.column
  if (!fill) return cols
  const all = leaves ?? leafColumns(cols)
  return cols.map((c: any) =>
    c?.columns?.length ? { ...c, columns: applyFieldColumns(c.columns, all) } : c?.fieldType ? fill(c, all) : c,
  ) as unknown as A
}

function leafColumns(cols: ReadonlyArray<any>): any[] {
  return cols.flatMap((c) => (c?.columns?.length ? leafColumns(c.columns) : [c]))
}

/** The filter operator a module added under this id (`filterOperators`). */
export const addedOperator = (op: string): GridFilterOperator | undefined => addedFilterOperators[op]

/** Takes no value input: Blank, Not blank, or an added operator that says so. */
export const takesNoValue = (op: string): boolean => isValuelessOperator(op as never) || !!addedOperator(op)?.valueless

/** The registered extension, or null when no module has registered one. */
export function getGridExtension(): GridExtension | null {
  return extension
}
