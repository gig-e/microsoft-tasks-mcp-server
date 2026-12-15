// src/migrate.ts
//
// The logic that copies Microsoft To Do lists into Planner private plans, one plan per list.
// Everything it touches arrives through `MigrationDeps`, so it is tested with plain values.
// Three promises: it never writes to To Do (nothing here can), a rerun never duplicates
// (ledger, then adoption by title and due day), and nothing is dropped without being named
// in the report.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs"
import { dirname } from "path"

import { type DateTimeTimeZone, dueDayKey } from "./agenda.js"
import { describeGraphError } from "./graph-client.js"
import type { PrivatePlan } from "./planner-client.js"
import {
  htmlToText,
  importanceToPriority,
  type PlanTask,
  type PlanTaskInput,
  textToHtml,
  toPlannerSchedule,
} from "./planner-mapping.js"
import type { StoredRecurrence } from "./recurrence.js"

export interface TodoList {
  id: string
  displayName: string
  wellknownListName?: string
  isOwner?: boolean
  isShared?: boolean
}

export interface TodoTask {
  id: string
  title: string
  status?: string
  importance?: string
  body?: { content: string; contentType: string }
  dueDateTime?: DateTimeTimeZone
  startDateTime?: DateTimeTimeZone
  completedDateTime?: DateTimeTimeZone
  reminderDateTime?: DateTimeTimeZone
  isReminderOn?: boolean
  recurrence?: StoredRecurrence
  categories?: string[]
  hasAttachments?: boolean
  checklistItems?: { displayName: string; isChecked: boolean }[]
  linkedResources?: { displayName?: string; webUrl?: string; applicationName?: string }[]
}

export interface Ledger {
  version: 1
  lists: Record<string, string>
  tasks: Record<string, string>
}

export class LedgerError extends Error {}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  )
}

