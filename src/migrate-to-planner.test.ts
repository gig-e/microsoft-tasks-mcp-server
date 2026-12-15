import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { main, parseArgs, refusalReason, run } from "./migrate-to-planner.js"

const base = { apply: false, includeCompleted: false, includeEmpty: false }

describe("parseArgs", () => {
  it("defaults to a dry run of everything", () => {
    expect(parseArgs([])).toEqual(base)
  })

  it("reads every flag, with --list repeatable", () => {
    expect(parseArgs(["--apply", "--list", "A", "--list", "B", "--include-completed"])).toEqual({
      apply: true,
      lists: ["A", "B"],
      includeCompleted: true,
      includeEmpty: false,
    })
    expect(parseArgs(["--include-empty"])).toEqual({ ...base, includeEmpty: true })
  })

  it("asks for help", () => {
    expect(parseArgs(["--help"])).toEqual({ help: true })
  })

  it("ignores the literal -- that pnpm forwards", () => {
    expect(parseArgs(["--", "--apply"])).toEqual({ ...base, apply: true })
  })

  it("rejects a --list without a name, and unknown flags", () => {
    expect(parseArgs(["--list"])).toEqual({ error: expect.stringMatching(/--list needs a name/) })
    expect(parseArgs(["--list", "--apply"])).toEqual({ error: expect.stringMatching(/--list needs a name/) })
    expect(parseArgs(["--aply"])).toEqual({ error: expect.stringMatching(/Unknown option/) })
  })
})

describe("refusalReason", () => {
  it("refuses --apply in read mode only", () => {
    expect(refusalReason({ ...base, apply: true }, { MSTODO_ACCESS_MODE: "read" })).toMatch(/may not write/)
    expect(refusalReason(base, { MSTASKS_ACCESS_MODE: "read" })).toBeNull()
    expect(refusalReason({ ...base, apply: true }, {})).toBeNull()
    expect(refusalReason({ ...base, apply: true }, { MSTODO_ACCESS_MODE: "write" })).toBeNull()
  })
})

