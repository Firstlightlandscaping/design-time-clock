// The designer's screen. One page: log in, pick a design, press what you are doing, the clock runs.
// It never decides who may see what and never sends a time: the database does both (see supabase/).
(function () {
  "use strict";

  const cfg = window.CLOCK_CONFIG;
  const demo = new URLSearchParams(location.search).has("demo");
  const api = demo ? window.makeDemoApi() : window.makeApi(cfg);
  const root = document.getElementById("app");

  const DESIGN_KINDS = [
    ["concept", "Concept"], ["amendments", "Amendments"], ["final_pack", "Final pack"],
    ["visit_meeting", "Visit or meeting"], ["calls_emails", "Calls and emails"], ["design_other", "Other"],
  ];
  const OTHER_KINDS = [
    ["consultation", "Consultation"], ["enquiry", "Enquiry, not yet a paid design"],
    ["general_admin", "General emails and admin"], ["break", "Break"], ["other", "Other"],
  ];
  const LABEL = Object.fromEntries(DESIGN_KINDS.concat(OTHER_KINDS));
  const NEAR_SHARE = 0.15;      // "close to its hours" when under 15% is left
  const NUDGE_MINUTES = 30;     // remind when nothing has been on the clock this long
  const REFRESH_MS = 60 * 1000;

  // ---------------------------------------------------------------- small helpers

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem("clock." + k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem("clock." + k, JSON.stringify(v)); } catch (e) { /* private window */ } },
  };

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "live") el.dataset.live = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
  const hhmm = (iso) => timeFmt.format(new Date(iso));
  const pad = (n) => String(n).padStart(2, "0");

  function clockText(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    return Math.floor(s / 3600) + ":" + pad(Math.floor((s % 3600) / 60)) + ":" + pad(s % 60);
  }

  // 51120 -> "14 h 12", 2880 -> "48 min", 37800 -> "10 h 30", 61200 -> "17 h"
  function hoursText(seconds) {
    const m = Math.max(0, Math.round(seconds / 60));
    if (m < 60) return m + " min";
    return Math.floor(m / 60) + " h" + (m % 60 ? " " + pad(m % 60) : "");
  }

  // ---------------------------------------------------------------- what the page knows

  const S = {
    screen: "loading",          // loading | login | noperson | clock
    person: null,
    designs: [],
    totals: {},                 // design id -> seconds worked by everyone, as at totalsAt
    totalsAt: 0,
    running: null,
    entries: [],
    day: null,
    offset: 0,                  // database time minus this computer's time, in ms
    selected: store.get("design"),
    paused: store.get("paused"),
    noteFor: null,              // "design" | "other" while the "Other" note box is open
    noteText: "",
    error: "",
    offline: false,
    pip: null,
    nudgedFor: null,
  };

  const now = () => Date.now() + S.offset;
  const designById = (id) => S.designs.find((d) => d.id === id) || null;

  function workedSeconds(designId) {
    let s = S.totals[designId] || 0;
    if (S.running && S.running.design_id === designId) s += (now() - S.totalsAt) / 1000;
    return s;
  }

  function describe(thing) {
    if (!thing) return { main: "", sub: "" };
    if (thing.design_id) {
      const d = designById(thing.design_id);
      return { main: d ? d.name : "A design", sub: LABEL[thing.kind] + (thing.note ? ": " + thing.note : "") };
    }
    return { main: LABEL[thing.kind] + (thing.note ? ": " + thing.note : ""), sub: "Non-billable work" };
  }

  function lastStopMs() {
    const ends = S.entries.filter((e) => e.ended_at).map((e) => Date.parse(e.ended_at));
    return ends.length ? Math.max(...ends) : null;
  }

  // ---------------------------------------------------------------- talking to the database

  async function load() {
    const [st, designs, totals] = await Promise.all([api.state(), api.designs(), api.totals()]);
    S.offset = Date.parse(st.now) - Date.now();
    S.totalsAt = Date.parse(st.now);
    S.person = st.person;
    S.day = st.day;
    S.running = st.running;
    S.entries = st.entries || [];
    S.designs = designs;
    S.totals = Object.fromEntries(totals.map((t) => [t.design_id, Number(t.worked_seconds)]));
    if (S.selected && !designById(S.selected)) S.selected = null;
    if (!S.selected && S.running && S.running.design_id) S.selected = S.running.design_id;
    if (S.running) setPaused(null);
    S.offline = false;
  }

  function signature() {
    return JSON.stringify([S.screen, S.running && S.running.id, S.entries.length, S.entries.map((e) => e.ended_at),
      S.designs.map((d) => [d.id, d.name, d.hours_quoted]), S.selected, S.paused, S.noteFor, S.error, S.offline,
      !!S.pip, S.person && S.person.id]);
  }

  async function refresh() {
    if (S.screen !== "clock") return;
    const before = signature();
    try { await load(); } catch (e) { S.offline = true; }
    if (signature() !== before) render();
    tick();
  }

  async function act(fn) {
    if (document.body.classList.contains("busy")) return;
    document.body.classList.add("busy");
    S.error = "";
    try {
      await fn();
    } catch (e) {
      S.error = e.message || "That did not work. Try again.";
    }
    try { await load(); } catch (e) { S.offline = true; }
    document.body.classList.remove("busy");
    render();
  }

  function setPaused(p) {
    S.paused = p;
    store.set("paused", p);
  }

  // ---------------------------------------------------------------- what the buttons do

  function chooseDesign(id) {
    S.selected = id || null;
    store.set("design", S.selected);
    if (S.noteFor === "design") S.noteFor = null;
    S.error = "";
    render();
  }

  function pressKind(group, kind) {
    S.error = "";
    if (group === "design" && !S.selected) {
      S.error = "Choose the design first (step 1), then press what you are doing.";
      render();
      return;
    }
    const designId = group === "design" ? S.selected : null;
    if (kind === "design_other" || kind === "other") {
      S.noteFor = group;
      S.noteText = "";
      render();
      return;
    }
    S.noteFor = null;
    if (S.running && S.running.kind === kind && (S.running.design_id || null) === designId) { render(); return; } // already on it
    act(() => api.start(designId, kind, null));
  }

  function startOther() {
    const note = S.noteText.trim();
    if (note.length < 2) {
      S.error = "Type what it was first, then press Start.";
      render();
      return;
    }
    const group = S.noteFor;
    S.noteFor = null;
    act(() => api.start(group === "design" ? S.selected : null, group === "design" ? "design_other" : "other", note));
  }

  function pause() {
    const r = S.running;
    if (!r) return;
    act(async () => {
      await api.stop();
      setPaused({ design_id: r.design_id || null, kind: r.kind, note: r.note || null });
    });
  }

  function finishForNow() {
    if (!S.running) return;
    act(async () => {
      await api.stop();
      setPaused(null);
    });
  }

  function resume() {
    const p = S.paused;
    if (!p) return;
    if (p.design_id && !designById(p.design_id)) {
      setPaused(null);
      S.error = "That design is not on the list any more. Choose what you are doing.";
      render();
      return;
    }
    act(() => api.start(p.design_id, p.kind, p.note));
  }

  async function logIn(name, password) {
    document.body.classList.add("busy");
    S.error = "";
    S.loginName = name;
    try {
      await api.signIn(name, password);
      await enter();
    } catch (e) {
      S.error = e.message || "Could not log in.";
      render();
    }
    document.body.classList.remove("busy");
  }

  async function logOut() {
    if (S.running && !window.confirm("Your clock is still running. Log out anyway? The clock keeps running.")) return;
    if (S.pip) S.pip.close();
    await api.signOut();
    S.screen = "login";
    S.person = null;
    S.error = "";
    render();
  }

  async function enter() {
    await load();
    S.screen = S.person ? "clock" : "noperson";
    render();
  }

  // ---------------------------------------------------------------- reminders and the corner window

  const canNotify = "Notification" in window;

  async function turnOnReminders() {
    const answer = await Notification.requestPermission();
    if (answer !== "granted") S.error = "Chrome is blocking reminders for this page. Allow notifications in Chrome's site settings.";
    render();
  }

  const canPip = "documentPictureInPicture" in window;

  async function toggleCorner() {
    if (S.pip) { S.pip.close(); return; }
    try {
      const w = await window.documentPictureInPicture.requestWindow({ width: 330, height: 190 });
      for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
        w.document.head.append(h("link", { rel: "stylesheet", href: link.href }));
      }
      w.document.title = "Design clock";
      w.document.body.className = "pip";
      w.addEventListener("pagehide", () => { S.pip = null; render(); });
      S.pip = w;
    } catch (e) {
      S.error = "The corner window could not open: " + e.message;
    }
    render();
  }

  function renderPip() {
    if (!S.pip) return;
    const doc = S.pip.document;
    const d = describe(S.running);
    const body = S.running
      ? [
        h("div", { class: "pip-what" }, h("span", { class: "dot go" }), h("b", {}, d.main)),
        h("div", { class: "pip-sub" }, d.sub),
        h("div", { class: "pip-clock", live: "clock" }),
        h("div", { class: "pip-over", live: "over" }),
        h("button", { class: "btn small", onclick: pause }, "Pause"),
      ]
      : [
        h("div", { class: "pip-what" }, h("span", { class: "dot stop" }), h("b", {}, "No clock running")),
        h("div", { class: "pip-sub", live: "idle" }),
        S.paused
          ? h("button", { class: "btn small on", onclick: resume }, "Resume")
          : h("button", { class: "btn small on", onclick: () => window.focus() }, "Start"),
      ];
    doc.body.replaceChildren(h("div", { class: "pip-box" + (S.running ? "" : " idle") }, body));
  }

  // ---------------------------------------------------------------- the numbers that move every second

  function liveValues() {
    const v = { clock: "0:00:00", over: "", idle: "", worked: "", left: "", leftState: "", leftLabel: "Left",
                bar: 0, nowTime: "now", todayDesigns: "", todayOther: "", todayTotal: "", runningFor: "" };
    const t = now();

    if (S.running) {
      const secs = (t - Date.parse(S.running.started_at)) / 1000;
      v.clock = clockText(secs);
      v.runningFor = hoursText(secs);
      const d = S.running.design_id && designById(S.running.design_id);
      if (d && d.hours_quoted !== null) {
        const over = workedSeconds(d.id) - d.hours_quoted * 3600;
        if (over > 0) v.over = hoursText(over) + " over its hours";
      }
    } else if (S.day) {
      const since = lastStopMs() || Date.parse(S.day.started_at);
      v.idleMinutes = Math.floor((t - since) / 60000);
      v.idle = v.idleMinutes < 1 ? "Stopped just now." : "Nothing on the clock for " + hoursText(v.idleMinutes * 60) + ".";
    } else {
      v.idle = "Your day starts when you press what you are doing.";
    }

    const sel = designById(S.selected);
    if (sel) {
      const worked = workedSeconds(sel.id);
      v.worked = hoursText(worked);
      if (sel.hours_quoted !== null) {
        const left = sel.hours_quoted * 3600 - worked;
        v.left = hoursText(Math.abs(left));
        v.leftLabel = left < 0 ? "Over" : "Left";
        v.leftState = left < 0 ? "over" : left <= sel.hours_quoted * 3600 * NEAR_SHARE ? "near" : "";
        v.bar = Math.min(100, Math.max(0, (worked / (sel.hours_quoted * 3600)) * 100));
      }
    }

    let onDesigns = 0, other = 0;
    for (const e of S.entries) {
      const secs = ((e.ended_at ? Date.parse(e.ended_at) : t) - Date.parse(e.started_at)) / 1000;
      if (e.design_id) onDesigns += secs; else other += secs;
    }
    v.todayDesigns = hoursText(onDesigns);
    v.todayOther = hoursText(other);
    v.todayTotal = hoursText(onDesigns + other);
    return v;
  }

  function applyLive(doc, v) {
    for (const el of doc.querySelectorAll("[data-live]")) {
      const key = el.dataset.live;
      if (key === "bar") { el.style.width = v.bar + "%"; continue; }
      if (key === "leftBox") { el.className = "box " + v.leftState; continue; }
      if (key === "barTrack") { el.className = "bar " + v.leftState; continue; }
      const text = v[key] === undefined ? "" : v[key];
      if (el.textContent !== text) el.textContent = text;
    }
  }

  function tick() {
    if (S.screen !== "clock") return;
    const v = liveValues();
    applyLive(document, v);
    if (S.pip) applyLive(S.pip.document, v);

    const late = !S.running && v.idleMinutes >= NUDGE_MINUTES;
    document.body.classList.toggle("late", late);
    if (S.pip) S.pip.document.body.classList.toggle("late", late);

    const d = describe(S.running);
    document.title = S.running ? v.clock.slice(0, -3) + " - " + d.main : "No clock running - Design clock";

    // one reminder for each stretch with nothing on the clock
    if (late && canNotify && Notification.permission === "granted") {
      const key = String(lastStopMs() || S.day.started_at);
      if (S.nudgedFor !== key) {
        S.nudgedFor = key;
        try {
          new Notification("No clock running", { body: "Nothing has been on the clock for " + NUDGE_MINUTES + " minutes." });
        } catch (e) { /* notifications not available here */ }
      }
    }
  }

  // ---------------------------------------------------------------- drawing the screens

  function render() {
    if (S.screen === "loading") root.replaceChildren(h("p", { class: "loading" }, "Loading..."));
    else if (S.screen === "login") root.replaceChildren(loginScreen());
    else if (S.screen === "noperson") root.replaceChildren(noPersonScreen());
    else root.replaceChildren(clockScreen());

    if (S.noteFor) {
      const input = document.getElementById("note");
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    }
    renderPip();
    tick();
  }

  function logo() {
    return h("img", { class: "logo", src: "assets/logo-grey-text.png", alt: "First Light Landscaping Design and Build" });
  }

  function errorBar() {
    return S.error ? h("p", { class: "error", role: "alert" }, S.error) : null;
  }

  function loginScreen() {
    const name = h("input", { id: "name", type: "text", value: S.loginName || "", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true });
    const password = h("input", { id: "password", type: "password", autocomplete: "current-password", required: true });
    return h("main", { class: "login" },
      logo(),
      h("h1", {}, "Design clock"),
      h("form", { onsubmit: (ev) => { ev.preventDefault(); logIn(name.value, password.value); } },
        h("label", { for: "name" }, "Your first name"), name,
        h("label", { for: "password" }, "Password"), password,
        errorBar(),
        h("button", { class: "btn on wide", type: "submit" }, "Log in")),
      h("p", { class: "hint" }, "Forgotten your password? Ask Neal to reset it."));
  }

  function noPersonScreen() {
    return h("main", { class: "login" },
      logo(),
      h("h1", {}, "Design clock"),
      h("p", {}, "This login has not been set up as a person yet. Ask Neal."),
      h("button", { class: "btn wide", onclick: logOut }, "Log out"));
  }

  function designPicker() {
    const mine = new Set((S.person.crm_names || []).map((n) => n.toLowerCase()));
    const groups = { "Your designs": [], "Other designs": [], "Past the design stage (late changes)": [] };
    for (const d of S.designs) {
      const key = d.state !== "open" ? "Past the design stage (late changes)"
        : mine.has((d.design_by || "").toLowerCase()) ? "Your designs" : "Other designs";
      groups[key].push(d);
    }
    const select = h("select", { id: "design", onchange: (ev) => chooseDesign(ev.target.value) },
      h("option", { value: "" }, "Choose a design..."),
      Object.entries(groups).filter(([, list]) => list.length).map(([title, list]) =>
        h("optgroup", { label: title }, list.map((d) =>
          h("option", { value: d.id, selected: d.id === S.selected },
            d.name + (d.hours_quoted === null ? "  (no fee on the card)" : ""))))));
    return select;
  }

  function hoursBoxes() {
    const d = designById(S.selected);
    if (!d) return h("p", { class: "hint" }, "Choose a design to see its hours.");
    if (d.hours_quoted === null) {
      return h("div", { class: "nofee" },
        h("b", {}, "No fee on this design's card, so there are no hours to count down from."),
        h("span", {}, " Time still counts. Worked so far: "), h("b", { live: "worked" }));
    }
    return h("div", {},
      h("div", { class: "boxes" },
        h("div", { class: "box" }, h("span", { class: "box-label" }, "Quoted"), h("b", {}, hoursText(d.hours_quoted * 3600))),
        h("div", { class: "box" }, h("span", { class: "box-label" }, "Worked"), h("b", { live: "worked" })),
        h("div", { class: "box", live: "leftBox" }, h("span", { class: "box-label", live: "leftLabel" }), h("b", { live: "left" }))),
      h("div", { class: "bar", live: "barTrack" }, h("div", { class: "bar-fill", live: "bar" })));
  }

  function kindButtons(group, kinds) {
    const designId = group === "design" ? S.selected : null;
    return h("div", { class: "kinds" }, kinds.map(([kind, label]) => {
      const on = S.running && S.running.kind === kind && (S.running.design_id || null) === designId
        && (group === "other" || !!designId);
      const noting = S.noteFor === group && (kind === "design_other" || kind === "other");
      return h("button", { class: "btn" + (on ? " on" : "") + (noting ? " noting" : ""), type: "button",
                           "aria-pressed": on ? "true" : "false", onclick: () => pressKind(group, kind) }, label);
    }));
  }

  function noteBox(group) {
    if (S.noteFor !== group) return null;
    return h("form", { class: "note", onsubmit: (ev) => { ev.preventDefault(); startOther(); } },
      h("label", { for: "note" }, "What was it? A few words."),
      h("div", { class: "note-row" },
        h("input", { id: "note", type: "text", maxlength: "120", value: S.noteText, autocomplete: "off",
                     oninput: (ev) => { S.noteText = ev.target.value; } }),
        h("button", { class: "btn on", type: "submit" }, "Start"),
        h("button", { class: "btn plain", type: "button", onclick: () => { S.noteFor = null; S.error = ""; render(); } }, "Cancel")));
  }

  function clockPanel() {
    const d = describe(S.running);
    if (S.running) {
      return h("section", { class: "panel" },
        h("div", { class: "panel-what" }, h("span", { class: "dot go" }), h("b", {}, d.main)),
        h("div", { class: "panel-sub" }, d.sub),
        h("div", { class: "big-clock", live: "clock" }),
        h("div", { class: "panel-since" }, "Running since " + hhmm(S.running.started_at)),
        h("div", { class: "panel-over", live: "over" }),
        h("div", { class: "panel-buttons" },
          h("button", { class: "btn light", type: "button", onclick: pause }, "Pause"),
          h("button", { class: "btn light", type: "button", onclick: finishForNow }, "Finish for now")));
    }
    const p = S.paused && describe(S.paused);
    return h("section", { class: "panel idle" },
      h("div", { class: "panel-what" }, h("span", { class: "dot stop" }), h("b", {}, "No clock running")),
      h("div", { class: "panel-sub", live: "idle" }),
      h("div", { class: "big-clock dim" }, "0:00:00"),
      p
        ? h("div", { class: "panel-buttons" },
            h("button", { class: "btn on", type: "button", onclick: resume }, "Resume"),
            h("span", { class: "panel-paused" }, "Paused: " + p.main + (S.paused.design_id ? ", " + p.sub : "")))
        : h("div", { class: "panel-since" }, "Press what you are doing to start the clock."));
  }

  function todayList() {
    if (!S.entries.length) return h("section", { class: "today" }, h("h2", {}, "Today so far"), h("p", { class: "hint" }, "Nothing yet."));
    return h("section", { class: "today" },
      h("h2", {}, "Today so far"),
      h("table", {},
        h("tbody", {}, S.entries.map((e) => {
          const d = describe(e);
          const secs = e.ended_at ? (Date.parse(e.ended_at) - Date.parse(e.started_at)) / 1000 : null;
          return h("tr", { class: e.ended_at ? "" : "live-row" },
            h("td", { class: "t-time" }, hhmm(e.started_at) + " - " + (e.ended_at ? hhmm(e.ended_at) : "now")),
            h("td", {}, e.design_id ? [h("b", {}, d.main), " ", h("span", { class: "muted" }, d.sub)] : d.main),
            secs === null ? h("td", { class: "t-len", live: "runningFor" }) : h("td", { class: "t-len" }, hoursText(secs)));
        }))),
      h("p", { class: "today-sum" },
        "On designs ", h("b", { live: "todayDesigns" }), "   Non-billable ", h("b", { live: "todayOther" }),
        "   Total ", h("b", { live: "todayTotal" })));
  }

  function clockScreen() {
    const reminders = !canNotify ? null
      : Notification.permission === "granted" ? h("span", { class: "tag" }, "Reminders on")
      : h("button", { class: "btn small", type: "button", onclick: turnOnReminders }, "Turn on reminders");
    return h("div", { class: "page" },
      demo ? h("p", { class: "demo-bar" }, "Demo. Made-up designs. Nothing is saved.") : null,
      h("header", {},
        logo(),
        h("div", { class: "head-right" },
          h("span", { class: "who" }, S.person.name),
          canPip ? h("button", { class: "btn small", type: "button", onclick: toggleCorner }, S.pip ? "Close corner window" : "Corner window") : null,
          reminders,
          h("button", { class: "btn small plain", type: "button", onclick: logOut }, "Log out"))),
      S.offline ? h("p", { class: "offline" }, "Not connected. Showing what was last known; it will catch up by itself.") : null,
      errorBar(),
      h("div", { class: "columns" },
        h("div", { class: "col" },
          h("section", { class: "card" },
            h("h2", {}, "On a design"),
            h("label", { class: "step", for: "design" }, h("span", { class: "num" }, "1"), "Which design"),
            designPicker(),
            hoursBoxes(),
            h("div", { class: "step" }, h("span", { class: "num" }, "2"), "What you are doing on it"),
            kindButtons("design", DESIGN_KINDS),
            noteBox("design")),
          h("section", { class: "card" },
            h("h2", {}, "Non-billable work"),
            h("p", { class: "hint" }, "Not on a paid design. One press starts the clock."),
            kindButtons("other", OTHER_KINDS),
            noteBox("other"))),
        h("div", { class: "col" },
          clockPanel(),
          todayList())));
  }

  // ---------------------------------------------------------------- start

  async function boot() {
    try {
      if (await api.loggedIn()) await enter();
      else { S.screen = "login"; render(); }
    } catch (e) {
      S.screen = "login";
      S.error = "Could not reach the clock's database. Check the internet connection and try again.";
      render();
    }
    setInterval(tick, 1000);
    setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  }

  boot();
})();
