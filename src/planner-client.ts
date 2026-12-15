// src/planner-client.ts
//
// Every call to the beta "unified plans" Graph API (plans_v2 / tasks_v2), plus the v1.0
// task-details call that edits and removes checklist items. Private plans only.
import { describeGraphError, type GraphClient, GraphRequestError, MS_GRAPH_BASE } from "./graph-client.js"
import type { PlanChecklistItem, PlannerSchedule, PlanTask, PlanTaskInput } from "./planner-mapping.js"

export type { PlanChecklistItem, PlannerSchedule, PlanTask, PlanTaskInput }

export const PLANNER_BETA = "https://graph.microsoft.com/beta"

export interface PrivatePlan {
  id: string
  displayName: string
  etag: string
}

export class NotPrivatePlanError extends Error {
  constructor() {
    super("That plan is not one of your private plans. Use the Planner task tools for shared plans.")
    this.name = "NotPrivatePlanError"
  }
}

const CONFLICT_MESSAGE = "The task changed in Planner while it was being updated. Try again."

// Every write to /beta/planner/ needs this, or Graph refuses with "OData version 4.01 is required".
const ODATA_401 = { "OData-Version": "4.01" }

interface RawPlan {
  "@odata.etag"?: string
  id: string
  displayName: string
  container?: { containerId?: string; containerType?: string }
}

interface RawTask {
  "@odata.etag"?: string
  id: string
  planId: string
  displayName: string
  status?: string
  priority?: number
  percentComplete?: number
  dueDateTime?: { date?: string } | null
  startDateTime?: { date?: string } | null
  notes?: { content?: string } | null
  personalView?: { isOnMyDay?: boolean } | null
  recurrence?: { schedule?: PlannerSchedule | null } | null
  completedDateTime?: string | null
  checklist?: { id: string; displayName: string; isChecked?: boolean }[]
}

interface RawAssignedTask {
  "@odata.etag"?: string
  assignments?: Record<string, unknown> | null
}

interface RawDetails {
  "@odata.etag"?: string
  checklist?: Record<string, { title?: string; isChecked?: boolean } | null>
}

function toPlan(raw: RawPlan): PrivatePlan {
  return { id: raw.id, displayName: raw.displayName, etag: raw["@odata.etag"] ?? "" }
}

const sameId = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()

function toTask(raw: RawTask): PlanTask {
  return {
    id: raw.id,
    planId: raw.planId,
    displayName: raw.displayName,
    status: raw.status ?? "notStarted",
    priority: raw.priority ?? 5,
    percentComplete: raw.percentComplete ?? 0,
    dueDay: raw.dueDateTime?.date ?? null,
    startDay: raw.startDateTime?.date ?? null,
    notesHtml: raw.notes?.content ?? null,
    isOnMyDay: raw.personalView?.isOnMyDay ?? false,
    schedule: raw.recurrence?.schedule ?? null,
    completedDateTime: raw.completedDateTime ?? null,
    ...(raw.checklist
      ? {
          checklist: raw.checklist.map((item) => ({
            id: item.id,
            displayName: item.displayName,
            isChecked: item.isChecked ?? false,
          })),
        }
      : {}),
    etag: raw["@odata.etag"] ?? "",
  }
}

/** Only the keys the caller gave. null clears; undefined leaves alone. */
function taskBody(input: PlanTaskInput): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (input.displayName !== undefined) body.displayName = input.displayName
  if (input.notesHtml !== undefined) {
    body.notes = input.notesHtml === null ? null : { content: input.notesHtml, contentType: "html" }
  }
  if (input.dueDay !== undefined) body.dueDateTime = input.dueDay === null ? null : { date: input.dueDay }
  if (input.startDay !== undefined) body.startDateTime = input.startDay === null ? null : { date: input.startDay }
  if (input.priority !== undefined) body.priority = input.priority
  if (input.status !== undefined) body.status = input.status
  if (input.isOnMyDay !== undefined) body.personalView = { isOnMyDay: input.isOnMyDay }
  if (input.schedule !== undefined) body.recurrence = { schedule: input.schedule }
  return body
}

function isConflict(error: unknown, statuses: number[]): boolean {
  return error instanceof GraphRequestError && error.status !== undefined && statuses.includes(error.status)
}

