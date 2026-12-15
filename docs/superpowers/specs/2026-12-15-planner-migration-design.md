# Move from Microsoft To Do to Planner: design

Date: 2026-12-15
Status: approved by the owner 2026-12-15; write spike done (results below)

## Intent

Microsoft is retiring the To Do apps on June 30, 2027 (announced November 18, 2026). Work
and school accounts move to Planner, where personal tasks live in private plans. Existing
To Do tasks are not migrated by Microsoft, and its promised export will not import into
Planner.

This server exists so an assistant can work with the owner's tasks. Two things have to
happen for that to keep being true:

1. The owner's existing To Do tasks are copied into Planner private plans.
2. The server gains tools for private plans that do what its To Do tools do today.

The To Do Graph API has no retirement date yet (Microsoft says it will announce one
separately), so the To Do tools keep working for now and the migration can read from them.

## Goals

- A migration command that copies To Do lists into Planner private plans, one plan per
  list, safe to rerun, with a dry run and a written report.
- Plan tools with the same shape as the To Do tools: list plans, read, create, update,
  complete and delete tasks, checklist items.
- `search-tasks` and `get-agenda` cover Planner private plans.
- A switch that turns the To Do tools off once the owner has cut over.

## Non-goals

- Removing the To Do tools or the three existing Planner tools
  (`get-assigned-planner-tasks`, `get-planner-task-details`, `update-planner-task`).
- Buckets, labels, assignments to other people, goals, subtasks, plan sharing, premium
  plans.
- A Planner version of `archive-completed-tasks`.
- Copying file attachments (private plans do not support them).
- Personal Microsoft accounts (Planner is not offered to them).
- The cloud connector. It gets the new tools for free because it shares the server, but
  nothing is deployed or tested there.

## Anti-goals

- The migration must never change or delete anything in To Do. It only reads there.
- A rerun must never create duplicates.
- Nothing may be dropped silently. Whatever cannot be carried over is named in the report.
- This repository is public. No real list names, task titles, tenant or user IDs in code,
  tests, fixtures, docs or commit messages.

## What was verified on 2026-12-15

Read-only checks against the owner's tenant with the server's existing sign-in:

- The existing token (scopes `Tasks.Read`, `Tasks.ReadWrite` and the `.Shared` variants)
  reads the new API. No new permissions are needed for reading.
- `GET /beta/planner/plans_v2` filtered to container type `user` and the signed-in user's
  ID returns one plan, "Private tasks", created by Microsoft on 2026-11-20. It is empty.
- That endpoint rejects unfiltered queries (405). `GET /beta/planner/tasks_v2` also needs a
  filter. `GET /beta/me/planner/tasks_v2` works unfiltered and returns the user's tasks
  across plans, including tasks in older shared plans.
- `GET /v1.0/me/planner/plans` also lists the private plan, with container type `user`.
- The source data is small: 14 lists, about 60 open tasks and about 960 completed. Seven
  lists have no open tasks. Among open tasks: 5 repeat, 2 have steps, 1 has a reminder,
  1 has an attachment, none use categories or linked resources.

Not verified: any write. Microsoft's reference pages for creating a plan and a task in the
new API currently list no supported permission. That is probably documentation lag, but it
has to be tested before anything is built on it.

## Approaches

**A. The new "unified plans" Graph API (beta) for everything. Chosen.**
`/beta/planner/plans_v2` and `/beta/planner/tasks_v2`. It is the API for the platform that
replaces To Do. Plans can be owned by a user. A task is one object carrying notes,
checklist, recurrence, priority and My Day, which maps closely onto a To Do task. Cost: it
is beta, so it can change, and its write side is untested.

**B. The older Planner API (v1.0).**
Stable, and the server already uses it for three tools. But its documented plan containers
are groups and rosters only, a task is split across two objects with ETag handling on
each, and recurrence is not in v1.0. Kept as the fallback for creating plans if A cannot.

**C. Wait for Microsoft's export, or move tasks by hand.**
The export has no date and does not import into Planner. Sixty open tasks could be retyped
by hand, but that leaves the server unable to work with them, which is the actual goal.

**Layout.** One plan per To Do list (chosen by the owner) over a single plan with one
bucket per list.

## Step zero: a write spike

