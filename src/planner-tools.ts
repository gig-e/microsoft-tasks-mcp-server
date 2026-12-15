// src/planner-tools.ts
//
// The twelve tools for Planner private plans. Each handler is a plain function taking the
// client and a token and returning the reply text, so it is tested without an MCP server;
// the registerTool calls at the bottom are thin wrappers.
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { mapWithConcurrency } from "./agenda.js"
import { describeGraphError } from "./graph-client.js"
import { createPlannerClient, NotPrivatePlanError, type PlannerClient, type PlanTask } from "./planner-client.js"
import {
  formatPlannerSchedule,
  htmlToText,
  type PlanTaskInput,
  type PriorityName,
  priorityName,
  priorityToNumber,
  textToHtml,
  toPlannerSchedule,
} from "./planner-mapping.js"
import { type RecurrenceInput, recurrenceProblem, recurrenceSchema } from "./recurrence.js"
import { getAccessToken, graph, registerTool } from "./server-core.js"

// One client for the whole server; other modules import it from here.
export const plannerClient = createPlannerClient(graph)

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const BAD_DATE = "Dates must be YYYY-MM-DD."

const priorityEnum = z.enum(["urgent", "important", "medium", "low"])

// ---------------------------------------------------------------- shapes

const createPlanShape = { displayName: z.string().describe("Name of the new plan") }
const updatePlanShape = { planId: z.string().describe("ID of the plan"), displayName: z.string().describe("New name") }
const planIdShape = { planId: z.string().describe("ID of the plan") }
const getPlanTasksShape = {
  planId: z.string().describe("ID of the plan"),
  status: z.enum(["open", "completed", "all"]).optional().describe("Which tasks to show (default: open)"),
}
const taskIdShape = { taskId: z.string().describe("ID of the task") }
const dateNote = "Date as YYYY-MM-DD"
const createPlanTaskShape = {
  planId: z.string().describe("ID of the plan"),
  title: z.string().describe("Title of the task"),
  notes: z.string().optional().describe("Plain-text notes"),
  dueDate: z.string().optional().describe(dateNote),
  startDate: z.string().optional().describe(dateNote),
  priority: priorityEnum.optional().describe("Priority (default medium)"),
  recurrence: recurrenceSchema.optional().describe("Repeat rule. Needs dueDate. Planner repeats have no end."),
  checklist: z.array(z.string()).optional().describe("Titles of checklist items to create"),
  myDay: z.boolean().optional().describe("Put the task on My Day"),
}
const updatePlanTaskShape = {
  taskId: z.string().describe("ID of the task"),
  title: z.string().optional().describe("New title"),
  notes: z.string().nullable().optional().describe("New plain-text notes; null clears them"),
  dueDate: z.string().nullable().optional().describe(`${dateNote}; null clears it`),
  startDate: z.string().nullable().optional().describe(`${dateNote}; null clears it`),
  priority: priorityEnum.optional().describe("New priority"),
  status: z.enum(["notStarted", "inProgress", "completed"]).optional().describe("New status"),
  recurrence: recurrenceSchema.nullable().optional().describe("New repeat rule; null stops the repeat"),
  myDay: z.boolean().optional().describe("Put the task on, or take it off, My Day"),
}
const deletePlanTaskShape = {
  taskId: z.string().describe("ID of the task"),
  keepRepeating: z
    .boolean()
    .optional()
    .describe("For a repeating task, keep the repeat going instead of stopping it first (default: false)"),
}
const createChecklistShape = {
  taskId: z.string().describe("ID of the task"),
  title: z.string().describe("Title of the checklist item"),
  isChecked: z.boolean().optional().describe("Whether the item starts checked"),
}
const updateChecklistShape = {
  taskId: z.string().describe("ID of the task"),
  itemId: z.string().describe("ID of the checklist item"),
  title: z.string().optional().describe("New title"),
  isChecked: z.boolean().optional().describe("Checked or not"),
}
const deleteChecklistShape = {
  taskId: z.string().describe("ID of the task"),
  itemId: z.string().describe("ID of the checklist item"),
}

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>

