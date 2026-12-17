/* Whose colour an item takes. Same rule as the calendar: the member's
   colorKey (or name) if it is one of the family colours in styles.css,
   otherwise the shared "family" colour. Used as data-person="..." so the
   colour theme (theme-colour.css) can tint rows, cards and chips; the
   attribute does nothing in the other themes. */
export const PEOPLE = ["rhian", "danielle", "lachie", "jack", "maddie"];
export const personKey = (m) => {
  const k = String(m?.colorKey || m?.name || "").toLowerCase();
  return PEOPLE.includes(k) ? k : "family";
};
