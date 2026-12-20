---
'@svgrid/enterprise': minor
---

An app can draw a record's Details page with its own page editor.
`setPageEditor(kit)` gives one to every record window, and the new
`<SvBase>` prop `pageEditor` gives one to a base. A kit (`PageEditorKit`) has
the parts the record window draws a page with, by the names SvGrid's own has
them: `loadEditor`, `PageBlocks`, `PageSettings`, `PageStart`, `PageHistory`,
`EmojiPicker` and the page functions (templates, history, reminders, embeds,
linked views, export). With a kit given, SvGrid's own page editor is never
read. Without one, nothing changes: a base whose tables have pages reads
SvGrid's own as it mounts, and a record window reads it when its table has a
page. A base without pages never reads it.

`richHtml` and `richCellHtml` are exported from `@svgrid/enterprise/fields`.
