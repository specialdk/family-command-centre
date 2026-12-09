/* Listening and speaking, in the browser.

   Claude has no speech-to-speech API, so this is speech → text → Claude →
   speech. The pause in the middle is real and cannot be engineered away
   here; what can be done is to make the waiting visible, which is what the
   orb's listening state and the thinking line are for.

   Both halves are the browser's own: SpeechRecognition for listening and
   speechSynthesis for speaking. No vendor, no key, no per-minute cost. The
   price is uneven support, so `supported` is checked rather than assumed and
   the orb simply does not offer itself where it would not work. */

const Recognition =
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition || null
    : null;

export const canListen = !!Recognition;
export const canSpeak =
  typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined";

/* Safari will not speak unless the first utterance happens inside a real
   user gesture. A reply arrives long after the tap that asked for it, so the
   tap primes the engine with silence and everything after it is allowed. */
let primed = false;
export function primeSpeech() {
  if (!canSpeak || primed) return;
  try {
    const silence = new SpeechSynthesisUtterance("");
    silence.volume = 0;
    window.speechSynthesis.speak(silence);
    primed = true;
  } catch { /* not fatal: it just means the first reply may stay silent */ }
}

/* An English speech engine reads the letters: Rhian comes out "Ree-ann" and
   Danielle "Dan-ee-ell". Neither is anyone's name. Each family member can
   record how theirs is said and it is swapped in here, in the spoken text
   only - the screen always shows the real spelling.

   Longest first, so "Anne-Marie" is not half-replaced by a rule for "Anne",
   and word-bounded, so a name inside another word is left alone. The
   boundary sits before an apostrophe, which keeps "Rhian's" working. */
export function sayAs(text, pronunciations) {
  let out = String(text || "");
  if (!pronunciations) return out;
  const pairs = Object.entries(pronunciations)
    .filter(([name, say]) => name && say && name.toLowerCase() !== String(say).toLowerCase())
    .sort((a, b) => b[0].length - a[0].length);
  for (const [name, say] of pairs) {
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    /* Not \b: that only knows ASCII letters, so a name beginning with ŋ -
       Yolŋu names, among others - would never match, and a name ending in a
       full stop would never match either. A letter-or-number test on each
       side, with the preceding character captured rather than looked behind,
       because lookbehind is still missing on older iOS. */
    const edge = "[\\p{L}\\p{N}]";
    out = out.replace(
      new RegExp(`(^|(?!${edge}).)(${safe})(?!${edge})`, "giu"),
      (_m, before) => before + say
    );
  }
  return out;
}

/* The other way round, for anything written down: Jade speaks "Ryan" and
   her transcript comes back spelt that way, but the screen and the saved
   record should say Rhian. */
export function writtenAs(text, pronunciations) {
  if (!pronunciations) return String(text || "");
  return sayAs(text, Object.fromEntries(Object.entries(pronunciations).map(([name, say]) => [say, name])));
}

const DAYS = { Mon:"Monday", Tue:"Tuesday", Wed:"Wednesday", Thu:"Thursday",
               Fri:"Friday", Sat:"Saturday", Sun:"Sunday" };
const MONTHS = { Jan:"January", Feb:"February", Mar:"March", Apr:"April",
                 Jun:"June", Jul:"July", Aug:"August", Sep:"September",
                 Sept:"September", Oct:"October", Nov:"November", Dec:"December" };

/* "Thu, 13 Nov" is right on a screen and wrong in the ear - engines read Thu
   as "thoo". Spoken dates are said in full.

   Both patterns are anchored to where a date actually sits rather than to
   the bare word, because "Sun", "Sat", "Wed" and "Mar" are all ordinary
   English and a family app that says "the Sunday is out" has swapped one
   embarrassment for another. A weekday here is always followed by a comma,
   and a month always follows a day number. */
export function expandDates(text) {
  return String(text || "")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?=,)/g, (m) => DAYS[m] || m)
    .replace(/(\d\s+)(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\b/g,
             (_m, day, mon) => day + (MONTHS[mon] || mon));
}

/* The Web Speech API does not tell you a voice's gender, so the only way to
   pick one is by name. These are the female English voices the major
   platforms actually ship, best match first: Australian before British
   before American, because the family is Australian and a voice saying
   "Burnside" in an American accent is its own small irritation.

   Everything here is a preference, not a requirement. A device with none of
   them falls back to any English voice and then to the browser default,
   which is the right behaviour - a missing voice should mean a different
   accent, never silence. */