Before anything else is built, a throwaway script proves the write side. It creates one
private plan with an obviously disposable name, creates one task in it with notes, a due
date, a priority, two checklist items, a weekly recurrence and My Day set, reads it back,
updates it, completes it, deletes the task and deletes the plan. It records for each
operation the status code, whether an `If-Match` ETag header is required, and which fields
survived the round trip. It also records the private plan's task capabilities, since the
docs say recurrence and subtasks depend on the plan.

Decision rule:

- Everything works: build as designed.
- Plan creation fails in the new API but tasks work: try creating the user-owned plan
  through `POST /v1.0/planner/plans` and keep the new API for tasks.
- A user-owned plan cannot be created by any route: stop and go back to the owner. The
  only remaining layout is buckets inside "Private tasks", which they turned down.
- A field does not survive (recurrence is the likeliest): the migration writes it into the
  task's notes and the report instead, and the matching tool parameter is left out.

The spike needs the owner's go-ahead because it writes to their Planner, even though it
cleans up after itself.

### Spike results (run 2026-12-15, cleaned up afterwards)

Everything works with the existing sign-in and scopes. Build as designed, with these facts:

- **Plans.** `POST /beta/planner/plans_v2` with a `user` container creates a private plan.
  Rename is a `PATCH`, delete is a `DELETE`, both on `/beta/planner/plans_v2/{id}`.
- **Every write needs the header `OData-Version: 4.01`.** Without it, any `PATCH` fails
  with 400 "OData version 4.01 is required for deep updates".
- **`If-Match` is required on every `PATCH` and `DELETE`** (412 without it). A stale ETag
  gives 409; read again and retry.
- **`PATCH` returns 204 with no body, and a create sent with the 4.01 header returns no
  ETag.** Read the item again to get its new state or ETag.
- **Notes must be HTML.** `contentType: "text"`, or no content type, is rejected with 400
  "Unsupported contentType". Plain text from To Do is escaped and its line breaks turned
  into `<br>`. `notes: null` clears them.
- **Dates.** Send `{ "date": "YYYY-MM-DD" }`. The service fills in a time and `Etc/UTC`
  and marks `isTimeSpecified: false`. Read the `date` field back as the calendar day.
  `dueDateTime: null` clears it.
- **Works on create and on update:** start date, priority, My Day
  (`personalView.isOnMyDay`), recurrence
  (`recurrence.schedule` with `pattern` and `patternStartDateTime`), status. Planner computes
  the next occurrence from `patternStartDateTime`, so it must be the task's current due day
  (verified 2026-12-15).
- **Completing** with `status: "completed"` sets `percentComplete` to 100 and stamps the
  completion time as now. A task can be created already completed. Completing a repeating
  task creates the next occurrence as a new task.
- **Stopping a repeat** is `recurrence: { schedule: null }`. It is refused (400) once the
  next occurrence exists.
- **Checklist.**
  - Created with the task by deep insert, checked state kept.
  - Read with `$expand=checklist` on the task. The `/checklist` collection path returns 404. A single item can be read at `/checklist/{itemId}`.
  - Add an item: `PATCH` the task with `{ "checklist@delta": [{ displayName, isChecked }] }`.
    The spelling `checklist@odata.delta` returns 204 and does nothing.
  - Edit or remove an item: not found in the new API (item-path `PATCH` and `DELETE` give
    404; delta entries carrying an ID are rejected). Use the older API instead:
    `PATCH /v1.0/planner/tasks/{id}/details` with
    `{ "checklist": { "<itemId>": { "@odata.type": "microsoft.graph.plannerChecklistItem", "title", "isChecked" } } }`
    to edit, or `"<itemId>": null` to remove, with the details object's own ETag and
    without the 4.01 header. Item IDs are the same in both APIs. Verified.
- **Listing.** `GET /beta/planner/plans_v2/{id}/tasks` and
  `GET /beta/planner/tasks_v2?$filter=planId eq '{id}'` both work, and take `$select`,
  `$expand=checklist` and `$filter` on status.
