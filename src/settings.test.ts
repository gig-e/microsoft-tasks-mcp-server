import { describe, expect, it } from "vitest"

import { readSetting } from "./settings.js"

describe("readSetting", () => {
  it("prefers the MSTASKS_ name over the MSTODO_ name", () => {
    expect(readSetting("ACCESS_MODE", { MSTASKS_ACCESS_MODE: "read", MSTODO_ACCESS_MODE: "full" })).toBe("read")
  })

  it("falls back to the MSTODO_ name when the new one is absent", () => {
    expect(readSetting("ACCESS_MODE", { MSTODO_ACCESS_MODE: "write" })).toBe("write")
  })

  it("falls back to the MSTODO_ name when the new one is an empty string", () => {
    expect(readSetting("ACCESS_MODE", { MSTASKS_ACCESS_MODE: "", MSTODO_ACCESS_MODE: "write" })).toBe("write")
  })

  it("returns undefined when neither is set", () => {
    expect(readSetting("ACCESS_MODE", {})).toBeUndefined()
  })

  it("returns an empty old value as-is so each reader keeps its own empty handling", () => {
    expect(readSetting("TIMEZONE", { MSTODO_TIMEZONE: "" })).toBe("")
  })

  it("reads process.env by default", () => {
    process.env.MSTASKS_SETTINGS_TEST = "x"
    try {
      expect(readSetting("SETTINGS_TEST")).toBe("x")
    } finally {
      delete process.env.MSTASKS_SETTINGS_TEST
    }
  })
})
