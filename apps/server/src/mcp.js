/* The family app as a ChatGPT connector (MCP, read-only, a test).

   ChatGPT calls this over HTTPS with each person's own private link - the
   link says who is asking, the same way a PIN or fingerprint does in the
   app. It can read the calendar, the tasks and the family list, and find
   free time; it cannot change anything. Ideas and conversations are not
   reachable from here at all.

   The calendar goes through the same visibility rules as everywhere else:
   a busy-only event is "Busy - Rhian", a private one does not appear. Free
   time does count private events as busy - that says when someone is
   unavailable, never what they are doing.

   Minimal Streamable HTTP: JSON-RPC over POST, plain JSON replies, no
   sessions to keep. Treat a person's link like a password. */
import { findPlanEvent, shiftPlanTasks, PLAN_TOOLS } from "./plans.js";
import { reduceEvents, WITH_VISIBILITY } from "./visibility.js";
import { expandEvents } from "../../web/src/rrule.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DAY = 86400000;

const TOOLS = [
  {
    name: "get_schedule",
    title: "Family calendar",
    description:
      "What is on the family calendar between two dates: every person's events and the shared family " +
      "ones. Use for 'what have I got on today', 'what's on this weekend', 'is Lachie busy Saturday'. " +
      "Dates are YYYY-MM-DD in the family's own time zone; to defaults to from. At most 31 days.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day, YYYY-MM-DD. Defaults to today." },
        to: { type: "string", description: "Last day, YYYY-MM-DD. Defaults to from." },
        person: { type: "string", description: "Optional first name to show only that person's events (plus family ones)." }
      }
    }
  },
  {
    name: "find_free_time",
    title: "Find free time",
    description:
      "Find times when everyone named has nothing booked - e.g. 'when are Danielle and I both free for " +
      "two hours this week'. Counts each person's events, including private and work ones, plus shared " +
      "family events. Only says when people are free, never what the busy times are.",
    inputSchema: {
      type: "object",
      properties: {
        people: { type: "array", items: { type: "string" }, description: "First names. Defaults to the person asking." },
        from: { type: "string", description: "First day, YYYY-MM-DD. Defaults to today." },
        to: { type: "string", description: "Last day, YYYY-MM-DD. Defaults to 7 days from 'from'." },
        min_minutes: { type: "number", description: "Shortest gap worth listing. Defaults to 60." },
        day_start: { type: "string", description: "Earliest time to consider, HH:MM. Defaults to 08:00." },
        day_end: { type: "string", description: "Latest time to consider, HH:MM. Defaults to 21:00." }
      }
    }
  },
  {
    name: "get_tasks",
    title: "Family tasks",
    description: "The family's open tasks and chores - who has what to do and when it is due. Use for 'what do I need to do', 'what has Jack got on'.",
    inputSchema: {
      type: "object",
      properties: {
        person: { type: "string", description: "Optional first name." },
        include_done: { type: "boolean", description: "Include tasks already done. Defaults to false." }
      }
    }
  },
  {
    name: "get_family",
    title: "Who's in the family",
    description: "The family members' names and roles, and which of them is asking.",
    inputSchema: { type: "object", properties: {} }
  }
].map((t) => ({ ...t, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }));

/* Writing, as a test of whether ChatGPT on a personal plan will use them.
   Adds only - nothing here edits or deletes. Everything added tells the
   family, the same as when the app's own assistant adds it. */