const FEMALE_VOICES = [
  "Karen",                       // macOS / iOS en-AU
  "Catherine", "Google Australian English",
  "Microsoft Natasha", "Microsoft Hayley",
  "Serena", "Fiona", "Moira", "Tessa",
  "Google UK English Female", "Microsoft Libby", "Microsoft Sonia",
  "Samantha", "Victoria", "Allison", "Ava",
  "Google US English", "Microsoft Zira", "Microsoft Aria", "Microsoft Jenny"
];

/* The same idea for an assistant whose person chose a male voice (Cedar,
   Ash...), so the fallback does not swap Job for a woman's voice. */
const MALE_VOICES = [
  "Lee",                         // macOS / iOS en-AU
  "Google Australian English Male", "Microsoft James", "Microsoft William",
  "Daniel", "Oliver", "Arthur", "Google UK English Male", "Microsoft Ryan", "Microsoft George",
  "Aaron", "Alex", "Fred", "Tom", "Evan", "Nathan",
  "Microsoft Guy", "Microsoft David", "Microsoft Mark", "Microsoft Andrew"
];

let chosenVoice = null;
let wantMale = false;

/* Called with the signed-in person's choice. Only re-picks when it changes. */
export function setSpeechStyle(male) {
  if (wantMale === !!male) return;
  wantMale = !!male;
  chosenVoice = pickVoice();
}

export function pickVoice() {
  if (!canSpeak) return null;
  let voices = [];
  try { voices = window.speechSynthesis.getVoices() || []; } catch { return null; }
  if (!voices.length) return null;             // not loaded yet; try again later

  const english = voices.filter((v) => /^en\b|^en[-_]/i.test(v.lang || ""));
  const pool = english.length ? english : voices;

  for (const want of (wantMale ? MALE_VOICES : FEMALE_VOICES)) {
    const hit = pool.find((v) => (v.name || "").toLowerCase().includes(want.toLowerCase()));
    if (hit) return hit;
  }
  /* Nothing recognised. Some engines put it in the name anyway. */
  const named = pool.find((v) => (wantMale ? /\bmale\b|\bman\b/i : /female|woman/i).test(v.name || ""));
  return named || pool.find((v) => /^en[-_]AU/i.test(v.lang || "")) || pool[0] || null;
}

/* getVoices() is empty until the engine has loaded them, which on Chrome
   happens after a `voiceschanged` event rather than before first use. */
if (canSpeak) {
  try {
    chosenVoice = pickVoice();
    window.speechSynthesis.addEventListener?.("voiceschanged", () => { chosenVoice = pickVoice(); });
  } catch { /* leave it to the default voice */ }
}

export const currentVoiceName = () => chosenVoice?.name || null;

export function speak(text, { onDone, pronunciations } = {}) {
  if (!canSpeak || !text) return onDone?.();
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(sayAs(expandDates(text), pronunciations));
    if (!chosenVoice) chosenVoice = pickVoice();
    if (chosenVoice) u.voice = chosenVoice;
    u.lang = chosenVoice?.lang || "en-AU";
    u.rate = 1.02;
    u.onend = () => onDone?.();
    u.onerror = () => onDone?.();
    window.speechSynthesis.speak(u);
  } catch { onDone?.(); }
}

export function stopSpeaking() {
  if (!canSpeak) return;
  try { window.speechSynthesis.cancel(); } catch { /* nothing to stop */ }
}

/* One utterance at a time, not a running transcript: a family asks a
   question and waits for an answer. Interim results are passed up only so
   the screen can show the words arriving - the final one is what is sent. */
export function listen({ onInterim, onResult, onEnd, onError }) {
  if (!Recognition) return () => {};

  const rec = new Recognition();
  rec.lang = "en-AU";
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let finalText = "";

  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const chunk = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += chunk;
      else interim += chunk;
    }
    if (interim) onInterim?.(interim.trim());
    if (finalText) onInterim?.(finalText.trim());
  };

  rec.onerror = (e) => {
    /* "no-speech" and "aborted" are ordinary - someone pressed the orb and
       changed their mind. Only the rest are worth telling anyone about. */
    const quiet = e.error === "no-speech" || e.error === "aborted";
    onError?.(
      quiet ? null
      : e.error === "not-allowed" ? "The microphone is blocked for this site."
      : e.error === "network" ? "Listening needs a connection."
      : "That didn't come through."
    );
  };

  rec.onend = () => {
    const said = finalText.trim();
    if (said) onResult?.(said);
    onEnd?.();
  };

  try { rec.start(); } catch { onEnd?.(); }
  return () => { try { rec.abort(); } catch { /* already stopped */ } };
}
