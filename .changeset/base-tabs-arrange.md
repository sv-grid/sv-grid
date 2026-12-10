---
'@svgrid/enterprise': minor
---

Base tabs arranged as a browser's: right-click any tab (or Shift+F10, or the
open tab's arrow) for Rename, Duplicate, Pin, Move left and right, groups and
Delete. Drag a tab to its place, into a group or out of it, or next to a pinned
tab to pin it; drag a group's label to move the whole group; Ctrl+Shift+arrows
move the focused tab. Pinned tabs (`pinned`) come first and stay in sight while
the others scroll, and the wheel scrolls the tabs sideways. A group is a
coloured label with a line of its colour under its tabs, where its first table
is; right-click it for its name, one of nine colours (`sectionColor`) and
Ungroup. The list of all tables shows the pinned tables and each group, finds a
table by name when there are many, and has a drag handle, a pin and the table's
menu on every row. New `onTableOrder`, `onTablePin` and `onTableGroup`, and
`onTableSection` gets a new group's colour. On the left (`tablesAt="left"`) a
group's tables sit in under its heading. Undo no longer moves the tabs back.
