/* Look-and-feel switch (desktop). Add ?theme=clean or ?theme=classic to the
   address once; the choice is remembered on this device. Default: classic. */
const KEY = "fcc-theme";
try {
  const asked = new URLSearchParams(location.search).get("theme");
  if (asked === "clean" || asked === "classic") localStorage.setItem(KEY, asked);
  if (localStorage.getItem(KEY) === "clean") document.documentElement.classList.add("theme-clean");
} catch {
  /* storage blocked: stay on classic */
}
