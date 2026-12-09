/* Where the phone is, for "near me" questions - only while the assistant is
   open, only with the person's permission, rounded to about 100 metres
   before it leaves the phone, and never stored. A web app cannot track
   anyone in the background, and this one does not try. If location is off
   or refused, the assistant uses the home area from Settings instead. */
let last = null;      // { lat, lng, at }
let asking = null;

export function locate() {
  if (typeof navigator === "undefined" || !("geolocation" in navigator)) return Promise.resolve(null);
  if (asking) return asking;
  asking = new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => { last = { lat: p.coords.latitude, lng: p.coords.longitude, at: Date.now() }; asking = null; resolve(last); },
      () => { asking = null; resolve(null); },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 5 * 60 * 1000 }
    );
  });
  return asking;
}

const round = (n) => Math.round(n * 1000) / 1000;

/* The latest fix, if it is recent enough to mean "here". */
export function lastWhere() {
  if (!last || Date.now() - last.at > 15 * 60 * 1000) return null;
  return { lat: round(last.lat), lng: round(last.lng) };
}

/* Ask, but never hold the conversation up for long: the first time, the
   phone's permission prompt may still be on screen. */
export async function whereSoon(ms = 2000) {
  await Promise.race([locate(), new Promise((r) => setTimeout(r, ms))]);
  return lastWhere();
}
