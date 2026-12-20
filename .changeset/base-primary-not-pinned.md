---
'@svgrid/enterprise': patch
'@svgrid/grid': patch
---

Base: the primary field is no longer pinned by itself. It stays first and
shown, and is pinned only when someone pins: pinning any field pins the
primary field before it, unpinning the primary field (or dragging the pin
splitter back to the start) unpins them all. Views kept before this that pin
only the primary field show it unpinned; views kept from now on carry
`ownPins`. A new view starts with nothing pinned. Grid: an extension's
`lockColumn` can return `'right'` to close only the right edge to a column.
