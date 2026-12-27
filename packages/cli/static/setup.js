// The setup pages. The program behind them (setup-web.ts) says where setup has got to; this file shows it and sends
// back what the person chose. Text from the program is only ever set as text, never as HTML.
import { h } from "/entry.js";
import { localTimes } from "/model.js";

const main = document.querySelector("#main");
const machines = document.querySelector("#machines");

function icon(state) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", { done: "M4 10.5 8.2 14.5 16 6", skipped: "M5 10h10", now: "M10 3.5A6.5 6.5 0 1 1 3.5 10", next: "M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0" }[state]);
  if (state === "now") path.setAttribute("class", "turn");
  svg.append(path);
  return svg;
}
const p = (...t) => h("p", {}, ...t);
const small = (...t) => h("p", { class: "small" }, ...t);
const code = (t) => h("code", {}, t);
const primary = (t, onclick, props = {}) => h("button", { type: "button", class: "primary", onclick, ...props }, t);
const second = (t, onclick, props = {}) => h("button", { type: "button", class: "second", onclick, ...props }, t);
const link = (t, onclick, props = {}) => h("button", { type: "button", class: "link", onclick, ...props }, t);
const installing = (v, what) => `Installing${what}.${v.terminal ? " If the terminal asks for your password, enter it there." : ""}`;
/** How to open setup again, for a page that no longer has it. */
const again = () =>
  sessionStorage.getItem("maison-terminal") === "no"
    ? [`Open Maison again from ${/Windows/.test(navigator.userAgent) ? "the Start menu" : "your Applications"}.`]
    : ["Run ", code("maison setup"), " again in a terminal."];
/** `more` goes under all of it. */
const row = (name, sub, action, more) => h("div", { class: "row" }, h("div", { class: "grow" }, h("div", { class: "name" }, name), h("div", { class: "sub" }, ...[sub].flat())), action, more);

/** One subject of a machine's page, with a link to all of it. */
const line = (name, text, open, action = "Change", props = {}) => row(name, text, link(action, open, { "aria-label": `${action} ${name}`, ...props }));

// ---------------------------------------------------------------------------------------- talking to the program

let key = sessionStorage.getItem("maison-setup");
async function call(path, body) {
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-setup-key": key ?? "", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error ?? "Setup isn't responding."), { status: r.status });
  return b;
}

// What the person has done on this page and the program doesn't know yet.
const mine = { form: "", choosing: "", folder: null, typed: null, address: "", jobs: true, sure: "", error: "", busy: false };
let view = null;
let shown = "";

/** Send a choice, then show what changed. What went wrong is shown on the same page. A second click is ignored. */
async function act(path, body = {}) {
  if (mine.busy) return;
  let done;
  mine.busy = new Promise((r) => (done = r));
  mine.error = "";
  try {
    const r = await call(path, body);
    // Off the form, whatever comes next: a pool can fail before this page asks again.
    if (path === "/api/start" || path === "/api/join") mine.choosing = "";
    return r;
  } catch (e) {
    mine.error = e.status ? e.message : ["Setup has closed. ", ...again()];
  } finally {
    mine.busy = false;
    done();
    await refresh();
    wake();
  }
}

// ---------------------------------------------------------------------------------------- the pages

