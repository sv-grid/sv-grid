# Field types

A column can say what it is - a rating, a URL, a single select with colored
options, a list of files - with `fieldType`, and set that type's properties
with `fieldProps`. The type fills in the editor, the format and the
alignment, and draws the cell when the type needs a cell of its own (stars,
links, file thumbnails). The same module adds a "+" after the last column to
create fields, a "+ Add row" line under the last row, status colors on the
row header, field actions in the column menu, and a view bar with saved grid,
Kanban, calendar, gallery and form views.

<div data-docs-demo="504-project-tracker" data-height="620"></div>

> **SvGrid Base, part of the Suite edition.** The `fieldType` / `fieldProps`
> column properties and the `rowAdder`, `rowColor`, `columnAdder`,
> `fieldMenu`, `expandRows` and `primaryField` props are part of the free
> `@svgrid/grid` types; what draws them is SvGrid Base
> (`@svgrid/enterprise/base`, or `@svgrid/enterprise/fields` for the field
> types alone). Without it a `fieldType` column draws as an ordinary column and
> the props do nothing. Without a Suite key the grid shows the Enterprise
> watermark and everything still runs. New here? [Build a project
> tracker](./base/start.md) first.

## Turn it on

`enableFields()` registers the built-in types for every grid on the page. It is
a separate module: `installEnterprise()` does not load it, so an app that never
calls `enableFields()` does not ship it.

```ts
import { enableFields } from '@svgrid/enterprise/fields'

enableFields()
```

## A table with views

`SvBase` is a grid with a view bar over it. Every prop it does not name
goes to the grid; `views` are the saved views and `activeView` the one shown.

```svelte
<script lang="ts">
  import { SvBase, type FieldView } from '@svgrid/enterprise/fields'

  let views = $state<FieldView[]>([
    { id: 'all', name: 'All tasks', type: 'grid' },
    { id: 'board', name: 'By status', type: 'kanban', stackBy: 'status' },
    { id: 'due', name: 'Due dates', type: 'calendar', dateField: 'due' },
    { id: 'cards', name: 'Gallery', type: 'gallery', coverField: 'files' },
    { id: 'form', name: 'Request a task', type: 'form' },
  ])
</script>

<SvBase {data} {columns} bind:views primaryField="task" editable
  showRowNumbers expandRows containerHeight={600} />
```

A grid, Kanban, calendar, Gantt or gallery view is the grid itself in another
mode (`board`, `scheduler`, `gantt`, `gallery`), so the filter and the sort
carry over; a form view is drawn beside the grid, which stays mounted under
it. In a board, calendar or gallery the bar's search narrows the records; the
text is not saved with the view. The Gantt type is
offered once the app has enabled the Gantt view; its task table holds the
primary field, the two dates and the working days.

`SvBaseViewBar` is the bar on its own, for a page that lays out its own
grid:

```svelte
<SvBaseViewBar {api} bind:views bind:activeView />
<SvGrid {data} {columns} onApiReady={(a) => (api = a)} />
```

## The view bar

