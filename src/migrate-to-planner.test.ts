import { afterEach, describe, expect, it, vi } from "vitest"

import { main, parseArgs, refusalReason } from "./migrate-to-planner.js"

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

  it("rejects a --list without a name, and unknown flags", () => {
    expect(parseArgs(["--list"])).toEqual({ error: expect.stringMatching(/--list needs a name/) })
    expect(parseArgs(["--list", "--apply"])).toEqual({ error: expect.stringMatching(/--list needs a name/) })
    expect(parseArgs(["--aply"])).toEqual({ error: expect.stringMatching(/Unknown option/) })
  })
})

describe("refusalReason", () => {
  it("refuses --apply in read mode only", () => {
    expect(refusalReason({ ...base, apply: true }, { MSTODO_ACCESS_MODE: "read" })).toMatch(/may not write/)
    expect(refusalReason(base, { MSTODO_ACCESS_MODE: "read" })).toBeNull()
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
