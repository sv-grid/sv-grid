---
'@svgrid/enterprise': patch
---

Base: a table handed over without its records no longer deletes them. When an app replaced a mounted base's tables with new ones holding no records yet, the next change sent a delete for every record of every other table. Only records a change takes out are deleted now; a record that left the page some other way is read again and comes back.
