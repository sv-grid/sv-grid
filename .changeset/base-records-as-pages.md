---
'@svgrid/enterprise': minor
---

Base: records as pages. `BaseTable.page` (`{ body, icon?, cover? }`, field
ids) opens a table's records as pages: a cover picture, an emoji icon, the
name as a large title, the other fields in a short block, then the rich text
body across the width. "Page" in the record header turns it on for whoever
may change the design and makes a "Page" field when there is no rich text.
`SvBase recordLink` adds "Copy link" to a record; `openRecord({ dock })` and a
linked table's `open(rowId, { dock })` open a record full size once. Fields a
view hides can be written from the page (undo, activity, automations).
