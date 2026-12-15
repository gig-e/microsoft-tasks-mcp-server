import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGraphClient, GraphRequestError, MS_GRAPH_BASE } from "./graph-client.js"
import { createPlannerClient, NotPrivatePlanError, PLANNER_BETA } from "./planner-client.js"

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown }

const USER = "00000000-0000-0000-0000-000000000001"
const PLAN = "plan-1"
const TASK = "task-1"

/** A fake fetch that answers each call from `respond` and records what was sent. */
function fakeFetch(respond: (call: Call, index: number) => Response) {
  const calls: Call[] = []
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    return respond(call, calls.length - 1)
  })
  const graph = createGraphClient({ fetch: fetch as unknown as typeof globalThis.fetch, renewToken: async () => null })
  return { planner: createPlannerClient(graph), calls }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } })
const noContent = () => new Response(null, { status: 204 })
const rawTask = (extra: Record<string, unknown> = {}) => ({
  "@odata.etag": 'W/"t1"',
  id: TASK,
  planId: PLAN,
  displayName: "Sample task",
  ...extra,
})
const rawPlan = (extra: Record<string, unknown> = {}) => ({
  "@odata.etag": 'W/"p1"',
  id: PLAN,
  displayName: "Sample plan",
  container: { containerId: USER, containerType: "user" },
  ...extra,
})

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("plans", () => {
  it("lists private plans with the required container filter", async () => {
    const { planner, calls } = fakeFetch((call) =>
      call.url.includes("/me?") ? json({ id: USER }) : json({ value: [rawPlan()] }),
    )

    const plans = await planner.listPrivatePlans("t")

    expect(plans).toEqual([{ id: PLAN, displayName: "Sample plan", etag: 'W/"p1"' }])
    expect(calls[0].url).toBe(`${MS_GRAPH_BASE}/me?$select=id`)
    const listUrl = decodeURIComponent(calls[1].url)
    expect(calls[1].url.startsWith(`${PLANNER_BETA}/planner/plans_v2?$filter=`)).toBe(true)
    expect(listUrl).toContain(`container/containerType eq 'user' and container/containerId eq '${USER}'`)
    expect(calls[1].url).not.toContain(" ")
  })

  it("drops plans whose container is not the user, even if the filter let them through", async () => {
    const { planner } = fakeFetch((call) =>
      call.url.includes("/me?")
        ? json({ id: USER })
        : json({
            value: [
              rawPlan({ id: "mine" }),
              rawPlan({ id: "shared", container: { containerId: "some-group", containerType: "group" } }),
              rawPlan({ id: "other", container: { containerId: "someone-else", containerType: "user" } }),
            ],
          }),
    )
    const plans = await planner.listPrivatePlans("t")
    expect(plans.map((plan) => plan.id)).toEqual(["mine"])
  })

  it("compares the user ID without regard to case", async () => {
    const upper = USER.replace(/1$/, "A")
    const { planner } = fakeFetch((call) =>
      call.url.includes("/me?")
        ? json({ id: upper })
        : call.url.includes("/plans_v2?")
          ? json({ value: [rawPlan({ container: { containerId: upper.toLowerCase(), containerType: "user" } })] })
          : json(rawPlan({ container: { containerId: upper.toLowerCase(), containerType: "user" } })),
    )
    expect((await planner.listPrivatePlans("t")).map((p) => p.id)).toEqual([PLAN])
    await expect(planner.getPrivatePlan("t", PLAN)).resolves.toMatchObject({ id: PLAN })
  })

  it("caches the user ID per client", async () => {
    const { planner, calls } = fakeFetch((call) =>
      call.url.includes("/me?") ? json({ id: USER }) : json({ value: [] }),
    )
    await planner.listPrivatePlans("t")
    await planner.listPrivatePlans("t")
    expect(calls.filter((c) => c.url.includes("/me?"))).toHaveLength(1)
  })

  it("refuses a plan whose container is a group", async () => {
    const { planner } = fakeFetch((call) =>
      call.url.includes("/me?")
        ? json({ id: USER })
        : json(rawPlan({ container: { containerId: "some-group", containerType: "group" } })),
    )
    await expect(planner.getPrivatePlan("t", PLAN)).rejects.toThrow(NotPrivatePlanError)
    await expect(planner.getPrivatePlan("t", PLAN)).rejects.toThrow(/not one of your private plans/)
  })

  it("creates a plan in the user container, then reads it back for the ETag", async () => {
    const { planner, calls } = fakeFetch((call) => {
      if (call.url.includes("/me?")) return json({ id: USER })
      if (call.method === "POST") return json({ id: PLAN, displayName: "Sample plan" }, 201)
      return json(rawPlan())
    })

    const plan = await planner.createPlan("t", "Sample plan")

    expect(plan).toEqual({ id: PLAN, displayName: "Sample plan", etag: 'W/"p1"' })
    const post = calls.find((c) => c.method === "POST")!
    expect(post.url).toBe(`${PLANNER_BETA}/planner/plans_v2`)
    expect(post.headers["OData-Version"]).toBe("4.01")
    expect(post.body).toEqual({ container: { containerId: USER, containerType: "user" }, displayName: "Sample plan" })
    expect(calls.at(-1)!.method).toBe("GET")
    expect(calls.at(-1)!.url).toBe(`${PLANNER_BETA}/planner/plans_v2/${PLAN}`)
  })

  it("renames and deletes a plan with If-Match from a fresh read", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawPlan()) : noContent()))

    await planner.renamePlan("t", PLAN, "New name")
    await planner.deletePlan("t", PLAN)

    const [, patch, , del] = calls
    expect(patch.method).toBe("PATCH")
    expect(patch.body).toEqual({ displayName: "New name" })
    expect(patch.headers["If-Match"]).toBe('W/"p1"')
    expect(patch.headers["OData-Version"]).toBe("4.01")
    expect(del.method).toBe("DELETE")
    expect(del.url).toBe(`${PLANNER_BETA}/planner/plans_v2/${PLAN}`)
    expect(del.headers["If-Match"]).toBe('W/"p1"')
    expect(del.headers["OData-Version"]).toBe("4.01")
  })
})

