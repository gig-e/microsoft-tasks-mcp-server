import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  findExisting,
  formatReport,
  hasFailures,
  type Ledger,
  LedgerError,
  loadLedger,
  mapTask,
  type MigrationDeps,
  type MigrationOptions,
  runMigration,
  saveLedger,
  selectSourceLists,
  type TodoList,
  type TodoTask,
} from "./migrate.js"
import type { PrivatePlan } from "./planner-client.js"
import type { PlanTask, PlanTaskInput } from "./planner-mapping.js"

let scratch: string
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "mstodo-migrate-"))
})
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const OPTIONS: MigrationOptions = { apply: true, includeCompleted: false, includeEmpty: false }
const due = (day: string) => ({ dateTime: `${day}T00:00:00.0000000`, timeZone: "UTC" })
const task = (id: string, title: string, extra: Partial<TodoTask> = {}): TodoTask => ({
  id,
  title,
  status: "notStarted",
  ...extra,
})
const list = (id: string, displayName: string, extra: Partial<TodoList> = {}): TodoList => ({
  id,
  displayName,
  ...extra,
})

interface World {
  lists: TodoList[]
  tasks: Record<string, TodoTask[]>
  plans: PrivatePlan[]
  planTasks: Record<string, PlanTask[]>
  attachments?: Record<string, string[]>
  failTitles?: string[]
  failPlan?: boolean
  saveThrowsAt?: number // 1-based call number of saveLedger that throws
  failListTasks?: string[] // list ids whose To Do tasks cannot be read
  failPlanTasks?: boolean
  ledger?: Ledger
  ensureAssigned?: "ok" | "throws" // omitted: the dependency is not provided
  assignFailTaskIds?: string[]
}

function build(world: World) {
  const calls = { createPlan: 0, createTask: 0, saveLedger: 0, listPlanTasks: 0, listAttachmentNames: 0 }
  const assigned: string[] = []
  const created: { planId: string; input: PlanTaskInput & { displayName: string } }[] = []
  const ledger: Ledger = world.ledger ?? { version: 1, lists: {}, tasks: {} }
  let n = 0
  const deps: MigrationDeps = {
    listTodoLists: async () => world.lists,
    listTodoTasks: async (id) => {
      if (world.failListTasks?.includes(id)) throw new Error("cannot read list")
      return world.tasks[id] ?? []
    },
    listAttachmentNames: async (_l, t) => {
      calls.listAttachmentNames++
      return world.attachments?.[t] ?? []
    },
    listPrivatePlans: async () => world.plans,
    createPlan: async (displayName) => {
      calls.createPlan++
      if (world.failPlan) throw new Error("plan refused")
      const plan = { id: `new-plan-${++n}`, displayName, etag: "e" }
      world.plans.push(plan)
      world.planTasks[plan.id] = []
      return plan
    },
    listPlanTasks: async (planId) => {
      calls.listPlanTasks++
      if (world.failPlanTasks) throw new Error("cannot read plan")
      return [...(world.planTasks[planId] ?? [])]
    },
    createTask: async (planId, input) => {
      calls.createTask++
      if (world.failTitles?.includes(input.displayName)) throw new Error("task refused")
      created.push({ planId, input })
      const made: PlanTask = {
        id: `new-task-${++n}`,
        planId,
        displayName: input.displayName,
        status: input.status ?? "notStarted",
        priority: input.priority ?? 5,
        percentComplete: 0,
        dueDay: input.dueDay ?? null,
        startDay: input.startDay ?? null,
        notesHtml: input.notesHtml ?? null,
        isOnMyDay: false,
        schedule: input.schedule ?? null,
        completedDateTime: null,
        etag: "e",
      }
      world.planTasks[planId] = [...(world.planTasks[planId] ?? []), made]
      return made
    },
    ledger,
    saveLedger: () => {
      calls.saveLedger++
      if (world.saveThrowsAt === calls.saveLedger) throw new Error("disk full")
    },
  }
  if (world.ensureAssigned) {
    deps.ensureAssigned = async (taskId) => {
      assigned.push(taskId)
      if (world.ensureAssigned === "throws" || world.assignFailTaskIds?.includes(taskId))
        throw new Error("assignment refused")
    }
  }
  return { deps, calls, created, ledger, assigned }
}

