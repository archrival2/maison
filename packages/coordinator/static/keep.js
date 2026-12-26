// Redraws that keep what the user is doing (dashboard item 1). A page builds its section afresh as before and hands
// the new nodes to patch(), which changes the elements already on the page to match: rows and cards are matched by
// their data-key (a worker, job, schedule or session id), others by position. So an open panel stays open, focus
// stays where it was, a field being typed in keeps its text, and a section whose text is being selected is left
// alone until the selection ends. Panels made with remember() also stay open across a reload (localStorage).

/** Storage can be unavailable (private windows, sandboxed pages): never let that break a page. */
export const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

/**
 * An event handler that follows the element through patches: the element kept on the page runs the handler of the
 * latest build (with its latest data), not the one it was first built with. So a handler reads and changes the
 * element through the event (e.currentTarget), never through a variable from its build: that one is a detached copy.
 */
export function on(node, type, fn) {
  node.__on ??= {};
  if (!node.__on[type]) node.addEventListener(type, (e) => node.__on[type]?.(e));
  node.__on[type] = fn;
  return node;
}

/** An element; onclick, onchange and so on follow it through redraws (keep.js). */
export function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith("on")) on(e, k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat(3).filter((x) => x !== null && x !== undefined && x !== false));
  return e;
}

const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute("data-key") : null);
const sameKind = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || (a.namespaceURI === b.namespaceURI && a.tagName === b.tagName && keyOf(a) === keyOf(b)));
const FIELD = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/** Text is selected inside `node` (copying an error, a command): it isn't redrawn until the selection ends. */
export function selecting(node) {
  const s = typeof getSelection === "function" ? getSelection() : null;
  return !!s && !s.isCollapsed && s.rangeCount > 0 && (node.contains(s.anchorNode) || node.contains(s.focusNode));
}

/** Make `parent`'s children match `kids` (nodes or strings), keeping the elements that are already there. */
export function patch(parent, ...kids) {
  if (selecting(parent)) return parent;
  if (parent.firstChild && aiming()) return noteMoves(), parent;
  patchChildren(parent, kids.flat().filter((k) => k != null && k !== false).map((k) => (typeof k === "string" ? document.createTextNode(k) : k)));
  noteMoves();
  return parent;
}

// ---------- buttons that act at once ----------
// A button marked data-acts does something at once to the row it is on: approve, allow, cancel. Rows come and go while
// the person aims at it. So nothing is redrawn while the mouse is on such a button, and a click on one that came or
// moved there less than a second ago does nothing: the second half of a double click, whose first half took a row away.
const STILL_MS = 1000;
/** A mouse left lying on a button doesn't stop the page for longer than this. */
const AIMING_MS = 5000;
const places = new WeakMap();
let mouseAt = 0;
let pressed;

const aiming = () => typeof document !== "undefined" && Date.now() - mouseAt < AIMING_MS && [...document.querySelectorAll("[data-acts]:hover")].some((b) => b !== pressed);

