---
'@svgrid/enterprise': minor
---

Automations are no longer part of SvGrid. The editor (the view bar's
Automations button, its dialog, triggers, steps, recipes and the gallery) and
the runner (in the page and on the server) are gone. An app that wants
automations keeps its own and runs them from the host hooks below.

Removed:

- `<SvBase>` props `automations`, `serverRuns`, `automationsOnServer` and
  `runAutomation`, and the base's own automation runner: no run on a change,
  no schedule, no "Running automations" line, and no "Also run automations"
  question past what Undo keeps (that question now only asks whether to make
  the change).
- `BaseTable.automations`. A table may still carry an `automations` key of the
  app's own: the base passes it along unread, through every edit.
- The button action `'automation'` ("Run automations"). A field stored with it
  has no action of its own: pressing it runs only the app's `buttonHandler`;
  with no handler it is greyed out and says "This button has nothing to do
  yet." It still asks for the right to edit.
- Exports from `@svgrid/enterprise/fields`: `SvBaseAutomations`,
  `registerAutomationAction`, `listAutomationActions`,
  `AUTOMATION_MAX_DEPTH`, `AUTOMATION_REPEAT_MOST`, `allAutomationActions`,
  `scriptRecord`, `scriptInput`, `webhookValues`, `triggerValues`,
  `createAutomationServer`, `PHONE_CALL_ABOUT_MAX`, `phoneCallProblem`,
  `chatPayload`, `chatHostOk`, `runScript`, `SCRIPT_MAX_LENGTH`,
  `newWebhookToken`, `setAutomationDrafter`, `setEmailSenders`,
  `setAutomationConnections`, `setAutomationIcons`, `RECIPES`, `buildRecipe`,
  `recipeStart`, `recipeMissing`, `recipeText`, `cronWords`, and the types
  `BaseAutomation`, `AutomationTrigger`, `AutomationAction`, `AutomationRun`,
  `AutomationStep`, `AutomationActionContext`, `RegisteredAutomationAction`,
  `RunValues`, `AutomationServer`, `AutomationServerOptions`,
  `AutomationNotice`, `WebhookAction`, `EmailAction`, `OutgoingEmail`,
  `ChatAction`, `TextMessageAction`, `OutgoingText`, `PhoneCallAction`,
  `OutgoingCall`, `ScriptBridge`, `ScriptRecord`, `ScriptResult`,
  `ScriptOptions`, `AutomationDrafter`, `AutomationDraft`, `EmailSender`,
  `EmailSenders`, `AutomationConnection`, `Recipe` and `RecipeValues`.
- The messages of the automations (almost all `extras.*`, `shell.bulkRuns*`,
  `shell.runs*`, `shell.time*`, `shell.usesAutomation`, `viewbar.automations`,
  `viewbar.automationCount.*`, `viewbar.byAutomation`, `record.byAutomation`,
  `fields.buttonActionAutomation`, `fields.buttonNoAutomation`). New:
  `fields.buttonNoAction`.
- `RecordChange.automation` and `noteChange`'s `automation` argument are now
  `byName`: what made a change when no person did, in the app's words
  ("Automation: Welcome mail"), shown as it is in place of a person's name.

What an app uses instead:

- `onRecordsCreated({ table, records })`, `onRecordsUpdated({ table, changes })`
  (now also told of a change to many records at once, each record whole) and
  `onFormSubmitted({ table, record, view })` on `<SvBase>`.
- `buttonHandler(tableId, columnId)`: what a button runs after its own action.
- `rowFormats(tableId)`: the app's own record colors.
- `viewBarActions(tableId)` (new): the app's own buttons in the view bar, where
  Automations was: `{ id, label, icon?, title?, active?, onClick }`. Not shown
  on a share link's page. Type `ViewBarAction`.
- `setFieldUses((tableId, columnId) => string[] | null)` (new): the app's own
  lines in what deleting a field warns of; a field with any asks first.
- `setOptionChangeHandler((table, tableId, columnId, changes) => table)` (new):
  rewrite the app's own data on each table when a select field's options are
  renamed, merged or removed, inside the same undoable change. Type
  `OptionChanges` is exported with it.
- `baseToSql(tables, { keep: ['automations'] })` (new option): the app's own
  table keys carried in the table's SQL comment, given back by
  `applyBaseComments` as the spec's `app` and put on the table again by
  `baseTablesFromSpec`. `createBaseEndpoint` sends them only to people who may
  change the table. `sharedTables` (a share link's copy) keeps only the keys
  the base knows (`BASE_TABLE_KEYS`): an app's own keys are not in it.
- The audit hook of `createKitHandlers` and `createBaseEndpoint` for a server
  that runs the app's automations on every write.