describe("tasks", () => {
  it("follows nextLink when listing a plan's tasks", async () => {
    const { planner, calls } = fakeFetch((_call, i) =>
      i === 0
        ? json({ value: [rawTask({ id: "a" })], "@odata.nextLink": `${PLANNER_BETA}/next` })
        : json({ value: [rawTask({ id: "b" })] }),
    )

    const tasks = await planner.listPlanTasks("t", PLAN, { withChecklist: true })

    expect(tasks.map((task) => task.id)).toEqual(["a", "b"])
    expect(calls[0].url).toBe(`${PLANNER_BETA}/planner/plans_v2/${PLAN}/tasks?$expand=checklist`)
    expect(calls[1].url).toBe(`${PLANNER_BETA}/next`)
  })

  it("maps a raw task", async () => {
    const { planner } = fakeFetch(() =>
      json(
        rawTask({
          status: "inProgress",
          priority: 3,
          percentComplete: 50,
          dueDateTime: { date: "2027-01-11", dateTime: "2027-01-11T00:00:00Z" },
          startDateTime: { date: "2027-01-05" },
          notes: { content: "a<br>b", contentType: "html" },
          personalView: { isOnMyDay: true },
          recurrence: {
            schedule: { pattern: { type: "daily", interval: 1 }, patternStartDateTime: "2027-01-05T00:00:00Z" },
          },
          completedDateTime: null,
          checklist: [{ id: "c1", displayName: "Step", isChecked: true }],
        }),
      ),
    )

    const task = await planner.getTask("t", TASK)

    expect(task).toMatchObject({
      id: TASK,
      planId: PLAN,
      displayName: "Sample task",
      status: "inProgress",
      priority: 3,
      percentComplete: 50,
      dueDay: "2027-01-11",
      startDay: "2027-01-05",
      notesHtml: "a<br>b",
      isOnMyDay: true,
      completedDateTime: null,
      etag: 'W/"t1"',
      checklist: [{ id: "c1", displayName: "Step", isChecked: true }],
    })
    expect(task.schedule?.patternStartDateTime).toBe("2027-01-05T00:00:00Z")
  })

  it("defaults the optional fields of a bare task", async () => {
    const { planner } = fakeFetch(() => json(rawTask()))
    const task = await planner.getTask("t", TASK)
    expect(task).toMatchObject({ dueDay: null, notesHtml: null, isOnMyDay: false, schedule: null })
  })

  it("always expands the checklist when reading one task", async () => {
    const { planner, calls } = fakeFetch(() => json(rawTask()))
    await planner.getTask("t", "a/b")
    expect(calls[0].url).toBe(`${PLANNER_BETA}/planner/tasks_v2/a%2Fb?$expand=checklist`)
  })

  /** Answers a createTask run: the beta create and read-back, /me, and the v1.0 task used for assigning. */
  const createFake = (v1: (call: Call, n: number) => Response) => {
    let v1Calls = 0
    return fakeFetch((call) => {
      if (call.url.includes("/me?")) return json({ id: USER })
      if (call.url.startsWith(`${MS_GRAPH_BASE}/planner/tasks/`)) return v1(call, v1Calls++)
      return call.method === "POST" ? json({ id: TASK }, 201) : json(rawTask())
    })
  }
  const unassigned = (call: Call) =>
    call.method === "GET" ? json({ "@odata.etag": 'W/"v1"', assignments: {} }) : noContent()

  it("creates a task with html notes, date-only due, and checklist, then reads it back", async () => {
    const { planner, calls } = createFake(unassigned)

    const task = await planner.createTask("t", PLAN, {
      displayName: "Sample task",
      notesHtml: "a<br>b",
      dueDay: "2027-01-11",
      priority: 3,
      checklist: [{ displayName: "Step", isChecked: false }],
    })

    expect(task.id).toBe(TASK)
    expect(calls[0].method).toBe("POST")
    expect(calls[0].url).toBe(`${PLANNER_BETA}/planner/tasks_v2`)
    expect(calls[0].headers["OData-Version"]).toBe("4.01")
    expect(calls[0].body).toEqual({
      planId: PLAN,
      displayName: "Sample task",
      notes: { content: "a<br>b", contentType: "html" },
      dueDateTime: { date: "2027-01-11" },
      priority: 3,
      checklist: [{ displayName: "Step", isChecked: false }],
    })
    expect(calls[1].method).toBe("GET")
    expect(calls[1].url).toBe(`${PLANNER_BETA}/planner/tasks_v2/${TASK}?$expand=checklist`)
  })

  it("assigns the new task to the signed-in user after creating it", async () => {
    const { planner, calls } = createFake(unassigned)
    await planner.createTask("t", PLAN, { displayName: "Sample task" })
    const patch = calls.find((c) => c.method === "PATCH")!
    expect(patch.url).toBe(`${MS_GRAPH_BASE}/planner/tasks/${TASK}`)
    expect(calls.indexOf(patch)).toBeGreaterThan(calls.findIndex((c) => c.url.includes("tasks_v2/")))
  })

  it("says the task was created but not assigned when the assignment fails twice", async () => {
    const { planner, calls } = createFake((call) => (call.method === "GET" ? unassigned(call) : json({}, 412)))
    await expect(planner.createTask("t", PLAN, { displayName: "Sample task" })).rejects.toThrow(
      /task was created but could not be assigned to you: .*changed in Planner/,
    )
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2)
  })

  it("updates with If-Match from a fresh read and the 4.01 header", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : noContent()))

    await planner.updateTask("t", TASK, {
      displayName: "Renamed",
      notesHtml: "x",
      startDay: "2027-02-01",
      status: "completed",
      isOnMyDay: true,
      schedule: { pattern: { type: "daily", interval: 1 } as never, patternStartDateTime: "2027-02-01T00:00:00Z" },
      checklist: [{ displayName: "ignored", isChecked: false }],
    })

    expect(calls[0].method).toBe("GET")
    expect(calls[0].url).toBe(`${PLANNER_BETA}/planner/tasks_v2/${TASK}`)
    expect(calls[1].method).toBe("PATCH")
    expect(calls[1].headers["If-Match"]).toBe('W/"t1"')
    expect(calls[1].headers["OData-Version"]).toBe("4.01")
    expect(calls[1].body).toEqual({
      displayName: "Renamed",
      notes: { content: "x", contentType: "html" },
      startDateTime: { date: "2027-02-01" },
      status: "completed",
      personalView: { isOnMyDay: true },
      recurrence: {
        schedule: { pattern: { type: "daily", interval: 1 }, patternStartDateTime: "2027-02-01T00:00:00Z" },
      },
    })
  })

  it("sends only the fields given, and null clears a due date", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : noContent()))
    await planner.updateTask("t", TASK, { dueDay: null })
    expect(calls[1].body).toEqual({ dueDateTime: null })
  })

  it("sends null notes to clear them", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : noContent()))
    await planner.updateTask("t", TASK, { notesHtml: null })
    expect(calls[1].body).toEqual({ notes: null })
  })

  it("retries once after a 409 with the newer ETag", async () => {
    let gets = 0
    const { planner, calls } = fakeFetch((call, i) => {
      if (call.method === "GET") return json(rawTask({ "@odata.etag": gets++ === 0 ? 'W/"old"' : 'W/"new"' }))
      return i === 1 ? json({ error: { code: "conflict" } }, 409) : noContent()
    })

    await planner.updateTask("t", TASK, { priority: 1 })

    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET", "PATCH"])
    expect(calls[1].headers["If-Match"]).toBe('W/"old"')
    expect(calls[3].headers["If-Match"]).toBe('W/"new"')
  })

  it("reports a conflict after a second 409", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : json({}, 409)))

    const failure = planner.updateTask("t", TASK, { priority: 1 })

    await expect(failure).rejects.toThrow(/changed in Planner/)
    await expect(failure).rejects.toBeInstanceOf(GraphRequestError)
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2)
  })

  it("does not retry other failures", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : json({}, 400)))
    await expect(planner.updateTask("t", TASK, { priority: 1 })).rejects.toMatchObject({ status: 400 })
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1)
  })

  it("deletes a task that does not repeat", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : noContent()))
    await planner.deleteTask("t", TASK)
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "DELETE"])
    expect(calls[2].headers["If-Match"]).toBe('W/"t1"')
    expect(calls[2].headers["OData-Version"]).toBe("4.01")
  })

  const repeating = {
    recurrence: { schedule: { pattern: { type: "daily", interval: 1 }, patternStartDateTime: "2027-01-05T00:00:00Z" } },
  }

  it("stops the repeat before deleting a repeating task", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask(repeating)) : noContent()))
    await planner.deleteTask("t", TASK)
    const writes = calls.filter((c) => c.method !== "GET")
    expect(writes.map((c) => c.method)).toEqual(["PATCH", "DELETE"])
    expect(writes[0].body).toEqual({ recurrence: { schedule: null } })
  })

  it("keeps the repeat when asked", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask(repeating)) : noContent()))
    await planner.deleteTask("t", TASK, { keepRepeating: true })
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.method)).toEqual(["DELETE"])
  })

  it("still deletes when stopping the repeat is refused", async () => {
    const { planner, calls } = fakeFetch((call) => {
      if (call.method === "GET") return json(rawTask(repeating))
      return call.method === "PATCH" ? json({}, 400) : noContent()
    })
    await planner.deleteTask("t", TASK)
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.method)).toEqual(["PATCH", "DELETE"])
  })
})