const pages = {
  looking: (v) => ({ title: `Set up Maison on this ${v.word}`, body: [small("Searching your network for a Maison pool.")] }),

  needs: (v) => ({
    title: "Install required software",
    body: [
      p(`Maison needs ${v.missing.length > 1 ? "these programs" : "this program"} to get and build your code.`),
      h(
        "div",
        { class: "rows" },
        v.missing.map((m) =>
          row(
            m.label,
            m.canInstall ? [m.installing ? installing(v, "") : "Installs with ", m.installing ? null : code(m.how)] : m.how,
            m.canInstall && second(m.installing ? "Installing" : "Install", () => act("/api/install", { name: m.name }), { disabled: v.missing.some((x) => x.installing) }),
          ),
        ),
      ),
      v.failure && h("p", { class: "error", role: "alert" }, v.failure.text),
    ],
    actions: [primary("Check again", () => act("/api/check"))],
  }),

  welcome: (v) =>
    v.found
      ? {
          title: `Set up Maison on this ${v.word}`,
          body: [p("Found a Maison pool on your network: ", h("b", {}, v.found), "."), p("Join it to share work between your machines, or start a separate pool.")],
          actions: [link("Start a separate pool", go("start")), primary("Join this pool", go("join"))],
        }
      : {
          title: `Set up Maison on this ${v.word}`,
          body: [p("A pool is a group of machines that share your builds and tests. No pool was found on your network."), p("Start one here, then add your other machines.")],
          actions: [link("Join an existing pool", go("find")), primary("Start a pool here", go("start"))],
        },

  start: (v) => {
    const start = () => act("/api/start", { folder: folder(), jobs: mine.jobs });
    return {
      title: `Start a pool on this ${v.word}`,
      body: [
        p("Choose where to store Maison's files. Builds can use a lot of space."),
        ...diskPicker(v, start),
        jobsHere(v, "Turn off to send all jobs to other machines."),
      ],
      actions: [
        link("Back", go("")),
        primary("Start the pool", start),
      ],
    };
  },

  join: (v) => {
    const disk = v.disks.find((d) => d.folder === mine.folder);
    const jobs = mine.jobs || v.client;
    return {
      title: "Join this pool",
      body: [
        p(`This ${v.word} will ${jobs ? "run jobs for" : "send jobs to"} the pool on `, h("b", {}, v.found), jobs && " and can send jobs to it", "."),
        h("div", { class: "rows" }, row("Name", v.name), jobs && row("Files", disk ? [disk.name, disk.space].filter(Boolean).join(", ") : mine.typed, h("button", { type: "button", class: "link", "aria-label": "Change where files are kept", onclick: go("place") }, "Change"))),
        !v.client && jobsHere(v, "Turn off to only send jobs to the pool."),
        jobs && v.askPassword && small("Windows will ask for your password, so that Maison can run while you're signed out."),
      ],
      actions: [v.client ? link("Cancel", () => (go("")(), act("/api/back"))) : link("Use a different pool", go("find")), primary("Join", () => act("/api/join", jobs ? { folder: folder() } : { jobs: false }))],
    };
  },

  place: (v) => ({
    title: "Choose where to store files",
    body: [p("Builds can use a lot of space."), ...diskPicker(v, go("join"))],
    actions: [primary("Use this location", go("join"))],
  }),

  find: (v) => {
    const connect = async () => {
      await act("/api/find", { address: mine.address });
      if (!mine.error) go("join")();
    };
    return {
      title: "Connect to a pool",
      body: [
        p(`${v.found ? "" : "No pool was found on this network. "}Enter the name or address of the machine that runs the pool.`),
        h("div", { class: "typed" }, h("label", { for: "address" }, "Machine name or address"), field("address", "address", connect), wrong()),
      ],
      actions: [link("Back", go("")), primary("Connect", connect)],
    };
  },

  waiting: (v) => ({
    title: `Approve this ${v.word}`,
    body: [
      p("Open the dashboard and approve ", h("b", {}, v.name), " if it shows this code:"),
      h("div", { class: "code" }, v.joining.code),
      small("Dashboard: ", h("span", { class: "address" }, v.joining.at), ". Use a browser that's signed in as the pool's owner, such as the one on ", v.joining.pool, "."),
      small("Waiting for approval."),
      v.joining.silent && h("p", { class: "error", role: "alert" }, `${v.joining.pool} stopped responding. Check that it's on and connected to this network.`),
    ],
    actions: [link("Cancel", () => act("/api/back"))],
  }),

  approved: (v) => ({
    title: "Did the codes match?",
    body: [p(v.joining.pool, ` approved this ${v.word}. Continue only if you approved it yourself and the dashboard showed this code:`), h("div", { class: "code" }, v.joining.code)],
    actions: [link("They didn't match", () => act("/api/confirm", { same: false })), primary("They matched", () => act("/api/confirm", { same: true }))],
  }),

  refused: (v) => ({
    title: v.failure.title,
    body: [p(v.failure.text)],
    actions: [link("Start over", () => act("/api/back")), primary("Try again", () => act("/api/retry"))],
  }),

  /** This machine's own page: Maison is set up here, and was opened again. */
  already: (v) => {
    const m = v.machine;
    const busy = changing(v);
    const client = v.role === "client";
    return {
      title: v.version?.fresh ? "Maison was updated" : client ? `This ${v.word} sends jobs to your pool` : v.role === "worker" ? `This ${v.word} is in your pool` : `This ${v.word} runs your pool`,
      body: [
        v.version?.fresh && version(v.version),
        p(h("b", {}, v.role === "worker" || client ? v.name : v.host), v.role === "worker" || client ? ` is connected to the pool on ${v.found ?? "another machine"}.` : m ? " manages the pool and runs jobs." : " manages the pool and sends jobs to your other machines."),
        h(
          "div",
          { class: "rows" },
          v.trust && !v.trust.trusted && trustRow(v),
          client && line(`Run jobs on this ${v.word}`, `Off. Turn on to share this ${v.word}'s power with the pool.`, () => (go("join")(), act("/api/run-jobs")), "Set up"),
          m && line(`Jobs on this ${v.word}`, jobsText(v), go("jobs"), "Change", { disabled: busy }),
          appsRow(v),
          v.projects && line("Projects for coding agents", projectsText(v.projects.length), go("projects")),
          (v.indicator || v.extras) && line("Icon and extras", extrasText(v), go("extras"), "Change", { disabled: busy }),
          m && filesRow(v, busy),
          v.health && line("Health", checked(v), () => (go("health")(), act("/api/health")), "Check now"),
        ),
        trustNote(v),
        !m && !client && small("Files: ", code(v.folder)),
        v.version && !v.version.fresh && version(v.version),
      ],
      actions: [(v.canLeave || v.canRemove) && link("Leave or remove Maison", () => ((mine.sure = ""), go("leave")())), primary("Open the dashboard", dashboard)],
    };
  },

  leave: (v) => ({
    title: "Leave or remove Maison",
    body: [h("div", { class: "rows" }, v.canLeave && leaveRow(v), v.canRemove && removeRow(v))],
    actions: [primary("Done", go(""))],
  }),

  removed: (v) => ({
    title: "Maison's data is removed",
    body: [p("The program is still installed. ", { PC: "Uninstall Maison in Settings, Apps.", Mac: "Drag Maison from Applications to the Trash." }[v.word] ?? ["Remove the package ", code("maison"), " with your package manager."]), small("You can close this page.")],
    actions: [],
  }),

  jobs: (v) => {
    const wait = `Wait while I'm using this ${v.word}`;
    return {
      title: `Jobs on this ${v.word}`,
      body: [
        h(
          "div",
          { class: "rows" },
          modeRow(v),
          jobsRow(v),
          row(wait, "Renders and encodes wait while you use the keyboard or mouse. They always wait when other programs are busy.", flip(wait, v.machine.wait, () => act("/api/machine", { wait: !v.machine.wait }))),
        ),
        small("Changes apply within seconds."),
      ],
      actions: [primary("Done", go(""))],
    };
  },

  projects: (v) => {
    const add = send("/api/projects", () => ({ folder: mine.path }));
    return {
      title: "Projects for coding agents",
      body: [
        p("Maison adds a short note to a project's AGENTS.md, CLAUDE.md and Copilot instructions. It tells coding agents to build and test on the pool."),
        h(
          "div",
          { class: "rows" },
          v.projects.map((f) => row(f.split(/[\\/]/).pop(), code(f), link("Remove", () => act("/api/projects", { folder: f, remove: true }), { "aria-label": `Remove ${f}` }))),
          row(
            "Add a project",
            "Its own text in those files stays.",
            mine.form !== "project" && second("Add", form("project", { path: "" }), { "aria-label": "Add a project" }),
            mine.form === "project" && h("div", { class: "more" }, h("div", { class: "inline" }, field("path", "path", add, { "aria-label": "The project's folder" }), second("Add", add, { "aria-label": "Add the project" }), link("Cancel", form(""))), wrong()),
          ),
        ),
      ],
      actions: [primary("Done", () => ((mine.form = ""), go("")()))],
    };
  },

  health: (v) => {
    const { going, problems, report } = v.health;
    const busy = changing(v);
    return {
      title: "Health",
      body: [
        h("p", { role: "status" }, checked(v)),
        h(
          "div",
          { class: "rows" },
          !going && problems.map((x) => row(x.what, x.fix)),
          v.role !== "client" && row("Repair", "Repair reinstalls Maison's background services. It keeps your jobs, keys and settings.", second("Repair", () => act("/api/repair"), { disabled: busy })),
          row(
            "Save a file for a bug report",
            report.file ? ["Saved as ", code(report.file), ". Keys are left out, and names and addresses are replaced. Look through it before you send it."] : ["Collects Maison's settings and logs, without your keys.", problem(report.problem)].filter(Boolean),
            second(report.going ? "Saving" : "Save", () => act("/api/report"), { disabled: report.going, "aria-label": "Save a file for a bug report" }),
          ),
        ),
      ],
      actions: [link("Check again", () => act("/api/health"), { disabled: going }), primary("Done", go(""))],
    };
  },

  apps: (v) => {
    const left = v.agents.filter((a) => !a.connected);
    return {
      title: "Connect your AI apps",
      body: [
        p(v.agents.length ? "Connected apps can run your builds and tests on the pool." : `No supported apps were found on this ${v.word}. Maison works with Claude, Codex, GitHub Copilot, Grok Build, Antigravity, Qwen Code, Kimi Code and opencode.`),
        v.agents.length > 0 &&
          h(
            "div",
            { class: "rows" },
            v.agents.map((a) =>
              row(
                a.name,
                a.connected && a.fresh ? (a.desktop ? "Restart the app to finish connecting." : "Start a new session to finish connecting.") : a.partly ? "Connected in Claude Code. Connect to use it in the app's chats too." : a.form,
                a.connected
                  ? h("div", { class: "buttons" }, h("span", { class: "connected" }, icon("done"), "Connected"), link("Disconnect", () => act("/api/disconnect", { agent: a.id }), { "aria-label": `Disconnect ${a.name}` }))
                  : second("Connect", () => act("/api/connect", { agent: a.id }), { "aria-label": `Connect ${a.name}` }),
              ),
            ),
          ),
        v.agents.length > 0 && small(left.length < v.agents.length ? 'Try asking: "Run the tests on my pool."' : "Connecting adds Maison to the app's settings. You can disconnect at any time."),
      ],
      actions: [left.length > 1 && link("Connect all", () => act("/api/connect", { all: true })), primary("Done", go(""))],
    };
  },

  extras: (v) => {
    const x = v.extras;
    const back = () => ((mine.form = ""), go("")());
    const title = v.indicator ? "Icon and extras" : `Extras for this ${v.word}`;
    const place = v.indicator && h("div", { class: "rows" }, indicatorRow(v));
    if (!x || x.broken) return { title, body: [place, x && p("Maison couldn't read the settings for extras."), x && small(x.broken)], actions: [primary("Done", back)] };
    if (x.asking) {
      return {
        title: "Approve the extras",
        body: [
          p("Open the dashboard and approve the extras for ", h("b", {}, v.name), " if it shows this code:"),
          h("div", { class: "code" }, x.asking.code),
          small("Dashboard: ", h("span", { class: "address" }, x.asking.at), ". Use a browser that's signed in as the pool's owner."),
          small(`Waiting for approval. This ${v.word} needs it only once.`),
          x.asking.silent && h("p", { class: "error", role: "alert" }, "The pool stopped responding. Check that it's on and connected to this network."),
        ],
        actions: [link("Cancel", () => act("/api/extras/cancel"))],
      };
    }
    return {
      title,
      body: [
        place,
        p("Extras run under your user account, so they stay off until you turn them on."),
        h("div", { class: "rows" }, extraRows(v)),
        x.problem && h("p", { class: "error", role: "alert" }, x.problem),
        small("Changes apply immediately. No administrator rights are needed."),
      ],
      actions: [primary("Done", back)],
    };
  },

  move: (v) => {
    const move = async () => {
      await act("/api/move", { folder: folder() });
      if (!mine.error) go("")();
    };
    return {
      title: "Move Maison's files",
      body: [p("This moves builds, copies of your code and caches. Running jobs finish first, and no new ones start until the move is done."), ...diskPicker(v, move), small("Settings and logs stay in ", code(v.folder), ".")],
      actions: [link("Cancel", go("")), primary("Move the files", move)],
    };
  },

  working: (v) => ({
    title: v.role === "worker" || v.role === "client" ? "Joining the pool" : "Starting the pool",
    body: [h("ul", { class: "steps", role: "status" }, v.steps.map((s) => h("li", { class: s.state }, icon(s.state), h("div", { class: "grow" }, h("span", {}, s.state === "done" ? s.done : s.label), s.detail && h("span", { class: "sub" }, s.detail)))))],
  }),

  ready: (v) => {
    return {
      title: v.ready.role === "client" ? `This ${v.word} sends jobs to your pool` : v.ready.role === "worker" ? `This ${v.word} is in your pool` : "Your pool is running",
      body: [
        p(v.ready.can),
        h(
          "div",
          { class: "rows" },
          v.ready.role !== "coordinator" && row("Run your first job", ["In a project folder, run ", code("maison run"), "."]),
          v.trust && !v.trust.trusted && trustRow(v),
          appsRow(v),
          v.indicator && indicatorRow(v),
          extrasRow(v),
          v.ready.role !== "worker" && v.ready.role !== "client" && row("Add another machine", "Install Maison on it, then approve it on the dashboard."),
          v.ready.keepRunning && row("Keep Maison running after you sign out", ["Linux stops Maison when you sign out. To change that, run ", code(v.ready.keepRunning), "."]),
        ),
        trustNote(v) || (!v.trust?.trusted && small("Your browser may show a security warning, because the pool uses its own certificate. Choose Advanced, then continue.")),
      ],
      actions: [primary("Open the dashboard", dashboard)],
    };
  },

  failed: (v) => ({
    title: v.failure.title,
    body: [p(v.failure.text), v.failure.details && h("details", {}, h("summary", {}, "Details"), h("pre", {}, v.failure.details))],
    actions: [v.role !== "worker" && v.role !== "client" && link("Choose another folder", go("start")), primary("Try again", () => act("/api/retry"))],
  }),

  used: () => ({
    title: "This link was already used",
    body: [p("Setup links work once. ", ...again())],
  }),

  gone: () => ({
    title: "Setup has closed",
    body: [p(...again(), " It continues where you left off.")],
  }),
};

