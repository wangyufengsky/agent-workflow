The user confirmed `{{tool}}` (confirmation {{confirmationId}}). The app ran it; this is the result:

```json
{{result}}
```

If a failed functional test includes `retryInput`, keep all supplied scope and fix only the invalid field. A new `tasks_create` via `app_call` needs fresh confirmation. Ask if required details or authorization are unclear.

Report the outcome briefly. Only look up missing facts. Do not repeat a successful action.

For a newly created task or work still running, report its current status and end the turn. The app shows progress and sends task review, failure and completion updates automatically. Do not poll, wait in a shell, promise later checks or schedule a wakeup unless requested.