const planTask = (id: string, planId: string, displayName: string, dueDay: string | null = null): PlanTask => ({
  id,
  planId,
  displayName,
  status: "notStarted",
  priority: 5,
  percentComplete: 0,
  dueDay,
  startDay: null,
  notesHtml: null,
  isOnMyDay: false,
  schedule: null,
  completedDateTime: null,
  etag: "e",
})

describe("runMigration", () => {
  it("a dry run makes no plan, no task and no ledger write", async () => {
    const world: World = {
      lists: [list("l1", "Sample list"), list("l2", "Other")],
      tasks: { l1: [task("t1", "One"), task("t2", "Two")], l2: [task("t3", "Three")] },
      plans: [{ id: "p-other", displayName: "Other", etag: "e" }],
      planTasks: { "p-other": [planTask("x", "p-other", "Three")] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, { ...OPTIONS, apply: false })
    expect(calls.createPlan + calls.createTask + calls.saveLedger).toBe(0)
    expect(report.applied).toBe(false)
    expect(report.lists[0]).toMatchObject({ planAction: "would create", copied: 2, adopted: 0 })
    expect(report.lists[1]).toMatchObject({ planAction: "would reuse", copied: 0, adopted: 1 })
    expect(deps.ledger.tasks).toEqual({})
  })

  it("copies open tasks only by default, and skips a list with none", async () => {
    const world: World = {
      lists: [list("l1", "Sample list"), list("l2", "Done list"), list("l3", "Empty list")],
      tasks: {
        l1: [task("t1", "Open"), task("t2", "Finished", { status: "completed" })],
        l2: [task("t3", "Finished", { status: "completed" })],
        l3: [],
      },
      plans: [],
      planTasks: {},
    }
    const { deps, created } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(created.map((c) => c.input.displayName)).toEqual(["Open"])
    expect(report.skipped).toEqual([
      { name: "Done list", reason: "no open tasks" },
      { name: "Empty list", reason: "no open tasks" },
    ])
    expect(world.plans.map((p) => p.displayName)).toEqual(["Sample list"])
  })

  it("copies completed tasks with includeCompleted, and uses the 'empty' reason", async () => {
    const world: World = {
      lists: [list("l1", "A"), list("l2", "B")],
      tasks: { l1: [task("t1", "Finished", { status: "completed" })], l2: [] },
      plans: [],
      planTasks: {},
    }
    const { deps, created } = build(world)
    const report = await runMigration(deps, { ...OPTIONS, includeCompleted: true })
    expect(created).toHaveLength(1)
    expect(created[0].input.status).toBe("completed")
    expect(report.skipped).toEqual([{ name: "B", reason: "empty" }])
  })

  it("makes a plan for an empty list when includeEmpty is set", async () => {
    const world: World = { lists: [list("l1", "A")], tasks: { l1: [] }, plans: [], planTasks: {} }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, { ...OPTIONS, includeEmpty: true })
    expect(calls.createPlan).toBe(1)
    expect(report.lists[0]).toMatchObject({ planAction: "created", copied: 0 })
  })

  it("puts the default list into the existing 'Private tasks' plan", async () => {
    const world: World = {
      lists: [list("l1", "Tasks", { wellknownListName: "defaultList" })],
      tasks: { l1: [task("t1", "One")] },
      plans: [{ id: "p1", displayName: "Private tasks", etag: "e" }],
      planTasks: { p1: [] },
    }
    const { deps, calls, created } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createPlan).toBe(0)
    expect(created[0].planId).toBe("p1")
    expect(report.lists[0]).toMatchObject({ plan: "Private tasks", planAction: "reused" })
  })

  it("always skips Flagged Emails and lists owned by someone else", async () => {
    const world: World = {
      lists: [
        list("l1", "Flagged Emails", { wellknownListName: "flaggedEmails" }),
        list("l2", "Theirs", { isOwner: false }),
        list("l3", "Mine", { isOwner: true }),
      ],
      tasks: { l1: [task("a", "A")], l2: [task("b", "B")], l3: [task("c", "C")] },
      plans: [],
      planTasks: {},
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists.map((l) => l.list)).toEqual(["Mine"])
    expect(report.skipped).toEqual([
      { name: "Flagged Emails", reason: "Planner shows flagged email itself" },
      { name: "Theirs", reason: "shared with you by someone else" },
    ])
  })

  it("notes that a shared list's plan is not shared", async () => {
    const world: World = {
      lists: [list("l1", "Mine", { isShared: true })],
      tasks: { l1: [task("t1", "One")] },
      plans: [],
      planTasks: {},
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].notes).toContain("other members of this list will not have access to the plan")
  })

  it("merges two lists with the same name into one plan and says so", async () => {
    const world: World = {
      lists: [list("l1", "Same"), list("l2", "same")],
      tasks: { l1: [task("t1", "One")], l2: [task("t2", "Two")] },
      plans: [],
      planTasks: {},
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createPlan).toBe(1)
    expect(report.lists[0].notes).toContain('merged into the same plan as "same"')
    expect(report.lists[1].notes).toContain('merged into the same plan as "Same"')
    expect(report.lists[0].copied + report.lists[1].copied).toBe(2)
  })

  it("reuses an existing private plan whose name matches, ignoring case", async () => {
    const world: World = {
      lists: [list("l1", "groceries")],
      tasks: { l1: [task("t1", "Milk")] },
      plans: [{ id: "p1", displayName: "Groceries", etag: "e" }],
      planTasks: { p1: [] },
    }
    const { deps, calls, created } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createPlan).toBe(0)
    expect(created[0].planId).toBe("p1")
    expect(report.lists[0].planAction).toBe("reused")
    expect(report.lists[0].plan).toBe("Groceries")
  })

  it("a rerun with the ledger copies nothing", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One"), task("t2", "Two")] },
      plans: [],
      planTasks: {},
    }
    const first = build(world)
    await runMigration(first.deps, OPTIONS)
    const second = build({ ...world, ledger: first.ledger })
    const report = await runMigration(second.deps, OPTIONS)
    expect(second.calls.createTask).toBe(0)
    expect(second.calls.createPlan).toBe(0)
    expect(report.lists[0]).toMatchObject({ copied: 0, adopted: 0, alreadyDone: 2 })
  })

  it("a rerun without the ledger adopts matching tasks instead of duplicating", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One", { dueDateTime: due("2027-02-03") }), task("t2", "Two")] },
      plans: [],
      planTasks: {},
    }
    await runMigration(build(world).deps, OPTIONS)
    const again = build(world)
    const report = await runMigration(again.deps, OPTIONS)
    expect(again.calls.createTask).toBe(0)
    expect(report.lists[0]).toMatchObject({ copied: 0, adopted: 2, alreadyDone: 0 })
    expect(Object.keys(again.ledger.tasks).sort()).toEqual(["t1", "t2"])
    expect(again.calls.saveLedger).toBeGreaterThanOrEqual(2)
  })

  it("does not adopt one Planner task for two identical source tasks", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Same"), task("t2", "Same")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Same")] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
    expect(report.lists[0]).toMatchObject({ adopted: 1, copied: 1 })
    expect(calls.listPlanTasks).toBe(1)
  })

  it("does not let a task adopt a Planner task the ledger already assigns to another", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Same"), task("t2", "Same")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Same")] },
      ledger: { version: 1, lists: {}, tasks: { t2: "x" } },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ alreadyDone: 1, copied: 1, adopted: 0 })
    expect(calls.createTask).toBe(1)
  })

  it("matches a repeating task on title alone", async () => {
    const recurrence = {
      pattern: { type: "daily", interval: 1 },
      range: { type: "noEnd", startDate: "2027-01-01" },
    }
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Water plants", { recurrence, dueDateTime: due("2027-03-03") })] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Water plants", "2027-01-01")] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(0)
    expect(report.lists[0].adopted).toBe(1)
  })

  it("copies a task again when its ledger target is gone, and notes it", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "vanished" } },
    }
    const { deps, calls, ledger } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
    expect(report.lists[0].copied).toBe(1)
    expect(report.lists[0].notes).toContain('"One" was copied again because its earlier copy is gone')
    expect(ledger.tasks.t1).not.toBe("vanished")
  })

  it("falls back to the plan name when the ledger's plan no longer exists", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One")] },
      plans: [{ id: "p2", displayName: "Sample list", etag: "e" }],
      planTasks: { p2: [] },
      ledger: { version: 1, lists: { l1: "deleted-plan" }, tasks: {} },
    }
    const { deps, calls, created, ledger } = build(world)
    await runMigration(deps, OPTIONS)
    expect(calls.createPlan).toBe(0)
    expect(created[0].planId).toBe("p2")
    expect(ledger.lists.l1).toBe("p2")
  })

  it("one failed task does not stop the others and is left out of the ledger", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Bad"), task("t2", "Good")] },
      plans: [],
      planTasks: {},
      failTitles: ["Bad"],
    }
    const { deps, ledger } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ copied: 1, failed: [{ title: "Bad", reason: "task refused" }] })
    expect(Object.keys(ledger.tasks)).toEqual(["t2"])
    expect(hasFailures(report)).toBe(true)
  })

  it("a refused plan fails every task in that list and the run goes on", async () => {
    const world: World = {
      lists: [list("l1", "New"), list("l2", "Existing")],
      tasks: { l1: [task("t1", "A"), task("t2", "B")], l2: [task("t3", "C")] },
      plans: [{ id: "p1", displayName: "Existing", etag: "e" }],
      planTasks: { p1: [] },
      failPlan: true,
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].failed).toEqual([
      { title: "A", reason: "plan refused" },
      { title: "B", reason: "plan refused" },
    ])
    expect(report.lists[1]).toMatchObject({ copied: 1, failed: [] })
  })

  it("only looks up attachments for tasks that have them", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Plain"), task("t2", "Files", { hasAttachments: true })] },
      plans: [],
      planTasks: {},
      attachments: { t2: ["a.pdf", "b.png"] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.listAttachmentNames).toBe(1)
    expect(report.lists[0].lost).toEqual([{ title: "Files", items: ["attachments: a.pdf, b.png"] }])
  })

  it("restricts to named lists and reports a name that matched nothing", async () => {
    const world: World = {
      lists: [list("l1", "Keep"), list("l2", "Drop")],
      tasks: { l1: [task("t1", "A")], l2: [task("t2", "B")] },
      plans: [],
      planTasks: {},
    }
    const { deps } = build(world)
    const report = await runMigration(deps, { ...OPTIONS, lists: ["keep", "missing"] })
    expect(report.lists.map((l) => l.list)).toEqual(["Keep"])
    expect(report.skipped).toEqual([{ name: "missing", reason: "no such list" }])
  })
})