/** Shown while this machine's browsers don't know the pool's certificate. */
function trustRow(v) {
  const t = v.trust;
  const why = `Browsers on this ${v.word} don't trust the pool's certificate yet.`;
  const how = t.asking
    ? t.install
      ? installing(v, " certutil")
      : v.word === "Mac" ? "Enter your password in the window your Mac opened." : v.word === "PC" ? "Choose Yes in the Windows certificate window. It may be behind this one." : "Adding the certificate."
    : t.install
      ? [`${why} Adding it requires certutil, which installs with `, code(t.install), "."]
      : v.word === "Mac" ? `${why} Your Mac will ask for your password.` : v.word === "PC" ? `${why} Windows will ask you to confirm.` : why;
  return row("Remove the browser warning", [...[how].flat(), t.problem && h("span", { class: "error", role: "alert" }, ` ${t.problem}`)].filter(Boolean), second(t.install ? "Install and trust" : "Trust certificate", () => act("/api/trust"), { disabled: !!t.asking }));
}
const trustNote = (v) => v.trust?.fresh && small("If your browser still shows the warning, restart it.");

/** Which version this is. What an update brought is shown once, the first time setup opens after it. */
function version(v) {
  if (!v.fresh) return small(localTimes(`Version ${v.now}`));
  // `a` in backquotes is a command.
  const text = (t) => t.split("`").map((x, i) => (i % 2 ? code(x) : x));
  const news = v.news.length > 0 && h("ul", {}, v.news.map((t) => h("li", {}, text(t))));
  // Test builds share a number: "from 0.2.0 to 0.2.0" says nothing.
  const number = (n) => n.split(" ")[0];
  return h("div", { class: "news" }, p(localTimes(number(v.from) === number(v.now) ? `Version ${v.now}` : `Updated from ${v.from} to ${v.now}.`)), news && h("h2", {}, "What's new"), news);
}

