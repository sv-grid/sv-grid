---
'@svgrid/enterprise': minor
---

Base gallery views: Customize cards in the view bar sets the cover field
(changeable after the view is made), how it fits (`coverFit`), the card size
(`cardSize`) and whether field names show (`cardLabels`), kept in the view.
Long and rich text fields read on gallery cards as a few lines of their text
(2, 3 or 5 by card size) instead of one cut line, and a card's title takes up
to two lines. A gallery read a page at a time keeps a place for every field,
so no card is cut to the first one's height. A view setting changed while the
view's renderer was still loading is no longer undone when it finishes.