describe("selectSourceLists", () => {
  it("does not call a dropped list 'no such list'", () => {
    const lists = [list("l1", "Flagged Emails", { wellknownListName: "flaggedEmails" })]
    const { selected, skipped } = selectSourceLists(lists, ["flagged emails"])
    expect(selected).toEqual([])
    expect(skipped).toEqual([{ name: "Flagged Emails", reason: "Planner shows flagged email itself" }])
  })
})

describe("mapTask", () => {
  it("maps importance, due day, steps and an html body", () => {
    const { input, lost } = mapTask(
      task("t1", "Title", {
        importance: "high",
        status: "inProgress",
        dueDateTime: due("2027-02-03"),
        startDateTime: due("2027-02-01"),
        body: { content: "<p>Hello &amp; bye</p>", contentType: "html" },
        checklistItems: [
          { displayName: "first", isChecked: true },
          { displayName: "second", isChecked: false },
        ],
      }),
      [],
    )
    expect(input).toMatchObject({
      displayName: "Title",
      priority: 3,
      status: "inProgress",
      dueDay: "2027-02-03",
      startDay: "2027-02-01",
      notesHtml: "Hello &amp; bye",
      checklist: [
        { displayName: "first", isChecked: true },
        { displayName: "second", isChecked: false },
      ],
    })
    expect(lost).toEqual([])
  })

  it("omits the notes when there is nothing to say", () => {
    const { input } = mapTask(task("t1", "Title", { body: { content: "", contentType: "text" } }), [])
    expect(input.notesHtml).toBeUndefined()
  })

  it("escapes plain-text notes and adds the reminder line", () => {
    const { input, lost } = mapTask(
      task("t1", "Title", {
        body: { content: "a <b>", contentType: "text" },
        isReminderOn: true,
        reminderDateTime: { dateTime: "2027-01-10T09:00:00.0000000", timeZone: "UTC" },
      }),
      [],
    )
    expect(input.notesHtml).toBe("a &lt;b&gt;<br><br>Reminder was set for 2027-01-10 09:00 (UTC)")
    expect(lost).toEqual(["reminder"])
  })

  it("puts extra lines in order after a blank line, and needs no blank line without a body", () => {
    const { input } = mapTask(
      task("t1", "Title", {
        status: "completed",
        completedDateTime: due("2027-04-05"),
        linkedResources: [
          { displayName: "Doc", webUrl: "https://example.com/x" },
          { applicationName: "App", webUrl: "u" },
        ],
      }),
      [],
    )
    expect(input.notesHtml).toBe("Completed in To Do on 2027-04-05<br>Link: Doc https://example.com/x<br>Link: App u")
  })

  it("adds the original completion date for a completed task", () => {
    const { input } = mapTask(
      task("t1", "Title", {
        status: "completed",
        completedDateTime: due("2027-04-05"),
        body: { content: "x", contentType: "text" },
      }),
      [],
    )
    expect(input.status).toBe("completed")
    expect(input.notesHtml).toBe("x<br><br>Completed in To Do on 2027-04-05")
  })

  it("does not give a completed task a repeat", () => {
    const { input, lost } = mapTask(
      task("t1", "Title", {
        status: "completed",
        dueDateTime: due("2027-01-01"),
        recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "endDate", endDate: "2028-01-01" } },
      }),
      [],
    )
    expect(input.schedule).toBeUndefined()
    expect(lost).toEqual([])
  })

  it("gives an open task a schedule", () => {
    const { input } = mapTask(
      task("t1", "Title", {
        dueDateTime: due("2027-01-01"),
        recurrence: { pattern: { type: "daily", interval: 2 }, range: { type: "noEnd" } },
      }),
      [],
    )
    expect(input.schedule).toEqual({
      pattern: { type: "daily", interval: 2 },
      patternStartDateTime: "2027-01-01T12:00:00Z",
    })
  })

  it("reports attachments, categories and a lost repeat end", () => {
    const { input, lost } = mapTask(
      task("t1", "Title", {
        hasAttachments: true,
        categories: ["Red", "Blue"],
        isReminderOn: true,
        dueDateTime: due("2027-01-01"),
        recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "endDate", endDate: "2027-06-01" } },
      }),
      ["a.pdf"],
    )
    expect(lost).toEqual(["reminder", "attachments: a.pdf", "categories: Red, Blue", "repeat ends 2027-06-01"])
    expect(input.notesHtml).toBe("Repeat rule in To Do: ends 2027-06-01")
  })

  it("says plain 'attachments' when no names are known", () => {
    expect(mapTask(task("t1", "T", { hasAttachments: true }), []).lost).toEqual(["attachments"])
  })

  it("drops the schedule and says why when a repeating task has no day", () => {
    const { input, lost } = mapTask(
      task("t1", "Title", {
        recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" } },
      }),
      [],
    )
    expect(input.schedule).toBeUndefined()
    expect(lost).toEqual(["repeat (no due date to anchor it)"])
  })
})