/** The desktop indicator, until it is on; then what the person still has to do, if anything. */
function indicatorRow(v) {
  const i = v.indicator;
  const does = "See the pool's status and get a notification when a job you sent finishes.";
  const text = i.on ? i.next ?? `Showing in ${i.where}.` : i.asking && i.install ? installing(v, " .NET") : i.install ? [`${does} Requires the .NET 10 Desktop Runtime, which installs with `, code(i.install), "."] : does;
  return row(
    `Show Maison in ${i.where}`,
    [...[text].flat(), i.problem && h("span", { class: "error", role: "alert" }, ` ${i.problem}`)].filter(Boolean),
    i.on
      ? h("div", { class: "buttons" }, h("span", { class: "connected" }, icon("done"), "On"), i.canOff && link("Turn off", () => act("/api/indicator", { on: false }), { "aria-label": "Turn the indicator off", disabled: i.asking }))
      : second(i.install ? "Install and turn on" : "Turn on", () => act("/api/indicator"), { disabled: i.asking, "aria-label": i.install ? "Install .NET and turn the indicator on" : "Turn the indicator on" }),
  );
}

const listed = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** The AI apps found here lead to a page of their own; without any there is nothing to say. */
function appsRow(v) {
  if (!v.agents.length) return null;
  const on = v.agents.filter((a) => a.connected).map((a) => a.name);
  const open = () => (go("apps")(), act("/api/apps"));
  return row("AI apps", on.length ? `${listed(on)} ${on.length > 1 ? "are" : "is"} connected.` : `Found: ${listed(v.agents.map((a) => a.name))}. Connect them to run builds and tests on the pool.`, link(on.length ? "Change" : "Connect", open, { "aria-label": "Choose which AI apps use Maison" }));
}