- A new-API task in a private plan is also readable through `/v1.0/planner/tasks/{id}`.
- **Assignment (verified 2026-12-15).** A task with no assignee does not show in Planner's
  My tasks or in `GET /beta/me/planner/tasks_v2`. The beta task type has no assignments
  property, so assign on the v1.0 view: read `GET /v1.0/planner/tasks/{id}` for its ETag,
  then `PATCH` it with `If-Match` and no 4.01 header and the body
  `{ "assignments": { "<userId>": { "@odata.type": "#microsoft.graph.plannerAssignment", "orderHint": " !" } } }`
  (204). Once assigned, the task shows in both.

So all three checklist tools are built, recurrence is a real field in the migration and in
the tools, and the linked-resources row stays a line in notes (not tested, none in use).

## The migration command

`pnpm run migrate` (built to `dist/migrate-to-planner.js`). Not a published bin.

- Default is a dry run: it prints the plan it would create for each list, the task count,
  and everything it cannot carry over. It makes no write requests.
- `--apply` performs the copy.
- `--list <name>` (repeatable) limits it to named lists.
- `--include-completed` also copies completed tasks, as completed.
- `--include-empty` also creates plans for lists with no tasks to copy.

Rules:

- Each To Do list becomes a private plan with the same name. If a private plan with that
  name already exists, it is reused.
- The default To Do list goes into the existing "Private tasks" plan instead of a new plan,
  since both are the default home for quick tasks. _(Designer's call, not the owner's.)_
- The Flagged Emails list is always skipped. Planner shows flagged mail itself.
- By default only open tasks are copied, and a list with no open tasks gets no plan.
  _(Designer's call: about 960 completed tasks would bury 60 open ones.)_
- Writes go one at a time through the existing Graph client, which already retries
  throttling.
- A ledger file in the per-user config directory (next to the token cache) records each
  source list ID with its plan ID and each source task ID with its new task ID, written
  after every successful create. A rerun skips anything in the ledger. If a ledger entry
  points at a plan or task that no longer exists, the item is copied again and the report
  says so.
- The ledger is not the only guard, because it can be lost (another machine, a wiped
  profile) or miss an entry (a crash between the create and the ledger write). Before
  creating a task that is not in the ledger, the command looks in the target plan for an
  existing task with the same title and, for tasks that do not repeat, the same due date.
  A match is adopted into the ledger instead of being created again, and the report says
  so. Repeating tasks match on title alone, since To Do gives the next occurrence a new
  ID. Nothing is stamped into the task's notes. _(Designer's call.)_