describe("findExisting", () => {
  const plan = [planTask("a", "p", "Title", "2027-01-01"), planTask("b", "p", " Title ", null)]
  it("matches on title and due day, both null counting as equal", () => {
    expect(findExisting(task("t", "Title"), plan)?.id).toBe("b")
    expect(findExisting(task("t", "Title", { dueDateTime: due("2027-01-01") }), plan)?.id).toBe("a")
    expect(findExisting(task("t", "Title", { dueDateTime: due("2027-01-02") }), plan)).toBeUndefined()
    expect(findExisting(task("t", "Other"), plan)).toBeUndefined()
  })
})

describe("ledger file", () => {
  it("loadLedger returns an empty ledger for a missing file", () => {
    expect(loadLedger(join(scratch, "none.json"))).toEqual({ version: 1, lists: {}, tasks: {} })
  })

  it("loadLedger refuses a file that is not valid JSON, naming it", () => {
    const path = join(scratch, "ledger.json")
    writeFileSync(path, "{ not json")
    expect(() => loadLedger(path)).toThrow(LedgerError)
    expect(() => loadLedger(path)).toThrow(path)
  })

  it("loadLedger refuses a file of the wrong shape", () => {
    const path = join(scratch, "ledger.json")
    writeFileSync(path, JSON.stringify({ version: 2, lists: {}, tasks: {} }))
    expect(() => loadLedger(path)).toThrow(LedgerError)
    writeFileSync(path, JSON.stringify({ version: 1, lists: {}, tasks: { a: 5 } }))
    expect(() => loadLedger(path)).toThrow(path)
  })

  it("saveLedger then loadLedger round-trips", () => {
    const path = join(scratch, "ledger.json")
    const ledger: Ledger = { version: 1, lists: { l: "p" }, tasks: { t: "x" } }
    saveLedger(path, ledger)
    saveLedger(path, ledger)
    expect(loadLedger(path)).toEqual(ledger)
  })
})