// ---------------------------------------------------------------- helpers

/** Run a handler body; a failure becomes the reply text, as in the To Do tools. */
async function guard(body: () => Promise<string>): Promise<string> {
  try {
    return await body()
  } catch (error) {
    if (error instanceof NotPrivatePlanError) return error.message
    return `Error: ${describeGraphError(error)}`
  }
}

/** The task, once its plan is confirmed to be a private one. */
async function privateTask(client: PlannerClient, token: string, taskId: string): Promise<PlanTask> {
  const task = await client.getTask(token, taskId)
  await client.getPrivatePlan(token, task.planId)
  return task
}

function describeTask(task: PlanTask): string {
  const details: string[] = []
  if (task.dueDay) details.push(`Due: ${task.dueDay}`)
  const priority = priorityName(task.priority)
  if (priority !== "medium") details.push(`Priority: ${priority}`)
  if (task.schedule) details.push(`Repeats: ${formatPlannerSchedule(task.schedule)}`)
  if (task.isOnMyDay) details.push("My Day")
  const marker = task.status === "completed" ? "✓" : "○"
  return [`${marker} ${task.displayName}`, ...(details.length ? [details.join(" | ")] : []), `ID: ${task.id}`].join(
    "\n",
  )
}

const lostNote = (lost: string | null) =>
  lost ? `\nNote: Planner repeats have no end, so "${lost}" was not kept.` : ""

// ---------------------------------------------------------------- handlers

export function getPlans(client: PlannerClient, token: string): Promise<string> {
  return guard(async () => {
    const plans = await client.listPrivatePlans(token)
    if (plans.length === 0) return "No private plans found."
    const counts = await mapWithConcurrency(plans, 4, async (plan) => {
      const tasks = await client.listPlanTasks(token, plan.id)
      return tasks.filter((task) => task.status !== "completed").length
    })
    return plans.map((plan, i) => `${plan.displayName}\nOpen tasks: ${counts[i]}\nID: ${plan.id}`).join("\n\n")
  })
}

export function createPlan(client: PlannerClient, token: string, args: Args<typeof createPlanShape>): Promise<string> {
  return guard(async () => {
    const plan = await client.createPlan(token, args.displayName)
    return `Plan created: ${plan.displayName}\nID: ${plan.id}`
  })
}

export function updatePlan(client: PlannerClient, token: string, args: Args<typeof updatePlanShape>): Promise<string> {
  return guard(async () => {
    await client.getPrivatePlan(token, args.planId)
    await client.renamePlan(token, args.planId, args.displayName)
    return `Plan ${args.planId} renamed to: ${args.displayName}`
  })
}

export function deletePlan(client: PlannerClient, token: string, args: Args<typeof planIdShape>): Promise<string> {
  return guard(async () => {
    await client.getPrivatePlan(token, args.planId)
    await client.deletePlan(token, args.planId)
    return `Plan ${args.planId} was deleted.`
  })
}

export function getPlanTasks(
  client: PlannerClient,
  token: string,
  args: Args<typeof getPlanTasksShape>,
): Promise<string> {
  return guard(async () => {
    await client.getPrivatePlan(token, args.planId)
    const want = args.status ?? "open"
    const tasks = (await client.listPlanTasks(token, args.planId)).filter(
      (task) => want === "all" || (want === "completed") === (task.status === "completed"),
    )
    if (tasks.length === 0) return `No ${want === "all" ? "" : `${want} `}tasks found in plan: ${args.planId}`
    return tasks.map(describeTask).join("\n\n")
  })
}

export function getPlanTask(client: PlannerClient, token: string, args: Args<typeof taskIdShape>): Promise<string> {
  return guard(async () => {
    const task = await privateTask(client, token, args.taskId)
    let text = describeTask(task)
    if (task.notesHtml) text += `\nNotes:\n${htmlToText(task.notesHtml)}`
    if (task.checklist?.length) {
      text +=
        "\nChecklist:\n" +
        task.checklist.map((i) => `${i.isChecked ? "✓" : "○"} ${i.displayName} (id: ${i.id})`).join("\n")
    }
    return text
  })
}

