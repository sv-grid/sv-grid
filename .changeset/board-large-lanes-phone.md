---
'@svgrid/enterprise': patch
'@svgrid/grid': patch
---

Kanban: large cards' lanes take their width from `--sg-board-lane-w-large`
(default 340px) instead of overriding `--sg-board-lane-w`, so a base on a
phone keeps its lanes the screen's width with large cards too.