describe("formatReport", () => {
  it("the report contains no task or plan ids and names what was lost", async () => {
    const world: World = {
      lists: [list("list-id-123", "Sample list"), list("l2", "Gone")],
      tasks: { "list-id-123": [task("task-id-456", "One", { categories: ["Red"] }), task("t9", "Bad")], l2: [] },
      plans: [],
      planTasks: {},
      failTitles: ["Bad"],
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    const text = formatReport(report, new Date("2026-12-15T10:00:00Z"))
    expect(text).toContain("2026-12-15")
    expect(text).toContain("Applied")
    expect(text).toContain("Sample list")
    expect(text).toContain("categories: Red")
    expect(text).toContain("task refused")
    expect(text).toContain("Gone")
    expect(text).not.toMatch(/list-id-123|task-id-456|new-plan|new-task/)
    expect(formatReport({ ...report, applied: false }, new Date("2026-12-15T10:00:00Z"))).toContain("Dry run")
  })
})

describe("fix round 1", () => {
  const STOP = /The ledger could not be saved \(disk full\); stopped\./

  it("a failed ledger save after a create keeps the task as copied, stops, and returns the report", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One"), task("t2", "Two")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: {} },
      saveThrowsAt: 1,
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
    expect(report.lists[0]).toMatchObject({ copied: 1, failed: [] })
    expect(report.stopped).toMatch(STOP)
    expect(hasFailures(report)).toBe(true)
    expect(formatReport(report, new Date())).toMatch(STOP)
  })

  it("a failed ledger save after an adoption stops and returns the report", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One"), task("t2", "Two")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "One"), planTask("y", "p1", "Two")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: {} },
      saveThrowsAt: 1,
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ adopted: 1 })
    expect(calls.saveLedger).toBe(1)
    expect(report.stopped).toMatch(STOP)
  })

  it("a failed ledger save for a list stops before any task is created", async () => {
    const world: World = {
      lists: [list("l1", "Sample list"), list("l2", "Other")],
      tasks: { l1: [task("t1", "One")], l2: [task("t2", "Two")] },
      plans: [],
      planTasks: {},
      saveThrowsAt: 1,
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(0)
    expect(report.lists).toHaveLength(1)
    expect(report.stopped).toMatch(STOP)
  })

  it("lists losses for created, adopted and already-done tasks, and names adopted ones", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: {
        l1: [
          task("t1", "Made", { categories: ["Red"] }),
          task("t2", "Matched", { categories: ["Blue"] }),
          task("t3", "Done", { hasAttachments: true }),
        ],
      },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Matched"), planTask("z", "p1", "Done")] },
      ledger: { version: 1, lists: {}, tasks: { t3: "z" } },
      attachments: { t3: ["a.pdf"] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ copied: 1, adopted: 1, alreadyDone: 1 })
    expect(report.lists[0].lost).toEqual([
      { title: "Made", items: ["categories: Red"] },
      { title: "Matched", items: ["categories: Blue"] },
      { title: "Done", items: ["attachments: a.pdf"] },
    ])
    expect(report.lists[0].notes).toContain(
      '"Matched" matched an existing Planner task (same title and due date); it was not changed',
    )
    expect(calls.listAttachmentNames).toBe(1)
  })

  it("a list whose To Do tasks cannot be read fails alone and the run goes on", async () => {
    const world: World = {
      lists: [list("l1", "Broken"), list("l2", "Fine")],
      tasks: { l2: [task("t2", "Two")] },
      plans: [],
      planTasks: {},
      failListTasks: ["l1"],
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].list).toBe("Broken")
    expect(report.lists[0].failed[0].reason).toBe("cannot read list")
    expect(report.lists[1]).toMatchObject({ list: "Fine", copied: 1 })
    expect(hasFailures(report)).toBe(true)
  })

  it("a plan whose tasks cannot be read fails that list's tasks and the run goes on", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "One")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [] },
      failPlanTasks: true,
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(0)
    expect(report.lists[0].failed).toEqual([{ title: "One", reason: "cannot read plan" }])
  })

  it("does not read the tasks of a plan it has just created", async () => {
    const world: World = {
      lists: [list("l1", "Fresh"), list("l2", "Fresh")],
      tasks: { l1: [task("t1", "One")], l2: [task("t2", "Two")] },
      plans: [],
      planTasks: {},
    }
    const { deps, calls } = build(world)
    await runMigration(deps, OPTIONS)
    expect(calls.listPlanTasks).toBe(0)
  })

  it("notes when tasks go into a plan that existed before, found by name only", async () => {
    const world: World = {
      lists: [list("l1", "Old"), list("l2", "Mapped"), list("l3", "New")],
      tasks: { l1: [task("a", "A")], l2: [task("b", "B")], l3: [task("c", "C")] },
      plans: [
        { id: "p1", displayName: "Old", etag: "e" },
        { id: "p2", displayName: "Mapped", etag: "e" },
      ],
      planTasks: { p1: [], p2: [] },
      ledger: { version: 1, lists: { l2: "p2" }, tasks: {} },
    }
    const { deps } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].notes).toContain('added to the existing plan "Old"')
    expect(report.lists[1].notes).not.toContain('added to the existing plan "Mapped"')
    expect(report.lists[2].notes.join()).not.toContain("existing plan")
  })

  it("dates the heading with the local day of now", () => {
    const now = new Date(2026, 11, 15, 23, 30)
    expect(formatReport({ applied: false, lists: [], skipped: [] }, now)).toContain("2026-12-15")
  })

  it("adopts on the wall-clock day, with no shift for a zone west of UTC", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: {
        l1: [
          task("t1", "One", {
            dueDateTime: { dateTime: "2027-01-10T00:00:00.0000000", timeZone: "Pacific Standard Time" },
          }),
        ],
      },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "One", "2027-01-10")] },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(0)
    expect(report.lists[0].adopted).toBe(1)
  })

  it("maps a full html body from To Do to clean notes", () => {
    const body = {
      content:
        "<html><head><style>P {margin:0}</style></head><body><p>Line one&nbsp;here</p><p>Line two</p></body></html>",
      contentType: "html",
    }
    expect(mapTask(task("t1", "T", { body }), []).input.notesHtml).toBe("Line one here<br>Line two")
  })
})