From the left: the view switcher, then Hide fields, Filter, Group, Sort,
Color and Row height, and at the right the record count and search (the
grid's find bar, Ctrl+F). A button with something set says so ("2 hidden
fields", "Filtered by Status", "Sorted by 1 field") and is tinted. Each
setting goes through the grid's own state, so `api.getState()` holds it.

- **Hide fields**: a switch per field, a search, hide all / show all, and
  drag to reorder. The primary field is always shown.
- **Filter**: conditions on fields (below), joined by "and" or "or", with
  condition groups one level deep. Each change filters at once.
- **Group**: up to three fields, each with a direction. Group headers show
  the value as its cell draws it (see [Grouped records](#grouped-records)).
- **Sort**: fields in order, each with a direction labeled for its type:
  "1 → 9" for a number or a date, "A → Z" for text, "☐ → ☑" for a checkbox.
- **Color**: none, a single select's option colors, or conditions in order
  with a color each (the first match colors the row, where the `rowColor`
  prop's `target` says; a condition still missing its value colors nothing).
  A view with no color setting shows the `rowColor` prop's colors.
- **Row height**: short, medium, tall and extra tall (`rowHeights` on
  `SvBase` or `SvBaseViewBar` sets the list).

## Filter conditions

A condition is a field, an operator that fits the field's type and a value in
the control the field calls for. A condition without a value yet filters
nothing. The filter is the grid's advanced filter with its own expression
kind, `fieldFilter`, so `api.setAdvancedFilter` sets it and a saved view
keeps it.

| Field type | Operators |
|---|---|
| Text, long text, URL, email, phone, barcode, color, formula, lookup | contains, does not contain, is, is not, is empty, is not empty |
| Checklist | is complete, is not complete, % done ≥, % done <, has an item containing, is empty, is not empty |
| Time of day | is, is before, is after, is at or before, is at or after, is empty, is not empty |
| Number, currency, percent, rating, duration, autonumber, count, rollup | =, ≠, <, >, ≤, ≥, is empty, is not empty |
| Single select, user | is, is not, is any of, is none of, is empty, is not empty |
| Multiple select, multiple users | has any of, has all of, is exactly, has none of, is empty, is not empty |
| Date, created time, last modified time | is, is before, is after, is on or before, is on or after, is within, is empty, is not empty |
| Checkbox | is checked / unchecked |
| Attachment | file name contains, is empty, is not empty |
| Link to another table | contains, does not contain, is, is not (by the records' names), is empty, is not empty |

A date compares days: "today", "tomorrow", "one week ago", "one month from
now" or an exact date, and "is within" takes the past or next week, month or
year, or a number of days. A bare `'2026-10-14'` is that day where the user
is.

```ts
api.setAdvancedFilter({
  kind: 'fieldFilter',
  conjunction: 'and',
  conditions: [
    { column: 'status', kind: 'select', op: 'isAnyOf', value: ['Todo', 'Blocked'] },
    { column: 'due', kind: 'date', op: 'isWithin', value: { span: 'nextWeek' } },
  ],
})
```

## Saved views

A view is a name, a type and the settings it had when it was last left:

| Key | What it holds |
|---|---|
| `id`, `name`, `type` | `'grid'`, `'tree'`, `'kanban'`, `'calendar'`, `'timeline'`, `'gantt'`, `'gallery'`, `'chart'`, `'pivot'`, `'list'`, `'inbox'`, `'dashboard'` or `'form'` |
| `state` | the grid's state: sorts, groups, the filter, hidden fields, order, widths, pinned columns |
| `ownPins` | set when the view is kept: its pinned columns are the person's. A view without it that pins only the primary field (the grid did that by itself before 3.1.73) shows it unpinned |
| `rowHeight`, `color` | the row height and how rows are colored |
| `stackBy` | Kanban: the single select or user field the cards stack by |
| `dateField`, `endField` | calendar and Gantt: the dates a record starts and ends on |
| `progressField`, `dependencyField`, `zoom` | Gantt: a percent field the bars fill with, a link field to the same table naming what each record depends on, and the zoom it was left at |
| `coverField` | gallery: the attachment field whose first image is the cover |
| `chart` | chart: `kind` (`'bar'`, `'barH'`, `'line'`, `'pie'`, `'donut'`), `x` the field to group by, `y` a number field (else a count), `aggregation` (`'sum'` or `'avg'`) |
| `formFields`, `formTitle`, `formDescription` | form: the fields it asks for and its heading |

The view switcher creates a view of any type (a Kanban asks what to stack by,
a calendar which date field), renames, duplicates and deletes. A new view
starts plain: no filter, sorts or groups, every field shown. Changes to the
shown view are kept a moment after they are made, and `onViewsChange` reports
the list whenever it changes, so the app can store it. A Kanban card moved to
another lane, or a calendar record moved to another day, writes the field
through the grid's edit path (undo, validation, `onCellValueChange`); a date
field without a time shows as all-day events. A Kanban card draws its fields as their cells do (pills,
avatars, file thumbnails), and "+ Add a card" in a lane adds a record already
in that lane, named by the primary field. Double-click a card (or F2) to open its record. On
the calendar, picking a day adds a record on it and opens it with its name
ready to type.

A Kanban stacked by a field draws an "Uncategorized" lane only while a record
has no value in that field. A calendar view whose `color` is a single select
(`{ mode: 'field', field: 'stage' }`) colors each event as the record's
option, with the options above the calendar as a legend that hides and shows
their events.

## Gallery, chart and form views

A gallery draws each record as a card: the cover image, the primary field as
the title, and the fields the grid shows, each drawn as its cell draws it. The
cards follow the filter, the sort and the hidden fields; a click opens the
record. It is the grid's [gallery view](./rows/gallery.md) (`gallery`), set up
from the view: the cover field, the primary field as the title, the shown
fields as the card's fields.

A chart groups the records the view shows (its filter applies) by one field
and counts them, or adds up or averages a number field, as a bar, horizontal
bar, line, pie or donut chart. A single select keeps its options' order and
colors, a person and a linked record show by name, a date groups by month, and
the values read as the summed field writes them ("$480,000"). "Customize
chart" in the view bar changes the kind, the field and the value; the view
keeps them as `chart`:

```ts
{ id: 'pipeline', name: 'Pipeline value by stage', type: 'chart', chart: { kind: 'bar', x: 'stage', y: 'value' } }
{ id: 'funnel', name: 'Candidates by stage', type: 'chart', chart: { kind: 'donut', x: 'stage' } }
```

A form asks for the fields a person can fill in (computed fields are left
out), each with the editor its cell uses, and adds a row the way "+ Add row"
does: field defaults, the next autonumber, then what was typed, and
`onRowAdd`. `SvBaseForm` takes `fields`, `required`, `title`,
`description` and `onSubmit`; a field's `description` shows under it.

## The primary field

`primaryField` names the field that is the record's name. It is always the
first column, it cannot be hidden or deleted (the column menu does not offer
it), and it titles the expanded record, a gallery card and a calendar event.
It is not pinned until someone pins: pinning any field pins the primary field
too, before it, and unpinning the primary field unpins them all. It never
pins to the right edge. A field dragged before it goes back after it.

```svelte
<SvGrid {data} {columns} primaryField="task" />
```

## Declare columns by type

```ts
import type { GridColumns } from '@svgrid/grid'

type Task = { task: string; status: string; tags: string[]; due: string; score: number; budget: number; spec: string }

const columns: GridColumns<Task> = [
  { field: 'task', header: 'Task', fieldType: 'text' },
  {
    field: 'status',
    header: 'Status',
    fieldType: 'singleSelect',
    fieldProps: { options: [{ value: 'Todo', color: '#64748b' }, { value: 'Done', color: '#16a34a' }] },
  },
  { field: 'tags', header: 'Tags', fieldType: 'multiSelect', fieldProps: { options: [{ value: 'Design' }, { value: 'Docs' }] } },
  { field: 'due', header: 'Due', fieldType: 'date', fieldProps: { dateFormat: 'friendly' } },
  { field: 'score', header: 'Score', fieldType: 'rating' },
  { field: 'budget', header: 'Budget', fieldType: 'number', fieldProps: { format: 'currency', symbol: '€', symbolPosition: 'after', precision: 0 } },
  { field: 'spec', header: 'Spec', fieldType: 'url' },
]
```

A property the column sets itself wins over its type:
`{ fieldType: 'number', align: 'left' }` stays left-aligned.

| Type | `fieldProps` |
| --- | --- |
| `text` | `default` |
| `longText` | `richText` (**bold**, *italic*, `code`, [links](https://svgrid.com), "- " lists; drawn as elements, never as HTML) |
| `richText` | `toolbar` (`standard`, `full`); values are HTML, sanitized when stored and again when drawn |
| `attachment` | `accept`, `maxFiles`, `maxSize`, `upload` |
| `checkbox` | `icon` (`check`, `x`, `star`, `heart`, `thumbsUp`, `flag`, `dot`), `color`, `default` |
| `singleSelect`, `multiSelect` | `options` (`{ id?, value, label?, color? }[]`, 40 colors in the editor, sort A to Z), `default` |
| `user` | `multiple`, `default`; the people come from `setFieldUsers` |
| `date` | `dateFormat` (`local`, `friendly`, `us`, `european`, `iso`), `time`, `timeFormat` (`12hour`, `24hour`), `gmt` (one time zone for everyone), `showTimeZone`, `defaultToday` |
| `phone`, `email`, `url` | none |
| `barcode` | none; on a phone the cell has a scan button (the browser's BarcodeDetector, or an app's own scanner given with `setBarcodeScanner(() => Promise<string \| null>)`, which the view bar's Scan to find uses too) |
| `checklist` | none; values are `{ id, text, done }[]` |
| `color` | `default`; values are `'#rrggbb'` |
| `button` | `label`, `color`, `action` (below), `url`, `values`, `doneLabel`, `template`, `recordAction`, `copy`, `when`, `ask`, `askText`, or `onClick` set in code |
| `number` | `format` (`integer`, `decimal`, `currency`, `percent`), `precision` 0 to 8, `step` (the editor's spinner, default 1), `separators` (`local`, `comma-period`, `period-comma`, `space-comma`, `space-period`), `showThousands`, `abbreviation` (`none`, `thousand`, `million`, `billion`; not for percent), `allowNegative`, `default`; currency: `symbol`, `symbolPosition` (`before`, `after`); percent: `showBar`, `points` (values 0 to 100 instead of fractions) |
| `duration` | `durationFormat` (`h:mm`, `h:mm:ss`, `h:mm:ss.S`, `h:mm:ss.SS`, `h:mm:ss.SSS`); values are seconds, typed as `1:30` or `1h 30m` |
| `timeOfDay` | `timeFormat` (`12hour`, `24hour`), `showSeconds`, `default`; values are `'HH:MM'` (24 hour), `'HH:MM:SS'` with seconds |
| `rating` | `max` 1 to 10, `icon` (`star`, `heart`, `thumbsUp`, `flag`, `dot`), `color` |
| `timer` | `durationFormat` (`h:mm`, `h:mm:ss`), `color`; values are seconds once stopped, and `{ total, since }` while running (`since` an ISO time). The cell's button (or Enter, Space) starts or stops it, each run adding to the total, and the time ticks each second while it runs; a typed `1:30` or `45m` sets the time. Formulas, rollups, sums, sorting, filters and exports read it as seconds, a running timer's run so far included (`timerSeconds`) |
| `vote` | `icon` (`up`, `thumb`, `heart`), `color`; values are the voters' user ids. A click on the selected cell (or Enter, Space) adds the signed-in person's vote or takes it back; it sorts by the count and filters as people |
| `sparkline` | `chart` (`line`, `area`, `bar`), `color`, `showLast`; values are numbers, typed or pasted as `3, 7, 4, 9`, sorted by the last |
| `formula` | `formula`, `result` (`auto`, `number`, `currency`, `percent`, `date`) and that format's options |
| `createdTime`, `lastModifiedTime` | the date options; last modified also `watch` (`all`, `specific`) and `watchFields` |
| `createdBy`, `lastModifiedBy` | last modified by: `watch`, `watchFields`; the user comes from `setCurrentUser` |
| `autoNumber` | none |
| `link` | `table` (from `registerLinkedTable`), `multiple` |
| `lookup` | `linkField`, `field` |
| `rollup` | `linkField`, `field`, `aggregation` (`SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `COUNTA`, `COUNTALL`, `ARRAYJOIN`, `ARRAYUNIQUE`, `CONCATENATE`, `AND`, `OR`), `precision` |
| `count` | `linkField` |

A number field has one editor for every format. The box shows the plain
number with the field's decimal character, the currency symbol (before or
after) or the percent sign right beside it, and a spinner at the cell's
edge: its arrows, or Up and Down, add or take away `step` (Shift: ten
times). It reads what people type the way the field writes it: its own
separators, a pasted symbol or percent sign, `2.5k`, `3M`, `(120)` for -120.
Enter commits and moves a row down, Tab a column across. The value is stored
as typed: precision is how the field shows it, and only an `integer` field
rounds, to whole numbers. A number with more than 15 significant digits stays
exact as text, in the cell, the box and the write. A box left as it opened
stores nothing. Text that is not a number, or a
negative where the field allows none, keeps the box open and says why under
the cell. Pasting `$1,200.50` into the cell is read the same way. Columns
with the older `currency` and `percent` field types keep working and open in
the field editor as a number in that format.

### Button

A Button field draws a button in every record. What it does is its `action`:

| `action` | What a press does | Its properties |
| --- | --- | --- |
| `link` (the default) | Opens a link. Web links open in a new tab, a link to this site (`/orders/7`) in the same tab, and `mailto:`, `tel:` and `sms:` in the app that takes them. Nothing else opens (no `javascript:` or `data:`) | `url`: text starting as a link does, with `{Field name}` filled in and URL-encoded (`https://maps.google.com/?q={Address}`), or else a formula, as Airtable's button takes one (`"mailto:" & {Email} & "?subject=" & ENCODE_URL_COMPONENT({Name})`, or `{Website}` for the link a field holds). A bare `example.com` is a web link |
| `automation` | Runs the automations whose trigger is "A button is pressed" on this field | none |
| `update` | Sets fields of the record, in one step that Ctrl+Z takes back | `values`: column id to value, written as an automation's "Update the record" writes them (an option's name, `today+7`, `{Task} done`); in a person field `me` is whoever presses. `doneLabel`: once the record holds the values the button shows a check and this label, and is not pressed again |
| `template` | Fills the record's empty fields from one of the table's record templates; fields that have a value keep it | `template`: the template's id; `doneLabel` as above, once nothing is left to fill |
| `recordAction` | Runs one of the app's record actions (`setRecordActions`): Print, Make a document | `recordAction`: its id |
| `copy` | Copies text made from the record | `copy`: text with `{Field name}`, or a formula after `=` |
| `duplicate`, `delete`, `open` | Duplicates the record, deletes it (after the usual question), or opens it | none |

Every button also takes `when`, a condition (the view bar's filter, a
`FieldFilter`): on records that do not match it is greyed out, and its tooltip
says what it waits for, such as "Only when Status is any of Draft, Decide." `ask: true` asks before it runs (`askText` is the question, "Are you
sure?" by default); a delete always asks. A person who may only read cannot
press one that changes records (`update`, `template`, `duplicate`, `delete`,
`automation`), and a shared base runs none of them.

`who` keeps the button to some people: user ids, and `field:<field>` for
whoever a person field of the record names (`who: ['field:approver']`: only
the request's approver presses Approve). A button that changes a field is
also held to that field's "Who can edit": it is greyed out for someone who
may not set the value on this record, with the field's lock as its tooltip.

An open record (the record view, on a computer or a phone) shows the same
button, pressed the same way: it asks first, shows its done label, and keeps
to `when` and `who`. When it cannot be pressed there, the reason is written
under it, since a phone shows no tooltip.

Whatever the action, the automations listening on the button run after it,
on the record as the action left it. A `link` button with no link to open runs
them alone, as a button did before it had actions.

Outside `<SvBase>`, in a plain grid, a button opens its link or copies its
text; the actions that need a base's records are not offered.

```ts
const finish = {
  field: 'finish',
  header: 'Finish',
  fieldType: 'button',
  fieldProps: {
    label: 'Mark done',
    action: 'update',
    values: { status: 'Done', closed: 'today', owner: 'me' },
    doneLabel: 'Done',
    when: { kind: 'fieldFilter', conjunction: 'and', conditions: [{ column: 'status', kind: 'select', op: 'isNot', value: 'Done' }] },
    ask: true,
    askText: 'Close this task?',
  },
}
```

Long text opens a panel over the cell with room for paragraphs: Enter
starts a new line, Ctrl+Enter (Cmd+Enter), Tab or a click outside saves,
Escape leaves the cell as it was. With its Markdown option (`richText`) on,
the panel names the markup the cell draws.

Rich text opens the same kind of panel with a formatting toolbar over the
text: bold, italic, underline, strikethrough, bullet and numbered lists, links
and clear formatting. The `full` toolbar adds headings, quotes, code blocks,
undo and redo. Ctrl+B, Ctrl+I and Ctrl+U format the selection and Ctrl+K adds
a link; the keys that save and cancel are the long text's. A key typed on the
cell goes on at the end of the text instead of replacing it. The value is HTML.
It is sanitized when it is stored and again before a cell draws it: scripts,
styles, event attributes and `javascript:` links are removed. In a grid row
the paragraphs and list items run on one line, a taller row height shows them
as lines, and the expanded record and the form show all of it. A link in a
cell opens in a new tab. Search, the filter, sorting, a copy, a lookup and a
formula read the words without the markup, so `LEN({Notes})` counts letters.
Converting a long text to rich text makes each line a paragraph and renders its
Markdown; converting back keeps one line per paragraph and list item.

<div data-docs-demo="722-base-rich-text" data-height="620"></div>

```ts
import type { GridColumns } from '@svgrid/grid'

type Post = { title: string; brief: string | null }

const columns: GridColumns<Post> = [
  { field: 'title', header: 'Title', fieldType: 'text' },
  { field: 'brief', header: 'Brief', fieldType: 'richText', fieldProps: { toolbar: 'full' } },
]
```

A duration uses the same editor in its own format: `2:00` in the box,
`1:30` or `1h 30m` typed, a minute a step (a second when the format shows
seconds). A date opens with the date written as its cells write it
(`October 24, 2026` for friendly) and a calendar, with a time tab when the
field has a time. It reads `12/24/2026`, `12/24/26`, `12/24` (this year),
`2026-12-23`, `Dec 22, 2026` and `22 December 2026`, each with a time after it
if the field has one. Which of `3/4` is the day follows the field's date
format, then the viewer's locale; a number that cannot be a month settles it.
Text that is no date says so under the cell and keeps the box open. A date
without time is stored as the calendar date (`'2026-10-24'`), never moved
across a day by a time zone.

In a base, Enter on a selected cell opens its editor (inside a selected block
it walks the block), a key typed on a date or a link cell starts editing, as it
does on text, and Space or Enter on a checkbox cell ticks it.

Records keep an option's name. Rename an option in the field editor and every
record that holds it takes the new name, on a board its cards stay in the lane,
and what names the option follows: a view's filter and condition colors, form
logic, dashboard tiles, automations and the field's default. Remove an option and
the editor says how many records hold it, next to Save; saving clears it from
them, and their cards go to the Uncategorized lane. Ctrl+Z puts it all back. On a
table in a database a rename is a write to each record that holds it, a block at
a time, and the tab bar says how far it has got. The option's `id` is how a save
tells a rename from a remove and an add; the editor gives one to any option
that has none.

A select cell opens a panel over itself: the chosen options as pills (each
with a remove button), a search box and the options. Typing filters them; a
value that is not an option yet is offered as "Add option", which adds it to
the field (with a color, through `onColumnChange`) and picks it. A multiple
select stays open to pick more; Backspace in the empty search box removes the
last choice. On a single select, Delete or Backspace in the empty search box
empties the cell, as Delete on the closed cell does. A user field opens the same panel with the people from
`setFieldUsers`, each with the avatar and name its cells show.

A `default` (or a type's own new-row value: today, the next autonumber, the
created time, the current user) fills the rows the row adder adds. Computed
and automatic fields are read-only; autonumber and created time give every
existing row a value when the field is created.

URL, email and phone cells become links only for the schemes they mean
(`http(s):`, `mailto:`, `tel:`). A value such as `javascript:alert(1)` stays
text. A cell takes any text, and one that is not an address shows as plain text
with no link; a form refuses it. Give the column a `validate` to hold cells to
the same rule.

## Checklists, colors and times of day

<div data-docs-demo="715-base-checklist-color-time" data-height="620"></div>

```ts
const columns = [
  { field: 'session', header: 'Session', fieldType: 'text' },
  { field: 'prep', header: 'Prep', fieldType: 'checklist' },
  { field: 'track', header: 'Track', fieldType: 'color' },
  { field: 'starts', header: 'Starts', fieldType: 'timeOfDay', fieldProps: { timeFormat: '12hour' } },
]

const row = {
  session: 'Opening keynote',
  prep: [
    { id: 's1', text: 'Slides final', done: true },
    { id: 's2', text: 'Mic check', done: false },
  ],
  track: '#2d7ff9',
  starts: '09:00',
}
```

In a grid a click on a checkbox's box, a star, a vote, a timer's button or a button acts at once, and
selects the cell too. A click on the rest of the cell only selects it, so a click to
select never changes a record. A double-click on a button runs it once.

On anything else the first click selects the cell and never leaves the page. A click
on the cell already selected then acts: it follows a link (`url`, `email`, `phone`, a
link in rich text), opens a linked record from its chip, and opens the panel of a
checklist or attachment. Ctrl or Cmd click follows a link at once, and a double-click
edits the cell. A finger's tap follows the same rules: it selects a link cell, and the
next tap follows the link. A card, a form and an open record have no cell to select,
so a click acts there at once. In a plain grid a
checkbox column that wants a click to select first sets `toggleOnSecondClick`; a
field's column has it.

A **checklist** holds to-do items in order, each `{ id, text, done }`. The
cell shows `1/2` and a bar, green once every item is done. A click on them
in the selected cell (or Enter, a double-click, a typed key, which starts a new
item) opens a panel over the cell; the first click only selects it. In the panel, tick
an item, rename it in place, drag it by its handle or move it with Alt+Up
and Alt+Down, delete it, and add one in the box at the bottom (Enter adds
and stays there). Ctrl+Enter, Tab, Done or a click outside saves; Escape
leaves the cell as it was. It sorts by the share done, and groups into Not
started, In progress and Done, with empty checklists last. Those groups have
no "+", and Insert record above or below leaves the new record's checklist
empty: a copy would duplicate someone's to-dos. A column of your own groups
by what its value amounts to with `groupValue: (value) => key`.

As text a checklist is one item per line, `[x] Done item` or `[ ] Open item`.
That is what a type change to long text, an export and a lookup write, and
a paste, a CSV import or a type change from text read: a line with no mark
is an open item, and `- [x]` (a Markdown task list) works too. A copy
(Ctrl+C) puts the items on one line, `[x] Slides final [ ] Mic check`; the
field reads several marks on one line as several items.

A **color** is stored lower case as `'#rrggbb'`. The cell shows a swatch and
the code. The editor offers the 40 option colors (Arrow keys walk them) and
a box for a code. A paste or the box reads `#rgb`, `#rrggbb`, `2d7ff9`
(without `#` when the code has a digit), `rgb(45, 127, 249)` and these CSS
names: black, white, gray, grey, silver, red, maroon, orange, yellow, olive,
lime, green, teal, cyan, aqua, blue, navy, purple, magenta, fuchsia, pink,
brown, gold, indigo, violet. Anything else (another name, `hsl()`, a color
with alpha) is refused: a paste keeps the old value and the editor says so.
Colors sort around the color wheel from red, grays last, and filter as text.

A **time of day** has no date. It is stored as `'HH:MM'` on a 24-hour clock
(`'HH:MM:SS'` when the field shows seconds) rather than seconds since
midnight: it reads the same in JSON, a CSV and a SQL `time` column, sorts in
time order as text, and cannot be mistaken for a `duration`, which is
seconds. `timeFormat` only changes what the cell shows (`2:05 PM` or
`14:05`). Typed or pasted, it reads `14:05`, `9:30 am`, `9.30 p.m.`, `2pm`,
`0930`, `noon` and `midnight`; without `showSeconds` the seconds are
dropped. In the editor Up and Down move by 15 minutes (Shift: an hour). A
filter compares to the minute ("is 9:30" holds 9:30:15) unless its value
names seconds.

A CSV import gives a column of times (`9:00 am`, `22:30`) a time of day
field, a column of `#` codes a color field, and a column whose every value
starts with `[x]` or `[ ]` a checklist. Changing a duration to a time of day
reads its seconds as the time since midnight; a date with a time gives its
local time. In SQL (`baseToSql`) a checklist is `jsonb` and a time of day
`time`.

## Attachments

An attachment cell holds an array of files:

```ts
import type { Attachment } from '@svgrid/enterprise/fields'

const files: Attachment[] = [
  { id: 'a1', url: 'https://cdn.example.com/plan.png', name: 'plan.png', type: 'image/png', size: 48213 },
  { id: 'a2', url: 'https://cdn.example.com/spec.pdf', name: 'spec.pdf', type: 'application/pdf' },
]
```

Images show as thumbnails, other files as chips, as many as the column width
holds and then "+N". Enter or a double click opens the dialog: add files with
the picker, by dropping them, by pasting them or by URL; remove, reorder (drag,
or Alt+Left / Alt+Right) and preview (images and PDFs inline). Files dropped on
the cell itself are added without the dialog. A view downloaded from a base
writes the file names. A
copy in `<SvBase>` writes their URLs, and pasting text adds one attachment per
http(s) URL in it, so a copied cell pastes as the same files. In a base, people
and links copy as names too, and a pasted name finds its person or record. How
every field copies, pastes and fills is in
[Copy, paste and fill in a base](#copy-paste-and-fill-in-a-base).

Uploading is yours to decide. Set one uploader for the app, or one per column
in `fieldProps.upload`; it gets the file, the row and an abort signal, reports
progress, and returns the attachment. A failed upload stays in the dialog with
Retry.

```ts
import { setAttachmentUploader } from '@svgrid/enterprise/fields'

setAttachmentUploader(async (file, { signal, onProgress }) => {
  const res = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file, signal })
  if (!res.ok) throw new Error(`Upload failed (${res.status})`)
  onProgress(1)
  const { url } = (await res.json()) as { url: string }
  return { id: url, url, name: file.name, type: file.type, size: file.size }
})
```

With no uploader, added files stay in the page as `blob:` URLs and are gone
on reload. Thumbnails use `http(s):`, `blob:` and raster `data:image` URLs
only.

## People, linked tables and formulas

User fields choose from the people you list; created by and last modified by
write whoever you say is signed in. Link fields point at rows of a table you
register; lookup, rollup and count read through a link field.

```ts
import { registerLinkedTable, setCurrentUser, setFieldUsers } from '@svgrid/enterprise/fields'

setFieldUsers([
  { id: 'u1', name: 'Ana Ruiz' },
  { id: 'u2', name: 'Ben Okafor', avatarUrl: 'https://cdn.example.com/ben.png' },
])
setCurrentUser({ id: 'u1', name: 'Ana Ruiz' })

registerLinkedTable({
  id: 'milestones',
  name: 'Milestones',
  primaryField: 'name',
  rows: () => [{ id: 'm1', name: 'Beta', date: '2026-10-31' }],
  // A field's type, when it has one, is how a lookup shows it.
  fields: [{ field: 'name', header: 'Name' }, { field: 'date', header: 'Date', fieldType: 'date', fieldProps: { dateFormat: 'friendly' } }],
})

const columns = [
  { field: 'milestone', header: 'Milestone', fieldType: 'link', fieldProps: { table: 'milestones', multiple: false } },
  { field: 'milestoneDate', header: 'Milestone date', fieldType: 'lookup', fieldProps: { linkField: 'milestone', field: 'date' } },
  { field: 'total', header: 'Total', fieldType: 'formula', fieldProps: { formula: '{Qty} * {Unit price}', result: 'currency', precision: 2 } },
]
```

A link cell shows one chip per linked record. The first click selects the cell, as on any cell; a click on a chip of the selected cell opens that
record (its fields, read-only: the table is the app's), and resting the
pointer on one previews it. A table with a `create` function lets the link
picker add a record: a search that names no record offers "+ Create" for it,
picked at once.

```ts
let milestones = [{ id: 'm1', name: 'Beta', date: '2026-10-31' }]
registerLinkedTable({
  id: 'milestones',
  name: 'Milestones',
  primaryField: 'name',
  rows: () => milestones,
  create: (name) => {
    const row = { id: `m${milestones.length + 1}`, name, date: '' }
    milestones = [...milestones, row]
    return row
  },
})
```

A formula refers to fields by name in braces and supports `+ - * /`, `&` to
join text, comparisons, and functions such as `IF`, `SWITCH`, `AND`, `OR`,
`CONCATENATE`, `LEFT`, `ROUND`, `SUM`, `DATEADD` and `DATETIME_DIFF`
(the editor lists them all). It is parsed into functions once, never
evaluated as code; a formula that does not compile shows `#ERROR` in its
cells and its message in the field editor.

## Tables and links

`<SvBase tables>` holds several tables, one tab each. A table is its records,
its fields and its views; `id` is what link fields name.

```ts
import { SvBase, type BaseTable } from '@svgrid/enterprise/base'

let tables: BaseTable[] = [
  {
    id: 'deals', name: 'Deals', primaryField: 'deal', data: deals,
    columns: [
      { field: 'deal', header: 'Deal', fieldType: 'text' },
      { field: 'account', header: 'Account', fieldType: 'link', fieldProps: { table: 'accounts', multiple: false, inverse: 'deals' } },
    ],
    views: [{ id: 'all', name: 'All deals', type: 'grid' }],
  },
  {
    id: 'accounts', name: 'Accounts', primaryField: 'name', data: accounts,
    columns: [
      { field: 'name', header: 'Name', fieldType: 'text' },
      { field: 'deals', header: 'Deals', fieldType: 'link', fieldProps: { table: 'deals', inverse: 'account' } },
      { field: 'pipeline', header: 'Pipeline', fieldType: 'rollup', fieldProps: { linkField: 'deals', field: 'value', aggregation: 'SUM' } },
    ],
  },
]
```

```svelte
<SvBase bind:tables editable columnAdder fieldMenu onTablesChange={save} />
```

The tabs take the theme's colors: the tables sit on its muted surface and the
shown one is marked with its accent. They switch tables; double-click one, or use its menu, to rename it. The
menu also duplicates and deletes the table (deleting asks first and lists the
link fields that go with it), and "Add table" starts a new one with a Name,
Notes and Status field. A record of a base has an `id`, and the row adder
gives a new one its own.

Every table of the base is a table a link field can point at. A link field
from one table to another gets a field in the other table that links back
(`fieldProps.inverse` on each names the other), and the two stay in step:

- Linking a deal to an account lists the deal on the account, and the other
  way round. Deleting records takes them out of the links on the other side.
- Pointing the field at another table moves the field back to that table and
  clears the old links. Turning the field into another type, or deleting it,
  takes the field back with it; the delete asks first and names the lookups,
  rollups and counts that read it, which go with it.
- Deleting a table deletes the link fields that point at it, and the
  lookups, rollups and counts that read those links.

A rollup of amounts shows as the amounts do ("$482,000"). A linked record
opened from a chip has "Open in {table}", which switches to that tab with
the record expanded. `onTablesChange` hands over every table after each
change to records, fields, views or tables, ready to store.

To keep the records in a database instead, give each table a `source`: the
base loads from it and writes every change back, a link to one record as a
foreign key and a link to many through a junction table. See
[Keep a base in a database](./base/data.md).

## Automations

A table's `automations` do things on their own when a record is created,
changes, starts matching a condition, is sent with a form or has its button
pressed, or at a scheduled time: update the record, create a record in any
table and link it back, show a notice, color the record while it matches, or
run an action your app adds. "Automations" in the view bar edits them and
lists every run. See [Automations](./base/automations.md).

## Add a row

`rowAdder` draws "+ Add row" under the last row. A click appends a row, scrolls
to it and starts editing its first editable cell, then fires `onRowAdd` with
the row so you can store it.

```ts
import type { RowAdderConfig } from '@svgrid/grid'

const rowAdder: RowAdderConfig<{ status: string }> = {
  label: 'Add task',
  defaults: () => ({ status: 'Todo' }),
}
```

With the grid's `rowDragManaged`, rows drag into a new order by their row
number, but only while nothing sorts or groups them: in a sorted table the
order is the sort's, so the fields module turns dragging off until the sort is
cleared.

## Expand a row

`expandRows` (with `showRowNumbers`) makes the row number the row's handle:
on hover it turns into a checkbox that selects the row and an expand button.
Expand opens the row as a record: every field with its name and type icon,
its value drawn as the cell draws it, and the same editor the cell uses one
click away. A value changed there is written the way a cell edit is, so undo,
validation, `onCellValueChange` and last-modified fields behave the same.
The arrows step through the rows in the grid's order. Space on a selected
cell (not a checkbox) opens its row too.

Fields the grid hides are listed under the others, folded, and read-only. Beside
the fields is the record's activity: the changes made to it in this session
(who changed which field to what) and its comments. Comments live in memory
unless the app keeps them:

```svelte
<SvGrid {data} {columns} showRowNumbers expandRows editable />
```

```ts
import { setRecordComments } from '@svgrid/enterprise/fields'

setRecordComments({
  list: (rowId) => comments.filter((c) => c.rowId === rowId),
  add: (rowId, comment) => saveComment(comment),
})
```

## Drag to pin columns

The grid's [`pinSplitter`](./columns/column-pinning.md#drag-to-pin) works over
field columns too: drag the divider at the edge of the pinned columns to pin
more or fewer. With a `primaryField` the pinned columns start with it, and
dragging the divider back to the start unpins them all.

```svelte
<SvGrid {data} {columns} showRowNumbers pinSplitter primaryField="task" />
```

## Taller rows

Row height is the grid's `rowHeight`; a view can offer it as short, medium,
tall and extra tall (34, 56, 88, 128 in the demo above). From 48px the field
cells use the height: content starts at the top, text wraps to as many lines
as fit (2 to 6), select pills wrap, long text keeps its line breaks and
attachment thumbnails grow with the row.

## Summaries at the bottom

With the grid's `summary` prop on, each field's cell in the footer row picks
its own summary: a click offers what fits the field (sum, average, median,
min, max, range for numbers; checked for a checkbox; earliest, latest and the
span for dates; empty, filled, unique and their percentages for every field).
The result is written as the field writes its values (`Sum $17,700`,
`Average 42%`). The choice is kept in `fieldProps.summary` and reported
through `onColumnChange`, so it can be set in the column too:

```ts
{ field: 'budget', header: 'Budget', fieldType: 'number', fieldProps: { format: 'currency', summary: 'sum' } }
```

## Grouped records

Grouped by a field (the view bar's Group, the column menu, or `groupBy`), each
group's header shows the field's name over its value, drawn as the cell draws
it (a select's pill, a person's avatar), the number of records, the summaries
the fields picked for that group ("Budget $4,300"), and "+" to add a record
that is already in the group: it gets the group's value, and its parent
groups' values, before editing starts.

A single select sorts and groups in the order of its options ("Q4 2026"
before "Q1 2027" before "Later"), not alphabetically. With a filter on, the
group's count and summaries, the record count in the view bar and the footer
totals leave out the records the filter hides, whether the group is open or
closed.

## Act on selected rows

Tick rows with the row header's checkbox (`expandRows`) or the selection
column, and the grid's [selection bar](./rows/selection-bar.md) acts on all of
them: `'editFields'` sets fields on every selected row with each field's own
control, `'deleteRows'` deletes them after an inline confirm.

```svelte
<SvGrid {data} {columns} showRowNumbers expandRows
  selectionBar={['selectAll', 'editFields', 'deleteRows']}
  onRowsDelete={(e) => (data = e.data)} />
```

## Color rows by status

With `fieldMenu`, a single select's column menu has "Color rows by this
field" (and "Stop coloring rows" on the one in use): the rows take that
field's option colors at once, and `onRowColorChange` reports the choice so
the app can keep it as `rowColor`.

`rowColor` gives each row a color on its row header: a 3px stripe on the
leading edge, with the row number left as it is. Color by a select field and
each row takes its option's color; or give rules, first match wins.
`target: 'bar'` puts the stripe on the first cell (for grids without row
numbers), `target: 'row'` tints the whole row. The row header also gets the status as its title, so the color is
never the only signal. Only rendered rows are colored, so it costs nothing at
a million rows.

```ts
import type { RowColorConfig } from '@svgrid/grid'

type Task = { status: string; budget: number }

const byStatus: RowColorConfig<Task> = { field: 'status' }
const byRule: RowColorConfig<Task> = {
  target: 'row',
  rules: [{ when: (row) => row.budget > 2500, color: '#f59e0b', label: 'Over budget' }],
}
```

## Create and edit fields

`columnAdder` draws a "+" after the last column. It opens the field editor: a
name, a type (`{ types: [...] }` limits the list) and that type's properties.
A field left unnamed is named after its type (`Number`, then `Number 2`).
Every field column shows its type's icon before the header label.
`fieldMenu` adds Edit field, Insert left, Insert right, Duplicate field, Hide
field and Delete field to every column menu; with a view bar over the grid,
also "Filter by this field" and "Group by this field", which add the condition
or group and open the bar's panel. The menu's sort items are labeled for the
field ("Sort 1 → 9", "Sort A → Z"). A field's description shows as an info
mark after its name, read on hover.

Changing a field's type converts its values where they can be (a number typed
as text stays a number, a comma list becomes multiple-select values, URLs in
text become attachments); before applying, the editor says how many cells
would be cleared. A select made from other values starts with those values as
its options.

The grid keeps no schema. Every change fires an event with the whole column
list after the change, as you declared it, and the converted rows when values
changed. Store them and the grid stays in step:

```ts
type Row = Record<string, unknown>
let columns: Record<string, unknown>[] = []
let rows: Row[] = []

function onFieldChange(e: { columns: Record<string, unknown>[]; data?: Row[] }) {
  columns = e.columns
  if (e.data) rows = e.data
}
// <SvGrid {columns} data={rows} columnAdder fieldMenu
//   onColumnAdd={onFieldChange} onColumnChange={onFieldChange} onColumnRemove={onFieldChange} />
```

## Copy, paste and fill in a base

Ctrl+C writes what a cell shows, and a paste reads that text back, so a sheet
gets `$1,200.00`, `50%`, `1:30` and `October 9, 2026`, not the stored number
or code behind them. People, links and options copy by name, attachments by URL.

A paste of a copy made on the same page brings back the value the cell stored,
not only what its text says: 12.5% shown as `13%` stays 12.5%, rich text keeps
its bold, and a person stays that person when two people share a name. It does
so in a field of the same type that shows the value as the same text. Text from
anywhere else is read as written.

A cell holding a line break or a tab is quoted on the clipboard, as Excel writes
one, with an inner quote doubled, and a paste reads it as one cell. Excel's and
Google Sheets' own quoted text reads the same way. A word that only has quote
marks around it (`"hello"`) stays as it is.

Text a field cannot read leaves the cell as it was, and the page says so once for
the whole paste.

The fill handle and Ctrl+D work by the same rule in every field:

- One source cell copies. Text, numbers and dates included: `Call 2` stays
  `Call 2`, and a date repeats.
- Two or more source cells continue a series in a number or date field, in any
  format: 10, 20 goes on 30, 40, and dates a week apart go on weekly. A run with
  uneven steps follows its trend in a number field and repeats in a date field.
  Every other field repeats the source cells, durations and times of day
  included.
- A value the field cannot hold is not written: the cell keeps its value and the
  page says so. A series running below zero stops at a field that refuses
  negatives; an integer field rounds.
- Filling sideways crosses fields, so the value goes as a copy and paste would: as
  the first field shows it, read by the field it lands in.

Ctrl+D copies the top row of the selection down it. With one row selected it
copies the row above into it. Both are one undo step.

Computed fields (formula, lookup, rollup, count, autonumber, the created and
modified stamps, buttons) copy as they show and take no paste or fill.

## Your own field type

`registerFieldType` adds a type, or replaces a built-in one with the same id.
`fill` sets up the column; `properties` is what the field editor shows for it;
`cell` (optional) is a Svelte component that draws the cell and receives
`{ value, props, row, column }`.

```ts
import { registerFieldType } from '@svgrid/enterprise/fields'

registerFieldType({
  id: 'sku',
  label: 'SKU',
  defaults: { prefix: 'SKU-' },
  properties: [{ key: 'prefix', label: 'Prefix', kind: 'text' }],
  fill: (def, props) => ({
    ...def,
    editorType: def.editorType ?? 'text',
    formatter: def.formatter ?? ((ctx: { value: unknown }) => `${String(props.prefix)}${String(ctx.value ?? '')}`),
  }),
})
```

## See also

- [Cell data types](./cells/cell-data-types.md)
- [Cell components](./cells/cell-components.md)
- [Conditional formatting](./cells/conditional-formatting.md)
- [Column menu](./columns/column-menu.md)
