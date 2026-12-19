// The directors' page: three tabs. Designs (opens first), People, Entries.
// Only a director's login gets any of this from the database; the page hiding the button is a
// courtesy, not the lock (see supabase/001 and 008).
window.makeDirectorsPage = function (ctx) {
  "use strict";
  const { api, h, hoursText, hhmm, dayName, londonDate, typedTime, LABEL, DESIGN_KINDS, OTHER_KINDS, now, redraw, header } = ctx;

  const NEAR_SHARE = 0.15;          // "close to its hours", as on the designer's screen
  const FILLED_SHARE = 0.25;        // a quarter or more filled in afterwards stands out (Claude's number)
  const DESIGN_KIND_SET = new Set(DESIGN_KINDS.map((k) => k[0]));
  const iso = (ms) => new Date(ms).toISOString();
  const monthFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "long", year: "numeric" });

  function addDays(date, n) {
    const [y, m, d] = date.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  }
  const monday = (date) => addDays(date, -((new Date(date + "T12:00:00Z").getUTCDay() + 6) % 7));
  const today = () => londonDate(now());
  const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) + "%" : "0%");

  const D = {
    tab: "designs",
    ready: false,
    error: "",
    designs: [],
    people: [],             // this week's sums
    names: [],              // everyone, for the Entries tab
    weekStart: null,
    date: null,
    person: "",
    days: [],
    edit: null,             // the entry being changed
    months: new Set(),      // finished months that are unfolded
    monthsSet: false,
  };

  // ---------------------------------------------------------------- loading

  async function load() {
    D.error = "";
    try {
      if (D.tab === "designs") {
        D.designs = await api.directorDesigns();
      } else if (D.tab === "people") {
        D.people = await api.directorPeople(D.weekStart, addDays(D.weekStart, 6));
      } else {
        const [designs, names, days] = await Promise.all([
          D.designs.length ? D.designs : api.directorDesigns(), api.people(), api.dayEntries(D.date, D.person || null)]);
        D.designs = designs;
        D.names = names;
        D.days = days;
      }
    } catch (e) {
      D.error = e.message || "Could not read that. Try again.";
    }
    D.ready = true;
  }

  async function run(fn) {
    if (document.body.classList.contains("busy")) return;
    document.body.classList.add("busy");
    D.error = "";
    let failed = "";
    try { await fn(); } catch (e) { failed = e.message || "That did not work. Try again."; }
    await load();
    if (failed) D.error = failed;
    document.body.classList.remove("busy");
    redraw();
  }

  function open() {
    if (!D.weekStart) D.weekStart = monday(today());
    if (!D.date) D.date = today();
    D.ready = false;
    run(async () => {});
  }

  function go(tab) {
    D.tab = tab;
    D.edit = null;
    D.ready = false;
    redraw();
    run(async () => {});
  }

  // ---------------------------------------------------------------- Designs

  function leftCell(d, finished) {
    if (d.hours_quoted === null) return h("td", { class: "muted" }, "No fee on the card");
    const left = d.hours_quoted * 3600 - d.worked_seconds;
    if (left < 0) return h("td", { class: "cell over" }, hoursText(-left) + " over");
    if (finished) return h("td", {}, hoursText(left) + " under");
    const near = left <= d.hours_quoted * 3600 * NEAR_SHARE;
    return h("td", { class: near ? "cell near" : "" }, hoursText(left) + " left");
  }

  function designRow(d, finished) {
    return h("tr", {},
      h("td", {}, h("b", {}, d.name)),
      h("td", {}, d.design_by || "-"),
      h("td", { class: "num-col" }, d.hours_quoted === null ? "none" : hoursText(d.hours_quoted * 3600)),
      h("td", { class: "num-col" }, hoursText(d.worked_seconds),
        d.unconfirmed_seconds > 0 ? h("div", { class: "mark" }, "+ " + hoursText(d.unconfirmed_seconds) + " not confirmed") : null),
      leftCell(d, finished),
      h("td", { class: "num-col" }, d.amendments_seconds > 0 ? hoursText(d.amendments_seconds) : "-"));
  }

  function designTable(rows, finished) {
    return h("table", { class: "grid" },
      h("thead", {}, h("tr", {},
        h("th", {}, "Design"), h("th", {}, "By"), h("th", { class: "num-col" }, "Quoted"), h("th", { class: "num-col" }, "Worked"),
        h("th", {}, finished ? "Over or under" : "Left"), h("th", { class: "num-col" }, "Amendments"))),
      h("tbody", {}, rows.map((d) => designRow(d, finished))));
  }

  function designsTab() {
    const left = (d) => (d.hours_quoted === null ? Infinity : d.hours_quoted * 3600 - d.worked_seconds);
    const openList = D.designs.filter((d) => d.state === "open").sort((a, b) => left(a) - left(b) || a.name.localeCompare(b.name));
    const done = D.designs.filter((d) => d.state !== "open" && (d.worked_seconds > 0 || d.unconfirmed_seconds > 0));
    const byMonth = new Map();
    for (const d of done) {
      const key = d.finished_on ? d.finished_on.slice(0, 7) : "0000-00";
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key).push(d);
    }
    const keys = [...byMonth.keys()].sort().reverse();
    if (!D.monthsSet && keys.length) { D.months.add(keys[0]); D.monthsSet = true; }   // newest month starts unfolded
    const over = (d) => d.hours_quoted !== null && d.worked_seconds > d.hours_quoted * 3600;

    return h("div", {},
      h("section", { class: "card wide" },
        h("h2", {}, "Open designs, " + openList.length + ". Least hours left first"),
        openList.length ? designTable(openList, false) : h("p", { class: "hint" }, "No open designs on the list.")),
      h("section", { class: "card wide" },
        h("h2", {}, "Finished designs"),
        keys.length ? keys.map((key) => {
          const list = byMonth.get(key).sort((a, b) => left(a) - left(b));
          const shown = D.months.has(key);
          const title = key === "0000-00" ? "Finished before the clock started" : monthFmt.format(new Date(key + "-15T12:00:00Z"));
          return h("div", { class: "month" },
            h("div", { class: "month-head" },
              h("b", {}, title + ". "), list.length + " finished, " + list.filter(over).length + " over",
              h("button", { class: "btn small plain", type: "button",
                            onclick: () => { if (shown) D.months.delete(key); else D.months.add(key); redraw(); } }, shown ? "Hide" : "Show")),
            shown ? designTable(list, true) : null);
        }) : h("p", { class: "hint" }, "None yet. A design appears here once it has left the design columns in the CRM and has time on it.")));
  }

  // ---------------------------------------------------------------- People

  function peopleTab() {
    const thisWeek = monday(today());
    const withTime = D.people.filter((p) => p.design_seconds + p.other_seconds > 0);
    const share = (p) => p.other_seconds / (p.design_seconds + p.other_seconds);
    const highest = withTime.length > 1 ? withTime.reduce((a, b) => (share(b) > share(a) ? b : a)) : null;

    return h("div", {},
      h("div", { class: "bar-row" },
        h("button", { class: "btn small", type: "button", onclick: () => { D.weekStart = addDays(D.weekStart, -7); go("people"); } }, "Week before"),
        h("b", {}, "Week of " + dayName(D.weekStart) + (D.weekStart === thisWeek ? " (this week)" : "")),
        D.weekStart < thisWeek
          ? h("button", { class: "btn small", type: "button", onclick: () => { D.weekStart = addDays(D.weekStart, 7); go("people"); } }, "Week after")
          : null),
      D.people.length ? h("div", { class: "people" }, D.people.map((p) => {
        const total = p.design_seconds + p.other_seconds;
        const late = Number(p.days_not_closed_on_the_day);
        const filledHigh = total > 0 && p.filled_seconds / total >= FILLED_SHARE;
        const line = (label, value, flag) => h("tr", { class: flag ? "flag" : "" }, h("td", {}, label), h("td", { class: "num-col" }, value));
        return h("section", { class: "card person" },
          h("h2", {}, p.name + ", " + hoursText(total)),
          h("table", { class: "grid" }, h("tbody", {},
            line("On designs", hoursText(p.design_seconds) + ", " + pct(p.design_seconds, total)),
            line("Non-billable", hoursText(p.other_seconds) + ", " + pct(p.other_seconds, total) + (highest === p ? ". Highest" : ""), highest === p),
            line("Filled in afterwards, not clocked", hoursText(p.filled_seconds) + ", " + pct(p.filled_seconds, total), filledHigh),
            line("Days not closed on the day", late ? late + " of " + p.days : "None", late > 0),
            p.unconfirmed_seconds > 0 ? line("Stopped by the clock, not yet confirmed", hoursText(p.unconfirmed_seconds), true) : null)));
      })) : h("p", { class: "hint" }, "Nobody has time recorded in that week."));
  }

  // ---------------------------------------------------------------- Entries

  const designName = (id) => { const d = D.designs.find((x) => x.design_id === id); return d ? d.name : "A design"; };
  const personName = (id) => { const p = D.names.find((x) => x.id === id); return p ? p.name : "Someone"; };

  function startEdit(e) {
    D.edit = { id: e.id, original: e, design_id: e.design_id || "", kind: e.kind, note: e.note || "",
               start: hhmm(e.started_at), end: e.ended_at ? hhmm(e.ended_at) : "" };
    D.error = "";
    redraw();
  }

  function saveEdit() {
    const ed = D.edit, o = ed.original;
    const date = londonDate(Date.parse(o.started_at));
    const patch = { design_id: ed.design_id || null, kind: ed.kind, note: ed.note.trim() || null };
    if (ed.start !== hhmm(o.started_at)) {
      const t = typedTime(date, ed.start);
      if (t === null) { D.error = "Give the start as a time, like 09:15."; return redraw(); }
      patch.started_at = iso(t);
    }
    if (ed.end !== (o.ended_at ? hhmm(o.ended_at) : "")) {
      if (ed.end === "") { D.error = "Give the end as a time, like 10:40."; return redraw(); }
      const t = typedTime(date, ed.end);
      if (t === null) { D.error = "Give the end as a time, like 10:40."; return redraw(); }
      patch.ended_at = iso(t);
    }
    if ((ed.kind === "other" || ed.kind === "design_other") && (patch.note || "").length < 2) {
      D.error = "\"Other\" needs a few words saying what it was."; return redraw();
    }
    run(async () => { await api.changeEntry(ed.id, patch); D.edit = null; });
  }

  function removeEntry() {
    const ed = D.edit;
    if (!window.confirm("Delete this entry? The old version is kept in the change history.")) return;
    run(async () => { await api.deleteEntry(ed.id); D.edit = null; });
  }

  function reopen(day) {
    const past = day.day < today();
    if (!window.confirm("Open " + personName(day.person_id) + "'s day again?" +
        (past ? " They will be asked to finish it again before they can start a clock." : ""))) return;
    run(async () => { await api.reopenDay(day.id); });
  }

  function editForm() {
    const ed = D.edit;
    const kinds = ed.design_id ? DESIGN_KINDS : OTHER_KINDS;
    const set = (key) => (ev) => { ed[key] = ev.target.value; };
    return h("tr", { class: "edit-row" }, h("td", { colspan: "4" },
      h("form", { class: "edit", onsubmit: (ev) => { ev.preventDefault(); saveEdit(); } },
        h("label", {}, "Design",
          h("select", { onchange: (ev) => {
            ed.design_id = ev.target.value;
            if (DESIGN_KIND_SET.has(ed.kind) !== !!ed.design_id) ed.kind = (ed.design_id ? DESIGN_KINDS : OTHER_KINDS)[0][0];
            redraw();
          } },
            h("option", { value: "", selected: !ed.design_id }, "None: non-billable work"),
            D.designs.slice().sort((a, b) => a.name.localeCompare(b.name)).map((d) =>
              h("option", { value: d.design_id, selected: d.design_id === ed.design_id }, d.name)))),
        h("label", {}, "What",
          h("select", { onchange: set("kind") }, kinds.map(([k, label]) => h("option", { value: k, selected: k === ed.kind }, label)))),
        h("label", {}, "Note", h("input", { type: "text", maxlength: "120", value: ed.note, oninput: set("note") })),
        h("label", {}, "From", h("input", { type: "time", value: ed.start, oninput: set("start") })),
        h("label", {}, "To", h("input", { type: "time", value: ed.end, oninput: set("end") })),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, "Save the change"),
          h("button", { class: "btn plain", type: "button", onclick: removeEntry }, "Delete this entry"),
          h("button", { class: "btn plain", type: "button", onclick: () => { D.edit = null; D.error = ""; redraw(); } }, "Cancel")))));
  }

  function dayBlock(day) {
    const list = day.entries.slice().sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
    const state = day.closed_at ? "Finished at " + hhmm(day.finished_at) : day.day < today() ? "Left open" : "Still open";
    const flags = [day.closed_next_day ? "closed the next day" : null, day.clock_left_running ? "clock left running" : null].filter(Boolean);
    return h("section", { class: "card wide" },
      h("div", { class: "month-head" },
        h("b", {}, personName(day.person_id) + ". "), "Started " + hhmm(day.started_at) + ". " + state + ".",
        flags.map((f) => h("span", { class: "mark" }, f)),
        day.closed_at ? h("button", { class: "btn small plain", type: "button", onclick: () => reopen(day) }, "Open this day again") : null),
      h("table", { class: "grid" }, h("tbody", {}, list.map((e) => {
        const secs = ((e.ended_at ? Date.parse(e.ended_at) : now()) - Date.parse(e.started_at)) / 1000;
        const what = e.design_id ? [h("b", {}, designName(e.design_id)), " ", LABEL[e.kind]] : LABEL[e.kind];
        const tag = e.force_stopped && !e.end_confirmed_at ? "stopped by the clock, not confirmed"
          : e.how === "filled_in_after" ? "filled in after" : null;
        const row = h("tr", {},
          h("td", { class: "t-time" }, hhmm(e.started_at) + " - " + (e.ended_at ? hhmm(e.ended_at) : "now")),
          h("td", {}, what, e.note ? ": " + e.note : "", tag ? [" ", h("span", { class: "mark" }, tag)] : null),
          h("td", { class: "num-col" }, hoursText(secs)),
          h("td", { class: "num-col" }, h("button", { class: "btn small plain", type: "button", onclick: () => startEdit(e) }, "Change")));
        return D.edit && D.edit.id === e.id ? [row, editForm()] : row;
      }))));
  }

  function entriesTab() {
    const move = (n) => () => { D.date = addDays(D.date, n); go("entries"); };
    return h("div", {},
      h("div", { class: "bar-row" },
        h("button", { class: "btn small", type: "button", onclick: move(-1) }, "Day before"),
        h("input", { type: "date", "aria-label": "Day", value: D.date, max: today(),
                     onchange: (ev) => { if (ev.target.value) { D.date = ev.target.value; go("entries"); } } }),
        D.date < today() ? h("button", { class: "btn small", type: "button", onclick: move(1) }, "Day after") : null,
        h("select", { class: "narrow", "aria-label": "Person", onchange: (ev) => { D.person = ev.target.value; go("entries"); } },
          h("option", { value: "", selected: !D.person }, "Everyone"),
          D.names.map((p) => h("option", { value: p.id, selected: p.id === D.person }, p.name)))),
      h("p", { class: "lead" }, dayName(D.date) + (D.date === today() ? " (today)" : "")),
      D.days.length ? D.days.slice().sort((a, b) => personName(a.person_id).localeCompare(personName(b.person_id))).map(dayBlock)
        : h("p", { class: "hint" }, "Nothing recorded on that day."));
  }

  // ---------------------------------------------------------------- the page

  function page() {
    const tab = (key, label) => h("button", { class: "tab" + (D.tab === key ? " on" : ""), type: "button", role: "tab",
                                              "aria-selected": D.tab === key ? "true" : "false", onclick: () => go(key) }, label);
    return h("div", { class: "page directors" },
      header(),
      h("div", { class: "tabs", role: "tablist" }, tab("designs", "Designs"), tab("people", "People"), tab("entries", "Entries")),
      D.error ? h("p", { class: "error", role: "alert" }, D.error) : null,
      !D.ready ? h("p", { class: "loading" }, "Loading...")
        : D.tab === "designs" ? designsTab() : D.tab === "people" ? peopleTab() : entriesTab());
  }

  return { open, page };
};
