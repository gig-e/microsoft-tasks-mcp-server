import { describe, expect, it } from "vitest"

import type { AgendaTask } from "./agenda.js"
import {
  collectPlannerTasks,
  formatCrossListTask,
  formatPlannerUnavailable,
  formatPlannerWarning,
  judgeSources,
  nothingMatched,
  type PlannerCollected,
} from "./cross-source.js"
import { GraphRequestError } from "./graph-client.js"
import type { PlannerClient, PlanTask } from "./planner-client.js"

const plan = (id: string, displayName: string) => ({ id, displayName, etag: "e" })
const planTask = (planId: string, id: string, displayName: string): PlanTask => ({
  id,
  planId,
  displayName,
  status: "notStarted",
  priority: 5,
  percentComplete: 0,
  dueDay: null,
  startDay: null,
  notesHtml: null,
  isOnMyDay: false,
  schedule: null,
  completedDateTime: null,
  etag: "e",
})

function stub(plans: ReturnType<typeof plan>[] | Error, tasks: Record<string, PlanTask[] | Error>): PlannerClient {
  return {
    listPrivatePlans: async () => {
      if (plans instanceof Error) throw plans
      return plans
    },
    listPlanTasks: async (_token: string, planId: string) => {
      const result = tasks[planId] ?? []
      if (result instanceof Error) throw result
      return result
    },
  } as unknown as PlannerClient
}

const twoPlans = [plan("plan-a", "Sample plan A"), plan("plan-b", "Sample plan B")]
const twoPlanTasks = {
  "plan-a": [planTask("plan-a", "t1", "First")],
  "plan-b": [planTask("plan-b", "t2", "Second")],
}

describe("collectPlannerTasks", () => {
  it("returns tasks from every private plan tagged with the plan name", async () => {
    const result = await collectPlannerTasks(stub(twoPlans, twoPlanTasks), "token")
    expect(result.failed).toBeNull()
    expect(result.planNames).toEqual(["Sample plan A", "Sample plan B"])
    expect(result.tasks.map((t) => [t.id, t.listName, t.source])).toEqual([
      ["t1", "Sample plan A", "planner"],
      ["t2", "Sample plan B", "planner"],
    ])
  })

  it("limits to plans named in the selectors, by name or id, case-insensitively", async () => {
    const byName = await collectPlannerTasks(stub(twoPlans, twoPlanTasks), "token", [" sample PLAN b "])
    expect(byName.tasks.map((t) => t.id)).toEqual(["t2"])
    expect(byName.planNames).toEqual(["Sample plan B"])

    const byId = await collectPlannerTasks(stub(twoPlans, twoPlanTasks), "token", ["PLAN-A"])
    expect(byId.tasks.map((t) => t.id)).toEqual(["t1"])
  })

  it("reports a failed plan listing without throwing", async () => {
    const result = await collectPlannerTasks(stub(new GraphRequestError("HTTP 403", 403), {}), "token")
    expect(result.tasks).toEqual([])
    expect(result.planNames).toEqual([])
    expect(result.listingFailed).toBe(true)
    expect(result.failed).toContain("HTTP 403")
  })

  it("keeps the readable plans when one plan fails", async () => {
    const result = await collectPlannerTasks(
      stub(twoPlans, { "plan-a": new GraphRequestError("boom", 500), "plan-b": twoPlanTasks["plan-b"] }),
      "token",
    )
    expect(result.tasks.map((t) => t.id)).toEqual(["t2"])
    expect(result.listingFailed).toBe(false)
    expect(result.failed).toBe('could not read plan "Sample plan A": boom')
    expect(result.planNames).toEqual(["Sample plan A", "Sample plan B"])
  })
})

describe("formatPlannerUnavailable", () => {
  it("is empty when nothing failed", () => {
    expect(formatPlannerUnavailable(null)).toBe("")
  })

  it("says results cover To Do only", () => {
    expect(formatPlannerUnavailable("HTTP 403")).toContain("results cover To Do only: HTTP 403")
  })
})