describe("final fix wave", () => {
  const recurrence = { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" as const } }

  it("a repeating task whose earlier occurrence was completed adopts the earlier copy", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: {
        l1: [
          task("t1", "Water plants", { status: "completed", recurrence }),
          task("t2", "Water plants", { recurrence, dueDateTime: due("2027-02-01") }),
        ],
      },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Water plants", "2027-01-01")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x" } },
    }
    const { deps, calls, ledger } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(0)
    expect(report.lists[0]).toMatchObject({ adopted: 1, copied: 0 })
    expect(ledger.tasks.t2).toBe("x")
    expect(report.lists[0].notes).toContain(
      '"Water plants" matched an existing Planner task (same title; repeating task); it was not changed',
    )
  })

  it("with includeCompleted the completed source stays already done and the open one adopts", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: {
        l1: [
          task("t1", "Water plants", { status: "completed", recurrence }),
          task("t2", "Water plants", { recurrence }),
        ],
      },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Water plants")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x" } },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, { ...OPTIONS, includeCompleted: true })
    expect(calls.createTask).toBe(0)
    expect(report.lists[0]).toMatchObject({ alreadyDone: 1, adopted: 1 })
  })

  it("a second repeating task with the same title does not also adopt the released copy", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: {
        l1: [
          task("t1", "Water plants", { status: "completed", recurrence }),
          task("t2", "Water plants", { recurrence }),
          task("t3", "Water plants", { recurrence }),
        ],
      },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Water plants")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x" } },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
    expect(report.lists[0]).toMatchObject({ adopted: 1, copied: 1 })
  })

  it("a non-repeating open task is not adopted onto a copy whose source is still open", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Same", { recurrence }), task("t2", "Same")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Same")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x" } },
    }
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
    expect(report.lists[0]).toMatchObject({ alreadyDone: 1, copied: 1, adopted: 0 })
  })

  it("a non-repeating task is not adopted onto a completed source's copy", async () => {
    const world: World = {
      lists: [list("l1", "Sample list")],
      tasks: { l1: [task("t1", "Same", { status: "completed" }), task("t2", "Same")] },
      plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
      planTasks: { p1: [planTask("x", "p1", "Same")] },
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x" } },
    }
    const { deps, calls } = build(world)
    await runMigration(deps, OPTIONS)
    expect(calls.createTask).toBe(1)
  })
})

