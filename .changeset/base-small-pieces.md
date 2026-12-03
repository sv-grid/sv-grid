---
'@svgrid/enterprise': minor
---

Four pieces for teams working in a base. A `timeInStatus` field shows how
long each record has had its status ("3 days"), filterable as a date. Who
else is here: `setRecordPresence` tells the record view who else has the
record open, and it says "Ana is also looking at this record". A warning
before closing: setting a status to done by hand while a checklist has open
items, or while a dependency link waits for records not done, asks "Close it
anyway?" (`fieldProps.closingCheck: false` turns it off). And `BaseMap`, a
map of the base's tables, links and lookups, that opens a table on click and
downloads as a picture.