describe("formatPlannerWarning", () => {
  const listingFailed: PlannerCollected = { tasks: [], failed: "HTTP 403", planNames: [], listingFailed: true }
  const partial: PlannerCollected = {
    tasks: [],
    failed: 'could not read plan "X"',
    planNames: ["X"],
    listingFailed: false,
  }

  it("is empty when nothing failed", () => {
    expect(formatPlannerWarning({ tasks: [], failed: null, planNames: [], listingFailed: false }, "both")).toBe("")
  })

  it("uses the To Do only wording when the plan listing failed in both mode", () => {
    expect(formatPlannerWarning(listingFailed, "both")).toContain("results cover To Do only: HTTP 403")
  })

  it("does not claim To Do only when some plans were read", () => {
    const text = formatPlannerWarning(partial, "both")
    expect(text).toContain('could not read plan "X"')
    expect(text).not.toContain("To Do only")
  })

  it("does not mention To Do in planner mode", () => {
    expect(formatPlannerWarning(listingFailed, "planner")).not.toContain("To Do")
  })
})

describe("judgeSources", () => {
  const ok: PlannerCollected = { tasks: [], failed: null, planNames: ["P"], listingFailed: false }
  const down: PlannerCollected = { tasks: [], failed: "HTTP 403", planNames: [], listingFailed: true }
  const todoDown = "Failed to retrieve task lists"

  it("keeps today's error when To Do fails in todo mode", () => {
    expect(judgeSources({ mode: "todo", todoFailure: todoDown, planner: null })).toEqual({ error: todoDown })
  })

  it("is quiet when todo mode reads fine", () => {
    expect(judgeSources({ mode: "todo", todoFailure: null, planner: null })).toEqual({ warning: "" })
  })

  it("errors in planner mode when plans cannot be listed", () => {
    expect(judgeSources({ mode: "planner", todoFailure: null, planner: down })).toEqual({
      error: "Failed to read Planner: HTTP 403",
    })
  })

  it("returns Planner results with a To Do warning when only To Do fails in both mode", () => {
    const verdict = judgeSources({ mode: "both", todoFailure: todoDown, planner: ok })
    expect(verdict).toEqual({
      warning: `\n\nTo Do could not be read (${todoDown}); results cover Planner only.`,
    })
  })

  it("keeps a partial Planner failure in the warning alongside a To Do failure", () => {
    const partial = { ...ok, failed: 'could not read plan "P": boom' }
    const verdict = judgeSources({ mode: "both", todoFailure: todoDown, planner: partial })
    expect(verdict).toMatchObject({ warning: expect.stringContaining("results cover Planner only") })
    expect(verdict).toMatchObject({ warning: expect.stringContaining('could not read plan "P": boom') })
  })

  it("uses the To Do only wording when only Planner fails in both mode", () => {
    expect(judgeSources({ mode: "both", todoFailure: null, planner: down })).toEqual({
      warning: formatPlannerUnavailable("HTTP 403"),
    })
  })

  it("errors naming both reasons when both sources fail in both mode", () => {
    const verdict = judgeSources({ mode: "both", todoFailure: todoDown, planner: down })
    expect(verdict).toHaveProperty("error")
    const error = (verdict as { error: string }).error
    expect(error).toContain(todoDown)
    expect(error).toContain("HTTP 403")
  })
})

describe("nothingMatched", () => {
  it("is true only when neither source matched anything", () => {
    expect(nothingMatched(0, 0)).toBe(true)
    expect(nothingMatched(1, 0)).toBe(false)
    expect(nothingMatched(0, 2)).toBe(false)
  })
})

describe("formatCrossListTask", () => {
  const todo: AgendaTask = { id: "a1", title: "Todo thing", listId: "l1", listName: "Sample list" }
  const planner: AgendaTask = {
    id: "p1",
    title: "Plan thing",
    listId: "plan-1",
    listName: "Sample plan",
    source: "planner",
  }

  it("keeps the list lines for a To Do task", () => {
    const text = formatCrossListTask(todo)
    expect(text).toContain("list: Sample list")
    expect(text).toContain("listId: l1")
    expect(text).not.toContain("plan:")
  })

  it("prints plan and planId for a Planner task", () => {
    const text = formatCrossListTask(planner)
    expect(text).toContain("plan: Sample plan")
    expect(text).toContain("planId: plan-1")
    expect(text).not.toContain("listId")
  })

  it("starts the details line with the source in both mode", () => {
    expect(formatCrossListTask(todo, { labelSource: true })).toContain("\n    To Do · list: Sample list")
    expect(formatCrossListTask(planner, { labelSource: true })).toContain("\n    Planner · plan: Sample plan")
  })
})