/** When jobs run here, in a sentence or two. */
function jobsText(v) {
  const { mode, jobs, wait } = v.machine;
  if (mode === "paused") return "Paused.";
  return `${MODES[mode][0]}, ${jobs === 1 ? "one at a time" : `up to ${jobs} at once`}.${wait ? ` Waits while you're using the ${v.word}.` : ""}`;
}
const extrasOn = (x) => (x.broken ? 0 : [x.pause, x.see.on, x.start.on, x.shots.on, x.apps?.on, x.comfy.on].filter(Boolean).length + x.programs.length);
function extrasText({ indicator: i, extras: x }) {
  const place = i?.where.replace(/^the /, "");
  const on = x && extrasOn(x);
  return [
    i && `${place[0].toUpperCase()}${place.slice(1)} icon ${i.on ? "on" : "off"}. `,
    x && (on ? `${on} extra${on === 1 ? "" : "s"} on.` : "Extras off."),
    x && problem(x.problem),
  ].filter(Boolean);
}
const projectsText = (n) => (n ? `${n} project${n > 1 ? "s tell" : " tells"} agents to test on the pool.` : "Tell coding agents to test on the pool.");
/** What the last check found, in a sentence. */
function checked(v) {
  const { going, at, problems } = v.health;
  if (going) return `Checking this ${v.word}.`;
  if (!at) return `Check this ${v.word} for problems.`;
  const when = new Date(at);
  const day = when.toDateString() === new Date().toDateString() ? "today" : `on ${when.toLocaleDateString()}`;
  return `${problems.length === 0 ? "No problems" : problems.length === 1 ? "1 problem" : `${problems.length} problems`} found ${day} at ${when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
}
/** What Maison may do as the signed-in user, on a page of its own. */
function extrasRow(v) {
  const x = v.extras;
  if (!x) return null;
  const on = extrasOn(x);
  const text = on ? `${on} turned on.` : `AI sessions on the dashboard, screenshots of your apps${v.word === "Mac" ? "" : ", ComfyUI"}.`;
  return row(`Extras for this ${v.word}`, [text, problem(x.problem)].filter(Boolean), second(on ? "Change" : "Choose", go("extras"), { "aria-label": `Choose the extras for this ${v.word}` }));
}
const flip = (name, on, onclick) =>
  h("div", { class: "onoff" }, h("span", { "aria-hidden": "true" }, on ? "On" : "Off"), h("button", { type: "button", class: "switch", role: "switch", "aria-checked": String(on), "aria-label": name, onclick }));
/** Opens one of the page's forms, with `values` in its fields. */
const form = (name, values = {}) => () => {
  Object.assign(mine, values, { form: name, error: "" });
  render(true);
  main.querySelector(".row input")?.focus();
  main.querySelector(".more:has(input)")?.scrollIntoView({ block: "nearest" });
};
/** For a tick, which the browser has already shown: it waits for the change before it, and isn't lost. */
async function tick(path, body) {
  while (mine.busy) await mine.busy;
  return act(path, body);
}
/** Sends a form; it closes when the answer was right. */
const send = (path, body) => async () => {
  await act(path, body());
  if (!mine.error) (mine.form = ""), render(true);
};
const turn = (feature, to) => async () => {
  await act("/api/extras", { feature, on: to });
  // Without a folder it can't do anything yet, so that is the next question.
  const now = view.extras?.[feature];
  if (to && !mine.error && now?.on && now.folders && !now.folders.length) form(feature, { path: view.extras.suggest })();
};
/** The folders of an extra that is on, and a field for another one. */
function folderPart(v, feature, empty, some) {
  const x = v.extras[feature];
  if (!x.on) return null;
  const add = send("/api/extras/folder", () => ({ feature, folder: mine.path }));
  const open = mine.form === feature;
  return h(
    "div",
    { class: "more" },
    h("div", { class: "sub" }, x.folders.length ? some : empty),
    h(
      "div",
      { class: "buttons" },
      x.folders.map((f) => h("span", { class: "chip" }, f, h("button", { type: "button", "aria-label": `Remove ${f} from ${feature}`, onclick: () => act("/api/extras/folder", { feature, folder: f, remove: true }) }, "\u00d7"))),
      open ? h("div", { class: "inline" }, field("path", "path", add, { "aria-label": "Folder" }), second("Add", add), link("Cancel", form(""))) : second("Add a folder", form(feature, { path: x.folders.length ? "" : v.extras.suggest }), { "aria-label": `Add a folder to ${feature}` }),
    ),
    open && wrong(),
    x.problem && h("div", { class: "sub" }, x.problem),
  );
}
function extraRows(v) {
  const x = v.extras;
  const place = v.indicator?.where.replace(/^the /, "");
  const part = (feature, name, sub, empty, some) => row(name, sub, flip(name, x[feature].on, turn(feature, !x[feature].on)), folderPart(v, feature, empty, some));
  const comfy = "Start ComfyUI when a job needs it", looks = "Let agents open and look at your apps";
  const useFolder = send("/api/extras", () => ({ feature: "comfy", on: true, folder: mine.path }));
  const add = send("/api/extras/program", () => ({ name: mine.name, command: mine.command, folder: mine.path, address: mine.url }));
  const typed = (id, label, name, hint) => h("div", { class: "typed" }, h("label", { for: id }, label), field(id, name, add, { placeholder: hint, "aria-invalid": false }));
  return [
    (place || x.pause) && row(`Pause from the ${place ?? "Maison"} icon`, `Control when jobs run from the icon's menu.${v.indicator && !v.indicator.on ? " The icon is turned off." : ""}`, flip("Pause from the icon", x.pause, turn("pause", !x.pause))),
    part("see", "See your AI sessions on the dashboard", "Claude Code, Codex and Copilot sessions, read-only.", "Add the folder that contains your projects.", "Folders:"),
    part("start", "Start AI sessions from the dashboard", "Sessions use your sign-in and work on a copy of the project.", "Add the folder that contains your projects.", "Folders:"),
    part("shots", "Take screenshots of your apps", "For jobs that compare an app's appearance across machines.", "Add the folder that contains your apps.", "Folders:"),
    x.apps && row(looks, "For AI agents that check their work. An app opens only when nobody has used this computer for 5 minutes, and closes when you're back.", flip(looks, x.apps.on, turn("apps", !x.apps.on)), [
      folderPart(v, "apps", "Add the folder that contains your apps.", "Folders:"),
      x.apps.on && h("div", { class: "more" }, h("label", { class: "check" }, h("input", { type: "checkbox", checked: x.apps.sent, onchange: (e) => tick("/api/extras/sent", { on: e.target.checked }) }), h("span", { class: "grow" }, h("span", { class: "name" }, "Also open programs that jobs send"), h("span", { class: "sub" }, "They run under your account. Anyone who may submit jobs to the pool can send one.")))),
    ]),
    (v.word !== "Mac" || x.comfy.folder) && row(
      comfy,
      x.comfy.folder ? ["Found in ", code(x.comfy.folder), "."] : "For image generation jobs. ComfyUI wasn't found.",
      x.comfy.folder ? flip(comfy, x.comfy.on, turn("comfy", !x.comfy.on)) : mine.form !== "comfy" && second("Choose its folder", form("comfy", { path: "" })),
      mine.form === "comfy" && !x.comfy.on && h("div", { class: "more" }, h("div", { class: "inline" }, field("path", "path", useFolder, { "aria-label": "ComfyUI's folder" }), second("Use this folder", useFolder), link("Cancel", form(""))), wrong()),
    ),
    x.programs.map((g) => row(`Start ${g.label} when a job needs it`, "Added by you.", link("Remove", () => act("/api/extras/program", { name: g.name, remove: true }), { "aria-label": `Remove ${g.label}` }))),
    row(
      "Other programs",
      "Local servers that your plugins use.",
      mine.form !== "program" && second("Add", form("program", { name: "", command: "", path: "", url: "" }), { "aria-label": "Add another program" }),
      mine.form === "program" &&
        h(
          "div",
          { class: "more" },
          typed("name", "Name used in the plugin", "name", "my-server"),
          typed("command", "Start command", "command", v.word === "PC" ? "C:\\tools\\server.exe --port 9000" : "/opt/server/bin/server --port 9000"),
          typed("path", "Working folder (optional)", "path", ""),
          typed("url", "Address, to check when it's ready (optional)", "url", "http://127.0.0.1:9000"),
          wrong(),
          h("div", { class: "buttons" }, second("Add", add, { "aria-label": "Add the program" }), link("Cancel", form(""))),
        ),
    ),
  ];
}

