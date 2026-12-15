// src/cross-source.ts
//
// The Planner half of the cross-list tools (`search-tasks`, `get-agenda`), kept free of
// the MCP server so the decisions are testable: reading every private plan as agenda
// tasks, wording a Planner failure, and printing a task from either source.
import { type AgendaTask, dueDayKey, mapWithConcurrency } from "./agenda.js"
import { describeGraphError } from "./graph-client.js"
import type { PlannerClient, PrivatePlan } from "./planner-client.js"
import { planTaskToAgendaTask } from "./planner-mapping.js"
import type { TaskSource } from "./task-source.js"

// Same cap as the To Do fan-out: Graph throttles a larger burst.
const PLAN_FETCH_CONCURRENCY = 4

export interface PlannerCollected {
  tasks: AgendaTask[]
  /** Why Planner could not be read (fully or in part), or null when everything was. */
  failed: string | null
  /** The plans that matched the selectors, including any whose tasks failed to load. */
  planNames: string[]
  /** True when the plans themselves could not be listed, as opposed to one plan's tasks. */
  listingFailed: boolean
}

/** Read every private plan's tasks. Never throws: a failure comes back in `failed`. */
export async function collectPlannerTasks(
  client: PlannerClient,
  token: string,
  selectors?: string[],
): Promise<PlannerCollected> {
  let plans: PrivatePlan[]
  try {
    plans = await client.listPrivatePlans(token)
  } catch (error) {
    return { tasks: [], failed: describeGraphError(error), planNames: [], listingFailed: true }
  }

  if (selectors && selectors.length > 0) {
    const wanted = new Set(selectors.map((selector) => selector.trim().toLowerCase()))
    plans = plans.filter((plan) => wanted.has(plan.id.toLowerCase()) || wanted.has(plan.displayName.toLowerCase()))
  }

  const results = await mapWithConcurrency(plans, PLAN_FETCH_CONCURRENCY, async (plan) => {
    try {
      const tasks = await client.listPlanTasks(token, plan.id)
      return { plan, tasks: tasks.map((task) => planTaskToAgendaTask(task, plan.displayName)) }
    } catch (error) {
      return { plan, tasks: null, reason: describeGraphError(error) }
    }
  })

  const tasks: AgendaTask[] = []
  const failures: string[] = []
  for (const result of results) {
    if (result.tasks === null) failures.push(`could not read plan "${result.plan.displayName}": ${result.reason}`)
    else tasks.push(...result.tasks)
  }

  return {
    tasks,
    failed: failures.length > 0 ? failures.join("; ") : null,
    planNames: plans.map((plan) => plan.displayName),
    listingFailed: false,
  }
}

export function formatPlannerUnavailable(reason: string | null): string {
  return reason === null ? "" : `\n\n⚠️ Planner could not be read, so results cover To Do only: ${reason}`
}

/**
 * The warning to append to a result. When no plan could even be listed in `both` mode the
 * results really are To Do only; when some plans were read (or in `planner` mode) say so
 * without claiming that.
 */
export function formatPlannerWarning(collected: PlannerCollected, mode: TaskSource): string {
  if (collected.failed === null) return ""

  if (collected.listingFailed && mode === "both") return formatPlannerUnavailable(collected.failed)
  return `\n\n⚠️ Planner results may be incomplete: ${collected.failed}`
}

/**
 * Decide what a read's source failures mean: an error to return instead of results, or a
 * warning to append to them. `todoFailure` is why To Do could not be read (null when it was
 * read, or not asked for); `planner` is null when Planner was not asked for.
 */
export function judgeSources(input: {
  mode: TaskSource
  todoFailure: string | null
  planner: PlannerCollected | null
}): { error: string } | { warning: string } {
  const { mode, todoFailure, planner } = input

  if (mode === "todo") return todoFailure === null ? { warning: "" } : { error: todoFailure }
  if (planner === null) return { warning: "" }

  if (mode === "planner") {
    return planner.listingFailed
      ? { error: `Failed to read Planner: ${planner.failed}` }
      : { warning: formatPlannerWarning(planner, mode) }
  }

  if (todoFailure !== null && planner.listingFailed) {
    return { error: `Could not read To Do (${todoFailure}) or Planner (${planner.failed}).` }
  }
  if (todoFailure !== null) {
    const partial = planner.failed === null ? "" : formatPlannerWarning(planner, mode)
    return { warning: `\n\nTo Do could not be read (${todoFailure}); results cover Planner only.${partial}` }
  }
  return { warning: formatPlannerWarning(planner, mode) }
}

/** "No lists matched" is only true when the selectors matched neither a list nor a plan. */
export function nothingMatched(todoListCount: number, planCount: number): boolean {
  return todoListCount === 0 && planCount === 0
}

/** One task as three lines: title, context, and the IDs a follow-up tool call needs. */
export function formatCrossListTask(
  task: AgendaTask,
  options: { showDue?: boolean; labelSource?: boolean } = {},
): string {
  const marker = task.status === "completed" ? "✓" : "○"
  const isPlanner = task.source === "planner"
  const details = isPlanner ? [`plan: ${task.listName}`] : [`list: ${task.listName}`]
  if (options.labelSource) details.unshift(isPlanner ? "Planner" : "To Do")

  const dueDay = dueDayKey(task.dueDateTime)
  if (options.showDue && dueDay) details.push(`due: ${dueDay}`)
  if (task.importance && task.importance !== "normal") details.push(`importance: ${task.importance}`)
  if (task.categories && task.categories.length > 0) details.push(`categories: ${task.categories.join(", ")}`)

  const idLine = isPlanner ? `planId: ${task.listId}` : `listId: ${task.listId}`
  return `${marker} ${task.title}\n    ${details.join(" · ")}\n    id: ${task.id}\n    ${idLine}`
}
