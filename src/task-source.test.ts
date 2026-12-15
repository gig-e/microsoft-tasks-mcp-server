import { describe, expect, it } from "vitest"

import { DEFAULT_TASK_SOURCE, describeTaskSource, isSourceEnabled, parseTaskSource } from "./task-source.js"

describe("parseTaskSource", () => {
  it("defaults to both when unset or blank", () => {
    expect(DEFAULT_TASK_SOURCE).toBe("both")
    expect(parseTaskSource(undefined)).toBe("both")
    expect(parseTaskSource(null)).toBe("both")
    expect(parseTaskSource("   ")).toBe("both")
  })

  it("trims and lower-cases", () => {
    expect(parseTaskSource("  Planner ")).toBe("planner")
    expect(parseTaskSource("TODO")).toBe("todo")
    expect(parseTaskSource("both")).toBe("both")
  })

  it("rejects anything else, naming the setting and the choices", () => {
    expect(() => parseTaskSource("plannr")).toThrow(/Invalid MSTASKS_TASK_SOURCE/)
    expect(() => parseTaskSource("plannr")).toThrow('Expected one of: "both", "planner", "todo".')
  })
})

describe("isSourceEnabled", () => {
  it("always enables tools that serve either source", () => {
    expect(isSourceEnabled("any", "todo")).toBe(true)
    expect(isSourceEnabled("any", "planner")).toBe(true)
    expect(isSourceEnabled("any", "both")).toBe(true)
  })

  it("gates To Do and Planner tools on the setting", () => {
    expect(isSourceEnabled("todo", "planner")).toBe(false)
    expect(isSourceEnabled("planner", "todo")).toBe(false)
    expect(isSourceEnabled("todo", "both")).toBe(true)
    expect(isSourceEnabled("todo", "todo")).toBe(true)
    expect(isSourceEnabled("planner", "both")).toBe(true)
    expect(isSourceEnabled("planner", "planner")).toBe(true)
  })
})

describe("describeTaskSource", () => {
  it("describes every mode", () => {
    expect(describeTaskSource("both")).toMatch(/Planner/)
    expect(describeTaskSource("planner")).toMatch(/Planner/)
    expect(describeTaskSource("todo")).toMatch(/To Do/)
  })
})
