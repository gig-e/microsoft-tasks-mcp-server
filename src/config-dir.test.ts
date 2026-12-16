import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { chooseConfigDir, getConfigDirPath, moveLegacyConfigDir } from "./msal-client.js"

let scratch: string
let current: string
let legacy: string

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "mstasks-config-dir-"))
  current = join(scratch, "microsoft-tasks-mcp")
  legacy = join(scratch, "microsoft-todo-mcp")
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe("chooseConfigDir", () => {
  it("uses the new name when neither folder exists", () => {
    expect(chooseConfigDir(current, legacy, existsSync)).toBe(current)
  })

  it("keeps using the old folder when only it exists", () => {
    mkdirSync(legacy)
    expect(chooseConfigDir(current, legacy, existsSync)).toBe(legacy)
  })

  it("uses the new folder when both exist", () => {
    mkdirSync(legacy)
    mkdirSync(current)
    expect(chooseConfigDir(current, legacy, existsSync)).toBe(current)
  })
})

describe("getConfigDirPath", () => {
  it("ends in one of the two folder names", () => {
    expect(getConfigDirPath()).toMatch(/microsoft-(tasks|todo)-mcp$/)
  })
})

describe("moveLegacyConfigDir", () => {
  it("moves the old folder and its files to the new name", () => {
    mkdirSync(legacy)
    writeFileSync(join(legacy, "token-cache.bin"), "sealed")
    expect(moveLegacyConfigDir(current, legacy)).toBe(true)
    expect(existsSync(legacy)).toBe(false)
    expect(readFileSync(join(current, "token-cache.bin"), "utf8")).toBe("sealed")
  })

  it("does nothing when there is no old folder", () => {
    expect(moveLegacyConfigDir(current, legacy)).toBe(false)
    expect(existsSync(current)).toBe(false)
  })

  it("leaves both folders alone when the new one already exists", () => {
    mkdirSync(legacy)
    writeFileSync(join(legacy, "token-cache.bin"), "old")
    mkdirSync(current)
    writeFileSync(join(current, "token-cache.bin"), "new")
    expect(moveLegacyConfigDir(current, legacy)).toBe(false)
    expect(readFileSync(join(legacy, "token-cache.bin"), "utf8")).toBe("old")
    expect(readFileSync(join(current, "token-cache.bin"), "utf8")).toBe("new")
  })

  it("reports false instead of throwing when the move cannot be made", () => {
    mkdirSync(legacy)
    // The target's parent does not exist, so the rename fails.
    expect(moveLegacyConfigDir(join(scratch, "missing", "microsoft-tasks-mcp"), legacy)).toBe(false)
    expect(existsSync(legacy)).toBe(true)
  })
})
