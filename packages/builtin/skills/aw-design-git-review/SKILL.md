---
name: aw-design-git-review
description: Use when the user asks whether a project design is stale, what changing a file or symbol could affect, or for a Git review or comparison of two versions.
---

# Project design and Git review

Resolve the project from the conversation or current page, or use `agent-workflow-app_projects_list` to find it by name. To find its design, call `agent-workflow-app_designs_list({projectId})`. Prefer the design the user named or opened. For impact lookup, use a design with completed sections. Ask which design to use if the choice of baseline is ambiguous.

## Check design freshness

1. Call `agent-workflow-app_designs_staleness({id})`. Report whether the design is fresh, stale, or of unknown freshness. If stale, report `changedFilesCount` and name the affected sections. Use `agent-workflow-app_designs_get({id})` to resolve titles from `affectedSectionIds` if necessary.
2. For an explicit request to update the design, call `agent-workflow-app_designs_incrementalUpdate({id, sectionIds})` with the affected sections the user wants updated, then follow the assistant protocol for confirmation. A freshness inquiry ends with the read-only report.

## Look up potential impact

1. Use project-relative file paths. For a symbol, use source evidence from `agent-workflow-app_designs_get({id})` to resolve its file. Ask for the path if the evidence does not uniquely identify it.
2. Call `agent-workflow-app_designs_lookupImpact({id, paths})`. Report directly and indirectly related modules and transactions with the returned `sourcePath`. State the snapshot commit and whether there were uncommitted changes at scan time (`snapshotSha`, `dirty`), completed and total sections (`coverage`), uncovered paths and truncation. State that the baseline is unknown if there is no snapshot commit.
3. Present the result as static screening from the design snapshot. Use the freshness check when the user needs to know if the snapshot still represents the current worktree. When there is no usable design, no match, or an uncovered path, explain what remains unverified.

## Start a Git review or two-version comparison

New reviews inherit this conversation's permission mode. The user can change the review's mode on its card or report.

1. For past reports, use `gitReviews_list` and `gitReviews_get` through app_call. Use app_tools describe git-review for definitions. For an explicit review or comparison request, use `gitReviews_start` through app_call with `{id, target}`, where `id` is the project ID, optional for this conversation's project. Use `{kind: "worktree"}` for uncommitted changes, `{kind: "commit", sha}` for one commit, and `{kind: "branch", branch}` for a branch. Use `{kind: "range", from, to}` to review changes introduced since the merge base, or `{kind: "compare", from, to}` to compare the two endpoints directly. Follow the assistant protocol for confirmation.
2. After starting a queued or running review, point to its progress card and end the turn. The outcome returns automatically to the conversation that started it. Do not poll. Read the status and report with `gitReviews_get` through app_call with `{reviewId}` for details. Report the actual scope, findings, business impacts, suggested regression checks, design match and coverage limits. For a failed, interrupted or stopped review, explain its status and link to the report.
3. Suggest a follow-up only when it serves the user's goal, such as fixing a finding, preparing a release review deck, or updating the design after merge. The user manages finding disposition in the Git workbench.

For an explicitly requested presentation, call `agent-workflow-app_decks_create` with the user’s brief and `materials: [{kind: "git_review", refId: reviewId}]` or `[{kind: "design", refId: designId}]`. Follow the usual confirmation flow.
