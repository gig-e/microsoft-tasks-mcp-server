#!/usr/bin/env node

// `pnpm run migrate`: copies Microsoft To Do lists into Planner private plans. A dry run
// unless --apply is given. The logic is in migrate.ts; this file wires it to the real
// Graph API and the command line. To Do is only ever read (GET).
import "./load-env.js"

import { writeFileSync } from "fs"
import { join } from "path"

import { parseAccessMode } from "./access-mode.js"
import { createGraphClient, describeGraphError, MS_GRAPH_BASE } from "./graph-client.js"
import {
  formatReport,
  hasFailures,
  LedgerError,
  loadLedger,
  type MigrationDeps,
  type MigrationOptions,
  runMigration,
  saveLedger,
  type TodoList,
  type TodoTask,
} from "./migrate.js"
import { getConfigDir } from "./msal-client.js"
import { createPlannerClient } from "./planner-client.js"
import { readSetting } from "./settings.js"
import { tokenManager } from "./token-manager.js"

const USAGE = `Copy Microsoft To Do lists into Planner private plans.

Usage: pnpm run migrate [options]

  --apply              Make the copy. Without it nothing is changed (a dry run).
  --list <name>        Only this To Do list. Can be repeated.
  --include-completed  Also copy completed tasks, as completed.
  --include-empty      Also create plans for lists with nothing to copy.
  --help               Show this text.

Writes the report and a ledger of what was copied to the config directory, never to the
repository. To Do is only read, never changed.`

export function parseArgs(argv: string[]): MigrationOptions | { help: true } | { error: string } {
  const options: MigrationOptions = { apply: false, includeCompleted: false, includeEmpty: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "--":
        // pnpm forwards the literal `--` in `pnpm run migrate -- --apply`.
        break
      case "--help":
        return { help: true }
      case "--apply":
        options.apply = true
        break
      case "--include-completed":
        options.includeCompleted = true
        break
      case "--include-empty":
        options.includeEmpty = true
        break
      case "--list": {
        const name = argv[i + 1]
        if (name === undefined || name.startsWith("--")) return { error: "--list needs a name" }
        options.lists = [...(options.lists ?? []), name]
        i++
        break
      }
      default:
        return { error: `Unknown option: ${arg}` }
    }
  }
  return options
}

export function refusalReason(options: MigrationOptions, env: NodeJS.ProcessEnv): string | null {
  if (options.apply && parseAccessMode(readSetting("ACCESS_MODE", env)) === "read") {
    return "MSTASKS_ACCESS_MODE is read, so this install may not write. Run without --apply for a dry run."
  }
  return null
}

function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** What `run` needs from outside, so a test can supply a fake fetch, token and config directory. */
export interface RunIo {
  fetch?: typeof fetch
  getToken(): Promise<string | null>
  renewToken(rejected: string): Promise<string | null>
  configDir(): string
  now?: () => Date
}

export async function run(argv: string[], env: NodeJS.ProcessEnv, io: RunIo): Promise<number> {
  const parsed = parseArgs(argv)
  if ("help" in parsed) {
    console.log(USAGE)
    return 0
  }
  if ("error" in parsed) {
    console.error(`${parsed.error}\n\n${USAGE}`)
    return 2
  }
  const options = parsed

  let refusal: string | null
  try {
    refusal = refusalReason(options, env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  if (refusal) {
    console.error(refusal)
    return 1
  }

  // Ask for a token on every call: a long run outlives a single token, and the token
  // manager refreshes as needed.
  const token = async (): Promise<string> => {
    const value = await io.getToken()
    if (!value) throw new Error("Not signed in. Run: pnpm run auth")
    return value
  }
  try {
    await token()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  const graph = createGraphClient({ renewToken: io.renewToken, fetch: io.fetch })
  const planner = createPlannerClient(graph)
  const configDir = io.configDir()
  const ledgerPath = join(configDir, "planner-migration-ledger.json")

  let ledger
  try {
    ledger = loadLedger(ledgerPath)
  } catch (error) {
    if (error instanceof LedgerError) {
      console.error(
        `${error.message}\nMove the file aside to start a fresh ledger; existing copies in Planner will be adopted by name.`,
      )
      return 1
    }
    throw error
  }

  // To Do is read with GET only.
  const deps: MigrationDeps = {
    listTodoLists: async () =>
      (await graph.requestAll<TodoList>(`${MS_GRAPH_BASE}/me/todo/lists`, await token())).value,
    listTodoTasks: async (listId) =>
      (
        await graph.requestAll<TodoTask>(
          `${MS_GRAPH_BASE}/me/todo/lists/${listId}/tasks?$top=100&$expand=checklistItems,linkedResources`,
          await token(),
        )
      ).value,
    listAttachmentNames: async (listId, taskId) => {
      try {
        const result = await graph.requestAll<{ name?: string }>(
          `${MS_GRAPH_BASE}/me/todo/lists/${listId}/tasks/${taskId}/attachments?$select=name`,
          await token(),
        )
        return result.value.map((a) => a.name ?? "(unnamed)")
      } catch (error) {
        console.error(`Could not read attachment names: ${describeGraphError(error)}`)
        return []
      }
    },
    listPrivatePlans: async () => planner.listPrivatePlans(await token()),
    createPlan: async (name) => planner.createPlan(await token(), name),
    listPlanTasks: async (planId) => planner.listPlanTasks(await token(), planId),
    createTask: async (planId, input) => planner.createTask(await token(), planId, input),
    ensureAssigned: async (taskId) => planner.assignToMe(await token(), taskId),
    ledger,
    saveLedger: (l) => saveLedger(ledgerPath, l),
  }

  console.error(options.apply ? "Copying To Do lists into Planner..." : "Dry run: reading To Do and Planner...")

  let report
  try {
    report = await runMigration(deps, options)
  } catch (error) {
    console.error(`Migration stopped before a report could be made: ${describeGraphError(error)}`)
    if (options.apply) console.error(`Anything already copied is in the ledger: ${ledgerPath}`)
    return 1
  }

  const now = (io.now ?? (() => new Date()))()
  const text = formatReport(report, now)
  console.log(text)
  if (!options.apply) console.log("Dry run only. Nothing was changed. Run again with --apply to copy.")

  let code = hasFailures(report) ? 1 : 0
  const reportPath = join(configDir, `planner-migration-report-${stamp(now)}.md`)
  try {
    writeFileSync(reportPath, text + "\n", "utf8")
    console.log(`Report saved to: ${reportPath}`)
  } catch (error) {
    console.error(`Could not save the report to ${reportPath}: ${describeGraphError(error)}`)
    code = 1
  }
  if (options.apply) console.log(`Ledger: ${ledgerPath}`)
  return code
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return run(argv, env, {
    getToken: async () => (await tokenManager.getTokens())?.accessToken ?? null,
    renewToken: (rejected) => tokenManager.renewRejectedToken(rejected),
    configDir: getConfigDir,
  })
}

// Not an import.meta.url guard: tsdown splits shared code into chunks, so it is unreliable.
if (process.argv[1]?.endsWith("migrate-to-planner.js")) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (error) => {
      console.error("Unexpected error:", error instanceof Error ? error.message : String(error))
      process.exit(1)
    },
  )
}
