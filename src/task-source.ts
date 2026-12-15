// Which task system(s) this install serves: To Do, Planner, or both. Lets an owner who
// has moved to Planner switch the To Do tools off. Parsed like MSTASKS_ACCESS_MODE: an
// unrecognised value is fatal at startup rather than silently falling back.

export type TaskSource = "both" | "planner" | "todo"

// A tool's own source. "any" tools work against either system and are never withheld.
export type ToolSource = "todo" | "planner" | "any"

export const DEFAULT_TASK_SOURCE: TaskSource = "both"

const TASK_SOURCES: readonly TaskSource[] = ["both", "planner", "todo"]

export function parseTaskSource(raw: string | undefined | null): TaskSource {
  const value = (raw ?? "").trim().toLowerCase()
  if (value === "") return DEFAULT_TASK_SOURCE

  const match = TASK_SOURCES.find((source) => source === value)
  if (!match) {
    const choices = TASK_SOURCES.map((source) => `"${source}"`).join(", ")
    throw new Error(`Invalid MSTASKS_TASK_SOURCE: "${raw}". Expected one of: ${choices}.`)
  }
  return match
}

export function isSourceEnabled(tool: ToolSource, mode: TaskSource): boolean {
  if (tool === "any") return true
  return mode === "both" || mode === tool
}

export function describeTaskSource(mode: TaskSource): string {
  switch (mode) {
    case "both":
      return "both (Microsoft To Do and Planner tools)"
    case "planner":
      return "planner (Planner tools only; the To Do tools are withheld)"
    case "todo":
      return "todo (Microsoft To Do tools only; the Planner tools are withheld)"
  }
}
