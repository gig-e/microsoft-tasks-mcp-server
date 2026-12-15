# Planner Private Plans and To Do Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add tools for Planner private plans, a command that copies To Do lists into them, and a setting that retires the To Do tools.

**Architecture:** A new `planner-client.ts` wraps the beta "unified plans" Graph API on top of the existing `createGraphClient`. Pure mapping code (`planner-mapping.ts`, `migrate.ts`) is kept apart from Graph calls so it is tested with plain values. Tool registration moves out of `todo-index.ts` into a small shared module so the new tools live in their own file and both files gate on access mode and on the new task-source setting.

**Tech Stack:** TypeScript (strict), Node >= 22.18, pnpm 12, ts-builds (tsdown, vitest), zod 4, `@modelcontextprotocol/sdk`, Microsoft Graph v1.0 and beta.

**Spec:** `docs/superpowers/specs/2026-12-15-planner-migration-design.md`. Read its "Spike results" section before any task that calls Graph; every request shape below comes from it.

## Global Constraints

- The repository is public: no real list names, task titles, tenant IDs or user IDs in code, tests, fixtures, docs or commit messages. Use `Sample list`, `00000000-0000-0000-0000-000000000000` and the like.
- The migration never sends anything but `GET` to a URL containing `/me/todo/`.
- Every write to `/beta/planner/` carries `OData-Version: 4.01` and, for `PATCH` and `DELETE`, `If-Match`.
- Notes sent to Planner are always `contentType: "html"`.
- Dates sent to Planner are `{ "date": "YYYY-MM-DD" }`; never convert a due day through UTC. Read To Do due days with the existing `dueDayKey`.
- Every listing of plans or tasks goes through `graph.requestAll`, so a second page is never dropped.
- Every new tool is classified `read`, `write` or `destructive` and registered through `registerTool`.
- An unrecognised `MSTODO_TASK_SOURCE` is fatal at startup, like `MSTODO_ACCESS_MODE`.
- Tests use vitest with a fake `fetch`, in the style of `src/graph-client.test.ts`. No test calls the network.
- `pnpm run ci` passes at the end of every task. Run `pnpm run format` before committing.
- Work lands by pull request to `gig-e/microsoft-todo-mcp-server` `main` (`gh ... --repo gig-e/microsoft-todo-mcp-server`). Never push or open a PR to `upstream`. Use `pnpm exec`, not `npx`.
- Suggested PRs: A = Tasks 1-2, B = Tasks 3-5, C = Task 6, D = Tasks 7-8. The spec and this plan are committed with PR A.

## Review Focus

1. **Plain-text notes containing `<`, `&` or blank lines.** They must arrive in Planner reading the same, not as broken or swallowed HTML. (Test in Task 3.)
2. **Two To Do lists with the same name, or a list whose name matches an existing private plan.** Both go into the one plan, and the report says they were merged; no second plan with the same name appears. (Test in Task 7.)
3. **A ledger file that exists but is not valid JSON.** The command stops with a message naming the file, and does not treat it as empty. (Test in Task 7.)
4. **Someone edits a task in Planner between the tool's read and its write (409).** The tool reads again and retries once, then reports the conflict; it never reports success for a write that did not land. (Test in Task 4.)
5. **`--apply` while `MSTODO_ACCESS_MODE=read`.** The command refuses to write, since the owner has said this install is read-only. (Test in Task 8.)

---

## File Structure

