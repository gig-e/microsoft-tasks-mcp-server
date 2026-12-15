import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { NotPrivatePlanError, type PlannerClient, type PlanTask } from "./planner-client.js"
import { createPlanTask, deletePlanTask, getPlans, getPlanTask, getPlanTasks, updatePlanTask } from "./planner-tools.js"

const TOKEN = "token"
const PLAN = "plan-1"

function makeTask(overrides: Partial<PlanTask> = {}): PlanTask {
  return {
    id: "task-1",
    planId: PLAN,
    displayName: "Sample task",
    status: "notStarted",
    priority: 5,
    percentComplete: 0,
    dueDay: null,
    startDay: null,
    notesHtml: null,
    isOnMyDay: false,
    schedule: null,
    completedDateTime: null,
    etag: "etag",
    ...overrides,
  }
}

function stubClient(overrides: Record<string, unknown> = {}) {
  const stub = {
    getPrivatePlan: vi.fn().mockResolvedValue({ id: PLAN, displayName: "Sample plan", etag: "e" }),
    listPrivatePlans: vi.fn().mockResolvedValue([]),
    listPlanTasks: vi.fn().mockResolvedValue([]),
    getTask: vi.fn().mockResolvedValue(makeTask()),
    createTask: vi.fn().mockResolvedValue(makeTask()),
    updateTask: vi.fn().mockResolvedValue(undefined),
    deleteTask: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  return { stub, client: stub as unknown as PlannerClient }
}

const weekly = {
  pattern: { type: "weekly" as const, interval: 1, daysOfWeek: ["monday" as const] },
  range: { type: "noEnd" as const },
}

describe("create-plan-task", () => {
  it("turns plain notes into html and a priority name into a number", async () => {
    const { stub, client } = stubClient()
    await createPlanTask(client, TOKEN, {
      planId: PLAN,
      title: "Sample task",
      notes: "a & b\nc",
      dueDate: "2027-01-11",
      priority: "important",
    })
    expect(stub.createTask).toHaveBeenCalledWith(
      TOKEN,
      PLAN,
      expect.objectContaining({
        displayName: "Sample task",
        notesHtml: "a &amp; b<br>c",
        priority: 3,
        dueDay: "2027-01-11",
      }),
    )
  })

  it("rejects a malformed date before calling Planner", async () => {
    const { stub, client } = stubClient()
    const text = await createPlanTask(client, TOKEN, { planId: PLAN, title: "x", dueDate: "11/01/2027" })
    expect(text).toBe("Dates must be YYYY-MM-DD.")
    expect(stub.getPrivatePlan).not.toHaveBeenCalled()
    expect(stub.createTask).not.toHaveBeenCalled()
  })

  it("returns the message when a repeat has no due date", async () => {
    const { stub, client } = stubClient()
    const text = await createPlanTask(client, TOKEN, { planId: PLAN, title: "x", recurrence: weekly })
    expect(text).toContain("needs a due date")
    expect(stub.createTask).not.toHaveBeenCalled()
  })

  it("mentions what a numbered recurrence lost", async () => {
    const { client } = stubClient()
    const text = await createPlanTask(client, TOKEN, {
      planId: PLAN,
      title: "x",
      dueDate: "2027-01-11",
      recurrence: { ...weekly, range: { type: "numbered", numberOfOccurrences: 5 } },
    })
    expect(text).toContain('Note: Planner repeats have no end, so "ends after 5 occurrences" was not kept.')
  })

  it("sends the checklist and My Day", async () => {
    const { stub, client } = stubClient()
    await createPlanTask(client, TOKEN, { planId: PLAN, title: "x", checklist: ["one", "two"], myDay: true })
    expect(stub.createTask).toHaveBeenCalledWith(
      TOKEN,
      PLAN,
      expect.objectContaining({
        isOnMyDay: true,
        checklist: [
          { displayName: "one", isChecked: false },
          { displayName: "two", isChecked: false },
        ],
      }),
    )
  })

  it("refuses a shared plan with the pointer to the Planner tools", async () => {
    const { stub, client } = stubClient({ getPrivatePlan: vi.fn().mockRejectedValue(new NotPrivatePlanError()) })
    const text = await createPlanTask(client, TOKEN, { planId: PLAN, title: "x" })
    expect(text).toBe(new NotPrivatePlanError().message)
    expect(stub.createTask).not.toHaveBeenCalled()
  })
})

describe("update-plan-task", () => {
  it("passes null through to clear the due date", async () => {
    const { stub, client } = stubClient()
    await updatePlanTask(client, TOKEN, { taskId: "task-1", dueDate: null })
    expect(stub.updateTask).toHaveBeenCalledWith(TOKEN, "task-1", { dueDay: null })
  })

  it("leaves omitted fields out of the update", async () => {
    const { stub, client } = stubClient()
    await updatePlanTask(client, TOKEN, { taskId: "task-1", title: "New", status: "completed" })
    expect(stub.updateTask).toHaveBeenCalledWith(TOKEN, "task-1", { displayName: "New", status: "completed" })
  })

  it("stops the repeat with recurrence null", async () => {
    const { stub, client } = stubClient()
    await updatePlanTask(client, TOKEN, { taskId: "task-1", recurrence: null })
    expect(stub.updateTask).toHaveBeenCalledWith(TOKEN, "task-1", { schedule: null })
  })

  it("uses the task's existing due day for a new repeat", async () => {
    const { stub, client } = stubClient({ getTask: vi.fn().mockResolvedValue(makeTask({ dueDay: "2027-02-01" })) })
    await updatePlanTask(client, TOKEN, { taskId: "task-1", recurrence: weekly })
    const input = stub.updateTask.mock.calls[0][2] as { schedule: { patternStartDateTime: string } }
    expect(input.schedule.patternStartDateTime).toBe("2027-02-01T12:00:00Z")
  })

  it("clears notes with null", async () => {
    const { stub, client } = stubClient()
    await updatePlanTask(client, TOKEN, { taskId: "task-1", notes: null })
    expect(stub.updateTask).toHaveBeenCalledWith(TOKEN, "task-1", { notesHtml: null })
  })

  it("refuses a task in a shared plan", async () => {
    const { stub, client } = stubClient({ getPrivatePlan: vi.fn().mockRejectedValue(new NotPrivatePlanError()) })
    const text = await updatePlanTask(client, TOKEN, { taskId: "task-1", title: "x" })
    expect(text).toBe(new NotPrivatePlanError().message)
    expect(stub.updateTask).not.toHaveBeenCalled()
  })

  it("reports a conflict as an error", async () => {
    const { client } = stubClient({ updateTask: vi.fn().mockRejectedValue(new Error("The task changed")) })
    expect(await updatePlanTask(client, TOKEN, { taskId: "task-1", title: "x" })).toBe("Error: The task changed")
  })
})

describe("reading", () => {
  it("get-plan-tasks hides completed tasks by default", async () => {
    const { client } = stubClient({
      listPlanTasks: vi
        .fn()
        .mockResolvedValue([
          makeTask({ id: "a", displayName: "Open one" }),
          makeTask({ id: "b", displayName: "Done one", status: "completed" }),
        ]),
    })
    const text = await getPlanTasks(client, TOKEN, { planId: PLAN })
    expect(text).toContain("Open one")
    expect(text).not.toContain("Done one")
    const all = await getPlanTasks(client, TOKEN, { planId: PLAN, status: "all" })
    expect(all).toContain("✓ Done one")
  })

  it("get-plan-task shows notes as text and checklist item ids", async () => {
    const { client } = stubClient({
      getTask: vi.fn().mockResolvedValue(
        makeTask({
          notesHtml: "a &amp; b<br>c",
          dueDay: "2027-01-11",
          priority: 1,
          isOnMyDay: true,
          checklist: [{ id: "item-1", displayName: "Step", isChecked: true }],
        }),
      ),
    })
    const text = await getPlanTask(client, TOKEN, { taskId: "task-1" })
    expect(text).toContain("a & b\nc")
    expect(text).toContain("Due: 2027-01-11")
    expect(text).toContain("Priority: urgent")
    expect(text).toContain("My Day")
    expect(text).toContain("✓ Step (id: item-1)")
  })

  it("get-plans lists each plan with its open-task count and id", async () => {
    const { client } = stubClient({
      listPrivatePlans: vi.fn().mockResolvedValue([{ id: "p1", displayName: "Sample plan", etag: "e" }]),
      listPlanTasks: vi.fn().mockResolvedValue([makeTask(), makeTask({ status: "completed" })]),
    })
    const text = await getPlans(client, TOKEN)
    expect(text).toContain("Sample plan")
    expect(text).toContain("Open tasks: 1")
    expect(text).toContain("ID: p1")
  })
})

describe("delete-plan-task", () => {
  it("passes keepRepeating through", async () => {
    const { stub, client } = stubClient()
    await deletePlanTask(client, TOKEN, { taskId: "task-1", keepRepeating: true })
    expect(stub.deleteTask).toHaveBeenCalledWith(TOKEN, "task-1", { keepRepeating: true })
  })
})

describe("registration", () => {
  const savedEnv = { ...process.env }
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    process.env = { ...savedEnv }
    vi.restoreAllMocks()
  })

  async function load(env: Record<string, string>) {
    vi.resetModules()
    process.env = { ...savedEnv }
    delete process.env.MSTODO_TASK_SOURCE
    Object.assign(process.env, env)
    await import("./planner-tools.js")
    return import("./server-core.js")
  }

  it("withholds write and destructive plan tools in read mode", async () => {
    const { withheldTools } = await load({ MSTODO_ACCESS_MODE: "read" })
    expect(withheldTools).toContain("create-plan-task (write)")
    expect(withheldTools).toContain("delete-plan (destructive)")
    expect(withheldTools).not.toContain("get-plans (read)")
  })

  it("withholds every plan tool when the source is todo", async () => {
    const { withheldTools } = await load({ MSTODO_ACCESS_MODE: "full", MSTODO_TASK_SOURCE: "todo" })
    expect(withheldTools).toContain("get-plans (source: planner)")
  })

  it("registers all twelve under the defaults", async () => {
    const { server } = await load({ MSTODO_ACCESS_MODE: "full" })
    const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools)
    expect(names).toHaveLength(12)
  })
})
