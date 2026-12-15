/* Look-and-feel switch. Clean is the default (from 15 Dec 2026). To see the
   old look on one device, open the address once with ?theme=classic; to go
   back, ?theme=clean. The choice is remembered on that device. */
const KEY = "fcc-theme";
try {
  const asked = new URLSearchParams(location.search).get("theme");
  if (asked === "clean" || asked === "classic") localStorage.setItem(KEY, asked);
  if (localStorage.getItem(KEY) !== "classic") document.documentElement.classList.add("theme-clean");
} catch {
  /* storage blocked: use the default */
  document.documentElement.classList.add("theme-clean");
}