export function createPlanTask(
  client: PlannerClient,
  token: string,
  args: Args<typeof createPlanTaskShape>,
): Promise<string> {
  return guard(async () => {
    if ([args.dueDate, args.startDate].some((d) => d !== undefined && !DATE_PATTERN.test(d))) return BAD_DATE
    const input: PlanTaskInput & { displayName: string } = { displayName: args.title }
    if (args.notes !== undefined) input.notesHtml = textToHtml(args.notes)
    if (args.dueDate !== undefined) input.dueDay = args.dueDate
    if (args.startDate !== undefined) input.startDay = args.startDate
    if (args.priority) input.priority = priorityToNumber(args.priority)
    if (args.myDay !== undefined) input.isOnMyDay = args.myDay
    if (args.checklist?.length) {
      input.checklist = args.checklist.map((displayName) => ({ displayName, isChecked: false }))
    }
    let lost: string | null = null
    if (args.recurrence) {
      const problem = recurrenceProblem(args.recurrence)
      if (problem) return `Recurrence not set: ${problem}`
      try {
        const result = toPlannerSchedule(args.recurrence, args.dueDate ?? null)
        input.schedule = result.schedule
        lost = result.lost
      } catch (error) {
        return describeGraphError(error)
      }
    }
    await client.getPrivatePlan(token, args.planId)
    const task = await client.createTask(token, args.planId, input)
    return `Task created successfully:\n${describeTask(task)}${lostNote(lost)}`
  })
}

export function updatePlanTask(
  client: PlannerClient,
  token: string,
  args: Args<typeof updatePlanTaskShape>,
): Promise<string> {
  return guard(async () => {
    if ([args.dueDate, args.startDate].some((d) => d && !DATE_PATTERN.test(d))) return BAD_DATE
    if (args.recurrence) {
      const problem = recurrenceProblem(args.recurrence as RecurrenceInput)
      if (problem) return `Recurrence not set: ${problem}`
    }
    const task = await privateTask(client, token, args.taskId)
    const input: PlanTaskInput = {}
    if (args.title !== undefined) input.displayName = args.title
    if (args.notes !== undefined) input.notesHtml = args.notes === null ? null : textToHtml(args.notes)
    if (args.dueDate !== undefined) input.dueDay = args.dueDate
    if (args.startDate !== undefined) input.startDay = args.startDate
    if (args.priority) input.priority = priorityToNumber(args.priority as PriorityName)
    if (args.status) input.status = args.status
    if (args.myDay !== undefined) input.isOnMyDay = args.myDay
    let lost: string | null = null
    if (args.recurrence === null) input.schedule = null
    else if (args.recurrence) {
      const dueDay = args.dueDate === undefined ? task.dueDay : args.dueDate
      try {
        const result = toPlannerSchedule(args.recurrence, dueDay)
        input.schedule = result.schedule
        lost = result.lost
      } catch (error) {
        return describeGraphError(error)
      }
    }
    await client.updateTask(token, args.taskId, input)
    return `Task ${args.taskId} was successfully updated.${lostNote(lost)}`
  })
}

export function deletePlanTask(
  client: PlannerClient,
  token: string,
  args: Args<typeof deletePlanTaskShape>,
): Promise<string> {
  return guard(async () => {
    await privateTask(client, token, args.taskId)
    await client.deleteTask(token, args.taskId, { keepRepeating: args.keepRepeating })
    return `Task ${args.taskId} was deleted.`
  })
}

export function createPlanChecklistItem(
  client: PlannerClient,
  token: string,
  args: Args<typeof createChecklistShape>,
): Promise<string> {
  return guard(async () => {
    await privateTask(client, token, args.taskId)
    await client.addChecklistItem(token, args.taskId, args.title, args.isChecked ?? false)
    return `Checklist item "${args.title}" was added to task: ${args.taskId}`
  })
}