describe("main", () => {
  afterEach(() => vi.restoreAllMocks())

  function capture() {
    const out: string[] = []
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")))
    vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")))
    return out
  }

  it("prints usage for --help and exits 0 without touching the network", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const out = capture()
    expect(await main(["--help"], {})).toBe(0)
    expect(out.join("\n")).toMatch(/--apply/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("exits 2 on a bad option", async () => {
    capture()
    expect(await main(["--aply"], {})).toBe(2)
  })

  it("exits 1 when --apply meets read mode, before any sign-in", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const out = capture()
    expect(await main(["--apply"], { MSTODO_ACCESS_MODE: "read" })).toBe(1)
    expect(out.join("\n")).toMatch(/may not write/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("exits 1 on an invalid access mode instead of writing", async () => {
    capture()
    expect(await main(["--apply"], { MSTODO_ACCESS_MODE: "raed" })).toBe(1)
  })
})

describe("run against a fake Graph", () => {
  const dirs: string[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  function fakeGraph() {
    const calls: { method: string; url: string }[] = []
    let nextTask = 0
    const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push({ method, url })
      const path = decodeURIComponent(url.replace("https://graph.microsoft.com", ""))
      if (path === "/v1.0/me/todo/lists") {
        return json({
          value: [
            { id: "list-a", displayName: "Sample list A", isOwner: true },
            { id: "list-b", displayName: "Sample list B", isOwner: true },
          ],
        })
      }
      if (path.startsWith("/v1.0/me/todo/lists/list-a/tasks/t1/attachments"))
        return json({ value: [{ name: "a.pdf" }] })
      if (path.startsWith("/v1.0/me/todo/lists/list-a/tasks")) {
        return json({
          value: [
            {
              id: "t1",
              title: "Sample task",
              status: "notStarted",
              hasAttachments: true,
              checklistItems: [{ displayName: "Sample step", isChecked: false }],
            },
          ],
        })
      }
      if (path.startsWith("/v1.0/me/todo/lists/list-b/tasks")) {
        return json({ value: [{ id: "t2", title: "Other task", status: "notStarted" }] })
      }
      if (path.startsWith("/v1.0/me?")) return json({ id: "user-1" })
      const user = { containerType: "user", containerId: "user-1" }
      if (path.startsWith("/beta/planner/plans_v2?")) {
        return json({ value: [{ id: "plan-private", displayName: "Private tasks", container: user }] })
      }
      if (method === "POST" && path === "/beta/planner/plans_v2") return json({ id: "plan-new" })
      if (path.startsWith("/beta/planner/plans_v2/plan-new") && method === "GET" && !path.endsWith("/tasks")) {
        return json({ id: "plan-new", displayName: "x", container: user })
      }
      if (path.endsWith("/tasks")) return json({ value: [] })
      if (method === "POST" && path === "/beta/planner/tasks_v2") return json({ id: `new-task-${++nextTask}` })
      const created = /\/beta\/planner\/tasks_v2\/(new-task-\d+)/.exec(path)
      if (created) return json({ id: created[1], planId: "plan-new", displayName: "Sample task" })
      if (path.startsWith("/v1.0/planner/tasks/new-task-")) {
        return method === "PATCH"
          ? new Response(null, { status: 204 })
          : json({ "@odata.etag": 'W/"v1"', assignments: {} })
      }
      return json({ error: `unexpected ${method} ${path}` }, 404)
    }
    return { calls, fetchFake: fetchFake as typeof fetch }
  }

  async function drive(argv: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "migrate-test-"))
    dirs.push(dir)
    const { calls, fetchFake } = fakeGraph()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const code = await run(
      argv,
      {},
      {
        fetch: fetchFake,
        getToken: async () => "fake-token",
        renewToken: async () => null,
        configDir: () => dir,
        now: () => new Date(2026, 11, 15, 9, 5, 7),
      },
    )
    return { code, calls, dir }
  }

  it("a dry run reads To Do and Planner with GET only and writes a report", async () => {
    const { code, calls, dir } = await drive([])
    expect(code).toBe(0)
    expect(calls.filter((c) => c.url.includes("/me/todo/")).length).toBeGreaterThan(0)
    expect(calls.filter((c) => c.url.includes("/me/todo/")).every((c) => c.method === "GET")).toBe(true)
    expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    expect(calls.some((c) => c.url.includes("/attachments"))).toBe(true)
    expect(readdirSync(dir)).toEqual(["planner-migration-report-20261215-090507.md"])
    expect(readFileSync(join(dir, "planner-migration-report-20261215-090507.md"), "utf8")).toMatch(/Dry run/)
  })

  it("--apply writes only to Planner URLs, never to To Do, assigns the new tasks and records a ledger", async () => {
    const { code, calls, dir } = await drive(["--", "--apply"])
    expect(code).toBe(0)
    expect(calls.filter((c) => c.url.includes("/me/todo/")).every((c) => c.method === "GET")).toBe(true)
    const writes = calls.filter((c) => c.method !== "GET")
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((c) => c.url.includes("/planner/") && !c.url.includes("/me/todo/"))).toBe(true)
    expect(writes.filter((c) => c.method === "PATCH").map((c) => c.url)).toEqual([
      "https://graph.microsoft.com/v1.0/planner/tasks/new-task-1",
      "https://graph.microsoft.com/v1.0/planner/tasks/new-task-2",
    ])
    expect(readdirSync(dir).sort()).toEqual([
      "planner-migration-ledger.json",
      "planner-migration-report-20261215-090507.md",
    ])
  })

  it("prints the report, names the path and exits 1 when the report file cannot be written", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "migrate-test-")), "missing")
    dirs.push(dir)
    const { fetchFake } = fakeGraph()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const code = await run(
      [],
      {},
      { fetch: fetchFake, getToken: async () => "t", renewToken: async () => null, configDir: () => dir },
    )
    expect(code).toBe(1)
    expect(log.mock.calls.flat().join("\n")).toMatch(/Dry run/)
    expect(err.mock.calls.flat().join("\n")).toMatch(/Could not save the report to .*planner-migration-report-/)
  })
})