const MODES = {
  any: ["Any time", "Jobs run whenever there's capacity."],
  asked: ["When asked", "Only jobs sent to this machine by name run here."],
  paused: ["Paused", "No new jobs start. Running jobs finish."],
};
function modeRow(v) {
  const now = v.machine.mode;
  return row(
    `Run jobs on this ${v.word}`,
    MODES[now][1],
    h("div", { class: "seg", role: "group", "aria-label": "When jobs run here" }, Object.entries(MODES).map(([k, [t]]) => h("button", { type: "button", "aria-pressed": String(k === now), onclick: () => act("/api/machine", { mode: k }) }, t))),
  );
}
function jobsRow(v) {
  const { jobs, most } = v.machine;
  const set = (n) => () => act("/api/machine", { jobs: n });
  return row(
    "Jobs at the same time",
    "Running more at once can slow down your own work.",
    h("div", { class: "count" }, second("\u2212", set(jobs - 1), { "aria-label": "One fewer", disabled: jobs <= 1 }), h("output", {}, String(jobs)), second("+", set(jobs + 1), { "aria-label": "One more", disabled: jobs >= most })),
  );
}
const problem = (t) => t && h("span", { class: "error", role: "alert" }, ` ${t}`);
function filesRow(v, busy) {
  const { files, free, moving, canMove } = v.machine;
  const text = moving?.going ? [moving.detail ?? "Moving to ", !moving.detail && code(moving.to), !moving.detail && ". Running jobs finish first."] : [code(files), free && `, ${free}`, problem(moving?.problem)];
  const other = v.disks.find((d) => d.folder !== files);
  const open = () => {
    mine.folder = other?.folder ?? "";
    mine.typed = "";
    go("move")();
  };
  return row("Files", text.filter(Boolean), canMove && (moving?.going ? h("span", { class: "sub" }, "Moving") : link("Move", open, { "aria-label": "Move Maison's files", disabled: busy })));
}
/** Files are moving, or Maison is on its way out. */
const changing = (v) => !!(v.machine?.moving?.going || v.leaving?.going || v.removing?.going);
/** A row whose button asks once more, in the row. `now` is how it goes, `ask` the question. */
function askFirst(v, id, { name, text, ask, start, yes, now, run }) {
  const sure = mine.sure === id && !now?.going;
  const say = (x) => () => ((mine.sure = x), render(true));
  return row(
    name,
    [now?.going ? now.detail ?? text : sure ? ask : text, problem(now?.problem)].filter(Boolean),
    sure
      ? h("div", { class: "buttons" }, link("Cancel", say("")), second(yes, () => ((mine.sure = ""), run()), { disabled: changing(v) }))
      : link(start, say(id), { "aria-label": name, disabled: changing(v) }),
  );
}
const notes = (v) => (v.projects?.length ? " The notes in your projects stay. To take them out first, open Projects for coding agents." : "");
const leaveRow = (v) =>
  askFirst(v, "leave", {
    name: "Leave this pool",
    text: v.leaving?.going ? "Leaving the pool." : `Stop using this ${v.word} in the pool.`,
    ask: (v.role === "client" ? `This ${v.word} will stop sending jobs to the pool.` : `This ${v.word} will stop running and sending jobs. Its files are kept, and the dashboard shows it as offline.`) + notes(v),
    start: "Leave",
    yes: "Leave the pool",
    now: v.leaving,
    run: () => act("/api/leave"),
  });
