---
'@svgrid/enterprise': minor
---

An app can run its own automations on a base. `<SvBase>` takes five new
optional props, told in the same places the base's own automations are,
whether or not a table has any: `onRecordsCreated({ table, records })`,
`onRecordsUpdated({ table, changes: [{ record, before, fields }] })`,
`onFormSubmitted({ table, record, view })`, `buttonHandler(tableId, columnId)`
(a handler a button field runs after its own action, in place of the base's
"When a button is pressed" automations; null falls back to them) and
`rowFormats(tableId)` (conditional formats drawn with "Color the record").
Nothing changes when they are not given.

The helpers for reading and writing a record's fields by name moved to their
own module and are exported from `@svgrid/enterprise/fields`: `tableFields`,
`fieldByName`, `fillTokens`, `fieldValueFrom`, `recordMatches`,
`tableViewFilter`, `writableFields`, `stampModifiedTime`, `isoDay` and
`filterPanelCtrl`. The "set these fields" editor is `RecordValuesEditor`. A
button's "Change this record" and record templates use it, and so do the
automation steps. The building blocks an app's own automation editor needs
are exported too: `FilterPanel`, `primaryOf`, `rowIdOf`, `colId`,
`syncAllInverses`, `safeColor`, `bm`, `bmCount`, `fieldText`,
`noteRecordChange` and the `FieldColumn` and `ActivityScope` types. A button
that sets a link, or is pressed on a card, now writes its record directly. It
no longer adds a run of a one-step automation to the automations' history.