/** The ledger at `path`. A missing file is an empty ledger; a file that cannot be read as one is an error. */
export function loadLedger(path: string): Ledger {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, lists: {}, tasks: {} }
    throw new LedgerError(`Cannot read the migration ledger ${path}: ${describeGraphError(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new LedgerError(
      `The migration ledger ${path} is not valid JSON. Fix or move it; it was not treated as empty.`,
    )
  }
  const shape = parsed as Partial<Ledger> | null
  if (!shape || shape.version !== 1 || !isStringRecord(shape.lists) || !isStringRecord(shape.tasks)) {
    throw new LedgerError(`The migration ledger ${path} does not have the expected shape. Fix or move it.`)
  }
  return { version: 1, lists: { ...shape.lists }, tasks: { ...shape.tasks } }
}

/** Write `<path>.tmp`, then rename over `path`, so a crash never leaves half a ledger. */
export function saveLedger(path: string, ledger: Ledger): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify(ledger, null, 2) + "\n", "utf8")
  renameSync(temp, path)
}

export interface MigrationOptions {
  apply: boolean
  lists?: string[]
  includeCompleted: boolean
  includeEmpty: boolean
}

export function selectSourceLists(
  lists: TodoList[],
  names?: string[],
): { selected: TodoList[]; skipped: { name: string; reason: string }[] } {
  const skipped: { name: string; reason: string }[] = []
  const kept: TodoList[] = []
  for (const l of lists) {
    if (l.wellknownListName === "flaggedEmails") {
      skipped.push({ name: l.displayName, reason: "Planner shows flagged email itself" })
    } else if (l.isOwner === false) {
      skipped.push({ name: l.displayName, reason: "shared with you by someone else" })
    } else {
      kept.push(l)
    }
  }
  if (!names) return { selected: kept, skipped }
  const wanted = names.map((n) => n.trim().toLowerCase())
  const selected = kept.filter((l) => wanted.includes(l.displayName.trim().toLowerCase()))
  const known = new Set(lists.map((l) => l.displayName.trim().toLowerCase()))
  for (const name of names) {
    if (!known.has(name.trim().toLowerCase())) skipped.push({ name, reason: "no such list" })
  }
  return { selected, skipped }
}

const REMINDER_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/

export function mapTask(
  task: TodoTask,
  attachmentNames: string[],
): { input: PlanTaskInput & { displayName: string }; lost: string[] } {
  const completed = task.status === "completed"
  const dueDay = dueDayKey(task.dueDateTime)
  const startDay = dueDayKey(task.startDateTime)

  const lost: string[] = []
  const extras: string[] = []

  if (task.isReminderOn) {
    lost.push("reminder")
    const match = task.reminderDateTime ? REMINDER_PATTERN.exec(task.reminderDateTime.dateTime) : null
    if (match && task.reminderDateTime) {
      extras.push(`Reminder was set for ${match[1]} ${match[2]} (${task.reminderDateTime.timeZone})`)
    }
  }
  if (completed) {
    const day = dueDayKey(task.completedDateTime)
    if (day) extras.push(`Completed in To Do on ${day}`)
  }
  for (const link of task.linkedResources ?? []) {
    const line = [link.displayName ?? link.applicationName, link.webUrl].filter(Boolean).join(" ")
    if (line) extras.push(`Link: ${line}`)
  }

  if (task.hasAttachments) {
    lost.push(attachmentNames.length > 0 ? `attachments: ${attachmentNames.join(", ")}` : "attachments")
  }
  if (task.categories && task.categories.length > 0) lost.push(`categories: ${task.categories.join(", ")}`)

  let schedule: PlanTaskInput["schedule"]
  if (!completed && task.recurrence) {
    try {
      const mapped = toPlannerSchedule(task.recurrence, dueDay)
      schedule = mapped.schedule
      if (mapped.lost) {
        extras.push(`Repeat rule in To Do: ${mapped.lost}`)
        lost.push(`repeat ${mapped.lost}`)
      }
    } catch {
      lost.push("repeat (no due date to anchor it)")
    }
  }

  const body = task.body?.content ?? ""
  const bodyText = (task.body?.contentType === "html" ? htmlToText(body) : body).trim()
  const text = [bodyText, extras.join("\n")].filter((part) => part !== "").join("\n\n")

  const input: PlanTaskInput & { displayName: string } = {
    displayName: task.title,
    priority: importanceToPriority(task.importance),
    dueDay,
    startDay,
    status: completed ? "completed" : task.status === "inProgress" ? "inProgress" : "notStarted",
  }
  if (text !== "") input.notesHtml = textToHtml(text)
  if (task.checklistItems && task.checklistItems.length > 0) {
    input.checklist = task.checklistItems.map((c) => ({ displayName: c.displayName, isChecked: c.isChecked }))
  }
  if (schedule) input.schedule = schedule
  return { input, lost }
}

/** A Planner task that is probably this To Do task's earlier copy. */
export function findExisting(task: TodoTask, planTasks: PlanTask[]): PlanTask | undefined {
  const title = task.title.trim()
  const same = planTasks.filter((p) => p.displayName.trim() === title)
  if (task.recurrence) return same[0]
  const day = dueDayKey(task.dueDateTime)
  return same.find((p) => p.dueDay === day)
}

export interface MigrationDeps {
  listTodoLists(): Promise<TodoList[]>
  listTodoTasks(listId: string): Promise<TodoTask[]>
  listAttachmentNames(listId: string, taskId: string): Promise<string[]> // [] on failure
  listPrivatePlans(): Promise<PrivatePlan[]>
  createPlan(displayName: string): Promise<PrivatePlan>
  listPlanTasks(planId: string): Promise<PlanTask[]>
  createTask(planId: string, input: PlanTaskInput & { displayName: string }): Promise<PlanTask>
  ledger: Ledger
  saveLedger(ledger: Ledger): void
  /**
   * Makes sure an existing Planner task is assigned to the signed-in user. Called in an
   * apply run for tasks that were adopted or already done, so a rerun repairs copies made
   * before assignment existed; tasks created in the run are assigned by `createTask`.
   */
  ensureAssigned?(taskId: string): Promise<void>
}

export interface ListReport {
  list: string
  plan: string
  planAction: "created" | "reused" | "would create" | "would reuse"
  copied: number
  adopted: number
  alreadyDone: number
  failed: { title: string; reason: string }[]
  lost: { title: string; items: string[] }[]
  notes: string[]
}

export interface MigrationReport {
  applied: boolean
  lists: ListReport[]
  skipped: { name: string; reason: string }[]
  /** Set when the run stopped early; the lists above are what was done before that. */
  stopped?: string
}

class LedgerSaveError extends Error {}

const VIRTUAL_PREFIX = "would-create:"

export async function runMigration(deps: MigrationDeps, options: MigrationOptions): Promise<MigrationReport> {
  const { apply } = options
  const { ledger } = deps
  const report: MigrationReport = { applied: apply, lists: [], skipped: [] }

  const { selected, skipped } = selectSourceLists(await deps.listTodoLists(), options.lists)
  report.skipped.push(...skipped)

  // Plans known so far: the existing private plans, then any made (or, in a dry run, that
  // would be made) earlier in this run.
  const plans: PrivatePlan[] = [...(await deps.listPrivatePlans())]
  const preexisting = new Set(plans.map((p) => p.id))
  const planTasks = new Map<string, PlanTask[]>()
  // Planner tasks already matched or created: not available for another adoption. Every
  // ledger target counts, so a task cannot adopt a copy the ledger gives to another.
  const taken = new Set<string>(Object.values(ledger.tasks))
  // Planner tasks matched or created in this run (a subset of what `taken` holds).
  const used = new Set<string>()
  const listsInPlan = new Map<string, ListReport[]>()

  const tasksOf = async (plan: PrivatePlan): Promise<PlanTask[]> => {
    let tasks = planTasks.get(plan.id)
    if (!tasks) {
      tasks = plan.id.startsWith(VIRTUAL_PREFIX) ? [] : [...(await deps.listPlanTasks(plan.id))]
      planTasks.set(plan.id, tasks)
    }
    return tasks
  }

  // A ledger that cannot be saved means the next rerun would not know what this one did,
  // so the run stops rather than go on creating tasks it cannot record.
  const save = () => {
    try {
      deps.saveLedger(ledger)
    } catch (error) {
      throw new LedgerSaveError(describeGraphError(error))
    }
  }

  try {
    for (const source of selected) {
      const targetName = source.wellknownListName === "defaultList" ? "Private tasks" : source.displayName
      let all: TodoTask[]
      try {
        all = await deps.listTodoTasks(source.id)
      } catch (error) {
        report.lists.push({
          list: source.displayName,
          plan: targetName,
          planAction: apply ? "reused" : "would reuse",
          copied: 0,
          adopted: 0,
          alreadyDone: 0,
          failed: [{ title: "(reading the list)", reason: describeGraphError(error) }],
          lost: [],
          notes: ["its tasks could not be read, so nothing was copied from it"],
        })
        continue
      }
      const toCopy = all.filter((t) => options.includeCompleted || t.status !== "completed")
      if (toCopy.length === 0 && !options.includeEmpty) {
        report.skipped.push({ name: source.displayName, reason: options.includeCompleted ? "empty" : "no open tasks" })
        continue
      }

      const lower = targetName.trim().toLowerCase()
      const ledgerPlanId = ledger.lists[source.id]
      const viaLedger = plans.find((p) => ledgerPlanId !== undefined && p.id === ledgerPlanId)
      let plan = viaLedger ?? plans.find((p) => p.displayName.trim().toLowerCase() === lower)
      let planAction: ListReport["planAction"] = apply ? "reused" : "would reuse"
      let planError: string | null = null
      let freshlyCreated = false
      if (!plan) {
        if (apply) {
          try {
            plan = await deps.createPlan(targetName)
            planAction = "created"
            freshlyCreated = true
          } catch (error) {
            planError = describeGraphError(error)
          }
        } else {
          plan = { id: `${VIRTUAL_PREFIX}${lower}`, displayName: targetName, etag: "" }
          planAction = "would create"
        }
        if (plan) {
          plans.push(plan)
          if (freshlyCreated) planTasks.set(plan.id, [])
        }
      }

      const listReport: ListReport = {
        list: source.displayName,
        plan: plan?.displayName ?? targetName,
        planAction,
        copied: 0,
        adopted: 0,
        alreadyDone: 0,
        failed: [],
        lost: [],
        notes: [],
      }
      report.lists.push(listReport)
      if (source.isShared === true) listReport.notes.push("other members of this list will not have access to the plan")

      if (!plan) {
        for (const t of toCopy) listReport.failed.push({ title: t.title, reason: planError ?? "plan was not created" })
        continue
      }
      if (!viaLedger && preexisting.has(plan.id))
        listReport.notes.push(`added to the existing plan "${plan.displayName}"`)

      const siblings = listsInPlan.get(plan.id) ?? []
      for (const other of siblings) {
        listReport.notes.push(`merged into the same plan as "${other.list}"`)
        other.notes.push(`merged into the same plan as "${source.displayName}"`)
      }
      listsInPlan.set(plan.id, [...siblings, listReport])

      if (apply && ledger.lists[source.id] !== plan.id) {
        ledger.lists[source.id] = plan.id
        save()
      }

      let existing: PlanTask[]
      try {
        existing = await tasksOf(plan)
      } catch (error) {
        const reason = describeGraphError(error)
        for (const t of toCopy) listReport.failed.push({ title: t.title, reason })
        continue
      }

      // A ledger target whose source was completed in To Do is released for a repeating task
      // of the same title: To Do gives the next occurrence a new ID, so this is the same series.
      const released = new Set<string>()
      const owned = new Set<string>()
      for (const t of all) {
        const target = ledger.tasks[t.id]
        if (target === undefined) continue
        if (t.status === "completed") released.add(target)
        else owned.add(target)
      }
      // A copy any open source still points at stays reserved, whatever the task order.
      for (const target of owned) released.delete(target)

      for (const t of toCopy) {
        // What To Do holds that Planner cannot, named whatever happens to the task below.
        const names = t.hasAttachments ? await deps.listAttachmentNames(source.id, t.id) : []
        const { input, lost } = mapTask(t, names)
        const noteLost = () => {
          if (lost.length > 0) listReport.lost.push({ title: t.title, items: lost })
        }
        // Never stops the run: a failure is that task's failure, and nothing is created.
        const assign = async (taskId: string) => {
          if (!apply || !deps.ensureAssigned) return
          try {
            await deps.ensureAssigned(taskId)
          } catch (error) {
            listReport.failed.push({ title: t.title, reason: `could not assign to you: ${describeGraphError(error)}` })
          }
        }

        const target = ledger.tasks[t.id]
        const mapped = target === undefined ? undefined : existing.find((p) => p.id === target)
        if (mapped) {
          taken.add(mapped.id)
          listReport.alreadyDone++
          noteLost()
          await assign(mapped.id)
          continue
        }

        const free = existing.filter((p) => !taken.has(p.id))
        const match =
          findExisting(t, free) ??
          (t.recurrence
            ? findExisting(
                t,
                existing.filter((p) => released.has(p.id) && !used.has(p.id)),
              )
            : undefined)
        if (match) {
          taken.add(match.id)
          used.add(match.id)
          listReport.adopted++
          listReport.notes.push(
            `"${t.title}" matched an existing Planner task (${t.recurrence ? "same title; repeating task" : "same title and due date"}); it was not changed`,
          )
          noteLost()
          if (apply) {
            ledger.tasks[t.id] = match.id
            save()
          }
          await assign(match.id)
          continue
        }

        let made: PlanTask | undefined
        if (apply) {
          try {
            made = await deps.createTask(plan.id, input)
          } catch (error) {
            listReport.failed.push({ title: t.title, reason: describeGraphError(error) })
            continue
          }
          existing.push(made)
          taken.add(made.id)
          used.add(made.id)
          ledger.tasks[t.id] = made.id
        }
        listReport.copied++
        if (target !== undefined)
          listReport.notes.push(`"${t.title}" was copied again because its earlier copy is gone`)
        noteLost()
        if (apply) save()
      }
    }
  } catch (error) {
    if (!(error instanceof LedgerSaveError)) throw error
    report.stopped = `The ledger could not be saved (${error.message}); stopped. Tasks already created are listed above; a rerun will match them by title and due date.`
  }
  return report
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")

export function formatReport(report: MigrationReport, now: Date): string {
  const out: string[] = []
  const pad = (n: number) => String(n).padStart(2, "0")
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  out.push(`# To Do to Planner migration, ${day} (${report.applied ? "Applied" : "Dry run"})`)
  out.push("")
  if (report.stopped) {
    out.push(`**STOPPED: ${report.stopped}**`)
    out.push("")
  }
  if (report.lists.length > 0) {
    out.push("| List | Plan | Plan action | Copied | Adopted | Already done | Failed |")
    out.push("| --- | --- | --- | ---: | ---: | ---: | ---: |")
    for (const l of report.lists) {
      out.push(
        `| ${cell(l.list)} | ${cell(l.plan)} | ${l.planAction} | ${l.copied} | ${l.adopted} | ${l.alreadyDone} | ${l.failed.length} |`,
      )
    }
    out.push("")
  } else {
    out.push("No lists to migrate.")
    out.push("")
  }
  for (const l of report.lists) {
    if (l.failed.length + l.lost.length + l.notes.length === 0) continue
    out.push(`## ${l.list}`)
    out.push("")
    if (l.failed.length > 0) {
      out.push("Failed:")
      for (const f of l.failed) out.push(`- ${f.title}: ${f.reason}`)
      out.push("")
    }
    if (l.lost.length > 0) {
      out.push("Not carried over:")
      for (const x of l.lost) out.push(`- ${x.title}: ${x.items.join("; ")}`)
      out.push("")
    }
    if (l.notes.length > 0) {
      out.push("Notes:")
      for (const n of l.notes) out.push(`- ${n}`)
      out.push("")
    }
  }
  if (report.skipped.length > 0) {
    out.push("## Skipped lists")
    out.push("")
    for (const s of report.skipped) out.push(`- ${s.name}: ${s.reason}`)
    out.push("")
  }
  return out.join("\n")
}

export function hasFailures(report: MigrationReport): boolean {
  return report.stopped !== undefined || report.lists.some((l) => l.failed.length > 0)
}