describe("follow-up fix", () => {
  const recurrence = { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" as const } }

  for (const order of ["before", "after"] as const) {
    it(`a copy an open source already owns stays reserved (new task ${order} it)`, async () => {
      const t1 = task("t1", "Water plants", { status: "completed", recurrence })
      const t2 = task("t2", "Water plants", { recurrence })
      const t3 = task("t3", "Water plants", { recurrence })
      const world: World = {
        lists: [list("l1", "Sample list")],
        tasks: { l1: order === "before" ? [t1, t3, t2] : [t1, t2, t3] },
        plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
        planTasks: { p1: [planTask("x", "p1", "Water plants")] },
        ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x", t2: "x" } },
      }
      const { deps, calls, ledger } = build(world)
      const report = await runMigration(deps, OPTIONS)
      expect(calls.createTask).toBe(1)
      expect(report.lists[0]).toMatchObject({ alreadyDone: 1, copied: 1, adopted: 0 })
      expect(ledger.tasks.t2).toBe("x")
      expect(ledger.tasks.t3).not.toBe("x")
    })
  }
})

describe("runMigration ensureAssigned", () => {
  const adoptWorld = (extra: Partial<World> = {}): World => ({
    lists: [list("l1", "Sample list")],
    tasks: { l1: [task("t1", "One"), task("t2", "Two")] },
    plans: [{ id: "p1", displayName: "Sample list", etag: "e" }],
    planTasks: { p1: [planTask("x1", "p1", "One"), planTask("x2", "p1", "Two")] },
    ensureAssigned: "ok",
    ...extra,
  })

  it("is called for adopted tasks in an apply run", async () => {
    const { deps, assigned, calls } = build(adoptWorld())
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ adopted: 2, copied: 0 })
    expect(assigned.sort()).toEqual(["x1", "x2"])
    expect(calls.createTask).toBe(0)
    expect(hasFailures(report)).toBe(false)
  })

  it("is called for tasks already done through the ledger", async () => {
    const world = adoptWorld({ ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x1", t2: "x2" } } })
    const { deps, assigned } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ alreadyDone: 2, adopted: 0 })
    expect(assigned.sort()).toEqual(["x1", "x2"])
  })

  it("is not called for tasks created in this run", async () => {
    const world = adoptWorld({ planTasks: { p1: [planTask("x1", "p1", "One")] } })
    const { deps, assigned, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0]).toMatchObject({ adopted: 1, copied: 1 })
    expect(calls.createTask).toBe(1)
    expect(assigned).toEqual(["x1"])
  })

  it("is never called in a dry run", async () => {
    const world = adoptWorld({ ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x1" } } })
    const { deps, assigned } = build(world)
    await runMigration(deps, { ...OPTIONS, apply: false })
    expect(assigned).toEqual([])
  })

  it("reports a failing assignment against that task and carries on without creating anything", async () => {
    const world = adoptWorld({ ensureAssigned: "ok", assignFailTaskIds: ["x1"] })
    const { deps, assigned, calls, ledger } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].failed).toEqual([{ title: "One", reason: "could not assign to you: assignment refused" }])
    expect(assigned.sort()).toEqual(["x1", "x2"])
    expect(calls.createTask).toBe(0)
    expect(ledger.tasks).toEqual({ t1: "x1", t2: "x2" })
    expect(hasFailures(report)).toBe(true)
    expect(report.stopped).toBeUndefined()
  })

  it("a failing assignment on an already-done task is a failure too", async () => {
    const world = adoptWorld({
      ensureAssigned: "throws",
      ledger: { version: 1, lists: { l1: "p1" }, tasks: { t1: "x1", t2: "x2" } },
    })
    const { deps, calls } = build(world)
    const report = await runMigration(deps, OPTIONS)
    expect(report.lists[0].failed.map((f) => f.title)).toEqual(["One", "Two"])
    expect(report.lists[0].alreadyDone).toBe(2)
    expect(calls.createTask).toBe(0)
  })

  it("behaves as before when ensureAssigned is not provided", async () => {
    const { deps, calls } = build(adoptWorld({ ensureAssigned: undefined }))
    const report = await runMigration(deps, OPTIONS)
    expect(deps.ensureAssigned).toBeUndefined()
    expect(report.lists[0]).toMatchObject({ adopted: 2, copied: 0, failed: [] })
    expect(calls.createTask).toBe(0)
  })
})