| File                                                                                              | Responsibility                                                                                   |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/graph-client.ts` (modify)                                                                    | Accept extra request headers; send a body on any method that has one                             |
| `src/task-source.ts` (create)                                                                     | Parse `MSTODO_TASK_SOURCE`; decide whether a tool's source is enabled                            |
| `src/server-core.ts` (create)                                                                     | The `McpServer`, access mode, task source, `registerTool`, shared Graph client, `getAccessToken` |
| `src/todo-index.ts` (modify)                                                                      | Keeps the To Do tools and `startServer`; imports the above; search and agenda gain Planner       |
| `src/planner-mapping.ts` (create)                                                                 | Pure helpers: text/HTML, priority names, recurrence translation, Planner task to `AgendaTask`    |
| `src/planner-client.ts` (create)                                                                  | All calls to the unified plans API, plus the v1.0 checklist edit                                 |
| `src/planner-tools.ts` (create)                                                                   | Registers the twelve plan tools                                                                  |
| `src/migrate.ts` (create)                                                                         | Pure migration logic: list selection, task mapping, ledger, adoption, report                     |
| `src/migrate-to-planner.ts` (create)                                                              | The command: arguments, token, wiring, exit code                                                 |
| `tsdown.config.ts`, `package.json`, `.github/workflows/ci.yml`, `README.md`, `CLAUDE.md` (modify) | New entry, script, CI entry check, docs                                                          |

---

### Task 1: Extra headers in the Graph client

**Files:**

- Modify: `src/graph-client.ts`
- Test: `src/graph-client.test.ts`

**Interfaces:**

- Produces: `request<T>(url: string, token: string, method?: string, body?: unknown, headers?: Record<string, string>): Promise<T>`. `requestAll` is unchanged.

- [ ] **Step 1: Write the failing tests** in `src/graph-client.test.ts` (extend `Call` and `fakeFetch` to record `headers`):

```ts
it("sends extra headers alongside the standard ones", async () => {
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 204 }))
  const graph = createGraphClient({ fetch, renewToken: noRenewal })
  await graph.request(`${MS_GRAPH_BASE}/x`, "t", "PATCH", { a: 1 }, { "If-Match": 'W/"e"', "OData-Version": "4.01" })
  expect(calls[0].headers["If-Match"]).toBe('W/"e"')
  expect(calls[0].headers["OData-Version"]).toBe("4.01")
  expect(calls[0].headers.Authorization).toBe("Bearer t")
})
it("keeps the extra headers on the retry after a 401", async () => {
  /* 401 then 204; calls[1].headers["If-Match"] set, token renewed */
})
it("sends a null property in a PATCH body", async () => {
  // body { dueDateTime: null } must arrive as '{"dueDateTime":null}'
})
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/graph-client.test.ts`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Add the fifth parameter to `send` and `request`; spread it after the standard headers.
- [ ] **Step 4: Run** the same command. Expected: all pass.
- [ ] **Step 5: Commit** `feat: let Graph requests carry extra headers`.

---

### Task 2: Task-source setting and shared registration

**Files:**

- Create: `src/task-source.ts`, `src/task-source.test.ts`, `src/server-core.ts`
- Modify: `src/todo-index.ts`, `src/http-server.ts` (imports only, if it imports `server` from `todo-index.js`, keep that working through a re-export)

**Interfaces:**

- Produces, in `src/task-source.ts`:
  - `type TaskSource = "both" | "planner" | "todo"`
  - `type ToolSource = "todo" | "planner" | "any"`
  - `DEFAULT_TASK_SOURCE: TaskSource = "both"`
  - `parseTaskSource(raw: string | undefined | null): TaskSource` (trims, lower-cases; empty means default; anything else throws `Invalid MSTODO_TASK_SOURCE: "<raw>". Expected one of: "both", "planner", "todo".`)
  - `isSourceEnabled(tool: ToolSource, mode: TaskSource): boolean` (`any` is always true; `todo` is true for `both` and `todo`; `planner` is true for `both` and `planner`)
  - `describeTaskSource(mode: TaskSource): string`
- Produces, in `src/server-core.ts` (moved verbatim from `todo-index.ts` lines 29-114 unless noted):
  - `server`, `accessMode`, `withheldTools`, `graph`, `makeGraphRequest`, `makeGraphRequestAll`, `getAccessToken`
  - `taskSource: TaskSource` (parsed from `process.env.MSTODO_TASK_SOURCE`; on a throw, print the message and `process.exit(1)`, same as `accessMode`)
  - `registerTool(access, name, description, paramsSchema, cb, source: ToolSource = "todo"): void`. Registers only if `isToolAllowed(access, accessMode) && isSourceEnabled(source, taskSource)`. A tool withheld for its source is pushed to `withheldTools` as `` `${name} (source: ${source})` ``.
- `todo-index.ts` re-exports `server`, `accessMode`, `withheldTools` so existing importers are untouched.

- [ ] **Step 1: Write the failing tests** in `src/task-source.test.ts`:

```ts
expect(parseTaskSource(undefined)).toBe("both")
expect(parseTaskSource("  Planner ")).toBe("planner")
expect(() => parseTaskSource("plannr")).toThrow(/Invalid MSTODO_TASK_SOURCE/)
expect(isSourceEnabled("todo", "planner")).toBe(false)
expect(isSourceEnabled("planner", "todo")).toBe(false)
expect(isSourceEnabled("any", "todo")).toBe(true)
expect(isSourceEnabled("todo", "both")).toBe(true)
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/task-source.test.ts`. Expected: fails, module missing.
- [ ] **Step 3: Implement `src/task-source.ts`.**
- [ ] **Step 4: Create `src/server-core.ts`** and move the shared pieces into it. In `todo-index.ts`, pass `"any"` as the source for `auth-status`, `search-tasks`, `get-agenda`, `get-assigned-planner-tasks`, `get-planner-task-details` and `update-planner-task`. Every other existing tool keeps the default `"todo"`.
- [ ] **Step 5: `auth-status`** gains one line after the access-mode line: `Task source: ${describeTaskSource(taskSource)}`.
- [ ] **Step 6: Add a registration test** to `src/access-mode.test.ts` or a new `src/server-core.test.ts`: with `MSTODO_TASK_SOURCE=planner` set before a dynamic `import("./todo-index.js")` (use `vi.resetModules()`), `withheldTools` contains `get-tasks (source: todo)` and does not contain `get-agenda`.
- [ ] **Step 7: Run** `pnpm run ci`. Expected: passes; `tools/list` under the default setting is unchanged (compare tool names before and after with a quick `node dist/cli.js` handshake or the existing startup test).
- [ ] **Step 8: Commit** `feat: MSTODO_TASK_SOURCE setting and shared tool registration`.

---

### Task 3: Pure Planner mapping helpers

**Files:**

- Create: `src/planner-mapping.ts`, `src/planner-mapping.test.ts`
- Modify: `src/agenda.ts` (add `source?: "todo" | "planner"` to `AgendaTask`)

**Interfaces:**

- Produces:
  - `textToHtml(text: string): string`. Escapes `&`, `<`, `>`; `\r\n` and `\n` become `<br>`.
  - `htmlToText(html: string): string`. `<br>`, `</p>`, `</div>` become newlines; other tags dropped; the five basic entities decoded; trimmed.
  - `type PriorityName = "urgent" | "important" | "medium" | "low"`
  - `priorityToNumber(name: PriorityName): number` gives 1, 3, 5, 9.
  - `priorityName(n: number): PriorityName`: 0-1 urgent, 2-4 important, 5-7 medium, 8-10 low.
  - `importanceToPriority(importance: string | undefined): number`: `high` 3, `low` 9, anything else 5.
  - `interface PlannerSchedule { pattern: StoredRecurrence["pattern"]; patternStartDateTime: string }`
  - `toPlannerSchedule(recurrence: RecurrenceInput | StoredRecurrence, dueDay: string | null): { schedule: PlannerSchedule; lost: string | null }`. `patternStartDateTime` is `` `${range.startDate ?? dueDay}T12:00:00Z` ``; throws `A repeating task needs a due date or a start date.` when both are missing. Weekly patterns get `firstDayOfWeek: "sunday"` when absent. Only the fields `PATTERN_FIELDS` allows for the type are sent (export `PATTERN_FIELDS` from `recurrence.ts`). `lost` is `"ends 2027-06-30"` for an `endDate` range, `"ends after 5 occurrences"` for `numbered`, else null, because Planner schedules have no end.
  - `formatPlannerSchedule(schedule: PlannerSchedule): string`. Reuses `formatRecurrence` with a `noEnd` range.
  - `planTaskToAgendaTask(task: PlanTask, planName: string): AgendaTask`. `title` from `displayName`; `status` `completed` or `notStarted`; `importance` `high` for priority <= 4, `low` for >= 8, else `normal`; `body` from `notesHtml` with `contentType: "html"`; `dueDateTime` `{ dateTime: `${dueDay}T00:00:00.0000000`, timeZone: "UTC" }` when `dueDay` is set; `listId` the plan ID; `listName` the plan name; `source: "planner"`. (`PlanTask` is defined in Task 4; declare it in this file's imports as a type-only import and build Task 4 next, or define the type here and re-export it from the client. Choose the second: `PlanTask`, `PlanChecklistItem` and `PlanTaskInput` live in `planner-mapping.ts`.)

```ts
export interface PlanChecklistItem {
  id: string
  displayName: string
  isChecked: boolean
}
export interface PlanTask {
  id: string
  planId: string
  displayName: string
  status: string
  priority: number
  percentComplete: number
  dueDay: string | null
  startDay: string | null
  notesHtml: string | null
  isOnMyDay: boolean
  schedule: PlannerSchedule | null
  completedDateTime: string | null
  checklist?: PlanChecklistItem[]
  etag: string
}
export interface PlanTaskInput {
  displayName?: string
  notesHtml?: string | null
  dueDay?: string | null
  startDay?: string | null
  priority?: number
  status?: "notStarted" | "inProgress" | "completed"
  isOnMyDay?: boolean
  schedule?: PlannerSchedule | null
  checklist?: { displayName: string; isChecked: boolean }[] // create only
}
```

- [ ] **Step 1: Write the failing tests:**

```ts
expect(textToHtml("a < b & c\n\nd")).toBe("a &lt; b &amp; c<br><br>d")
expect(htmlToText("<p>a &lt; b &amp; c</p><p>d<br>e</p>")).toBe("a < b & c\nd\ne")
expect(htmlToText(textToHtml("x <y> & z\nw"))).toBe("x <y> & z\nw")
expect(importanceToPriority("high")).toBe(3)
expect(priorityName(1)).toBe("urgent")
expect(priorityName(9)).toBe("low")
expect(
  toPlannerSchedule(
    { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"] }, range: { type: "noEnd" } },
    "2027-01-11",
  ),
).toEqual({
  schedule: {
    pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"], firstDayOfWeek: "sunday" },
    patternStartDateTime: "2027-01-11T12:00:00Z",
  },
  lost: null,
})
// a stored To Do recurrence carries filler fields (index "first", month 0, dayOfMonth 0): they are not sent
// numbered range: lost === "ends after 5 occurrences"
// no due day and no range.startDate: throws /needs a due date/
expect(planTaskToAgendaTask(task({ dueDay: "2027-01-11", priority: 3 }), "Sample plan")).toMatchObject({
  listName: "Sample plan",
  importance: "high",
  source: "planner",
  dueDateTime: { dateTime: "2027-01-11T00:00:00.0000000" },
})
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/planner-mapping.test.ts`. Expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: passes.
- [ ] **Step 5: Commit** `feat: mapping helpers for Planner tasks`.

---

### Task 4: Planner client

**Files:**

- Create: `src/planner-client.ts`, `src/planner-client.test.ts`

**Interfaces:**

- Consumes: `GraphClient` and the five-argument `request` from Task 1; the types from Task 3.
- Produces:

```ts
export const PLANNER_BETA = "https://graph.microsoft.com/beta"
export interface PrivatePlan {
  id: string
  displayName: string
  etag: string
}
export class NotPrivatePlanError extends Error {} // message: "That plan is not one of your private plans. Use the Planner task tools for shared plans."
export function createPlannerClient(graph: GraphClient): {
  getUserId(token: string): Promise<string> // GET v1.0 /me?$select=id, cached per client
  listPrivatePlans(token: string): Promise<PrivatePlan[]> // plans_v2 filtered to containerType 'user' and the user ID
  getPrivatePlan(token: string, planId: string): Promise<PrivatePlan> // throws NotPrivatePlanError unless container is the user
  createPlan(token: string, displayName: string): Promise<PrivatePlan> // POST, then GET for the ETag
  renamePlan(token: string, planId: string, displayName: string): Promise<void>
  deletePlan(token: string, planId: string): Promise<void>
  listPlanTasks(token: string, planId: string, opts?: { withChecklist?: boolean }): Promise<PlanTask[]>
  getTask(token: string, taskId: string): Promise<PlanTask> // always $expand=checklist
  createTask(token: string, planId: string, input: PlanTaskInput & { displayName: string }): Promise<PlanTask> // POST, then getTask
  updateTask(token: string, taskId: string, input: PlanTaskInput): Promise<void>
  deleteTask(token: string, taskId: string, opts?: { keepRepeating?: boolean }): Promise<void>
  addChecklistItem(token: string, taskId: string, displayName: string, isChecked?: boolean): Promise<void>
  updateChecklistItem(
    token: string,
    taskId: string,
    itemId: string,
    change: { displayName?: string; isChecked?: boolean },
  ): Promise<void>
  deleteChecklistItem(token: string, taskId: string, itemId: string): Promise<void>
}
export type PlannerClient = ReturnType<typeof createPlannerClient>
```

Decisions the signatures do not settle:

- Raw to `PlanTask`: `dueDay` is `dueDateTime?.date ?? null`; `notesHtml` is `notes?.content ?? null`; `isOnMyDay` is `personalView?.isOnMyDay ?? false`; `schedule` is `recurrence?.schedule ?? null`; `etag` is `@odata.etag`.
- `PlanTaskInput` to a body: only keys that are present are sent. `notesHtml: null` sends `notes: null`; a string sends `{ content, contentType: "html" }`. `dueDay: null` sends `dueDateTime: null`. `schedule` sends `recurrence: { schedule }`. `isOnMyDay` sends `personalView: { isOnMyDay }`. `checklist` in `updateTask` input is ignored (create only).
- Every write reads the current ETag first, sends `If-Match` and `OData-Version: 4.01`, and on a 409 reads again and retries once; a second 409 throws `GraphRequestError` with the message `The task changed in Planner while it was being updated. Try again.`
- `deleteTask`: unless `keepRepeating`, if the task has a schedule, first `PATCH { recurrence: { schedule: null } }`. If that PATCH is refused with 400 (the next occurrence already exists), carry on and delete.
- `addChecklistItem`: `PATCH` the task with `{ "checklist@delta": [{ displayName, isChecked }] }`.
- `updateChecklistItem` and `deleteChecklistItem`: `GET v1.0 /planner/tasks/{id}/details`; throw `Checklist item not found.` if the key is missing; `PATCH` the same URL with that object's ETag, **without** the 4.01 header. Edit sends the full item `{ "@odata.type": "microsoft.graph.plannerChecklistItem", title, isChecked }` merged from the current values; delete sends `{ checklist: { [itemId]: null } }`.
- IDs are passed through `encodeURIComponent` in paths.

- [ ] **Step 1: Write the failing tests** (fake `fetch` keyed on method and URL):

```ts
it("lists private plans with the required container filter", ...) // URL contains "container/containerType eq 'user'" and the user ID; result maps displayName and etag
it("follows nextLink when listing a plan's tasks", ...)           // two pages, both returned
it("refuses a plan whose container is a group", ...)              // getPrivatePlan rejects with NotPrivatePlanError
it("creates a task with html notes, date-only due, and checklist, then reads it back", ...)
// POST body toEqual { planId, displayName, notes: { content: "a<br>b", contentType: "html" }, dueDateTime: { date: "2027-01-11" }, priority: 3, checklist: [...] }
// POST headers: OData-Version 4.01; second call is GET .../tasks_v2/{id}?$expand=checklist
it("updates with If-Match from a fresh read and the 4.01 header", ...)
it("sends only the fields given, and null clears a due date", ...) // body toEqual { dueDateTime: null }
it("retries once after a 409 with the newer ETag", ...)            // GET, PATCH 409, GET, PATCH 204: resolves; 2nd PATCH If-Match is the newer etag
it("reports a conflict after a second 409", ...)                   // rejects /changed in Planner/
it("stops the repeat before deleting a repeating task", ...)       // PATCH {recurrence:{schedule:null}} then DELETE
it("still deletes when stopping the repeat is refused", ...)       // PATCH 400, DELETE 204
it("adds a checklist item with checklist@delta", ...)              // body key is exactly "checklist@delta"
it("edits a checklist item through v1.0 task details without the 4.01 header", ...)
it("removes a checklist item by sending null", ...)
it("says so when the checklist item does not exist", ...)
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/planner-client.test.ts`. Expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: passes.
- [ ] **Step 5: Commit** `feat: client for the Planner unified plans API`.

---

### Task 5: Plan tools

**Files:**

- Create: `src/planner-tools.ts`, `src/planner-tools.test.ts`
- Modify: `src/todo-index.ts` (import `./planner-tools.js` for its side effect, before `startServer`)

**Interfaces:**

- Consumes: `registerTool`, `getAccessToken`, `graph` from `server-core.ts`; `createPlannerClient`; the mapping helpers.
- Produces: a module that registers, each with source `"planner"`:

| Tool                         | Access      | Parameters                                                                                                                                                                                                  |
| ---------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get-plans`                  | read        | none                                                                                                                                                                                                        |
| `create-plan`                | write       | `displayName`                                                                                                                                                                                               |
| `update-plan`                | write       | `planId`, `displayName`                                                                                                                                                                                     |
| `delete-plan`                | destructive | `planId`                                                                                                                                                                                                    |
| `get-plan-tasks`             | read        | `planId`, `status?: "open" \| "completed" \| "all"` (default `open`)                                                                                                                                        |
| `get-plan-task`              | read        | `taskId`                                                                                                                                                                                                    |
| `create-plan-task`           | write       | `planId`, `title`, `notes?`, `dueDate?`, `startDate?`, `priority?`, `recurrence?`, `checklist?: string[]`, `myDay?`                                                                                         |
| `update-plan-task`           | write       | `taskId`, `title?`, `notes?` (null clears), `dueDate?` (null clears), `startDate?` (null clears), `priority?`, `status?: "notStarted" \| "inProgress" \| "completed"`, `recurrence?` (null stops), `myDay?` |
| `delete-plan-task`           | destructive | `taskId`, `keepRepeating?`                                                                                                                                                                                  |
| `create-plan-checklist-item` | write       | `taskId`, `title`, `isChecked?`                                                                                                                                                                             |
| `update-plan-checklist-item` | write       | `taskId`, `itemId`, `title?`, `isChecked?`                                                                                                                                                                  |
| `delete-plan-checklist-item` | destructive | `taskId`, `itemId`                                                                                                                                                                                          |

Decisions:

- `priority` is `z.enum(["urgent", "important", "medium", "low"])`. Dates are `YYYY-MM-DD` strings checked with `/^\d{4}-\d{2}-\d{2}$/`; a bad one returns `Dates must be YYYY-MM-DD.` without calling Graph.
- `notes` is plain text in and out: `textToHtml` on the way in, `htmlToText` on the way out.
- `recurrence` uses `recurrenceSchema`; run `recurrenceProblem` first and return its message; then `toPlannerSchedule`. If `lost` is set, the tool's reply ends with `Note: Planner repeats have no end, so "<lost>" was not kept.`
- Every tool that takes a `taskId` or `planId` checks the plan with `getPrivatePlan` first (for a task: read it, then check its `planId`) and returns the `NotPrivatePlanError` message on failure.
- `get-plans` output: one block per plan, `name`, open-task count (from `listPlanTasks`, capped concurrency 4 via `mapWithConcurrency`), `planId`.
- Task output mirrors `get-tasks`: marker `○` or `✓`, title, then a details line (`due`, `priority` when not medium, `Repeats: <formatPlannerSchedule>`, `My Day`), `id`. `get-plan-task` adds notes and the checklist with each item's `id`.
- Failures return `Error: ${describeGraphError(error)}`; a missing token returns `Failed to authenticate with Microsoft API`.
- Tool descriptions say "Planner private plan" and name the To Do tool they parallel.

To keep handlers testable, export the handler bodies as plain functions taking `(client: PlannerClient, token: string, args)` and returning the reply text; the `registerTool` calls are thin wrappers.

- [ ] **Step 1: Write the failing tests** against the exported handlers with a stub `PlannerClient`:

```ts
it("create-plan-task turns plain notes into html and a priority name into a number", ...) // stub.createTask called with { notesHtml: "a &amp; b<br>c", priority: 3, dueDay: "2027-01-11", ... }
it("create-plan-task rejects a malformed date before calling Planner", ...)
it("update-plan-task passes null through to clear the due date", ...)
it("update-plan-task with recurrence null stops the repeat", ...) // input { schedule: null }
it("mentions what a numbered recurrence lost", ...)
it("refuses a task in a shared plan with the pointer to the Planner tools", ...)
it("get-plan-tasks hides completed tasks by default", ...)
it("get-plan-task shows notes as text and checklist item ids", ...)
```

Plus one registration test: with `MSTODO_ACCESS_MODE=read`, `withheldTools` includes `create-plan-task (write)` and `delete-plan (destructive)`; with `MSTODO_TASK_SOURCE=todo`, it includes `get-plans (source: planner)`.

- [ ] **Step 2: Run** `pnpm exec vitest run src/planner-tools.test.ts`. Expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm run ci`. Expected: passes.
- [ ] **Step 5: Commit** `feat: tools for Planner private plans`.

---

### Task 6: Search and agenda across both sources

**Files:**

- Modify: `src/todo-index.ts` (the cross-list section, about lines 1679-1996), `src/agenda.ts`
- Create: `src/cross-source.ts`, `src/cross-source.test.ts`

**Interfaces:**

- Consumes: `PlannerClient`, `planTaskToAgendaTask`, `taskSource`, `mapWithConcurrency`.
- Produces, in `src/cross-source.ts`:

```ts
export interface PlannerCollected {
  tasks: AgendaTask[]
  failed: string | null
  planNames: string[]
}
export async function collectPlannerTasks(
  client: PlannerClient,
  token: string,
  selectors?: string[],
): Promise<PlannerCollected>
export function formatPlannerUnavailable(reason: string | null): string
```

Decisions:

- `collectPlannerTasks` never throws. Any failure listing plans gives `{ tasks: [], failed: <describeGraphError>, planNames: [] }`. A plan whose tasks fail to load is named in `failed` as `could not read plan "<name>"` and the others are still returned.
- `selectors` match plan IDs or names, case-insensitively, exactly like `selectLists`.
- `formatPlannerUnavailable(null)` is `""`; otherwise `\n\n⚠️ Planner could not be read, so results cover To Do only: <reason>`.
- In `search-tasks` and `get-agenda`: when `taskSource` is `todo`, behave as today. When `planner`, skip the To Do fan-out entirely. When `both`, run both and merge before filtering and sorting.
- "No lists matched" is returned only when the selectors matched neither a To Do list nor a plan.
- `formatCrossListTask` prints `plan: <name>` and `planId:` for a Planner task (`task.source === "planner"`) in place of `list:` and `listId:`, and in `both` mode every task's details line starts with `To Do` or `Planner`.
- Update both tools' descriptions and the `listIds` parameter description to say they cover Planner private plans too.

- [ ] **Step 1: Write the failing tests:**

```ts
it("returns tasks from every private plan tagged with the plan name", ...)
it("limits to plans named in the selectors", ...)
it("reports a failed plan listing without throwing", ...)        // failed set, tasks []
it("keeps the readable plans when one plan fails", ...)
expect(formatPlannerUnavailable("HTTP 403")).toContain("results cover To Do only: HTTP 403")
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/cross-source.test.ts`. Expected: fails.
- [ ] **Step 3: Implement `cross-source.ts`, then wire it into the two tools.**
- [ ] **Step 4: Run** `pnpm run ci`. Expected: passes.
- [ ] **Step 5: Commit** `feat: search-tasks and get-agenda cover Planner private plans`.

---

### Task 7: Migration logic

**Files:**

- Create: `src/migrate.ts`, `src/migrate.test.ts`

**Interfaces:**

- Consumes: `PlanTaskInput`, `PlanTask`, `PrivatePlan`, mapping helpers, `dueDayKey`.
- Produces:

```ts
export interface TodoList {
  id: string
  displayName: string
  wellknownListName?: string
  isOwner?: boolean
  isShared?: boolean
}
export interface TodoTask {
  id: string
  title: string
  status?: string
  importance?: string
  body?: { content: string; contentType: string }
  dueDateTime?: DateTimeTimeZone
  startDateTime?: DateTimeTimeZone
  completedDateTime?: DateTimeTimeZone
  reminderDateTime?: DateTimeTimeZone
  isReminderOn?: boolean
  recurrence?: StoredRecurrence
  categories?: string[]
  hasAttachments?: boolean
  checklistItems?: { displayName: string; isChecked: boolean }[]
  linkedResources?: { displayName?: string; webUrl?: string; applicationName?: string }[]
}
export interface Ledger {
  version: 1
  lists: Record<string, string>
  tasks: Record<string, string>
}
export class LedgerError extends Error {}
export function loadLedger(path: string): Ledger // missing file: empty ledger; unreadable or wrong shape: LedgerError naming the path
export function saveLedger(path: string, ledger: Ledger): void // write `<path>.tmp`, then rename over
export interface MigrationOptions {
  apply: boolean
  lists?: string[]
  includeCompleted: boolean
  includeEmpty: boolean
}
export function selectSourceLists(
  lists: TodoList[],
  names?: string[],
): { selected: TodoList[]; skipped: { name: string; reason: string }[] }
export function mapTask(
  task: TodoTask,
  attachmentNames: string[],
): { input: PlanTaskInput & { displayName: string }; lost: string[] }
export function findExisting(task: TodoTask, planTasks: PlanTask[]): PlanTask | undefined
export interface MigrationDeps {
  listTodoLists(): Promise<TodoList[]>
  listTodoTasks(listId: string): Promise<TodoTask[]>
  listAttachmentNames(listId: string, taskId: string): Promise<string[]> // [] on failure
  listPrivatePlans(): Promise<PrivatePlan[]>
  createPlan(displayName: string): Promise<PrivatePlan>
  listPlanTasks(planId: string): Promise<PlanTask[]>
  createTask(planId: string, input: PlanTaskInput & { displayName: string }): Promise<PlanTask>
  ledger: Ledger
  saveLedger(ledger: Ledger): void
}
export interface ListReport {
  list: string
  plan: string
  planAction: "created" | "reused" | "would create" | "would reuse"
  copied: number
  adopted: number
  alreadyDone: number
  failed: { title: string; reason: string }[]
  lost: { title: string; items: string[] }[]
  notes: string[]
}
export interface MigrationReport {
  applied: boolean
  lists: ListReport[]
  skipped: { name: string; reason: string }[]
}
export async function runMigration(deps: MigrationDeps, options: MigrationOptions): Promise<MigrationReport>
export function formatReport(report: MigrationReport, now: Date): string // Markdown
export function hasFailures(report: MigrationReport): boolean
```

Rules to implement (all from the spec; restated because the implementer of this task sees only this task):

- `selectSourceLists`: drop `wellknownListName === "flaggedEmails"` (reason `Planner shows flagged email itself`); drop lists where `isOwner === false` (reason `shared with you by someone else`); if `names` is given, keep only names matching case-insensitively and report any requested name that matched nothing as skipped with reason `no such list`.
- Target plan name: `Private tasks` for `wellknownListName === "defaultList"`, else the list's `displayName`. Look the name up, case-insensitively, among `listPrivatePlans()` and plans created earlier in this run; reuse on a match. When two source lists resolve to the same plan, both list reports get the note `merged into the same plan as "<other list>"`. A list with `isShared === true` gets the note `other members of this list will not have access to the plan`.
- A list is skipped (reason `no open tasks`, or `empty` with `includeCompleted`) when it has nothing to copy and `includeEmpty` is false.
- Tasks to copy: open ones; completed ones too with `includeCompleted`.
- `mapTask`:
  - `displayName` is the title; `priority` from `importanceToPriority`; `dueDay` and `startDay` from `dueDayKey`.
  - `status`: `completed` when completed, `inProgress` when `inProgress`, else `notStarted`.
  - Notes are built as text, then passed through `textToHtml` once: the body (through `htmlToText` first when its `contentType` is `html`), then, each on its own line after a blank line, `Reminder was set for <YYYY-MM-DD HH:mm> (<timeZone>)` when `isReminderOn`, `Completed in To Do on <YYYY-MM-DD>` for a completed task, `Link: <displayName or applicationName> <webUrl>` per linked resource, and `Repeat rule in To Do: <lost>` when `toPlannerSchedule` reports a loss. `notesHtml` is omitted when the text is empty.
  - `checklist` from `checklistItems`, same order.
  - `schedule` only for an open task with a `recurrence`; if `toPlannerSchedule` throws, no schedule is set and `lost` gets `repeat (no due date to anchor it)`.
  - `lost` lists, in this order when present: `reminder`, `attachments: <names joined by ", ">` (or `attachments` when no names), `categories: <joined>`, the repeat loss above.
- `findExisting`: among `planTasks` with the same `displayName` (exact, after trimming); if the source task has a `recurrence`, the first such; otherwise the first whose `dueDay` equals the source's due day (both null counts as equal).
- `runMigration`, per task, in source order: in the ledger and the target still exists in the plan's tasks: count `alreadyDone`. Otherwise `findExisting`: adopt it (ledger entry, count `adopted`). Otherwise create it (ledger entry, count `copied`). `saveLedger` is called after every create and adoption. A ledger entry whose target is gone is treated as absent, and the list report gets the note `"<title>" was copied again because its earlier copy is gone`.
- With `apply: false`: no call to `createPlan`, `createTask` or `saveLedger`; `planAction` is `would create` or `would reuse`; counts say what would happen (a plan that would be created has no tasks to adopt).
- A `createTask` rejection is recorded in `failed` with `describeGraphError`, and the run continues. A `createPlan` rejection fails every task in that list with that reason and the run continues to the next list.
- `formatReport`: a heading with the date and `Dry run` or `Applied`; a summary table (list, plan, plan action, copied, adopted, already done, failed); then per list any failures, losses and notes; then skipped lists. No IDs.

- [ ] **Step 1: Write the failing tests** (deps built from in-memory arrays, counting calls):

```ts
it("a dry run makes no plan, no task and no ledger write", ...)
it("copies open tasks only by default, and skips a list with none", ...)
it("puts the default list into the existing 'Private tasks' plan", ...)
it("always skips Flagged Emails and lists owned by someone else", ...)
it("merges two lists with the same name into one plan and says so", ...)        // createPlan called once; both reports carry the note
it("reuses an existing private plan whose name matches, ignoring case", ...)
it("a rerun with the ledger copies nothing", ...)                               // second run: copied 0, alreadyDone n
it("a rerun without the ledger adopts matching tasks instead of duplicating", ...) // createTask not called; adopted n; ledger filled
it("matches a repeating task on title alone", ...)
it("copies a task again when its ledger target is gone, and notes it", ...)
it("one failed task does not stop the others and is left out of the ledger", ...)
it("maps importance, due day, steps and an html body", ...)
it("escapes plain-text notes and adds the reminder line", ...)                  // notesHtml === "a &lt;b&gt;<br><br>Reminder was set for 2027-01-10 09:00 (UTC)"
it("adds the original completion date for a completed task", ...)
it("does not give a completed task a repeat", ...)
it("reports attachments, categories and a lost repeat end", ...)
it("loadLedger returns an empty ledger for a missing file", ...)
it("loadLedger refuses a file that is not valid JSON, naming it", ...)          // toThrow(LedgerError); message contains the path
it("saveLedger then loadLedger round-trips", ...)
it("the report contains no task or plan ids", ...)
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/migrate.test.ts`. Expected: fails.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: passes.
- [ ] **Step 5: Commit** `feat: To Do to Planner migration logic`.

---

### Task 8: The migrate command, build entry and docs

**Files:**

- Create: `src/migrate-to-planner.ts`, `src/migrate-to-planner.test.ts`
- Modify: `tsdown.config.ts` (add the entry), `package.json` (`"migrate": "node dist/migrate-to-planner.js"`), `.github/workflows/ci.yml` (add `migrate-to-planner` to the entry loop), `README.md`, `CLAUDE.md`

**Interfaces:**

- Consumes: everything from Task 7; `createPlannerClient`; `createGraphClient`; `tokenManager`; `getConfigDir`; `parseAccessMode`; `./load-env.js` (import first, for `.env`).
- Produces:

```ts
export function parseArgs(argv: string[]): MigrationOptions | { help: true } | { error: string }
export function refusalReason(options: MigrationOptions, env: NodeJS.ProcessEnv): string | null
export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> // exit code
```

Decisions:

- Flags: `--apply`, `--list <name>` (repeatable), `--include-completed`, `--include-empty`, `--help`. An unknown flag, or `--list` without a value, is an error with exit code 2.
- `refusalReason` returns `MSTODO_ACCESS_MODE is read, so this install may not write. Run without --apply for a dry run.` when `apply` is true and `parseAccessMode(env.MSTODO_ACCESS_MODE)` is `read`; otherwise null.
- Ledger path: `join(getConfigDir(), "planner-migration-ledger.json")`. Report path: `join(getConfigDir(), "planner-migration-report-<YYYYMMDD-HHmm>.md")`. Both paths are printed. A `LedgerError` prints its message plus `Move the file aside to start a fresh ledger; existing copies in Planner will be adopted by name.` and exits 1.
- To Do reads: lists from `/me/todo/lists`; tasks from `/me/todo/lists/{id}/tasks?$top=100&$expand=checklistItems,linkedResources` through `requestAll`; attachment names from `/me/todo/lists/{id}/tasks/{taskId}/attachments?$select=name`, only for tasks with `hasAttachments`.
- Writes go one at a time (no concurrency).
- A dry run ends with `Dry run only. Nothing was changed. Run again with --apply to copy.`
- Exit code: 0, or 1 when `hasFailures(report)` or no token (`Not signed in. Run: pnpm run auth`).
- The module runs `main` only when invoked as the entry: use `process.argv[1]` ending in `migrate-to-planner.js`, because the `import.meta.url` guard is unreliable under tsdown's chunk splitting (see CLAUDE.md).
- Not added to `bin`.

Docs:

- `README.md`: a section "Moving from To Do to Planner" with the retirement date, the dry-run and apply commands, what is and is not carried over (the mapping table from the spec), where the ledger and report go, and `MSTODO_TASK_SOURCE`. Add the twelve plan tools to the tool list.
- `CLAUDE.md`: tool count, the new modules in the architecture list, `MSTODO_TASK_SOURCE` under environment configuration, and a "Planner unified plans API" note carrying the spike's rules (4.01 header, `If-Match`, HTML notes, `checklist@delta`, checklist edits through v1.0 details, beta base URL).

- [ ] **Step 1: Write the failing tests:**

```ts
expect(parseArgs([])).toEqual({ apply: false, includeCompleted: false, includeEmpty: false })
expect(parseArgs(["--apply", "--list", "A", "--list", "B", "--include-completed"])).toEqual({
  apply: true,
  lists: ["A", "B"],
  includeCompleted: true,
  includeEmpty: false,
})
expect(parseArgs(["--list"])).toEqual({ error: expect.stringMatching(/--list needs a name/) })
expect(parseArgs(["--aply"])).toEqual({ error: expect.stringMatching(/Unknown option/) })
expect(
  refusalReason({ apply: true, includeCompleted: false, includeEmpty: false }, { MSTODO_ACCESS_MODE: "read" }),
).toMatch(/may not write/)
expect(
  refusalReason({ apply: false, includeCompleted: false, includeEmpty: false }, { MSTODO_ACCESS_MODE: "read" }),
).toBeNull()
expect(refusalReason({ apply: true, includeCompleted: false, includeEmpty: false }, {})).toBeNull()
```

- [ ] **Step 2: Run** `pnpm exec vitest run src/migrate-to-planner.test.ts`. Expected: fails.
- [ ] **Step 3: Implement the command, then the config, script, CI and doc changes.**
- [ ] **Step 4: Run** `pnpm run ci`. Expected: passes, and `dist/migrate-to-planner.js` exists.
- [ ] **Step 5: Run** `node dist/migrate-to-planner.js --help`. Expected: usage text, exit code 0, no network call.
- [ ] **Step 6: Commit** `feat: pnpm run migrate, and docs for the Planner move`.

---

### Task 9: Live check with the owner

Not automated, and not done by an implementer on their own: each step that writes needs the owner's go-ahead at the time.

- [ ] **Step 1:** `pnpm run migrate` (dry run). Read the report with the owner. Expected with today's data: 7 lists to copy, about 60 tasks, the default list reusing "Private tasks".
- [ ] **Step 2:** With the owner's go-ahead, `pnpm run migrate -- --apply`. Expected: exit code 0.
- [ ] **Step 3:** `pnpm run migrate` again. Expected: every task "already done", nothing to copy.
- [ ] **Step 4:** Restart Claude Desktop; call `get-plans`, `get-plan-tasks` on one plan, and `get-agenda`. Expected: plans listed; agenda shows each task from both sources, labelled.
- [ ] **Step 5:** Owner checks the plans in Planner on the web.
- [ ] **Step 6:** When the owner is ready to leave To Do, set `MSTODO_TASK_SOURCE=planner` in the MCP config's `env` block and restart. Expected: To Do tools gone from the tool list; agenda shows each task once.
