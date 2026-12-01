---
'@svgrid/enterprise': minor
---

Base pages: the page's text is a block editor, as Notion's: "/" menu, Markdown
shortcuts, to-dos, toggles, callouts, quotes, code, columns, colours, a bar over
selected words and a drag handle per block (Turn into, Colour, Duplicate,
Delete). Blocks are kept as HTML marked by `sv-` classes, which the rich text
cleaner now keeps (any other class is still dropped). It saves after a pause
and never writes over a version saved meanwhile without asking. ProseMirror is
a new optional peer, loaded on first use.