/** Remember where each of these buttons is on the page, and since when. */
function noteMoves() {
  for (const b of document.querySelectorAll("[data-acts]")) {
    const r = b.getBoundingClientRect();
    const at = `${Math.round(r.left + scrollX)} ${Math.round(r.top + scrollY)}`;
    if (places.get(b)?.at !== at) places.set(b, { at, since: Date.now() });
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("pointermove", (e) => e.pointerType === "mouse" && (mouseAt = Date.now()), { passive: true });
  globalThis.addEventListener?.("resize", noteMoves);
  document.addEventListener(
    "click",
    (e) => {
      const b = e.target.closest?.("[data-acts]");
      if (!b || !e.detail) return; // from the keyboard: it presses the button that has the focus, wherever that is
      noteMoves();
      const place = places.get(b);
      if (Date.now() - place.since < STILL_MS) return e.stopImmediatePropagation();
      place.since = Date.now();
      pressed = b;
    },
    true,
  );
}

function patchChildren(old, kids) {
  const keyed = new Map();
  for (const c of old.childNodes) if (keyOf(c) != null) keyed.set(keyOf(c), c);
  let i = 0;
  for (const nk of kids) {
    const cur = old.childNodes[i] ?? null;
    const k = keyOf(nk);
    let match = k != null ? keyed.get(k) : cur && keyOf(cur) == null && sameKind(cur, nk) ? cur : null;
    if (match && !sameKind(match, nk)) match = null;
    if (match) {
      keyed.delete(k);
      if (match !== cur) old.insertBefore(match, cur);
      patchNode(match, nk);
    } else old.insertBefore(nk, cur);
    i++;
  }
  // What is left over is gone from the new build (a finished row, a removed worker).
  while (old.childNodes.length > kids.length) old.removeChild(old.childNodes[kids.length]);
}

function patchNode(o, n) {
  if (o.nodeType !== 1) {
    if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
    return;
  }
  const userOpen = o.tagName === "DETAILS";
  for (const a of [...o.attributes]) if (!n.hasAttribute(a.name) && !(userOpen && a.name === "open") && a.name !== "data-dirty") o.removeAttribute(a.name);
  for (const a of [...n.attributes]) if (o.getAttribute(a.name) !== a.value && !(userOpen && a.name === "open") && !(FIELD.has(o.tagName) && a.name === "value")) o.setAttribute(a.name, a.value);
  if (n.__on) for (const [t, fn] of Object.entries(n.__on)) on(o, t, fn);
  // A field: its value is the user's while they are in it or changed it (data-dirty); otherwise the new build's.
  if (FIELD.has(o.tagName)) {
    const editing = o === document.activeElement || o.dataset.dirty === "1";
    const value = n.value; // (a select's is gone once its new options have moved over)
    if (o.tagName === "SELECT") patchChildren(o, [...n.childNodes]);
    if (!editing) {
      if (o.type === "checkbox" || o.type === "radio") o.checked = n.checked;
      else if (o.value !== value) o.value = value;
    }
    return;
  }
  // The page fills this one itself (a job's log). Taking out what is in it would lose its scroll position and focus.
  if (n.hasAttribute("data-own")) return;
  // style set through the property (el.style.width = ...) is an attribute too, compared above.
  patchChildren(o, [...n.childNodes]);
}

// ---------- panels that stay open ----------
const OPEN = "maison-open";
const openSet = () => {
  try {
    return new Set(JSON.parse(store.get(OPEN) ?? "[]"));
  } catch {
    return new Set();
  }
};

/**
 * A <details> whose open state is the user's: it starts as they last left it (kept across reloads), and patch()
 * never closes or opens it. `key` names it for the page, e.g. "hw:pc-1".
 */
export function remember(details, key) {
  details.setAttribute("data-key", details.getAttribute("data-key") ?? key);
  details.setAttribute("data-open-key", key);
  if (openSet().has(key)) details.open = true;
  // The element on the page may be an earlier build's (patch keeps it and gives it this handler): read the one the
  // event is on, never `details` from this build.
  on(details, "toggle", (e) => {
    const s = openSet();
    if (e.currentTarget.open) s.add(key);
    else s.delete(key);
    // Only the most recent hundred: keys of machines and jobs that are gone fall off.
    store.set(OPEN, JSON.stringify([...s].slice(-100)));
  });
  return details;
}

// ---------- fields the user changed ----------
// Such a field is marked data-dirty, and patch() leaves its value alone, also once the user has moved on to the next
// one. A page that has saved or dropped the value takes the mark off.
if (typeof document !== "undefined")
  for (const t of ["input", "change"])
    document.addEventListener(t, (e) => {
      if (FIELD.has(e.target?.tagName) && e.target.dataset.key != null) e.target.dataset.dirty = "1";
    });
