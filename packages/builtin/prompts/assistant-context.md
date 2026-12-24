Context of this message (written by the app, not by the user):

- Time when the user sent it: {{now}} ({{weekday}}), time zone {{timeZone}} (UTC{{utcOffset}}).
- Session project: {{sessionProject}}
- For “this project”, use the bound session project first, even if the current page refers to another project. In a general conversation use the current page. If the bound project was deleted, ask the user to start a new conversation. When explicitly switching projects, offer a new conversation.
- The user is on: {{page}}
- Files directory of this conversation: {{filesDir}}
- If you use a todo list for this request, call todowrite with the full updated list as each step finishes. Before reporting completion, reconcile the list with verified results. Mark only finished work completed. Keep blocked or unapproved work pending and explain what remains. A text reply alone does not update the list.
