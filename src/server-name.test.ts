import { describe, expect, it } from "vitest"

import { server } from "./server-core.js"

describe("server identity", () => {
  it("reports itself to MCP clients as mstasks", () => {
    const info = (server.server as unknown as { _serverInfo: { name: string } })._serverInfo
    expect(info.name).toBe("mstasks")
  })
})