function removeRow(v) {
  const pool = v.role === "coordinator" || v.role === "both";
  // Builds and caches that were moved to another disk go too.
  const where = v.machine && v.machine.files !== v.folder ? `${v.folder} and ${v.machine.files}` : v.folder;
  return askFirst(v, "remove", {
    name: "Remove Maison's data",
    text: v.removing?.going ? "Removing Maison's data." : `Deletes the settings, keys, jobs${pool ? ", logs and nightly backups" : " and logs"} in ${where}.`,
    ask: `${pool ? "This ends the pool for every machine in it. " : ""}Delete ${where}? This can't be undone.${notes(v)}`,
    start: "Remove",
    yes: "Delete everything",
    now: v.removing,
    run: () => act("/api/remove", { folder: v.folder }),
  });
}

/** To a page of this file's own: the program knows only what was sent to it. "" goes back to its page. */
function go(page) {
  return () => {
    mine.choosing = page;
    mine.error = "";
    mine.folder ??= view.suggested;
    render();
  };
}

/** The folder picked: a disk's, or the one typed. */
const folder = () => (mine.folder === "" ? mine.typed : mine.folder);
const wrong = () => mine.error && h("p", { class: "error", id: "error", role: "alert" }, mine.error);
/** A text field that keeps what's typed in `mine[name]`; Enter does `enter`. */
function field(id, name, enter, props = {}) {
  const f = h("input", { id, type: "text", spellcheck: "false", autocomplete: "off", "aria-invalid": !!mine.error && "true", "aria-describedby": mine.error && "error", oninput: (e) => (mine[name] = e.target.value), ...props });
  f.value = mine[name] ?? "";
  f.addEventListener("keydown", (e) => e.key === "Enter" && enter());
  return f;
}
/** Whether this machine runs jobs too. */
const jobsHere = (v, off) =>
  h(
    "label",
    { class: "check" },
    h("input", { type: "checkbox", checked: mine.jobs, onchange: (e) => ((mine.jobs = e.target.checked), render(true), main.querySelector("input[type=checkbox]")?.focus()) }),
    h("span", { class: "grow" }, h("span", { class: "name" }, `Run jobs on this ${v.word}`), h("span", { class: "sub" }, off)),
  );
