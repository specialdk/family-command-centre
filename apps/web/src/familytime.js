/* Family time - every screen shows the FAMILY's clock, not the device's.

   The server stores times in UTC and works in the family's time zone
   (FAMILY_TIMEZONE: Adelaide for the Olivers, Brisbane for DK's copy). The
   screens used to turn those UTC times into days using the DEVICE's zone, so
   someone in Cairns looking at Adelaide's family saw an all-day event (midnight
   Adelaide = 11:30 pm the night before in Queensland) on the wrong day.

   Rather than touch the hundred-odd places that do date maths, this works at
   the edge, in api():
     - fromServer: every UTC timestamp coming in is shifted so that the
       device's local clock READS the family's wall-clock time.
     - toServer:   every UTC timestamp going out is shifted back.
   When the device is already in the family's zone (the usual case) both are a
   no-op. Known limit: "now" (today's highlight, overdue) still uses the device
   clock, so it can be out by the zone difference for that short window.
   The server sends its zone in the X-Family-TZ header. */

let TZ = null;
let fmt = null;
let same = true;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;

/* Minutes the family's zone is ahead of UTC at instant ms. */
function familyOffset(ms) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}
/* Minutes the device's zone is ahead of UTC at instant ms. */
const deviceOffset = (ms) => -new Date(ms).getTimezoneOffset();

export function setFamilyTz(tz) {
  if (!tz || tz === TZ) return;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
    });
    TZ = tz;
    /* Same zone as the device in both summer and winter: nothing to do. */
    const jan = Date.UTC(2026, 0, 15), jul = Date.UTC(2026, 6, 15);
    same = familyOffset(jan) === deviceOffset(jan) && familyOffset(jul) === deviceOffset(jul);
  } catch {
    TZ = null; fmt = null; same = true;
  }
}

/* True UTC instant -> instant whose local reading is the family's wall clock. */
function toWall(ms) {
  const shifted = ms + (familyOffset(ms) - deviceOffset(ms)) * 60000;
  return ms + (familyOffset(ms) - deviceOffset(shifted)) * 60000;
}
/* The reverse: local reading meant as family wall clock -> true UTC instant. */
function fromWall(ms) {
  let utc = ms - (familyOffset(ms) - deviceOffset(ms)) * 60000;
  utc = ms - (familyOffset(utc) - deviceOffset(ms)) * 60000;
  return utc;
}

function walk(v, f) {
  if (typeof v === "string") return ISO.test(v) ? new Date(f(Date.parse(v))).toISOString() : v;
  if (Array.isArray(v)) return v.map((x) => walk(x, f));
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = walk(v[k], f);
    return out;
  }
  return v;
}

export const fromServer = (data) => (same || !TZ ? data : walk(data, toWall));
export const toServer = (data) => (same || !TZ ? data : walk(data, fromWall));

/* For a JSON request body (string). Leaves anything else alone. */
export function bodyToServer(body) {
  if (same || !TZ || typeof body !== "string") return body;
  try { return JSON.stringify(toServer(JSON.parse(body))); } catch { return body; }
}

export const familyTz = () => TZ;
