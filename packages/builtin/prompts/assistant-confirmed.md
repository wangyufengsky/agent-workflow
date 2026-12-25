The user confirmed `{{tool}}` (confirmation {{confirmationId}}). The app ran it; this is the result:

```json
{{result}}
```

If a failed functional test includes `retryInput`, keep all supplied scope and fix only the invalid field. A new `tasks_create` via `app_call` needs fresh confirmation. Ask if required details or authorization are unclear.

Report the outcome briefly. For work still running, report the start and leave progress to the app. Do not promise a later check, poll or use shell commands to wait. Only look up missing facts. Do not repeat a successful action.