- Only lists the owner owns are copied. A list someone else shared with the owner is
  skipped and reported. A list the owner shares out is copied, and the report warns that
  the other members will not have access to the new plan. The owner has no shared lists
  today. _(Designer's call.)_
- A failed task does not stop the run. It is reported and left out of the ledger so the
  next run retries it. The exit code is non-zero if anything failed.
- The report is printed and also saved as a dated Markdown file in the config directory,
  never in the repository.

Field mapping:

| To Do                          | Planner task                                                      | Notes                                                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| title                          | `displayName`                                                     |                                                                                                                                                              |
| body                           | `notes`                                                           | Content type kept                                                                                                                                            |
| due date                       | `dueDateTime.date`                                                | Calendar day read with the existing `dueDayKey` rule, never converted through UTC                                                                            |
| start date                     | `startDateTime.date`                                              | Same rule                                                                                                                                                    |
| importance high / normal / low | `priority` 3 / 5 / 9                                              | Planner's "important", "medium", "low"                                                                                                                       |
| status in progress             | `status: inProgress`                                              | Other open statuses become `notStarted`                                                                                                                      |
| status completed               | `status: completed`                                               | Only with `--include-completed`. Planner will date the completion as the migration day, so the original date is added as a line in notes _(designer's call)_ |
| steps                          | `checklist`                                                       | Created with the task; checked state kept                                                                                                                    |
| recurrence                     | `recurrence`                                                      | If the spike shows private plans support it; otherwise notes and report                                                                                      |
| reminder                       | none                                                              | Reminder time added as a line in notes; listed in the report                                                                                                 |
| attachments                    | none                                                              | Not copied; task listed in the report with its attachment names                                                                                              |
| categories                     | none                                                              | Listed in the report                                                                                                                                         |
| linked resources               | `links` if the spike shows a clean fit, otherwise a line in notes | Builder's call                                                                                                                                               |
| My Day                         | none                                                              | To Do's API does not expose it                                                                                                                               |

## The plan tools

New tools, each classified for the access modes like every other tool:

| Tool                                                                                     | Access                    | Does                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `get-plans`                                                                              | read                      | The user's private plans, with open task counts                                                       |
| `create-plan`                                                                            | write                     | New private plan                                                                                      |
| `update-plan`                                                                            | write                     | Rename                                                                                                |
| `delete-plan`                                                                            | destructive               | Delete a private plan and its tasks                                                                   |
| `get-plan-tasks`                                                                         | read                      | Tasks in a plan; filter by status, like `get-tasks`                                                   |
| `get-plan-task`                                                                          | read                      | One task in full, with checklist, notes and recurrence                                                |
| `create-plan-task`                                                                       | write                     | Title, notes, due, start, priority, recurrence, checklist                                             |
| `update-plan-task`                                                                       | write                     | Same fields, plus status (complete or reopen)                                                         |
| `delete-plan-task`                                                                       | destructive               | Delete a task                                                                                         |
| `create-plan-checklist-item`, `update-plan-checklist-item`, `delete-plan-checklist-item` | write, write, destructive | If the spike shows the API supports each; otherwise checklist editing goes through `update-plan-task` |

Parameter names and output wording follow the matching To Do tool so an assistant that
knows one knows the other. Priority is offered as `urgent | important | medium | low`.
Recurrence reuses the existing `recurrenceSchema` input and is translated to Planner's
form. Plan tools only touch plans whose container is the signed-in user; a plan ID that
belongs to a group is refused with a message pointing at the existing Planner tools.

`search-tasks` and `get-agenda` gain Planner private plans as a second source. Each result
says where it came from. _(Designer's call.)_

## The cutover switch

A new setting, `MSTODO_TASK_SOURCE`, with values `both` (default), `planner` and `todo`.

- `both`: everything is registered. After a migration, `search-tasks` and `get-agenda`
  will show a copied task twice, once from each side. That is expected until cutover and
  each result is labelled.
- `planner`: the To Do tools are not registered at all, and search and agenda read Planner
  only. This is what the owner sets once they stop using To Do, and it is how the To Do
  tools get retired without another code change.
- `todo`: today's behaviour, for anyone on the fork whose tenant has not moved yet.

In `both`, if the Planner side fails (a tenant that has not moved, a personal account, an
API change), `search-tasks` and `get-agenda` still return the To Do results and add an
explicit line saying Planner could not be read and why, the same way they already name
lists that failed. They never return a short result without saying so. There is no probe
at startup; a user whose account has no Planner sets `todo`. _(Designer's call.)_

It gates at registration time, the same way access modes do, and an unrecognised value is
fatal at startup for the same reason. `auth-status` reports the setting.

## Constraints

- Sign-in scopes are unchanged unless the spike proves otherwise.
- The new API is beta. All calls to it live in one module so a change in the API has one
  place to land.
- Every Planner request that lists plans or tasks must carry the required filter, and
  results are paged with the existing `requestAll`.
- Node 22.18 or later, pnpm 12, ts-builds. `pnpm run ci` must pass. The CI check that every
  built entry exists gains the new entry.
- Work lands by pull request to the fork's `main`. Nothing goes upstream.

## Left to the builder

- File layout. Suggested: `planner-client.ts` (API calls and types), `planner-tools.ts`
  (tool registration), `migrate.ts` (pure mapping and ledger logic), and
  `migrate-to-planner.ts` (the command). `todo-index.ts` is already 2,600 lines, so the
  shared `registerTool` helper should move to its own module rather than the file growing.
- How to split the work into pull requests.
- Exact wording of tool descriptions and output.
- Tests, in the existing vitest style with a fake `fetch`: field mapping, the dry run
  making no write requests, ledger behaviour on rerun and on a missing target, adoption of
  an existing matching task, shared-list selection, the required filters, source gating at
  registration, and the Planner-unavailable line in search and agenda.
- Updating `README.md` and `CLAUDE.md`.

## How it gets used

1. Owner approves the spike; it runs and cleans up.
2. The tools and the command are built and merged.
3. Owner runs the dry run and reads the report.
4. Owner runs `--apply`, then checks the plans in Planner.
5. Owner uses both sides for as long as they like, then sets `MSTODO_TASK_SOURCE=planner`.
