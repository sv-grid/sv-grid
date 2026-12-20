---
'@svgrid/enterprise': minor
'@svgrid/grid': patch
---

Base Kanban views: Customize board sets a picture on each card from an
attachment field (`coverField`), how it fits (`coverFit`) and the card size
(`cardSize: 'large'` for wider lanes, a 4:3 picture and more text). Long and
rich text fields read on board cards as their first lines (2, or 4 on large
cards) instead of one cut line. The board's `BoardConfig` gains
`coverImageField`, `coverFit` and `cardSize`; `coverField` stays the colour
strip. A virtualized board keeps every card one height.
