import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ZodRawShape } from "zod"

import { type AccessMode, isToolAllowed, parseAccessMode, type ToolAccess } from "./access-mode.js"
import { type Collection, createGraphClient, describeGraphError } from "./graph-client.js"
import { packageVersion } from "./load-env.js"
import { readSetting } from "./settings.js"
import { isSourceEnabled, parseTaskSource, type TaskSource, type ToolSource } from "./task-source.js"
import { tokenManager } from "./token-manager.js"

// Create server instance. Exported so src/http-server.ts can connect a second (HTTP)
// transport to the same instance without duplicating tool registration.
export const server = new McpServer({
  name: "mstasks",
  version: packageVersion(),
})

// A bad MSTASKS_ACCESS_MODE is fatal by design — see access-mode.ts. Exit with just the
// message rather than a stack trace, since MCP clients surface stderr to the user raw.
export const accessMode: AccessMode = ((): AccessMode => {
  try {
    return parseAccessMode(readSetting("ACCESS_MODE"))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
})()

// Same for MSTASKS_TASK_SOURCE: a typo must not quietly leave the wrong tools on.
export const taskSource: TaskSource = ((): TaskSource => {
  try {
    return parseTaskSource(readSetting("TASK_SOURCE"))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
})()

export const withheldTools: string[] = []

/**
 * Which setting to change to get the withheld tools back. Entries are recorded as
 * "name (access)" or "name (source: x)", so the text says which setting did the withholding.
 */
export function withheldHint(withheld: string[]): string {
  const bySource = withheld.some((entry) => entry.includes("(source:"))
  const byAccess = withheld.some((entry) => !entry.includes("(source:"))
  const hints: string[] = []
  if (byAccess)
    hints.push("Set MSTASKS_ACCESS_MODE=full in the MCP server config to enable those withheld by access mode.")
  if (bySource)
    hints.push("Set MSTASKS_TASK_SOURCE=both in the MCP server config to enable those withheld by task source.")
  return hints.join("\n")
}

/**
 * Register a tool only if the configured access mode and task source permit it. Withheld
 * tools never reach tools/list, so an assistant can't call them and be refused (whether
 * the access mode or the task source withheld them): from its point of view they don't
 * exist.
 */
export function registerTool<Args extends ZodRawShape>(
  access: ToolAccess,
  name: string,
  description: string,
  paramsSchema: Args,
  cb: ToolCallback<Args>,
  source: ToolSource = "todo",
): void {
  if (!isToolAllowed(access, accessMode)) {
    withheldTools.push(`${name} (${access})`)
    return
  }

  if (!isSourceEnabled(source, taskSource)) {
    withheldTools.push(`${name} (source: ${source})`)
    return
  }

  server.tool(name, description, paramsSchema, cb)
}

export const graph = createGraphClient({
  renewToken: (rejected) => tokenManager.renewRejectedToken(rejected),
})

// One Graph request, or null with the failure logged. For tools that only say a call
// failed; tools that should say why call graph.request and catch GraphRequestError.
export async function makeGraphRequest<T>(
  url: string,
  token: string,
  method = "GET",
  body?: unknown,
): Promise<T | null> {
  try {
    return await graph.request<T>(url, token, method, body)
  } catch (error) {
    console.error("Error making Graph API request:", describeGraphError(error))
    return null
  }
}

// Every item of a paged collection (following @odata.nextLink), or null with the failure
// logged. A failed page fails the whole call rather than returning a truncated list.
export async function makeGraphRequestAll<T>(
  url: string,
  token: string,
  limit?: number,
): Promise<Collection<T> | null> {
  try {
    return await graph.requestAll<T>(url, token, limit)
  } catch (error) {
    console.error("Error making Graph API request:", describeGraphError(error))
    return null
  }
}

// Authentication helper using delegated flow with token manager
export async function getAccessToken(): Promise<string | null> {
  try {
    console.error("getAccessToken called")

    // Use the token manager to get tokens (handles all sources and refresh)
    const tokens = await tokenManager.getTokens()

    if (tokens) {
      console.error(`Successfully retrieved valid token`)
      return tokens.accessToken
    }

    console.error("No valid tokens available")
    return null
  } catch (error) {
    console.error("Error getting access token:", error)
    return null
  }
}
