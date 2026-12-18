/* Look-and-feel switch. Colour is the default (from 18 Dec 2026). Open the
   address once with ?theme=... to change it on that device; the choice is
   remembered there.
     ?theme=colour   - clean plus Rhian's colour pass: items in each person's
                       colour, coloured sidebar icons (default)
     ?theme=clean    - white, quiet, one blue accent
     ?theme=classic  - the original look
   "colour" is layered on top of "clean", so it switches both classes on. */
const KEY = "fcc-theme";
const THEMES = ["clean", "colour", "classic"];
let theme = "colour";
try {
  const asked = new URLSearchParams(location.search).get("theme");
  if (THEMES.includes(asked)) localStorage.setItem(KEY, asked);
  const saved = localStorage.getItem(KEY);
  if (THEMES.includes(saved)) theme = saved;
} catch {
  /* storage blocked: use the default */
}
const root = document.documentElement.classList;
if (theme !== "classic") root.add("theme-clean");
if (theme === "colour") root.add("theme-colour");
