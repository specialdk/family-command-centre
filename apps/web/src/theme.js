/* Look-and-feel switch. Clean is the default (from 15 Dec 2026). Open the
   address once with ?theme=... to change it on that device; the choice is
   remembered there.
     ?theme=clean    - white, quiet, one blue accent (default)
     ?theme=colour   - clean plus Rhian's colour pass (17 Dec 2026): items in
                       each person's colour, coloured sidebar icons
     ?theme=classic  - the original look
   "colour" is layered on top of "clean", so it switches both classes on. */
const KEY = "fcc-theme";
const THEMES = ["clean", "colour", "classic"];
let theme = "clean";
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
