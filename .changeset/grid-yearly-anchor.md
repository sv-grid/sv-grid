---
'@svgrid/grid': patch
---

Recurrence: a yearly rule with an anchor (`from`) and no `month` now repeats in
the anchor's month, once a year. Before, `{ freq: 'yearly', from: '2026-03-15' }`
landed on the 15th of every month. Rules that set a `month` are unchanged.