export function createPlannerClient(graph: GraphClient) {
  let userId: string | undefined

  async function getUserId(token: string): Promise<string> {
    if (!userId) {
      const me = await graph.request<{ id: string }>(`${MS_GRAPH_BASE}/me?$select=id`, token)
      userId = me.id
    }
    return userId
  }

  /**
   * PATCH or DELETE with a fresh ETag. `read` fetches the current ETag (and the body, when
   * it depends on the current state). On a conflict, read again and retry once, then
   * report it; a write that did not land is never reported as done.
   */
  async function write(
    token: string,
    url: string,
    method: "PATCH" | "DELETE",
    options: {
      read: () => Promise<{ etag: string; body?: unknown }>
      headers?: Record<string, string>
      conflict: number[]
    },
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const { etag, body } = await options.read()
      try {
        await graph.request<void>(url, token, method, body, { ...options.headers, "If-Match": etag })
        return
      } catch (error) {
        if (!isConflict(error, options.conflict)) throw error
        if (attempt >= 1) throw new GraphRequestError(CONFLICT_MESSAGE, (error as GraphRequestError).status)
      }
    }
  }

  async function writeBeta(token: string, url: string, method: "PATCH" | "DELETE", body?: unknown): Promise<void> {
    await write(token, url, method, {
      read: async () => ({
        etag: (await graph.request<{ "@odata.etag"?: string }>(url, token))["@odata.etag"] ?? "",
        body,
      }),
      headers: ODATA_401,
      conflict: [409],
    })
  }

  const planUrl = (planId: string) => `${PLANNER_BETA}/planner/plans_v2/${encodeURIComponent(planId)}`
  const taskUrl = (taskId: string) => `${PLANNER_BETA}/planner/tasks_v2/${encodeURIComponent(taskId)}`
  const detailsUrl = (taskId: string) => `${MS_GRAPH_BASE}/planner/tasks/${encodeURIComponent(taskId)}/details`

  const v1TaskUrl = (taskId: string) => `${MS_GRAPH_BASE}/planner/tasks/${encodeURIComponent(taskId)}`

  // The beta task type has no assignments, so assign through the v1.0 view of the same task
  // (same IDs). Planner's "My tasks" lists only tasks assigned to the signed-in user, so a
  // task in a private plan that is not assigned to its owner never shows there. No 4.01
  // header on this write, and an ETag mismatch is a 412 rather than a 409.
  async function assignToMe(token: string, taskId: string): Promise<void> {
    const me = await getUserId(token)
    const url = v1TaskUrl(taskId)
    for (let attempt = 0; ; attempt++) {
      const current = await graph.request<RawAssignedTask>(url, token)
      if (Object.keys(current.assignments ?? {}).some((key) => sameId(key, me))) return
      try {
        await graph.request<void>(
          url,
          token,
          "PATCH",
          { assignments: { [me]: { "@odata.type": "#microsoft.graph.plannerAssignment", orderHint: " !" } } },
          { "If-Match": current["@odata.etag"] ?? "" },
        )
        return
      } catch (error) {
        if (!isConflict(error, [409, 412])) throw error
        if (attempt >= 1) throw new GraphRequestError(CONFLICT_MESSAGE, (error as GraphRequestError).status)
      }
    }
  }

  async function listPrivatePlans(token: string): Promise<PrivatePlan[]> {
    const id = await getUserId(token)
    const filter = `container/containerType eq 'user' and container/containerId eq '${id}'`
    const result = await graph.requestAll<RawPlan>(
      `${PLANNER_BETA}/planner/plans_v2?$filter=${encodeURIComponent(filter)}`,
      token,
    )
    // The filter is the server's job, but a plan that is not the user's must never be
    // handed out as private, so check the container here too.
    return result.value
      .filter((raw) => raw.container?.containerType === "user" && sameId(raw.container.containerId, id))
      .map(toPlan)
  }

  async function getPrivatePlan(token: string, planId: string): Promise<PrivatePlan> {
    const [id, raw] = await Promise.all([getUserId(token), graph.request<RawPlan>(planUrl(planId), token)])
    if (raw.container?.containerType !== "user" || !sameId(raw.container.containerId, id))
      throw new NotPrivatePlanError()
    return toPlan(raw)
  }

  async function createPlan(token: string, displayName: string): Promise<PrivatePlan> {
    const id = await getUserId(token)
    // A create sent with 4.01 returns no ETag, so read the plan back.
    const created = await graph.request<{ id: string }>(
      `${PLANNER_BETA}/planner/plans_v2`,
      token,
      "POST",
      {
        container: { containerId: id, containerType: "user" },
        displayName,
      },
      ODATA_401,
    )
    return toPlan(await graph.request<RawPlan>(planUrl(created.id), token))
  }

  async function renamePlan(token: string, planId: string, displayName: string): Promise<void> {
    await writeBeta(token, planUrl(planId), "PATCH", { displayName })
  }

  async function deletePlan(token: string, planId: string): Promise<void> {
    await writeBeta(token, planUrl(planId), "DELETE")
  }

  async function listPlanTasks(token: string, planId: string, opts?: { withChecklist?: boolean }): Promise<PlanTask[]> {
    const query = opts?.withChecklist ? "?$expand=checklist" : ""
    const result = await graph.requestAll<RawTask>(`${planUrl(planId)}/tasks${query}`, token)
    return result.value.map(toTask)
  }

  async function getTask(token: string, taskId: string): Promise<PlanTask> {
    return toTask(await graph.request<RawTask>(`${taskUrl(taskId)}?$expand=checklist`, token))
  }

  async function createTask(
    token: string,
    planId: string,
    input: PlanTaskInput & { displayName: string },
  ): Promise<PlanTask> {
    const body: Record<string, unknown> = { planId, ...taskBody(input) }
    if (input.checklist?.length) {
      body.checklist = input.checklist.map(({ displayName, isChecked }) => ({ displayName, isChecked }))
    }
    const created = await graph.request<{ id: string }>(
      `${PLANNER_BETA}/planner/tasks_v2`,
      token,
      "POST",
      body,
      ODATA_401,
    )
    const task = await getTask(token, created.id)
    try {
      await assignToMe(token, created.id)
    } catch (error) {
      throw new Error(`The task was created but could not be assigned to you: ${describeGraphError(error)}`, {
        cause: error,
      })
    }
    return task
  }

  async function updateTask(token: string, taskId: string, input: PlanTaskInput): Promise<void> {
    await writeBeta(token, taskUrl(taskId), "PATCH", taskBody(input))
  }

  async function deleteTask(token: string, taskId: string, opts?: { keepRepeating?: boolean }): Promise<void> {
    if (!opts?.keepRepeating) {
      const task = await getTask(token, taskId)
      if (task.schedule) {
        try {
          await writeBeta(token, taskUrl(taskId), "PATCH", { recurrence: { schedule: null } })
        } catch (error) {
          // Refused once the next occurrence exists; the task can still be deleted.
          if (!isConflict(error, [400])) throw error
        }
      }
    }
    await writeBeta(token, taskUrl(taskId), "DELETE")
  }

  async function addChecklistItem(
    token: string,
    taskId: string,
    displayName: string,
    isChecked = false,
  ): Promise<void> {
    // "checklist@odata.delta" is accepted and ignored; this spelling works.
    await writeBeta(token, taskUrl(taskId), "PATCH", { "checklist@delta": [{ displayName, isChecked }] })
  }

  // Editing and removing items is not possible in the new API, so go through the v1.0
  // task details, whose item IDs are the same. No 4.01 header there, and an ETag mismatch
  // is a 412 rather than a 409.
  async function changeChecklistItem(
    token: string,
    taskId: string,
    itemId: string,
    build: (current: { title?: string; isChecked?: boolean }) => unknown,
  ): Promise<void> {
    const url = detailsUrl(taskId)
    await write(token, url, "PATCH", {
      read: async () => {
        const details = await graph.request<RawDetails>(url, token)
        const current = details.checklist?.[itemId]
        if (!current) throw new Error("Checklist item not found.")
        return { etag: details["@odata.etag"] ?? "", body: { checklist: { [itemId]: build(current) } } }
      },
      conflict: [409, 412],
    })
  }

  const updateChecklistItem = (
    token: string,
    taskId: string,
    itemId: string,
    change: { displayName?: string; isChecked?: boolean },
  ) =>
    changeChecklistItem(token, taskId, itemId, (current) => ({
      "@odata.type": "microsoft.graph.plannerChecklistItem",
      title: change.displayName ?? current.title,
      isChecked: change.isChecked ?? current.isChecked ?? false,
    }))

  const deleteChecklistItem = (token: string, taskId: string, itemId: string) =>
    changeChecklistItem(token, taskId, itemId, () => null)

  return {
    getUserId,
    listPrivatePlans,
    getPrivatePlan,
    createPlan,
    renamePlan,
    deletePlan,
    listPlanTasks,
    getTask,
    assignToMe,
    createTask,
    updateTask,
    deleteTask,
    addChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
  }
}

export type PlannerClient = ReturnType<typeof createPlannerClient>
