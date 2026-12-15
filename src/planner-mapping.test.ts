import { describe, expect, it } from "vitest"

import {
  formatPlannerSchedule,
  htmlToText,
  importanceToPriority,
  type PlanTask,
  planTaskToAgendaTask,
  priorityName,
  priorityToNumber,
  textToHtml,
  toPlannerSchedule,
} from "./planner-mapping.js"

function task(overrides: Partial<PlanTask> = {}): PlanTask {
  return {
    id: "task-1",
    planId: "plan-1",
    displayName: "Sample task",
    status: "notStarted",
    priority: 5,
    percentComplete: 0,
    dueDay: null,
    startDay: null,
    notesHtml: null,
    isOnMyDay: false,
    schedule: null,
    completedDateTime: null,
    etag: 'W/"x"',
    ...overrides,
  }
}

describe("text and html", () => {
  it("escapes and converts newlines", () => {
    expect(textToHtml("a < b & c\n\nd")).toBe("a &lt; b &amp; c<br><br>d")
    expect(textToHtml("a > b\r\nc")).toBe("a &gt; b<br>c")
  })

  it("reads html back to text", () => {
    expect(htmlToText("<p>a &lt; b &amp; c</p><p>d<br>e</p>")).toBe("a < b & c\nd\ne")
    expect(htmlToText("<div>x</div>&quot;q&quot; &#39;s&#39;")).toBe("x\n\"q\" 's'")
  })

  it("drops head, style and script, and decodes nbsp and numeric entities", () => {
    expect(
      htmlToText(
        "<html><head><title>t</title><style>P {margin:0}</style></head><body><script>x()</script><p>a&nbsp;b &#39;c&#39; &#x27;d&#x27; &amp;lt;</p></body></html>",
      ),
    ).toBe("a b 'c' 'd' &lt;")
  })

  it("round-trips plain text", () => {
    expect(htmlToText(textToHtml("x <y> & z\nw"))).toBe("x <y> & z\nw")
  })
})

describe("priority", () => {
  it("maps names and numbers", () => {
    expect(priorityToNumber("urgent")).toBe(1)
    expect(priorityToNumber("important")).toBe(3)
    expect(priorityToNumber("medium")).toBe(5)
    expect(priorityToNumber("low")).toBe(9)
    expect([0, 1, 2, 4, 5, 7, 8, 10].map(priorityName)).toEqual([
      "urgent",
      "urgent",
      "important",
      "important",
      "medium",
      "medium",
      "low",
      "low",
    ])
  })

  it("maps To Do importance", () => {
    expect(importanceToPriority("high")).toBe(3)
    expect(importanceToPriority("low")).toBe(9)
    expect(importanceToPriority("normal")).toBe(5)
    expect(importanceToPriority(undefined)).toBe(5)
  })
})

describe("toPlannerSchedule", () => {
  it("builds a weekly schedule with firstDayOfWeek", () => {
    expect(
      toPlannerSchedule(
        { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"] }, range: { type: "noEnd" } },
        "2027-01-11",
      ),
    ).toEqual({
      schedule: {
        pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"], firstDayOfWeek: "sunday" },
        patternStartDateTime: "2027-01-11T12:00:00Z",
      },
      lost: null,
    })
  })

  it("drops filler fields from a stored recurrence", () => {
    const { schedule } = toPlannerSchedule(
      {
        pattern: {
          type: "weekly",
          interval: 2,
          daysOfWeek: ["friday"],
          firstDayOfWeek: "monday",
          index: "first",
          month: 0,
          dayOfMonth: 0,
        },
        range: { type: "noEnd", startDate: "2027-02-01" },
      },
      "2027-01-11",
    )
    expect(schedule.pattern).toEqual({
      type: "weekly",
      interval: 2,
      daysOfWeek: ["friday"],
      firstDayOfWeek: "monday",
    })
    expect(schedule.patternStartDateTime).toBe("2027-01-11T12:00:00Z")
  })

  it("starts the pattern at the due day, not the series start", () => {
    const { schedule } = toPlannerSchedule(
      {
        pattern: { type: "absoluteMonthly", interval: 1, dayOfMonth: 1 },
        range: { type: "noEnd", startDate: "2024-11-01" },
      },
      "2027-01-01",
    )
    expect(schedule.patternStartDateTime).toBe("2027-01-01T12:00:00Z")
  })

  it("falls back to the range start with no due day", () => {
    const { schedule } = toPlannerSchedule(
      { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd", startDate: "2024-11-01" } },
      null,
    )
    expect(schedule.patternStartDateTime).toBe("2024-11-01T12:00:00Z")
  })

  it("keeps only allowed fields for other types", () => {
    const { schedule } = toPlannerSchedule(
      {
        pattern: { type: "absoluteMonthly", interval: 1, dayOfMonth: 15, month: 0, index: "first", daysOfWeek: [] },
        range: { type: "noEnd" },
      },
      "2027-01-15",
    )
    expect(schedule.pattern).toEqual({ type: "absoluteMonthly", interval: 1, dayOfMonth: 15 })
  })

  it("reports what the range loses", () => {
    const pattern = { type: "daily", interval: 1 }
    expect(toPlannerSchedule({ pattern, range: { type: "numbered", numberOfOccurrences: 5 } }, "2027-01-11").lost).toBe(
      "ends after 5 occurrences",
    )
    expect(toPlannerSchedule({ pattern, range: { type: "endDate", endDate: "2027-06-30" } }, "2027-01-11").lost).toBe(
      "ends 2027-06-30",
    )
  })

  it("throws with no due day and no start date", () => {
    expect(() =>
      toPlannerSchedule({ pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" } }, null),
    ).toThrow(/needs a due date/)
  })
})

describe("formatPlannerSchedule", () => {
  it("formats with no end", () => {
    expect(
      formatPlannerSchedule({
        pattern: { type: "weekly", interval: 2, daysOfWeek: ["friday"], firstDayOfWeek: "sunday" },
        patternStartDateTime: "2027-01-11T12:00:00Z",
      }),
    ).toBe("every 2 weekly on friday (range: noEnd)")
  })
})

describe("planTaskToAgendaTask", () => {
  it("maps a task", () => {
    expect(planTaskToAgendaTask(task({ dueDay: "2027-01-11", priority: 3 }), "Sample plan")).toMatchObject({
      id: "task-1",
      title: "Sample task",
      status: "notStarted",
      listId: "plan-1",
      listName: "Sample plan",
      importance: "high",
      source: "planner",
      dueDateTime: { dateTime: "2027-01-11T00:00:00.0000000", timeZone: "UTC" },
    })
  })

  it("maps status, low importance, body and missing due day", () => {
    const mapped = planTaskToAgendaTask(task({ status: "completed", priority: 9, notesHtml: "<p>hi</p>" }), "P")
    expect(mapped).toMatchObject({
      status: "completed",
      importance: "low",
      body: { content: "<p>hi</p>", contentType: "html" },
    })
    expect(mapped.dueDateTime).toBeUndefined()
    expect(planTaskToAgendaTask(task({ status: "inProgress", priority: 6 }), "P")).toMatchObject({
      status: "notStarted",
      importance: "normal",
    })
  })
})
