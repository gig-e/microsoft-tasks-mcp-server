import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const savedEnv = { ...process.env }

// Every tool todo-index.ts registers. If this list changes, a tool was added or lost.
const ALL_TODO_INDEX_TOOLS = [
  "archive-completed-tasks",
  "auth-status",
  "create-checklist-item",
  "create-task",
  "create-task-list",
  "delete-checklist-item",
  "delete-task",
  "delete-task-list",
  "get-agenda",
  "get-assigned-planner-tasks",
  "get-checklist-items",
  "get-planner-task-details",
  "get-task-lists",
  "get-task-lists-organized",
  "get-tasks",
  "search-tasks",
  "test-graph-api-exploration",
  "update-checklist-item",
  "update-planner-task",
  "update-task",
  "update-task-list",
]

// The twelve tools planner-tools.ts registers; todo-index.ts imports it.
const PLANNER_TOOLS = [
  "create-plan",
  "create-plan-checklist-item",
  "create-plan-task",
  "delete-plan",
  "delete-plan-checklist-item",
  "delete-plan-task",
  "get-plan-task",
  "get-plan-tasks",
  "get-plans",
  "update-plan",
  "update-plan-checklist-item",
  "update-plan-task",
]

const SOURCE_NEUTRAL = [
  "auth-status",
  "search-tasks",
  "get-agenda",
  "get-assigned-planner-tasks",
  "get-planner-task-details",
  "update-planner-task",
]

async function loadIndex(env: Record<string, string>) {
  vi.resetModules()
  process.env = { ...savedEnv, MSTODO_ACCESS_MODE: "full" }
  delete process.env.MSTODO_TASK_SOURCE
  delete process.env.MSTASKS_ACCESS_MODE
  delete process.env.MSTASKS_TASK_SOURCE
  Object.assign(process.env, env)
  const index = await import("./todo-index.js")
  const registered = Object.keys(
    (index.server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools,
  )
  return { ...index, registered: registered.sort() }
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  process.env = { ...savedEnv }
  vi.restoreAllMocks()
})

describe("task source registration", () => {
  it("registers every existing tool under the default setting", async () => {
    const { registered, withheldTools } = await loadIndex({})
    expect(registered).toEqual([...ALL_TODO_INDEX_TOOLS, ...PLANNER_TOOLS].sort())
    expect(withheldTools).toEqual([])
  })

  it("withholds the To Do tools but keeps the source-neutral ones when the source is planner", async () => {
    const { registered, withheldTools } = await loadIndex({ MSTODO_TASK_SOURCE: "planner" })
    expect(withheldTools).toContain("get-tasks (source: todo)")
    expect(withheldTools.join(" ")).not.toContain("get-agenda")
    expect([...registered].sort()).toEqual([...SOURCE_NEUTRAL, ...PLANNER_TOOLS].sort())
  })

  it("reads the new MSTASKS_TASK_SOURCE name, and it wins over the old MSTODO_ one", async () => {
    const viaNew = await loadIndex({ MSTASKS_TASK_SOURCE: "planner" })
    expect(viaNew.taskSource).toBe("planner")
    const bothSet = await loadIndex({ MSTASKS_TASK_SOURCE: "planner", MSTODO_TASK_SOURCE: "todo" })
    expect(bothSet.taskSource).toBe("planner")
  })

  it("still honours the old MSTODO_TASK_SOURCE name", async () => {
    const { taskSource } = await loadIndex({ MSTODO_TASK_SOURCE: "todo" })
    expect(taskSource).toBe("todo")
  })

  it("keeps every tool when the source is todo", async () => {
    const { registered } = await loadIndex({ MSTASKS_TASK_SOURCE: "todo" })
    expect(registered).toEqual(ALL_TODO_INDEX_TOOLS)
  })

  it("exits at startup on an unrecognised source", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit")
    }) as never)
    await expect(loadIndex({ MSTASKS_TASK_SOURCE: "plannr" })).rejects.toThrow("exit")
    expect(exit).toHaveBeenCalledWith(1)
  })
})

describe("access mode setting names", () => {
  it("reads the new MSTASKS_ACCESS_MODE name, and it wins over the old MSTODO_ one", async () => {
    const { accessMode } = await loadIndex({ MSTASKS_ACCESS_MODE: "read", MSTODO_ACCESS_MODE: "full" })
    expect(accessMode).toBe("read")
  })

  it("still honours the old MSTODO_ACCESS_MODE name", async () => {
    const { accessMode } = await loadIndex({ MSTODO_ACCESS_MODE: "read" })
    expect(accessMode).toBe("read")
  })
})

describe("withheldHint", () => {
  it("names the setting that withheld the tools", async () => {
    vi.resetModules()
    process.env = { ...savedEnv, MSTODO_ACCESS_MODE: "full" }
    delete process.env.MSTODO_TASK_SOURCE
    const { withheldHint } = await import("./server-core.js")
    expect(withheldHint(["delete-task (destructive)"])).toMatch(/MSTASKS_ACCESS_MODE=full/)
    expect(withheldHint(["delete-task (destructive)"])).not.toMatch(/MSTASKS_TASK_SOURCE/)
    expect(withheldHint(["get-tasks (source: todo)"])).toMatch(/MSTASKS_TASK_SOURCE=both/)
    expect(withheldHint(["get-tasks (source: todo)"])).not.toMatch(/MSTASKS_ACCESS_MODE/)
    const both = withheldHint(["delete-task (destructive)", "get-tasks (source: todo)"])
    expect(both).toMatch(/MSTASKS_ACCESS_MODE=full/)
    expect(both).toMatch(/MSTASKS_TASK_SOURCE=both/)
  })
})