describe("checklist", () => {
  it("adds a checklist item with checklist@delta", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(rawTask()) : noContent()))
    await planner.addChecklistItem("t", TASK, "Step", true)
    expect(calls[1].method).toBe("PATCH")
    expect(calls[1].url).toBe(`${PLANNER_BETA}/planner/tasks_v2/${TASK}`)
    expect(calls[1].headers["OData-Version"]).toBe("4.01")
    expect(calls[1].body).toEqual({ "checklist@delta": [{ displayName: "Step", isChecked: true }] })
  })

  const details = {
    "@odata.etag": 'W/"d1"',
    checklist: { c1: { title: "Old", isChecked: false } },
  }

  it("edits a checklist item through v1.0 task details without the 4.01 header", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(details) : noContent()))

    await planner.updateChecklistItem("t", TASK, "c1", { isChecked: true })

    expect(calls[0].url).toBe(`${MS_GRAPH_BASE}/planner/tasks/${TASK}/details`)
    expect(calls[1].method).toBe("PATCH")
    expect(calls[1].url).toBe(`${MS_GRAPH_BASE}/planner/tasks/${TASK}/details`)
    expect(calls[1].headers["If-Match"]).toBe('W/"d1"')
    expect(calls[1].headers["OData-Version"]).toBeUndefined()
    expect(calls[1].body).toEqual({
      checklist: { c1: { "@odata.type": "microsoft.graph.plannerChecklistItem", title: "Old", isChecked: true } },
    })
  })

  it("renames a checklist item, keeping its checked state", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(details) : noContent()))
    await planner.updateChecklistItem("t", TASK, "c1", { displayName: "New" })
    expect(calls[1].body).toEqual({
      checklist: { c1: { "@odata.type": "microsoft.graph.plannerChecklistItem", title: "New", isChecked: false } },
    })
  })

  it("removes a checklist item by sending null", async () => {
    const { planner, calls } = fakeFetch((call) => (call.method === "GET" ? json(details) : noContent()))
    await planner.deleteChecklistItem("t", TASK, "c1")
    expect(calls[1].body).toEqual({ checklist: { c1: null } })
    expect(calls[1].headers["If-Match"]).toBe('W/"d1"')
  })

  it("says so when the checklist item does not exist", async () => {
    const { planner, calls } = fakeFetch(() => json(details))
    await expect(planner.updateChecklistItem("t", TASK, "nope", { isChecked: true })).rejects.toThrow(
      "Checklist item not found.",
    )
    await expect(planner.deleteChecklistItem("t", TASK, "nope")).rejects.toThrow("Checklist item not found.")
    expect(calls.every((c) => c.method === "GET")).toBe(true)
  })

  it("reads the details again and retries once on 412", async () => {
    let gets = 0
    const { planner, calls } = fakeFetch((call, i) => {
      if (call.method === "GET") return json({ ...details, "@odata.etag": gets++ === 0 ? 'W/"old"' : 'W/"new"' })
      return i === 1 ? json({}, 412) : noContent()
    })
    await planner.deleteChecklistItem("t", TASK, "c1")
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET", "PATCH"])
    expect(calls[3].headers["If-Match"]).toBe('W/"new"')
  })

  it("reports a conflict when the details keep changing", async () => {
    const { planner } = fakeFetch((call) => (call.method === "GET" ? json(details) : json({}, 409)))
    await expect(planner.deleteChecklistItem("t", TASK, "c1")).rejects.toThrow(/changed in Planner/)
  })
})