const WRITE_TOOLS = [
  {
    name: "add_task",
    title: "Add a task",
    description: "Add a task or job to the family app, for the person asking or for someone else in the family.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short, e.g. \"Book the car service\"" },
        person: { type: "string", description: "Whose task - a first name. Defaults to the person asking." },
        due_date: { type: "string", description: "Optional YYYY-MM-DD it must be done by" },
        do_date: { type: "string", description: "Optional YYYY-MM-DD they plan to do it" },
        do_time: { type: "string", description: "Optional HH:MM, 24 hour" },
        notes: { type: "string" },
        plan: { type: "string", description: "Optional - the calendar event this task is part of, by title, e.g. \"Christmas dinner\". Tasks on an event make it a plan." }
      },
      required: ["title"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "add_event",
    title: "Add to the calendar",
    description: "Put an event on the family calendar - an appointment, a game, a dinner. Leave start_time out for an all-day item.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD in the family's time zone" },
        start_time: { type: "string", description: "HH:MM, 24 hour. Omit for all day." },
        duration_minutes: { type: "number", description: "Defaults to 60" },
        person: { type: "string", description: "Whose event - a first name. Use \"family\" for everyone. Defaults to the person asking." },
        location: { type: "string" }
      },
      required: ["title", "date"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }
];
WRITE_TOOLS.push(
  {
    name: "complete_task",
    title: "Tick off a task",
    description:
      "Mark an existing task as done (or not done again, with undo). Find it with get_tasks first and " +
      "pass its task_id; a title works when it matches only one open task.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "number", description: "The number shown as [task N] by get_tasks" },
        title: { type: "string", description: "Only if there is no task_id" },
        undo: { type: "boolean", description: "true to put a done task back to not done" }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "update_task",
    title: "Change a task",
    description:
      "Change an existing task: rename it, give it to someone else, change when it's due or when it's " +
      "planned, or change its notes. Find it with get_tasks first and pass its task_id. Only the fields " +
      "given change; pass an empty string to clear a date.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "number", description: "The number shown as [task N] by get_tasks" },
        title: { type: "string", description: "Only if there is no task_id - the task's current title" },
        new_title: { type: "string" },
        person: { type: "string", description: "First name to give it to, or \"nobody\"" },
        due_date: { type: "string", description: "YYYY-MM-DD, or empty to clear" },
        do_date: { type: "string", description: "YYYY-MM-DD it's planned for, or empty to clear" },
        do_time: { type: "string", description: "HH:MM, 24 hour, with do_date" },
        notes: { type: "string" }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
);
WRITE_TOOLS.push(
  {
    name: "delete_task",
    title: "Delete a task",
    description:
      "Delete a task for good - only a parent can. Use complete_task for something that was done; delete " +
      "is for a task added by mistake or no longer needed. Always read the task back and get a clear yes first.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "number", description: "The number shown as [task N] by get_tasks" },
        title: { type: "string", description: "Only if there is no task_id" }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "update_event",
    title: "Change a calendar event",
    description:
      "Change an event on the family calendar: its name, day, start time, length, place or whose it is. " +
      "Find it with get_schedule first and pass its event_id. Only the fields given change. For a repeating " +
      "event, a new time or name applies to every time it repeats, and its day cannot be changed here.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "number", description: "The number shown as [event N] by get_schedule" },
        title: { type: "string", description: "Only if there is no event_id - its current name" },
        new_title: { type: "string" },
        date: { type: "string", description: "New day, YYYY-MM-DD" },
        start_time: { type: "string", description: "New start, HH:MM 24 hour; \"all day\" to make it all day" },
        duration_minutes: { type: "number" },
        person: { type: "string", description: "First name, or \"family\"" },
        location: { type: "string", description: "New place, or empty to clear" }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "delete_event",
    title: "Remove a calendar event",
    description:
      "Take an event off the family calendar. Find it with get_schedule first and pass its event_id. A " +
      "repeating event is removed every time it repeats, so pass whole_series: true for those - say so to " +
      "the person first. Always read it back and get a clear yes first.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "number", description: "The number shown as [event N] by get_schedule" },
        title: { type: "string", description: "Only if there is no event_id" },
        whole_series: { type: "boolean", description: "Required as true for a repeating event" }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }
);
/* Ideas: private by default, exactly as in the app. Since 17 Dec 2026 the
   app calls them Workspaces; the tool names stay the same so nothing that
   already works breaks, and the descriptions use both words. */
const IDEA_TOOLS = [
  {
    name: "get_ideas",
    title: "Look at workspaces (ideas)",
    description:
      "The person's Workspaces (the app called them Ideas before - treat the two words as the same): their own " +
      "plus any shared with them. With no idea given, it lists them and says which one is open in the app right " +
      "now - that is the one \"this workspace\" or \"this idea\" means. Pass idea (a few words of its title) to read " +
      "one in full: summary, research findings, notes and tasks. Reading one makes it the current workspace, so when " +
      "the person says \"go to the X one\" or \"open X\" (often by voice, with no app open), call this with its title. Read it before adding research, so you build on " +
      "what is there rather than repeating it.",
    inputSchema: { type: "object", properties: { idea: { type: "string", description: "Optional - a few words of its title" } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "save_idea",
    title: "Start a workspace (idea)",
    description:
      "Start a new workspace (an idea) - a thought, a plan forming, or the gist of what you have just worked " +
      "out together (e.g. \"save this as an idea\" after ranking phones). Private to them unless they ask to " +
      "share it. Write the summary so it makes sense on its own later; it may use Markdown (headings, bold, " +
      "bullet and numbered lists, links). For research findings use add_research instead.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "A few words, e.g. \"Best non-iPhone phones\"" },
        short_line: { type: "string", description: "About fifteen words: what the board shows" },
        summary: { type: "string", description: "The substance: key points, options, any ranking or decision. Up to about 15 sentences." },
        visibility: { type: "string", enum: ["private", "parents", "family"], description: "Default private. Only share if they ask." }
      },
      required: ["title", "short_line", "summary"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "update_idea",
    title: "Add to a workspace (idea)",
    description:
      "Add to an existing workspace (idea). Read it with get_ideas first, then rewrite short_line and summary " +
      "to cover everything so far (Markdown allowed), and put what is new in note. Research findings go in " +
      "add_research, not here.",
    inputSchema: {
      type: "object",
      properties: {
        idea: { type: "string", description: "A few words of its title" },
        title: { type: "string", description: "Only if it needs a new name" },
        short_line: { type: "string" },
        summary: { type: "string" },
        note: { type: "string", description: "What was just added, in a line or two" }
      },
      required: ["idea", "note"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "idea_to_tasks",
    title: "Turn an idea into tasks",
    description:
      "Create tasks from one of the person's own ideas. Only the person who raised it can do this. Read the " +
      "list back and get a yes first.",
    inputSchema: {
      type: "object",
      properties: {
        idea: { type: "string", description: "A few words of its title" },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              member: { type: "string", description: "First name of who does it; omit if unallocated" },
              date: { type: "string", description: "Optional YYYY-MM-DD" },
              time: { type: "string", description: "Optional HH:MM, 24 hour" }
            },
            required: ["title"]
          }
        }
      },
      required: ["idea", "tasks"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "add_research",
    title: "Save research to a workspace",
    description:
      "Save research findings to a workspace (idea) as you talk - in this same conversation, no separate step. " +
      "Do the research yourself, give the person short dot points by default (more only if they ask), and save " +
      "them with this. Each call is added under its own dated heading; earlier findings are never replaced. " +
      "Call get_ideas on the workspace first and add only what is new - don't repeat what is already there. " +
      "Write findings in Markdown: ### subheadings, **bold**, - bullets, 1. numbered lists, [links](https://...). " +
      "Leave idea empty to use the workspace open in the app; if the person could mean more than one, ask.",
    inputSchema: {
      type: "object",
      properties: {
        idea: { type: "string", description: "A few words of the workspace's title. Omit to use the one open in the app." },
        heading: { type: "string", description: "What this research was about, a few words, e.g. \"Tyre shops near Cairns\"" },
        findings: { type: "string", description: "The findings, in Markdown - succinct dot points unless asked for more" }
      },
      required: ["heading", "findings"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: "delete_idea",
    title: "Delete a workspace (idea)",
    description:
      "Delete a workspace (idea) that is finished with or not wanted, with its notes, research and history. " +
      "Only the person who raised it, or a parent, can. The first call never deletes: it returns the question " +
      "to put to the person. Call again with confirmed: true only after a clear yes. Tasks made from it are kept.",
    inputSchema: {
      type: "object",
      properties: {
        idea: { type: "string", description: "A few words of its title" },
        confirmed: { type: "boolean", description: "true only after the person has clearly said yes" }
      },
      required: ["idea"]
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }
];
const ALL_TOOLS = [...TOOLS, ...WRITE_TOOLS, ...IDEA_TOOLS, ...PLAN_TOOLS];

export function createMcp({ prisma, sign, familyTz, notify = async () => {}, whenLabel = (d) => String(d), ideas = null, plans = null }) {
  /* The private link for one person: /mcp/<id>.<signature>. */
  const keyFor = (id) => `${id}.${sign(`mcp:${id}`).slice(0, 40)}`;
  async function personFromKey(key) {
    const [id, sig] = String(key || "").split(".");
    if (!/^\d+$/.test(id || "") || !sig || keyFor(Number(id)) !== `${id}.${sig}`) return null;
    return prisma.familyMember.findUnique({ where: { id: Number(id) } });
  }

  // The server runs in the family's time zone (index.js sets TZ), so local
  // Date maths is family time.
  const todayStr = () => new Intl.DateTimeFormat("en-CA", { timeZone: familyTz }).format(new Date());
  const dayStart = (ymd) => { const d = new Date(`${ymd}T00:00:00`); return isNaN(d) ? null : d; };
  const fmtDay = (d) => new Intl.DateTimeFormat("en-AU", { timeZone: familyTz, weekday: "long", day: "numeric", month: "long" }).format(new Date(d));
  const fmt24 = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: familyTz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(d));
  const fmtTime = (d) => new Intl.DateTimeFormat("en-AU", { timeZone: familyTz, hour: "numeric", minute: "2-digit" }).format(new Date(d)).replace(" ", "").toLowerCase();
  const firstName = (s) => String(s || "").trim().split(/\s+/)[0].toLowerCase();

  async function findPerson(name) {
    if (!name) return null;
    const all = await prisma.familyMember.findMany();
    return all.find((m) => firstName(m.name) === firstName(name)) || null;
  }

  function range(fromArg, toArg, defaultDays, maxDays) {
    const fromYmd = /^\d{4}-\d{2}-\d{2}$/.test(fromArg || "") ? fromArg : todayStr();
    const from = dayStart(fromYmd);
    let to = /^\d{4}-\d{2}-\d{2}$/.test(toArg || "") ? dayStart(toArg) : new Date(from.getTime() + (defaultDays - 1) * DAY);
    if (!to || to < from) to = from;
    if (to - from > (maxDays - 1) * DAY) to = new Date(from.getTime() + (maxDays - 1) * DAY);
    return { from, to: new Date(to.getTime() + DAY - 1) };   // to is the end of that day
  }

  /* Every event (and recurring occurrence) overlapping [from, to]. */
  async function eventsIn(from, to) {
    const rows = await prisma.event.findMany({
      where: {
        cancelled: false,
        OR: [
          { recurrenceRule: null, startsAt: { lte: to }, endsAt: { gte: from } },
          { NOT: { recurrenceRule: null }, startsAt: { lte: to } }
        ]
      },
      include: WITH_VISIBILITY,
      orderBy: { startsAt: "asc" },
      take: 500
    });
    return expandEvents(rows, from, to)
      .filter((e) => new Date(e.startsAt) <= to && new Date(e.endsAt) >= from)
      .sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
  }

  async function getSchedule({ from: f, to: t, person }) {
    const who = person ? await findPerson(person) : null;
    if (person && !who) return `There is nobody called ${person} in this family.`;
    const { from, to } = range(f, t, 1, 31);
    let events = reduceEvents(await eventsIn(from, to));
    if (who) events = events.filter((e) => !e.memberId || e.memberId === who.id);
    if (!events.length) return `Nothing on${who ? ` for ${who.name}` : ""} from ${fmtDay(from)} to ${fmtDay(to)}.`;
    /* Events that are plans carry their task list, so "how's Christmas
       dinner coming along" can be answered from the schedule. */
    const planIds = [...new Set(events.filter((e) => !e.busy).map((e) => e.seriesId || e.id))];
    const planTasks = planIds.length
      ? await prisma.task.findMany({ where: { eventId: { in: planIds } }, include: { member: true }, orderBy: { createdAt: "asc" } })
      : [];
    const planLine = (id) => {
      const ts = planTasks.filter((t) => t.eventId === id);
      if (!ts.length) return "";
      const done = ts.filter((t) => t.status === "DONE").length;
      const open = ts.filter((t) => t.status !== "DONE")
        .map((t) => `[task ${t.id}] ${t.title}${t.member ? ` (${t.member.name})` : ""}`);
      return `\n  Plan: ${done} of ${ts.length} tasks done${open.length ? `. Still to do: ${open.join("; ")}` : ""}`;
    };
    const byDay = new Map();
    for (const e of events) {
      const k = fmtDay(e.startsAt);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(
        `- ${e.busy ? "" : `[event ${e.seriesId || e.id}] `}${e.allDay ? "All day" : `${fmtTime(e.startsAt)}-${fmtTime(e.endsAt)}`}: ${e.title}` +
        `${e.recurrenceRule ? " (repeats)" : ""}` +
        ` (${e.member?.name || "Family"})${e.location ? ` at ${e.location}` : ""}` +
        (e.busy ? "" : planLine(e.seriesId || e.id))
      );
    }
    return [...byDay].map(([day, lines]) => `${day}\n${lines.join("\n")}`).join("\n\n");
  }

  async function findFreeTime({ people, from: f, to: t, min_minutes, day_start, day_end }, me) {
    const names = Array.isArray(people) && people.length ? people : [me.name];
    const who = [];
    for (const n of names) {
      const m = await findPerson(n);
      if (!m) return `There is nobody called ${n} in this family.`;
      who.push(m);
    }
    const ids = new Set(who.map((m) => m.id));
    const { from, to } = range(f, t, 7, 31);
    const minMs = Math.max(15, Number(min_minutes) || 60) * 60000;
    const hm = (s, d) => (/^\d{1,2}:\d{2}$/.test(s || "") ? s : d).split(":").map(Number);
    const [sh, sm] = hm(day_start, "08:00"), [eh, em] = hm(day_end, "21:00");

    // Busy blocks: these people's events and family-wide ones, private included.
    const busy = (await eventsIn(from, to))
      .filter((e) => !e.memberId || ids.has(e.memberId))
      .map((e) => [new Date(e.startsAt).getTime(), new Date(e.endsAt).getTime(), e.allDay]);

    const out = [];
    for (let d = new Date(from); d <= to; d = new Date(d.getTime() + DAY)) {
      const s = new Date(d); s.setHours(sh, sm, 0, 0);
      const e = new Date(d); e.setHours(eh, em, 0, 0);
      const dayFrom = new Date(d); dayFrom.setHours(0, 0, 0, 0);
      const dayTo = new Date(dayFrom.getTime() + DAY);
      const blocks = busy
        .filter(([b0, b1]) => b0 < dayTo.getTime() && b1 > dayFrom.getTime())
        .map(([b0, b1, allDay]) => (allDay ? [dayFrom.getTime(), dayTo.getTime()] : [b0, b1]))
        .sort((a, b) => a[0] - b[0]);
      let cursor = Math.max(s.getTime(), Date.now());   // nothing in the past
      const gaps = [];
      for (const [b0, b1] of blocks) {
        if (b0 > cursor && b0 - cursor >= minMs) gaps.push([cursor, Math.min(b0, e.getTime())]);
        cursor = Math.max(cursor, b1);
        if (cursor >= e.getTime()) break;
      }
      if (e.getTime() - cursor >= minMs) gaps.push([cursor, e.getTime()]);
      const good = gaps.filter(([a, b]) => b - a >= minMs);
      if (good.length) out.push(`${fmtDay(d)}: ${good.map(([a, b]) => `${fmtTime(a)}-${fmtTime(b)}`).join(", ")}`);
    }
    const label = who.map((m) => m.name).join(" and ");
    return out.length
      ? `Times ${label} ${who.length === 2 ? "are both" : who.length > 2 ? "are all" : "is"} free (at least ${Math.round(minMs / 60000)} minutes, ${day_start || "08:00"}-${day_end || "21:00"}):\n${out.join("\n")}`
      : `No free gap of ${Math.round(minMs / 60000)} minutes for ${label} between ${fmtDay(from)} and ${fmtDay(to)}.`;
  }

  async function getTasks({ person, include_done }) {
    const who = person ? await findPerson(person) : null;
    if (person && !who) return `There is nobody called ${person} in this family.`;
    const tasks = await prisma.task.findMany({
      where: {
        ...(include_done ? {} : { status: "OPEN" }), ...(who ? { memberId: who.id } : {}),
        // A plan's tasks and sub-tasks are read with get_plan, not here.
        eventId: null, parentId: null,
        OR: [{ ideaId: null }, { idea: { isPlan: false } }]
      },
      include: { member: true },
      orderBy: [{ status: "asc" }, { dueAt: "asc" }],
      take: 80
    });
    if (!tasks.length) return `No ${include_done ? "" : "open "}tasks${who ? ` for ${who.name}` : ""}.`;
    return tasks.map((t) =>
      `- [task ${t.id}] ${t.status === "DONE" ? "[done] " : ""}${t.title} (${t.member?.name || "unallocated"})` +
      `${t.dueAt ? ` - due ${fmtDay(t.dueAt)}` : t.scheduledFor ? ` - ${fmtDay(t.scheduledFor)} ${fmtTime(t.scheduledFor)}` : ""}`
    ).join("\n");
  }

  async function getFamily(me) {
    const all = await prisma.familyMember.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    return `Asking: ${me.name}. Today is ${fmtDay(new Date())} (${familyTz}).\n` +
      all.map((m) => `- ${m.name}${m.role === "PARENT" ? " (parent)" : ""}`).join("\n");
  }

  const ymd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) ? String(s) : null;
  const hhmm = (s) => /^\d{1,2}:\d{2}$/.test(String(s || "")) ? String(s).padStart(5, "0") : null;
  async function whose(name, me) {
    if (!name) return me;
    if (/^(family|everyone|all|us)$/i.test(String(name).trim())) return null;
    return (await findPerson(name)) || false;
  }

  async function addTask(a, me) {
    const title = String(a.title || "").trim().slice(0, 200);
    if (!title) return "A task needs a title.";
    const member = await whose(a.person, me);
    if (member === false) return `There is nobody called ${a.person} in this family.`;
    const list = await prisma.taskList.findFirst({ where: { name: "Unallocated" } });
    const plan = a.plan ? await findPlanEvent(prisma, a.plan) : null;
    if (a.plan && !plan) return `There is no "${a.plan}" on the calendar to add it to. Add the event first.`;
    const due = ymd(a.due_date), doOn = ymd(a.do_date);
    const task = await prisma.task.create({
      data: {
        title,
        notes: a.notes ? String(a.notes).slice(0, 2000) : null,
        listId: list?.id ?? null,
        memberId: member?.id ?? null,
        dueAt: due ? new Date(`${due}T09:00:00`) : null,
        scheduledFor: doOn ? new Date(`${doOn}T${hhmm(a.do_time) || "09:00"}:00`) : null,
        eventId: plan?.id ?? null
      }
    });
    await notify({
      title: `${task.title} was added to the list`,
      body: `${member ? `For ${member.name}. ` : ""}Added by ${me.name} through ChatGPT.`,
      kind: "CHANGE", authorId: me.id, entity: "TASK", entityId: task.id
    });
    return `Added "${task.title}"${member ? ` for ${member.name}` : ""}${plan ? ` to ${plan.title}` : ""}` +
      `${due ? `, due ${fmtDay(task.dueAt)}` : ""}${doOn ? `, planned ${fmtDay(task.scheduledFor)}` : ""}. The family has been told.`;
  }

  async function addEvent(a, me) {
    const title = String(a.title || "").trim().slice(0, 200);
    const date = ymd(a.date);
    if (!title || !date) return "An event needs a title and a date (YYYY-MM-DD).";
    const member = await whose(a.person, me);
    if (member === false) return `There is nobody called ${a.person} in this family.`;
    const time = hhmm(a.start_time);
    const allDay = !time;
    const startsAt = new Date(`${date}T${time || "00:00"}:00`);
    const minutes = allDay ? 24 * 60 : Math.max(5, Math.min(24 * 60, Number(a.duration_minutes) || 60));
    const calendar =
      (member && await prisma.calendar.findFirst({ where: { memberId: member.id, defaultVisibility: "FULL" }, orderBy: { id: "asc" } })) ||
      await prisma.calendar.findFirst({ where: { memberId: null }, orderBy: { id: "asc" } });
    if (!calendar) return "There is no family calendar to put it on.";
    const event = await prisma.event.create({
      data: {
        title, startsAt, endsAt: new Date(startsAt.getTime() + minutes * 60000), allDay,
        location: a.location ? String(a.location).slice(0, 200) : null,
        memberId: member?.id ?? null, calendarId: calendar.id, timeZone: familyTz
      }
    });
    await notify({
      title: `${event.title} is on for ${whenLabel(event.startsAt, event.allDay)}`,
      body: `${member ? `${member.name}'s. ` : ""}Added by ${me.name} through ChatGPT.`,
      kind: "CHANGE", authorId: me.id, entity: "EVENT", entityId: event.id
    });
    return `Added "${event.title}" on ${fmtDay(event.startsAt)}${allDay ? " (all day)" : ` at ${fmtTime(event.startsAt)}`}` +
      `${member ? ` for ${member.name}` : " for the family"}. The family has been told.`;
  }

  /* The one task meant: by id, or by a title that matches only one. */
  async function findTask(a, { openOnly = true } = {}) {
    if (a.task_id !== undefined && a.task_id !== null && a.task_id !== "") {
      const t = await prisma.task.findUnique({ where: { id: Number(a.task_id) }, include: { member: true } });
      return t ? { task: t } : { error: `There is no task ${a.task_id}.` };
    }
    const needle = String(a.title || "").trim().toLowerCase();
    if (!needle) return { error: "Say which task - its task_id from get_tasks, or its title." };
    const pool = await prisma.task.findMany({ where: openOnly ? { status: "OPEN" } : {}, include: { member: true }, take: 300 });
    const exact = pool.filter((t) => t.title.trim().toLowerCase() === needle);
    const partial = pool.filter((t) => t.title.toLowerCase().includes(needle));
    const hits = exact.length ? exact : partial;
    if (hits.length === 1) return { task: hits[0] };
    if (!hits.length) return { error: `No ${openOnly ? "open " : ""}task matches "${a.title}".` };
    return { error: `More than one task matches: ${hits.slice(0, 5).map((t) => `[task ${t.id}] ${t.title}`).join("; ")}. Which one?` };
  }

  const describe = (t) =>
    `[task ${t.id}] ${t.title} (${t.member?.name || "unallocated"}) - ${t.status === "DONE" ? "done" : "not done"}` +
    `${t.dueAt ? `, due ${fmtDay(t.dueAt)}` : ""}${t.scheduledFor ? `, planned ${fmtDay(t.scheduledFor)} ${fmtTime(t.scheduledFor)}` : ""}`;

  async function completeTask(a, me) {
    const found = await findTask(a, { openOnly: !a.undo });
    if (found.error) return found.error;
    const status = a.undo ? "OPEN" : "DONE";
    const task = await prisma.task.update({
      where: { id: found.task.id },
      data: { status, completedAt: status === "DONE" ? new Date() : null },
      include: { member: true }
    });
    await prisma.activityLog.create({
      data: { action: a.undo ? "task.reopen" : "task.done", entity: "Task", entityId: task.id, memberId: me.id, detail: { via: "chatgpt" } }
    }).catch(() => {});
    // Ticking off your own is your business; someone else's, they should hear about.
    if (task.memberId && task.memberId !== me.id) {
      await notify({
        title: `${task.title} was ${a.undo ? "put back on the list" : "ticked off"}`,
        body: `${task.member?.name || ""}'s. By ${me.name} through ChatGPT.`,
        kind: "CHANGE", authorId: me.id, entity: "TASK", entityId: task.id
      });
    }
    return `${a.undo ? "Put back" : "Done"}: ${describe(task)}`;
  }

  async function updateTask(a, me) {
    const found = await findTask(a, { openOnly: false });
    if (found.error) return found.error;
    const before = found.task;
    const data = {};
    if (a.new_title !== undefined && String(a.new_title).trim()) data.title = String(a.new_title).trim().slice(0, 200);
    if (a.notes !== undefined) data.notes = String(a.notes || "").slice(0, 2000) || null;
    if (a.person !== undefined) {
      if (/^(nobody|no one|none|unallocated)$/i.test(String(a.person).trim())) data.memberId = null;
      else {
        const m = await findPerson(a.person);
        if (!m) return `There is nobody called ${a.person} in this family.`;
        data.memberId = m.id;
      }
    }
    if (a.due_date !== undefined) {
      if (a.due_date === "" || a.due_date === null) data.dueAt = null;
      else if (ymd(a.due_date)) data.dueAt = new Date(`${a.due_date}T09:00:00`);
      else return "due_date must be YYYY-MM-DD, or empty to clear it.";
    }
    if (a.do_date !== undefined) {
      if (a.do_date === "" || a.do_date === null) data.scheduledFor = null;
      else if (ymd(a.do_date)) data.scheduledFor = new Date(`${a.do_date}T${hhmm(a.do_time) || "09:00"}:00`);
      else return "do_date must be YYYY-MM-DD, or empty to clear it.";
    } else if (a.do_time !== undefined && before.scheduledFor && hhmm(a.do_time)) {
      const d = new Intl.DateTimeFormat("en-CA", { timeZone: familyTz }).format(before.scheduledFor);
      data.scheduledFor = new Date(`${d}T${hhmm(a.do_time)}:00`);
    }
    if (!Object.keys(data).length) return "Nothing to change - say what should be different.";
    const task = await prisma.task.update({ where: { id: before.id }, data, include: { member: true } });
    await prisma.activityLog.create({
      data: { action: "task.update", entity: "Task", entityId: task.id, memberId: me.id, detail: { via: "chatgpt", fields: Object.keys(data) } }
    }).catch(() => {});
    const forSomeoneElse = (task.memberId && task.memberId !== me.id) || (before.memberId && before.memberId !== me.id);
    if (forSomeoneElse || "memberId" in data || "scheduledFor" in data) {
      await notify({
        title: `${task.title} was changed`,
        body: `${task.member ? `${task.member.name}'s. ` : ""}By ${me.name} through ChatGPT.`,
        kind: "CHANGE", authorId: me.id, entity: "TASK", entityId: task.id
      });
    }
    return `Changed: ${describe(task)}`;
  }

  async function deleteTask(a, me) {
    if (me.role !== "PARENT") return "Only a parent can delete a task. It can be ticked off instead.";
    const found = await findTask(a, { openOnly: false });
    if (found.error) return found.error;
    const t = found.task;
    await prisma.task.delete({ where: { id: t.id } });
    await prisma.activityLog.create({
      data: { action: "task.delete", entity: "Task", entityId: t.id, memberId: me.id, detail: { via: "chatgpt", title: t.title } }
    }).catch(() => {});
    if (t.memberId && t.memberId !== me.id) {
      await notify({
        title: `${t.title} was taken off the list`,
        body: `${t.member?.name || ""}'s. By ${me.name} through ChatGPT.`,
        kind: "CHANGE", authorId: me.id, entity: "TASK", entityId: t.id
      });
    }
    return `Deleted: ${t.title} (${t.member?.name || "unallocated"}).`;
  }

  /* An event someone may change: details visible to everyone (not busy-only
     or private), by id or a title matching one upcoming event. */
  const visibleOf = (e) => (e.visibility === "FULL" ? (e.calendar?.defaultVisibility || "FULL") : e.visibility);
  async function findEvent(a) {
    if (a.event_id !== undefined && a.event_id !== null && a.event_id !== "") {
      const e = await prisma.event.findUnique({ where: { id: Number(a.event_id) }, include: WITH_VISIBILITY });
      if (!e || e.cancelled) return { error: `There is no event ${a.event_id}.` };
      if (visibleOf(e) !== "FULL") return { error: "That one is private or busy-only, so it can't be changed from here." };
      return { event: e };
    }
    const needle = String(a.title || "").trim().toLowerCase();
    if (!needle) return { error: "Say which event - its event_id from get_schedule, or its name." };
    const now = new Date();
    const pool = (await prisma.event.findMany({
      where: { cancelled: false, OR: [{ endsAt: { gte: new Date(now.getTime() - DAY) } }, { NOT: { recurrenceRule: null } }] },
      include: WITH_VISIBILITY, take: 400
    })).filter((e) => visibleOf(e) === "FULL");
    const exact = pool.filter((e) => e.title.trim().toLowerCase() === needle);
    const hits = exact.length ? exact : pool.filter((e) => e.title.toLowerCase().includes(needle));
    if (hits.length === 1) return { event: hits[0] };
    if (!hits.length) return { error: `No upcoming event matches "${a.title}".` };
    return { error: `More than one event matches: ${hits.slice(0, 5).map((e) => `[event ${e.id}] ${e.title} ${fmtDay(e.startsAt)}`).join("; ")}. Which one?` };
  }
  const eventLine = (e) =>
    `[event ${e.id}] ${e.title} - ${fmtDay(e.startsAt)}${e.allDay ? " (all day)" : ` ${fmtTime(e.startsAt)}-${fmtTime(e.endsAt)}`}` +
    ` (${e.member?.name || "Family"})${e.location ? ` at ${e.location}` : ""}${e.recurrenceRule ? " (repeats)" : ""}`;

  async function updateEvent(a, me) {
    const found = await findEvent(a);
    if (found.error) return found.error;
    const before = found.event;
    const data = {};
    if (a.new_title !== undefined && String(a.new_title).trim()) data.title = String(a.new_title).trim().slice(0, 200);
    if (a.location !== undefined) data.location = String(a.location || "").trim().slice(0, 200) || null;
    if (a.person !== undefined) {
      if (/^(family|everyone|all|nobody)$/i.test(String(a.person).trim())) data.memberId = null;
      else {
        const m = await findPerson(a.person);
        if (!m) return `There is nobody called ${a.person} in this family.`;
        data.memberId = m.id;
      }
    }
    const wantAllDay = /^all ?day$/i.test(String(a.start_time || "").trim());
    if (a.date !== undefined || a.start_time !== undefined || a.duration_minutes !== undefined) {
      if (before.recurrenceRule && a.date !== undefined) return "That event repeats, so its day can't be moved from here - change it in the app.";
      if (a.date !== undefined && !ymd(a.date)) return "date must be YYYY-MM-DD.";
      if (a.start_time !== undefined && !wantAllDay && !hhmm(a.start_time)) return "start_time must be HH:MM, or \"all day\".";
      const day = a.date !== undefined ? a.date : new Intl.DateTimeFormat("en-CA", { timeZone: familyTz }).format(before.startsAt);
      const allDay = wantAllDay ? true : (a.start_time !== undefined ? false : before.allDay);
      const time = allDay ? "00:00" : (hhmm(a.start_time) || fmt24(before.startsAt));
      const oldMins = Math.round((before.endsAt - before.startsAt) / 60000);
      const mins = allDay ? 24 * 60 : Math.max(5, Math.min(24 * 60, Number(a.duration_minutes) || (before.allDay ? 60 : oldMins)));
      data.startsAt = new Date(`${day}T${time}:00`);
      data.endsAt = new Date(data.startsAt.getTime() + mins * 60000);
      data.allDay = allDay;
    }
    if (!Object.keys(data).length) return "Nothing to change - say what should be different.";
    const event = await prisma.event.update({ where: { id: before.id }, data, include: WITH_VISIBILITY });
    await shiftPlanTasks(prisma, before, event);
    await prisma.activityLog.create({
      data: { action: "event.update", entity: "Event", entityId: event.id, memberId: me.id, detail: { via: "chatgpt", fields: Object.keys(data) } }
    }).catch(() => {});
    await notify({
      title: data.startsAt ? `${event.title} moved to ${whenLabel(event.startsAt, event.allDay)}` : `${event.title} was changed`,
      body: `${event.member ? `${event.member.name}'s. ` : ""}By ${me.name} through ChatGPT.`,
      kind: "CHANGE", authorId: me.id, entity: "EVENT", entityId: event.id
    });
    return `Changed: ${eventLine(event)}`;
  }

  async function deleteEvent(a, me) {
    const found = await findEvent(a);
    if (found.error) return found.error;
    const e = found.event;
    if (e.recurrenceRule && a.whole_series !== true) {
      return `${e.title} repeats, so removing it takes away every time it repeats. Check that's what they want, then call again with whole_series: true.`;
    }
    await prisma.event.delete({ where: { id: e.id } });
    await prisma.activityLog.create({
      data: { action: "event.delete", entity: "Event", entityId: e.id, memberId: me.id, detail: { via: "chatgpt", title: e.title } }
    }).catch(() => {});
    await notify({
      title: `${e.title} was removed from the calendar`,
      body: `${e.member ? `${e.member.name}'s. ` : ""}By ${me.name} through ChatGPT.`,
      kind: "CHANGE", authorId: me.id, entity: "EVENT", entityId: e.id
    });
    return `Removed: ${e.title} (${fmtDay(e.startsAt)}${e.recurrenceRule ? ", every time it repeats" : ""}).`;
  }

  async function callTool(name, args, me) {
    if (ideas && name === "get_ideas") return ideas.forConnector(me, args.idea);
    if (ideas && name === "idea_to_tasks") return ideas.connectorToTasks(args.idea, args.tasks, me);
    if (ideas && name === "add_research") return ideas.addResearch(args, me);
    if (ideas && name === "delete_idea") return ideas.deleteForConnector(args, me);
    if (ideas && (name === "save_idea" || name === "update_idea")) {
      const r = await ideas.runTool(name, args, { speaker: me, transcript: null, aboutIdeaId: null });
      /* Jade's wording asks her to "confirm in a few words"; ChatGPT just needs the fact. */
      return String(r.output || "").replace(/ Confirm it.*$/, "");
    }
    if (plans && name === "save_plan") return plans.savePlan(args, me);
    if (plans && name === "get_plan") return plans.getPlanText(args, me);
    if (plans && name === "add_to_plan") return plans.addToPlan(args, me);
    if (plans && name === "schedule_plan") return plans.schedulePlanText(args, me);
    if (name === "delete_task") return deleteTask(args, me);
    if (name === "update_event") return updateEvent(args, me);
    if (name === "delete_event") return deleteEvent(args, me);
    if (name === "complete_task") return completeTask(args, me);
    if (name === "update_task") return updateTask(args, me);
    if (name === "add_task") return addTask(args, me);
    if (name === "add_event") return addEvent(args, me);
    if (name === "get_schedule") return getSchedule(args);
    if (name === "find_free_time") return findFreeTime(args, me);
    if (name === "get_tasks") return getTasks(args);
    if (name === "get_family") return getFamily(me);
    return null;
  }

  async function handle(msg, me) {
    const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
    if (msg.id === undefined) return null;   // a notification: nothing to say back

    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "family-command-centre", title: "Family Command Centre", version: "0.1.0" },
          instructions:
            `You are connected to the family's own app as ${me.name}. You can see the calendar, tasks ` +
            "and family, find free time, and add, change, tick off and delete tasks and calendar events " +
            "(deleting tasks is for parents only). A calendar event can hold its own tasks (a plan) - pass plan " +
            "to add_task. For anything bigger, save_plan saves a whole plan at once - the plan, its tasks and sub-tasks under " +
            "each task, three levels and no deeper; get_plan reads one back, add_to_plan adds to one. The person also has Workspaces (called Ideas before - the same thing): save_idea starts one, " +
            "get_ideas looks back and says which one is open in the app, update_idea adds to one, add_research saves research " +
            "findings to one as you go (short dot points by default, Markdown, only what is new), and delete_idea removes one " +
            "after a clear yes. Use get_tasks or get_schedule to find an item's number " +
            "before changing it. Confirm the details with the person before changing anything, and get a " +
            "clear yes before deleting. " +
            `Dates are in the family's time zone (${familyTz}); today is ${todayStr()}.`
        });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools: ALL_TOOLS });
      case "tools/call": {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        console.log(JSON.stringify({ event: "mcp.tool", member: me.name, name }));
        try {
          const text = await callTool(name, args, me);
          if (text === null) return fail(-32602, `Unknown tool: ${name}`);
          return reply({ content: [{ type: "text", text }] });
        } catch (e) {
          console.error("MCP tool failed:", e?.message || e);
          return reply({ content: [{ type: "text", text: "That could not be looked up just now." }], isError: true });
        }
      }
      default: return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  async function route(req, res) {
    const me = await personFromKey(req.params.key);
    if (!me) return res.status(404).json({ error: "Not found" });
    if (req.method !== "POST") return res.status(405).set("Allow", "POST").json({ error: "POST only" });
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(m, me)))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const out = await handle(body, me);
    return out ? res.json(out) : res.status(202).end();
  }

  /* For Settings: the signed-in person's own link. */
  function link(req, res) {
    res.json({ url: `${req.protocol}://${req.get("host")}/mcp/${keyFor(req.me.id)}` });
  }

  return { route, link };
}
