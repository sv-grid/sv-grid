---
'@svgrid/enterprise': minor
---

SvGrid no longer has a page editor of its own. A record's Details page is
drawn with the page editor the app gives (`setPageEditor(kit)`, or
`<SvBase pageEditor={kit}>`, as since 3.1.104). With none given, a record
window shows no Details tab: the page's text, icon and files are fields on
the Data tab like any other, and the table's `page` setting is kept as data.
Nothing is loaded for pages any more.

Removed:

- The editor itself (`fields/page/`): the block editor, its blocks, menus,
  templates, history, reminders, collaboration, AI, equations and Markdown
  export.
- Exports from `@svgrid/enterprise/fields` and `@svgrid/enterprise/base`:
  `SvPageEditor`, `setPageTemplates`, `setPageReminders`, `setPageHistory`,
  `drawLinkedView`, `pageViewsOf`, `readingStep`, `PHOTO_STEP`,
  `SIGNATURE_STEP`, and the types `PageEditor`, `LinkCard`, `PageFile`,
  `PageHighlight`, `PageSnippet`, `PageViewHost`, `PageBlockHost`,
  `PageSharedBlock`, `PageSharedControls`, `PageViewRef`,
  `PageRemindersChange`, `PageHistorySource`, `PageVersion`, `PageRef`,
  `PageCollabApi`, `PageCollabPeer`, `PageCollabSendable` and
  `PageCollabStart`.
- The 238 `record.*` messages only the editor used.
- The optional peers `prosemirror-*` (12 packages) and `temml`.

Kept, and now the whole of it: `setPageEditor`, `PageEditorKit`, `richHtml`,
`richCellHtml`, `BasePage`. `PageRecord`, `PageRecords`, `PageReminder` and
`PageTemplate` are now the kit's types (same shapes, from the kit), and
`PageEditorHandle` is new: what the editor's `onReady` hands the record
window (`showComment(id)`).