export function updatePlanChecklistItem(
  client: PlannerClient,
  token: string,
  args: Args<typeof updateChecklistShape>,
): Promise<string> {
  return guard(async () => {
    await privateTask(client, token, args.taskId)
    await client.updateChecklistItem(token, args.taskId, args.itemId, {
      displayName: args.title,
      isChecked: args.isChecked,
    })
    return `Checklist item ${args.itemId} was updated on task: ${args.taskId}`
  })
}

export function deletePlanChecklistItem(
  client: PlannerClient,
  token: string,
  args: Args<typeof deleteChecklistShape>,
): Promise<string> {
  return guard(async () => {
    await privateTask(client, token, args.taskId)
    await client.deleteChecklistItem(token, args.taskId, args.itemId)
    return `Checklist item ${args.itemId} was deleted from task: ${args.taskId}`
  })
}

// ---------------------------------------------------------------- registration

function register<S extends z.ZodRawShape>(
  access: "read" | "write" | "destructive",
  name: string,
  description: string,
  shape: S,
  handler: (client: PlannerClient, token: string, args: Args<S>) => Promise<string>,
): void {
  registerTool(
    access,
    name,
    description,
    shape,
    (async (args: Args<S>) => {
      const token = await getAccessToken()
      const text = token ? await handler(plannerClient, token, args) : "Failed to authenticate with Microsoft API"
      return { content: [{ type: "text" as const, text }] }
    }) as unknown as ToolCallback<S>,
    "planner",
  )
}

register(
  "read",
  "get-plans",
  "List your Planner private plans with their open-task counts. Parallels get-task-lists for Microsoft To Do.",
  {},
  (client, token) => getPlans(client, token),
)
register(
  "write",
  "create-plan",
  "Create a Planner private plan. Parallels create-task-list.",
  createPlanShape,
  createPlan,
)
register(
  "write",
  "update-plan",
  "Rename a Planner private plan. Parallels update-task-list.",
  updatePlanShape,
  updatePlan,
)
register(
  "destructive",
  "delete-plan",
  "Delete a Planner private plan and all its tasks. Parallels delete-task-list.",
  planIdShape,
  deletePlan,
)
register(
  "read",
  "get-plan-tasks",
  "List tasks in a Planner private plan (open by default). Parallels get-tasks.",
  getPlanTasksShape,
  getPlanTasks,
)
register(
  "read",
  "get-plan-task",
  "Get one task from a Planner private plan with its notes and checklist item IDs.",
  taskIdShape,
  getPlanTask,
)
register(
  "write",
  "create-plan-task",
  "Create a task in a Planner private plan. Parallels create-task. A repeating task needs a dueDate; Planner repeats have no end.",
  createPlanTaskShape,
  createPlanTask,
)
register(
  "write",
  "update-plan-task",
  "Update a task in a Planner private plan. Parallels update-task. Pass null for notes, dueDate, startDate or recurrence to clear them; omit a field to leave it alone.",
  updatePlanTaskShape,
  updatePlanTask,
)
register(
  "destructive",
  "delete-plan-task",
  "Delete a task from a Planner private plan. Parallels delete-task. A repeating task has its repeat stopped first unless keepRepeating is set.",
  deletePlanTaskShape,
  deletePlanTask,
)
register(
  "write",
  "create-plan-checklist-item",
  "Add a checklist item to a task in a Planner private plan. Parallels create-checklist-item.",
  createChecklistShape,
  createPlanChecklistItem,
)
register(
  "write",
  "update-plan-checklist-item",
  "Change a checklist item on a task in a Planner private plan. Parallels update-checklist-item.",
  updateChecklistShape,
  updatePlanChecklistItem,
)
register(
  "destructive",
  "delete-plan-checklist-item",
  "Remove a checklist item from a task in a Planner private plan. Parallels delete-checklist-item.",
  deleteChecklistShape,
  deletePlanChecklistItem,
)
