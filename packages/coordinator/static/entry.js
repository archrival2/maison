// What the pages before the dashboard share (setup and signing in): a way to build elements, and to show a page.

/** An element: h("p", { class: "small" }, "text", child, ...). Properties starting with "on" are listeners. */
export function h(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  n.append(...children.flat().filter((c) => c != null && c !== false));
  return n;
}

/** Show a page: its heading, what is under it and its buttons. The heading takes the focus, so it is read out. */
export function show(title, body, actions = []) {
  const heading = h("h1", { tabindex: "-1" }, title);
  document.title = title;
  document.querySelector("#main").replaceChildren(h("div", { class: "body" }, heading, body), h("div", { class: "actions" }, actions));
  heading.focus({ preventScroll: true });
}
