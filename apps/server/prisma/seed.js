import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { STARTER_RECIPES } from "./recipes-starter.js";

const prisma = new PrismaClient();

// Dates are relative to the run, so a freshly seeded database always looks
// like "this week" rather than whenever the seed was written.
//
// The seed runs on Railway, where the server clock is UTC, but the family
// lives in Adelaide. Using setHours() here would record the server's idea of
// "6:30pm", which renders ten and a half hours out in an Adelaide browser.
// So wall-clock times are resolved against the family's zone explicitly.
const DAY = 86400000;
const FAMILY_TZ = process.env.FAMILY_TIMEZONE || "Australia/Adelaide";

/// How far `tz` is from UTC at a given instant, in ms. Handles daylight saving,
/// which Adelaide observes, so a hardcoded +10:30 would be wrong half the year.
function zoneOffsetMs(instant, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(instant).reduce((a, p) => (a[p.type] = p.value, a), {});
  const asUtc = Date.UTC(
    parts.year, parts.month - 1, parts.day,
    parts.hour === "24" ? 0 : Number(parts.hour), parts.minute, parts.second
  );
  return asUtc - instant.getTime();
}

/// `days` from today, at `hour`:`min` as a clock on the wall in Adelaide.
const at = (days, hour, min = 0) => {
  const target = new Date(Date.now() + days * DAY);
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", {
    timeZone: FAMILY_TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(target).split("-").map(Number);

  // Resolve twice: the offset itself depends on the instant we land on, which
  // matters on the two days a year the clocks move.
  let utc = Date.UTC(y, m - 1, d, hour, min);
  for (let i = 0; i < 2; i++) {
    utc = Date.UTC(y, m - 1, d, hour, min) - zoneOffsetMs(new Date(utc), FAMILY_TZ);
  }
  return new Date(utc);
};

/* Which family this deployment is for. The same code runs more than one
   copy of the app (Rhian's family, and DK and Karolyn's), each with its own
   Railway service and its own database. FAMILY_PROFILE only decides who is
   created on the very first run - after that, Settings owns the family.
   Unset means Rhian's family, so his deployment never needs to know. */
const PROFILE = (process.env.FAMILY_PROFILE || "oliver").toLowerCase();

const OLIVER_PEOPLE = [
  { name: "Rhian",    initials: "RO", role: "PARENT", colorKey: "rhian",    sortOrder: 1, canSignIn: true },
  { name: "Danielle", initials: "DO", role: "PARENT", colorKey: "danielle", sortOrder: 2, canSignIn: true },
  { name: "Lachie",   initials: "LO", role: "CHILD",  colorKey: "lachie",   sortOrder: 3 },
  { name: "Jack",     initials: "JO", role: "CHILD",  colorKey: "jack",     sortOrder: 4 },
  { name: "Maddie",   initials: "MO", role: "CHILD",  colorKey: "maddie",   sortOrder: 5 }
];

/* colorKey is a palette slot, not a name: "rhian" is the blue, "danielle"
   the pink. Reusing the existing slots means every colour rule in the
   stylesheet works for this family with no new CSS. */
const DK_PEOPLE = [
  { name: "Duane",    initials: "DK", role: "PARENT", colorKey: "rhian",    sortOrder: 1, canSignIn: true },
  { name: "Karolyn",  initials: "KL", role: "PARENT", colorKey: "danielle", sortOrder: 2, canSignIn: true }
];

const PROFILES = {
  oliver: { people: OLIVER_PEOPLE, sayAs: { Rhian: "Ryan", Danielle: "Dan-eel" }, demo: true },
  dk:     { people: DK_PEOPLE,     sayAs: {},                                    demo: false }
};
const FAMILY = PROFILES[PROFILE];
if (!FAMILY) throw new Error(`Unknown FAMILY_PROFILE "${PROFILE}" - expected one of: ${Object.keys(PROFILES).join(", ")}`);
const PEOPLE = FAMILY.people;

const LISTS = ["Family", "Home", "School", "Work", "Unallocated"];

