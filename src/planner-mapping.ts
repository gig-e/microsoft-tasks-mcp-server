// src/planner-mapping.ts
//
// Pure helpers between Microsoft To Do shapes and Planner (unified plans) shapes. No Graph
// calls here, so everything is tested with plain values.
import type { AgendaTask } from "./agenda.js"
import { formatRecurrence, PATTERN_FIELDS, type RecurrenceInput, type StoredRecurrence } from "./recurrence.js"

export interface PlannerSchedule {
  pattern: StoredRecurrence["pattern"]
  patternStartDateTime: string
}

export interface PlanChecklistItem {
  id: string
  displayName: string
  isChecked: boolean
}

export interface PlanTask {
  id: string
  planId: string
  displayName: string
  status: string
  priority: number
  percentComplete: number
  dueDay: string | null
  startDay: string | null
  notesHtml: string | null
  isOnMyDay: boolean
  schedule: PlannerSchedule | null
  completedDateTime: string | null
  checklist?: PlanChecklistItem[]
  etag: string
}

export interface PlanTaskInput {
  displayName?: string
  notesHtml?: string | null
  dueDay?: string | null
  startDay?: string | null
  priority?: number
  status?: "notStarted" | "inProgress" | "completed"
  isOnMyDay?: boolean
  schedule?: PlannerSchedule | null
  checklist?: { displayName: string; isChecked: boolean }[] // create only
}

/** Plain text as the HTML Planner stores: escaped, with line breaks as <br>. */
export function textToHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>")
}

/** Planner notes HTML as plain text: block ends become newlines, tags dropped, entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(head|style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (m, n: string) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n: string) => codePoint(parseInt(n, 16), m))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim()
}

function codePoint(n: number, fallback: string): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback
}

export type PriorityName = "urgent" | "important" | "medium" | "low"

const PRIORITY_NUMBERS: Record<PriorityName, number> = { urgent: 1, important: 3, medium: 5, low: 9 }

export function priorityToNumber(name: PriorityName): number {
  return PRIORITY_NUMBERS[name]
}

export function priorityName(n: number): PriorityName {
  if (n <= 1) return "urgent"
  if (n <= 4) return "important"
  if (n <= 7) return "medium"
  return "low"
}

export function importanceToPriority(importance: string | undefined): number {
  if (importance === "high") return 3
  if (importance === "low") return 9
  return 5
}

/**
 * A To Do recurrence as a Planner schedule. Only the pattern fields the type uses are sent
 * (a stored recurrence carries filler such as index "first" and month 0). Planner schedules
 * have no end, so a range that ends is reported in `lost`.
 */
export function toPlannerSchedule(
  recurrence: RecurrenceInput | StoredRecurrence,
  dueDay: string | null,
): { schedule: PlannerSchedule; lost: string | null } {
  const { pattern, range } = recurrence
  // Planner computes the next occurrence from this date, so it must be the task's current due day.
  const start = dueDay ?? range.startDate
  if (!start) throw new Error("A repeating task needs a due date or a start date.")
  const source = pattern as Record<string, unknown>
  const allowed = PATTERN_FIELDS[pattern.type]?.allowed ?? []
  const sent: Record<string, unknown> = { type: pattern.type, interval: pattern.interval }
  for (const field of allowed) {
    if (source[field] !== undefined) sent[field] = source[field]
  }
  if (pattern.type === "weekly" && sent.firstDayOfWeek === undefined) sent.firstDayOfWeek = "sunday"
  let lost: string | null = null
  if (range.type === "endDate" && range.endDate) lost = `ends ${range.endDate}`
  else if (range.type === "numbered" && range.numberOfOccurrences) {
    lost = `ends after ${range.numberOfOccurrences} occurrences`
  }
  return {
    schedule: { pattern: sent as unknown as PlannerSchedule["pattern"], patternStartDateTime: `${start}T12:00:00Z` },
    lost,
  }
}

export function formatPlannerSchedule(schedule: PlannerSchedule): string {
  return formatRecurrence({ pattern: schedule.pattern, range: { type: "noEnd" } })
}

export function planTaskToAgendaTask(task: PlanTask, planName: string): AgendaTask {
  return {
    id: task.id,
    title: task.displayName,
    status: task.status === "completed" ? "completed" : "notStarted",
    importance: task.priority <= 4 ? "high" : task.priority >= 8 ? "low" : "normal",
    ...(task.notesHtml !== null ? { body: { content: task.notesHtml, contentType: "html" } } : {}),
    ...(task.dueDay ? { dueDateTime: { dateTime: `${task.dueDay}T00:00:00.0000000`, timeZone: "UTC" } } : {}),
    listId: task.planId,
    listName: planName,
    source: "planner",
  }
}