describe("assignToMe", () => {
  const v1Url = `${MS_GRAPH_BASE}/planner/tasks/${TASK}`
  const v1Task = (assignments: Record<string, unknown>, etag = 'W/"v1"') => json({ "@odata.etag": etag, assignments })

  it("patches the v1.0 task with If-Match, no OData-Version and the exact body", async () => {
    const { planner, calls } = fakeFetch((call) => {
      if (call.url.includes("/me?")) return json({ id: USER })
      return call.method === "GET" ? v1Task({}) : noContent()
    })
    await planner.assignToMe("t", TASK)
    const get = calls.find((c) => c.url === v1Url && c.method === "GET")!
    expect(get).toBeDefined()
    const patch = calls.find((c) => c.method === "PATCH")!
    expect(patch.url).toBe(v1Url)
    expect(patch.headers["If-Match"]).toBe('W/"v1"')
    expect(Object.keys(patch.headers).map((k) => k.toLowerCase())).not.toContain("odata-version")
    expect(patch.body).toEqual({
      assignments: { [USER]: { "@odata.type": "#microsoft.graph.plannerAssignment", orderHint: " !" } },
    })
  })

  it("sends nothing when already assigned, whatever the case of the ID", async () => {
    const lower = "aaaaaaaa-0000-0000-0000-00000000000b"
    const { planner, calls } = fakeFetch((call) =>
      call.url.includes("/me?") ? json({ id: lower }) : v1Task({ [lower.toUpperCase()]: {} }),
    )
    await planner.assignToMe("t", TASK)
    expect(calls.some((c) => c.method !== "GET")).toBe(false)
  })

  it("assigns when only someone else is assigned", async () => {
    const { planner, calls } = fakeFetch((call) => {
      if (call.url.includes("/me?")) return json({ id: USER })
      return call.method === "GET" ? v1Task({ "someone-else": {} }) : noContent()
    })
    await planner.assignToMe("t", TASK)
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1)
  })

  it("reads again and retries once on 412 with the fresh ETag", async () => {
    let gets = 0
    const { planner, calls } = fakeFetch((call) => {
      if (call.url.includes("/me?")) return json({ id: USER })
      if (call.method === "GET") return v1Task({}, gets++ === 0 ? 'W/"old"' : 'W/"new"')
      return calls.filter((c) => c.method === "PATCH").length === 1 ? json({}, 412) : noContent()
    })
    await planner.assignToMe("t", TASK)
    const patches = calls.filter((c) => c.method === "PATCH")
    expect(patches.map((c) => c.headers["If-Match"])).toEqual(['W/"old"', 'W/"new"'])
  })
})