async function main() {
  /* Demo events, tasks and shopping only ever go into a brand-new database.
     The family now uses this for real: "Clear list" on an empty shopping
     list must not bring the demo groceries back on the next deploy. */
  const firstRun = (await prisma.familyMember.count()) === 0;
  // Demo events, tasks and groceries name Rhian's children; another family
  // starts with an empty calendar and task list instead.
  const demo = firstRun && FAMILY.demo;

  // --- people: created once; Settings owns them after that ---------------
  for (const p of PEOPLE) {
    await prisma.familyMember.upsert({ where: { name: p.name }, update: {}, create: p });
  }

  /* How the names are said, for speech only. Seeded once and never
     overwritten: this seed runs on every deploy, and the family can edit
     these on the Family page. Writing them unconditionally would quietly
     undo their corrections the next time anything shipped. */
  const SAY_AS = FAMILY.sayAs;
  for (const [name, say] of Object.entries(SAY_AS)) {
    await prisma.familyMember.updateMany({
      where: { name, pronunciation: null },
      data: { pronunciation: say }
    });
  }
  const members = await prisma.familyMember.findMany();
  const by = Object.fromEntries(members.map((m) => [m.name, m.id]));

  // --- task lists --------------------------------------------------------
  for (const [i, name] of LISTS.entries()) {
    const existing = await prisma.taskList.findFirst({ where: { name, source: "LOCAL" } });
    if (!existing) await prisma.taskList.create({ data: { name, sortOrder: i } });
  }
  const lists = await prisma.taskList.findMany();
  const list = Object.fromEntries(lists.map((l) => [l.name, l.id]));

  // --- calendars ---------------------------------------------------------
  const CALENDARS = PROFILE === "dk" ? [
    { name: "Family",         memberId: null,          color: "family",   defaultVisibility: "FULL" },
    { name: "Duane",          memberId: by.Duane,      color: "rhian",    defaultVisibility: "FULL" },
    { name: "Karolyn",        memberId: by.Karolyn,    color: "danielle", defaultVisibility: "FULL" }
  ] : [
    { name: "Family",         memberId: null,       color: "family",   defaultVisibility: "FULL" },
    { name: "Rhian",          memberId: by.Rhian,   color: "rhian",    defaultVisibility: "FULL" },
    // Work events sync in but show only as "Busy - Rhian".
    { name: "Rhian · Work",   memberId: by.Rhian,   color: "rhian",    defaultVisibility: "BUSY" },
    { name: "Danielle",       memberId: by.Danielle, color: "danielle", defaultVisibility: "FULL" }
  ];
  for (const c of CALENDARS) {
    const existing = await prisma.calendar.findFirst({ where: { name: c.name, source: "LOCAL" } });
    if (!existing) await prisma.calendar.create({ data: c });
  }
  const cals = await prisma.calendar.findMany();
  const cal = Object.fromEntries(cals.map((c) => [c.name, c.id]));

  // --- events: only when empty, so real entries are never trampled -------
  if (demo && (await prisma.event.count()) === 0) {
    await prisma.event.createMany({
      data: [
        { calendarId: cal.Family, memberId: by.Lachie, title: "Lachie's match",
          location: "Glenunga Oval", timeZone: FAMILY_TZ, startsAt: at(0, 10, 30), endsAt: at(0, 12) },
        { calendarId: cal.Family, memberId: null, title: "Family dinner",
          location: "Home", timeZone: FAMILY_TZ, startsAt: at(0, 18, 30), endsAt: at(0, 20) },
        { calendarId: cal["Rhian · Work"], memberId: by.Rhian, title: "Client review",
          timeZone: FAMILY_TZ, startsAt: at(1, 9), endsAt: at(1, 10, 30), visibility: "BUSY" },
        { calendarId: cal.Danielle, memberId: by.Maddie, title: "Dentist — Maddie",
          location: "Burnside", timeZone: FAMILY_TZ, startsAt: at(1, 14), endsAt: at(1, 15) },
        { calendarId: cal.Family, memberId: by.Jack, title: "Jack — learner driver practice",
          timeZone: FAMILY_TZ, startsAt: at(2, 16), endsAt: at(2, 17) },
        { calendarId: cal.Family, memberId: null, title: "School term break begins",
          timeZone: FAMILY_TZ, startsAt: at(5, 0), endsAt: at(5, 23, 59), allDay: true },
        // A weekly series. The RRULE is stored; instances expand at read time.
        { calendarId: cal.Family, memberId: by.Danielle, title: "Netball training",
          location: "Burnside Stadium", timeZone: FAMILY_TZ, startsAt: at(3, 17), endsAt: at(3, 18, 30),
          recurrenceRule: "FREQ=WEEKLY;BYDAY=TU" }
      ]
    });
  }

  // --- tasks and routines ------------------------------------------------
  if (demo && (await prisma.task.count()) === 0) {
    await prisma.task.createMany({
      data: [
        { title: "Allocate times for Jack's learner-driver practice", listId: list.Family, memberId: by.Rhian },
        { title: "Create a dinner recipe list, including quantities", listId: list.Home, memberId: by.Rhian, dueAt: at(2, 18) },
        { title: "Organise the passport", listId: list.Family, memberId: by.Rhian, needsHelp: true },
        { title: "Confirm university timetable", listId: list.School, memberId: by.Maddie, dueAt: at(1, 12) },
        { title: "Clean up the bottom shed", listId: list.Home, memberId: by.Rhian, scheduledFor: at(1, 9), durationMins: 90 },
        { title: "Someone needs to pick up the dry cleaning", listId: list.Unallocated },
        { title: "Design a digital filing system for scanned documents", listId: list.Work, memberId: by.Rhian },
        { title: "Order groceries", listId: list.Home, memberId: by.Danielle, status: "DONE", completedAt: at(-1, 17) },

        // Routines — what used to be the Chore model.
        { title: "Put school clothes out", kind: "CHORE", listId: list.Home, memberId: by.Lachie,
          recurrenceRule: "FREQ=DAILY", scheduledFor: at(0, 19, 30) },
        { title: "Feed the dogs", kind: "CHORE", listId: list.Home, memberId: by.Jack,
          recurrenceRule: "FREQ=DAILY", scheduledFor: at(0, 18) },
        { title: "Put the bins out", kind: "CHORE", listId: list.Home, memberId: by.Lachie,
          recurrenceRule: "FREQ=WEEKLY;BYDAY=SU", scheduledFor: at(2, 19) },
        { title: "Put washing in the laundry", kind: "CHORE", listId: list.Home, memberId: by.Maddie,
          recurrenceRule: "FREQ=DAILY", status: "DONE", completedAt: at(0, 7) },
        { title: "Allocate next week's recurring family tasks", kind: "ROUTINE", listId: list.Family,
          memberId: by.Rhian, recurrenceRule: "FREQ=WEEKLY;BYDAY=SU", scheduledFor: at(2, 17) }
      ]
    });
  }

  // --- shopping ----------------------------------------------------------
  if (demo && (await prisma.shoppingItem.count()) === 0) {
    await prisma.shoppingItem.createMany({
      data: [
        { name: "Milk",          quantity: "2 × 2L",      store: "ALDI",   addedById: by.Danielle, position: 1 },
        { name: "Bread",         quantity: "2 loaves",    store: "ALDI",   addedById: by.Danielle, position: 2 },
        { name: "Bananas",       quantity: "1 bunch",     store: "ALDI",   addedById: by.Rhian,    position: 3 },
        { name: "Chicken stock", quantity: "1 × 1L carton", store: "Coles", addedById: by.Rhian,   position: 4 },
        { name: "Olive oil spray",                        store: "Coles",  addedById: by.Rhian,    position: 5 },
        { name: "Dog food",      quantity: "bulk",        store: "Drakes", addedById: by.Jack,     position: 6 },
        { name: "Dishwasher tablets", quantity: "1 box",  store: "ALDI",   addedById: by.Danielle, position: 7, checked: true }
      ]
    });
  }

  // Meals: no demo dinners any more - the plan is built from the recipe book.

  // --- starter recipes ---------------------------------------------------
  // Added by title, so new ones in the file arrive on the next deploy and
  // nothing the family has changed or rated is ever overwritten.
  for (const r of STARTER_RECIPES) {
    const exists = await prisma.recipe.findFirst({ where: { title: r.t, source: "STARTER" } });
    if (exists) continue;
    await prisma.recipe.create({
      data: {
        title: r.t, summary: r.s, source: "STARTER", serves: 4,
        prepMins: r.p ?? null, cookMins: r.c ?? null,
        glutenFree: !!r.gf, vegetarian: !!r.v, tags: r.tags || [],
        ingredients: r.i.map(([qty, item, aisle]) => ({ qty, item, aisle })),
        method: r.m
      }
    });
  }

  const counts = {
    members: await prisma.familyMember.count(),
    calendars: await prisma.calendar.count(),
    events: await prisma.event.count(),
    taskLists: await prisma.taskList.count(),
    tasks: await prisma.task.count(),
    shopping: await prisma.shoppingItem.count(),
    meals: await prisma.meal.count(),
    recipes: await prisma.recipe.count()
  };
  console.log("seed complete:", JSON.stringify(counts));
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1);
  });