function diskPicker(v, enter) {
  const other = mine.folder === "";
  const pick = (folder) => () => {
    mine.folder = folder;
    mine.error = "";
    if (folder === "" && mine.typed === null) mine.typed = v.folder;
    render(true);
    document.querySelector(folder === "" ? "#folder" : "input[name=disk]:checked")?.focus();
  };
  const option = (folder, name, sub, free) =>
    h("label", {}, h("input", { type: "radio", name: "disk", checked: mine.folder === folder, onchange: pick(folder) }), h("span", { class: "grow" }, h("span", { class: "name" }, name), sub && h("span", { class: "sub" }, sub)), h("span", { class: "free" }, free));
  // Moving: the place they are in already isn't one to move to.
  const disks = v.disks.filter((d) => d.folder !== v.machine?.files);
  return [
    disks.length > 0 && h(
      "div",
      { class: "disks", role: "radiogroup", "aria-label": "Where Maison keeps its files" },
      disks.map((d) => option(d.folder, d.name, d.folder, d.space)),
      option("", "Another folder", null, ""),
    ),
    (other || mine.error) && h("div", { class: "typed" }, other && h("label", { for: "folder" }, "Folder"), other && field("folder", "typed", enter), wrong()),
  ];
}
async function dashboard() {
  const r = await act("/api/dashboard");
  if (r?.url) location.assign(r.url);
}

function render(force = false) {
  const places = { welcome: ["start", "join", "place", "find"], failed: ["start"], ready: ["apps", "extras"], already: ["jobs", "apps", "projects", "extras", "move", "health", "leave"] };
  const name = places[view.phase]?.includes(mine.choosing) ? mine.choosing : view.phase;
  const now = JSON.stringify([name, view, mine.error]);
  if (now === shown && !force) return;
  const page = pages[name](view);
  const changed = document.title !== page.title;
  const open = main.querySelector("details")?.open;
  document.title = page.title;
  const heading = h("h1", { tabindex: "-1" }, page.title);
  // Errors that a page has no place of its own for go under its text.
  const error = !["start", "place", "find", "move"].includes(name) && !(["extras", "projects"].includes(name) && mine.form) && mine.error && h("p", { class: "error", role: "alert" }, mine.error);
  const nameOf = (b) => b?.getAttribute("aria-label") ?? b?.textContent;
  const at = document.activeElement;
  const focused = nameOf(at);
  const typing = at?.matches?.("input[type=text]") && { id: at.id, from: at.selectionStart, to: at.selectionEnd };
  main.replaceChildren(h("div", { class: "body" }, heading, page.body, error), h("div", { class: "actions" }, page.actions ?? []));
  if (open && main.querySelector("details")) main.querySelector("details").open = true;
  // A new page is read from its heading; on the same page the keyboard stays where it was.
  if (changed) heading.focus({ preventScroll: false });
  else if (typing && main.querySelector(`#${typing.id}`)) {
    const f = main.querySelector(`#${typing.id}`);
    f.focus();
    f.setSelectionRange(typing.from, typing.to);
  } else if (focused) [...main.querySelectorAll("button")].find((b) => nameOf(b) === focused)?.focus();
  shown = now;

  const pools = [
    ...(view.found && (["join", "place"].includes(name) || (["worker", "client"].includes(view.role) && ["working", "failed"].includes(name) && !view.joining)) ? [view.found] : []),
    ...(view.joining ? [view.joining.pool] : []),
    ...(["ready", "already"].includes(view.phase) ? [...(["worker", "client"].includes(view.role) && view.found ? [view.found] : []), view.host] : []),
  ];
  machines.hidden = !pools.length;
  machines.replaceChildren(...pools.map((m) => h("li", {}, m)));
}

async function refresh() {
  try {
    view = await call("/api/state");
    sessionStorage.setItem("maison-terminal", view.terminal ? "yes" : "no");
  } catch (e) {
    view = { phase: e.status === 403 ? "used" : "gone" };
  }
  render();
}

// Often while something is happening, seldom otherwise: setup in the terminal ends when the page stops asking.
let wake = () => {};
async function follow() {
  for (;;) {
    await refresh();
    if (["used", "gone"].includes(view.phase)) return;
    const busy = ["looking", "working", "waiting"].includes(view.phase) || view.trust?.asking || view.extras?.asking || (mine.choosing === "extras" && view.extras?.waiting) || changing(view) || view.health?.going || view.health?.report.going || view.missing?.some((m) => m.installing);
    await new Promise((r) => {
      wake = r;
      setTimeout(r, busy ? 600 : 10_000);
    });
  }
}

const secret = location.hash.slice(1);
if (secret) {
  history.replaceState(null, "", "/");
  try {
    const r = await fetch("/api/enter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret }) });
    if (r.ok) sessionStorage.setItem("maison-setup", (key = (await r.json()).key));
  } catch {}
}
follow();
