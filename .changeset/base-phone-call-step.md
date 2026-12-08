---
'@svgrid/enterprise': patch
---

Base automations have a "Phone call" step (`{ type: 'phoneCall', to, about }`):
the receptionist calls the phone in "Phone to call" (usually a phone field,
`{Phone}`) and says why, from "What the call is about" (fields in braces, at
most 2000 characters); what happened is written on the record. It runs on the
server: `createAutomationServer` takes `phoneCall`, which gets `{ to, about }`
for your phone provider. `phoneCallProblem` and `PHONE_CALL_ABOUT_MAX` check a
step as written.
