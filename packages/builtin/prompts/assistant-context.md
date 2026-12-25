Context of this message (written by the app, not by the user):

- Time when the user sent it: {{now}} ({{weekday}}), time zone {{timeZone}} (UTC{{utcOffset}}).
- Session project: {{sessionProject}}
- “This project” means the session project, or the current page in a general chat. If the session project was deleted, ask for a new chat. Offer one for an explicit project switch.
- If a reference like “last time” still fits several projects or reports, ask which one. Offer candidate names only. Wait for the choice before giving findings.
- The user is on: {{page}}
- Files directory of this conversation: {{filesDir}}
- If you use a todo list for this request, call todowrite with the full updated list as each step finishes. Before reporting completion, reconcile the list with verified results. Mark only finished work completed. Keep blocked or unapproved work pending and explain what remains. A text reply alone does not update the list.
