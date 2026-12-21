// The directors' page: "Today" at the top (who is on the clock, which days are not accounted for),
// then four tabs. Designs (opens first), People, Entries, Directors' time.
// Only a director's login gets any of this from the database; the page hiding the button is a
// courtesy, not the lock (see supabase/001 and 008).
window.makeDirectorsPage = function (ctx) {
  "use strict";
  const { api, h, hoursText, hhmm, dayName, londonDate, londonMs, typedTime, LABEL, REASON, OFF_REASONS, DESIGN_KINDS, OTHER_KINDS, now, redraw, header, me } = ctx;

  const NEAR_SHARE = 0.15;          // "close to its hours", as on the designer's screen
  const FILLED_SHARE = 0.25;        // a quarter or more filled in afterwards stands out (Claude's number)
  const DESIGN_KIND_SET = new Set(DESIGN_KINDS.map((k) => k[0]));
  const iso = (ms) => new Date(ms).toISOString();
  const monthFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "long", year: "numeric" });
  const shortFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
  const shortYearFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });

  // Directors' own time on a design. Never part of the design's hours.
  const TIME_KINDS = [["survey", "Survey"], ["meeting", "Meeting"], ["concept_costings", "Concept costings"], ["other", "Other"]];
  const TIME_LABEL = Object.fromEntries(TIME_KINDS);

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
    daysOff: [],            // "holiday", "sick"... said for the day shown on the Entries tab
    glance: null,           // today at a glance: { people, waiting }
    edit: null,             // the entry being changed
    time: [],               // directors' own time, newest first
    tform: null,            // the "add directors' time" form
    tedit: null,            // the directors' time entry being changed
    months: new Set(),      // finished months that are unfolded
    monthsSet: false,
  };

  // ---------------------------------------------------------------- loading

  async function load() {
    D.error = "";
    try { D.glance = await api.directorToday(); } catch (e) { D.glance = null; }
    try { D.time = await api.directorTime(); } catch (e) { D.time = []; }
    try {
      if (D.tab === "designs" || D.tab === "time") {
        D.designs = await api.directorDesigns();
      } else if (D.tab === "people") {
        D.people = await api.directorPeople(D.weekStart, addDays(D.weekStart, 6));
      } else {
        const [designs, names, days, daysOff] = await Promise.all([
          D.designs.length ? D.designs : api.directorDesigns(), api.people(), api.dayEntries(D.date, D.person || null),
          api.daysOff(D.date, D.person || null)]);
        D.designs = designs;
        D.names = names;
        D.days = days;
        D.daysOff = daysOff;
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
    D.tedit = null;
    D.ready = false;
    redraw();
    run(async () => {});
  }

  // ---------------------------------------------------------------- Today at a glance

  const NOT_STARTED_AFTER = 30 * 60 * 1000;   // "nothing on the clock" turns red this long after the usual start

  function stateCell(p) {
    const dot = (cls) => h("span", { class: "dot " + cls });
    if (p.running) {
      return h("div", { class: "state" }, dot("go"),
        "On " + (p.running.design ? p.running.design + ", " : "") + LABEL[p.running.kind] +
        (p.running.note ? ": " + p.running.note : "") + " since " + hhmm(p.running.started_at));
    }
    if (p.day && p.day.closed_at) {
      return h("div", { class: "state" }, dot("stop"), "Finished at " + hhmm(p.day.finished_at) + ", " +
        hoursText((Date.parse(p.day.finished_at) - Date.parse(p.day.started_at)) / 1000),
        p.day.short_reason ? h("span", { class: "mark" }, "short day: " + REASON[p.day.short_reason] + (p.day.short_note ? ", " + p.day.short_note : "")) : null);
    }
    if (p.day) {
      const since = p.last_stop || p.day.started_at;
      return h("div", { class: "state" }, dot("stop"), h("span", { class: "cell near" }, "No clock running since " + hhmm(since)));
    }
    if (p.off) return h("div", { class: "state muted" }, dot("stop"), "Off today: " + REASON[p.off]);
    if (p.expected === null) return h("div", { class: "state muted" }, dot("stop"), "Not a working day");
    if (!p.used) return h("div", { class: "state muted" }, dot("stop"), "Has not used the clock yet");
    const due = londonMs(today(), p.usual_start.slice(0, 5)) + NOT_STARTED_AFTER;
    return now() >= due
      ? h("div", { class: "state" }, dot("stop"), h("span", { class: "cell over" }, "Nothing on the clock today"))
      : h("div", { class: "state muted" }, dot("stop"), "Not started yet");
  }

  function sayOff(w, reason) {
    let note = null;
    if (reason === "other") {
      note = window.prompt("What was " + dayName(w.day) + " for " + w.name + "? A few words.");
      if (note === null) return;
      if (note.trim().length < 2) { D.error = "\"Other\" needs a few words saying what it was."; return redraw(); }
    }
    run(async () => { await api.directorDayOff(w.person_id, w.day, reason, note); });
  }

  function glance() {
    const g = D.glance;
    if (!g || (!g.people.length && !g.waiting.length)) return null;
    return h("section", { class: "card wide strip" },
      h("h2", {}, "Today, " + hhmm(now())),
      g.people.length ? h("table", { class: "grid" }, h("tbody", {}, g.people.map((p) =>
        h("tr", {}, h("td", {}, p.name), h("td", {}, stateCell(p)))))) : null,
      g.waiting.length ? [
        h("h3", {}, "Earlier days not accounted for"),
        h("table", { class: "grid" }, h("tbody", {}, g.waiting.map((w) =>
          h("tr", {},
            h("td", {}, w.name),
            h("td", {}, dayName(w.day) + ". ", w.what === "no_clock"
              ? h("span", { class: "cell over" }, "No clock and no reason")
              : h("span", { class: "cell near" }, "Day not finished")),
            h("td", { class: "waiting-buttons" }, w.what === "no_clock"
              ? OFF_REASONS.map(([key, label]) =>
                  h("button", { class: "btn small plain", type: "button", onclick: () => sayOff(w, key) }, label))
              : null))))),
        h("p", { class: "hint" }, "Each person is asked about these before they can start a clock. Press Holiday, Sick or Other only if you already know the answer."),
      ] : null);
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

  // Whole days from one date to another.
  const daysBetween = (from, to) => Math.round((Date.parse(to + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / 86400000);
  const shortDate = (date) => (date.slice(0, 4) === today().slice(0, 4) ? shortFmt : shortYearFmt).format(new Date(date + "T12:00:00Z"));
  function ageText(days) {
    if (days < 0) return null;
    if (days === 0) return "today";
    if (days < 14) return days + (days === 1 ? " day" : " days");
    return Math.floor(days / 7) + " weeks";
  }

  // A design is taken to have started on the survey date on its CRM card.
  function startCells(d, finished) {
    if (!d.survey_date) return [h("td", { class: "muted" }, "No survey date"), h("td", { class: "muted" }, "-")];
    const until = finished ? d.finished_on : today();
    const age = until ? ageText(daysBetween(d.survey_date, until)) : null;
    return [h("td", { class: "nowrap" }, shortDate(d.survey_date)),
            h("td", { class: "nowrap" }, age || (finished ? "-" : "Survey to come"))];
  }

  function designRow(d, finished) {
    return h("tr", {},
      h("td", {}, h("b", {}, d.name)),
      h("td", {}, d.design_by || "-"),
      startCells(d, finished),
      h("td", { class: "num-col" }, d.hours_quoted === null ? "none" : hoursText(d.hours_quoted * 3600)),
      h("td", { class: "num-col" }, hoursText(d.worked_seconds),
        d.unconfirmed_seconds > 0 ? h("div", { class: "mark" }, "+ " + hoursText(d.unconfirmed_seconds) + " not confirmed") : null),
      leftCell(d, finished),
      h("td", { class: "num-col" }, d.amendments_seconds > 0 ? hoursText(d.amendments_seconds) : "-"),
      h("td", { class: "num-col" }, d.directors_seconds > 0 ? hoursText(d.directors_seconds) : "-"));
  }

  function designTable(rows, finished) {
    return h("table", { class: "grid" },
      h("thead", {}, h("tr", {},
        h("th", {}, "Design"), h("th", {}, "By"), h("th", {}, "Survey"), h("th", {}, finished ? "Took" : "Running"),
        h("th", { class: "num-col" }, "Quoted"), h("th", { class: "num-col" }, "Worked"),
        h("th", {}, finished ? "Over or under" : "Left"), h("th", { class: "num-col" }, "Amendments"),
        h("th", { class: "num-col", title: "Neal and Liam's own time. Not part of Worked or Left." }, "Directors"))),
      h("tbody", {}, rows.map((d) => designRow(d, finished))));
  }

  function designsTab() {
    const left = (d) => (d.hours_quoted === null ? Infinity : d.hours_quoted * 3600 - d.worked_seconds);
    const openList = D.designs.filter((d) => d.state === "open").sort((a, b) => left(a) - left(b) || a.name.localeCompare(b.name));
    const done = D.designs.filter((d) => d.state !== "open" && (d.worked_seconds > 0 || d.unconfirmed_seconds > 0 || d.directors_seconds > 0));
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
        openList.length ? designTable(openList, false) : h("p", { class: "hint" }, "No open designs on the list."),
        openList.length ? h("p", { class: "hint" }, "Running is counted from the survey date on the CRM card. Directors is your and Liam's own time: it is not in Worked or Left.") : null),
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
    const flags = [day.closed_next_day ? "closed the next day" : null, day.clock_left_running ? "clock left running" : null,
      day.opened_after ? "no clock that day, filled in afterwards" : null,
      day.short_reason ? "short day: " + REASON[day.short_reason] + (day.short_note ? ", " + day.short_note : "") : null].filter(Boolean);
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

  function removeOff(o) {
    if (!window.confirm("Take away \"" + REASON[o.reason] + "\" for " + personName(o.person_id) + " on " + dayName(o.day) +
        "? They will be asked what the day was.")) return;
    run(async () => { await api.directorDayOffRemove(o.person_id, o.day); });
  }

  function offBlock(o) {
    return h("section", { class: "card wide" },
      h("div", { class: "month-head" },
        h("b", {}, personName(o.person_id) + ". "), "Not at work: " + REASON[o.reason] + (o.note ? ", " + o.note : "") + ".",
        o.said_by !== o.person_id ? h("span", { class: "mark" }, "said by " + personName(o.said_by)) : null,
        h("button", { class: "btn small plain", type: "button", onclick: () => removeOff(o) }, "Take this answer away")));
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
      D.daysOff.map(offBlock),
      D.days.length ? D.days.slice().sort((a, b) => personName(a.person_id).localeCompare(personName(b.person_id))).map(dayBlock)
        : D.daysOff.length ? null : h("p", { class: "hint" }, "Nothing recorded on that day."));
  }

  // ---------------------------------------------------------------- Directors' time

  const blankForm = () => ({ design_id: "", kind: "", note: "", day: today(), hours: "", minutes: "" });
  const lengthOf = (t) => (t.seconds === null ? (now() - Date.parse(t.started_at)) / 1000 : t.seconds);
  const timeDesign = (t) => (t.design && t.design.name) || designName(t.design_id);
  const timeWho = (t) => (t.person && t.person.name) || "Someone";

  // What the form holds, checked. Gives back nothing (and shows why) if something is missing.
  function timeInput(f, needLength) {
    const stop = (text) => { D.error = text; redraw(); return null; };
    if (!f.design_id) return stop("Choose the design first.");
    if (!f.kind) return stop("Choose what it was: Survey, Meeting, Concept costings or Other.");
    const note = f.note.trim();
    if (f.kind === "other" && note.length < 2) return stop("\"Other\" needs a few words saying what it was.");
    if (!needLength) return { note };
    if (!f.day || f.day > today()) return stop("Give the date it was on. It cannot be in the future.");
    const hours = f.hours === "" ? 0 : Number(f.hours), minutes = f.minutes === "" ? 0 : Number(f.minutes);
    const total = Math.round(hours * 60 + minutes);
    if (!Number.isFinite(total) || hours < 0 || minutes < 0 || total < 1) return stop("Say how long it took, in hours and minutes.");
    if (total > 1440) return stop("That is more than a whole day. Check the hours.");
    return { note, total };
  }

  function startTimeClock() {
    const f = D.tform, v = timeInput(f, false);
    if (!v) return;
    run(async () => { await api.directorTimeStart(f.design_id, f.kind, v.note); D.tform = blankForm(); });
  }

  function addTime() {
    const f = D.tform, v = timeInput(f, true);
    if (!v) return;
    run(async () => { await api.directorTimeAdd(f.design_id, f.kind, v.note, f.day, v.total); D.tform = blankForm(); });
  }

  function saveTime() {
    const f = D.tedit, v = timeInput(f, true);
    if (!v) return;
    run(async () => { await api.directorTimeChange(f.id, f.design_id, f.kind, v.note, f.day, v.total); D.tedit = null; });
  }

  function removeTime() {
    const f = D.tedit;
    if (!window.confirm("Delete this time? It cannot be brought back.")) return;
    run(async () => { await api.directorTimeDelete(f.id); D.tedit = null; });
  }

  function startTimeEdit(t) {
    const mins = Math.round(t.seconds / 60);
    D.tedit = { id: t.id, design_id: t.design_id, kind: t.kind, note: t.note || "", day: t.day,
                hours: String(Math.floor(mins / 60)), minutes: String(mins % 60) };
    D.error = "";
    redraw();
  }

  const designOptions = (chosen) => [
    h("option", { value: "", selected: !chosen }, "Choose a design..."),
    D.designs.filter((d) => d.state === "open" || d.crm_active || d.design_id === chosen)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((d) => h("option", { value: d.design_id, selected: d.design_id === chosen }, d.name + (d.state === "open" ? "" : " (finished)")))];

  // A directors' clock that is running shows above the tabs, whichever tab is open.
  function runningBar() {
    const mine = me() ? me().id : null;
    const going = D.time.filter((t) => t.seconds === null);
    if (!going.length) return null;
    return going.map((t) => h("section", { class: "card wide strip running-bar" },
      h("div", { class: "state" }, h("span", { class: "dot go" }),
        h("span", {}, h("b", {}, t.person_id === mine ? "Your directors' clock is running. " : timeWho(t) + "'s directors' clock is running. "),
          TIME_LABEL[t.kind] + (t.note ? ": " + t.note : "") + " on " + timeDesign(t) + " since " + hhmm(t.started_at) + ".")),
      t.person_id === mine
        ? h("button", { class: "btn on", type: "button", onclick: () => run(async () => { await api.directorTimeStop(); }) }, "Stop")
        : null));
  }

  function timeEditForm() {
    const f = D.tedit;
    const set = (key) => (ev) => { f[key] = ev.target.value; };
    return h("tr", { class: "edit-row" }, h("td", { colspan: "6" },
      h("form", { class: "edit six", onsubmit: (ev) => { ev.preventDefault(); saveTime(); } },
        h("label", {}, "Design", h("select", { onchange: set("design_id") }, designOptions(f.design_id))),
        h("label", {}, "What",
          h("select", { onchange: (ev) => { f.kind = ev.target.value; } }, TIME_KINDS.map(([k, label]) => h("option", { value: k, selected: k === f.kind }, label)))),
        h("label", {}, "Note", h("input", { type: "text", maxlength: "120", value: f.note, oninput: set("note") })),
        h("label", {}, "Date", h("input", { type: "date", value: f.day, max: today(), onchange: set("day") })),
        h("label", {}, "Hours", h("input", { type: "number", min: "0", max: "24", step: "1", inputmode: "numeric", value: f.hours, oninput: set("hours") })),
        h("label", {}, "Minutes", h("input", { type: "number", min: "0", max: "59", step: "1", inputmode: "numeric", value: f.minutes, oninput: set("minutes") })),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, "Save the change"),
          h("button", { class: "btn plain", type: "button", onclick: removeTime }, "Delete this time"),
          h("button", { class: "btn plain", type: "button", onclick: () => { D.tedit = null; D.error = ""; redraw(); } }, "Cancel")))));
  }

  function timeTab() {
    if (!D.tform) D.tform = blankForm();
    const f = D.tform;
    const set = (key) => (ev) => { f[key] = ev.target.value; };
    const mine = me() ? me().id : null;
    const running = D.time.some((t) => t.seconds === null && t.person_id === mine);

    return h("div", {},
      h("section", { class: "card wide" },
        h("h2", {}, "Add directors' time"),
        h("p", { class: "hint" }, "Your own time on a design: going to the survey, client meetings, the concept costings. It shows in the Directors column on the Designs tab. It never comes off the design's hours."),
        h("div", { class: "step" }, h("span", { class: "num" }, "1"), h("b", {}, "Which design")),
        h("select", { "aria-label": "Which design", onchange: set("design_id") }, designOptions(f.design_id)),
        h("div", { class: "step" }, h("span", { class: "num" }, "2"), h("b", {}, "What it was")),
        h("div", { class: "kinds four" }, TIME_KINDS.map(([k, label]) =>
          h("button", { class: "btn" + (f.kind === k ? " on" : ""), type: "button", "aria-pressed": f.kind === k ? "true" : "false",
                        onclick: () => { f.kind = k; D.error = ""; redraw(); } }, label))),
        f.kind === "other"
          ? h("input", { class: "time-note", type: "text", maxlength: "120", placeholder: "What was it? A few words.", "aria-label": "What it was", value: f.note, oninput: set("note") })
          : null,
        h("div", { class: "step" }, h("span", { class: "num" }, "3"), h("b", {}, "Now, or already done")),
        h("div", { class: "time-ways" },
          h("div", { class: "time-way" },
            h("button", { class: "btn on", type: "button", onclick: startTimeClock }, "Start a clock now"),
            h("p", { class: "hint" }, running ? "Your clock that is running now will be stopped first." : "Press Stop when you are done. Works on your phone.")),
          h("div", { class: "time-way" },
            h("div", { class: "time-typed" },
              h("label", {}, "Date", h("input", { type: "date", value: f.day, max: today(), onchange: set("day") })),
              h("label", {}, "Hours", h("input", { type: "number", min: "0", max: "24", step: "1", inputmode: "numeric", placeholder: "0", value: f.hours, oninput: set("hours") })),
              h("label", {}, "Minutes", h("input", { type: "number", min: "0", max: "59", step: "1", inputmode: "numeric", placeholder: "0", value: f.minutes, oninput: set("minutes") })),
              h("button", { class: "btn", type: "button", onclick: addTime }, "Add time already done"))))),
      h("section", { class: "card wide" },
        h("h2", {}, "Directors' time so far"),
        D.time.length ? h("table", { class: "grid" },
          h("thead", {}, h("tr", {}, h("th", {}, "Date"), h("th", {}, "Who"), h("th", {}, "Design"), h("th", {}, "What"),
                                  h("th", { class: "num-col" }, "How long"), h("th", {}, ""))),
          h("tbody", {}, D.time.map((t) => {
            const going = t.seconds === null;
            const row = h("tr", {},
              h("td", { class: "nowrap" }, shortDate(t.day)),
              h("td", {}, timeWho(t)),
              h("td", {}, h("b", {}, timeDesign(t))),
              h("td", {}, TIME_LABEL[t.kind] + (t.note ? ": " + t.note : ""),
                t.left_running ? [" ", h("span", { class: "cell over" }, "clock left running, stopped at midnight: change the length")] : null,
                !going && !t.left_running && t.how === "typed" ? [" ", h("span", { class: "mark" }, "typed in afterwards")] : null),
              h("td", { class: "num-col" }, going ? "running since " + hhmm(t.started_at) : hoursText(lengthOf(t))),
              h("td", { class: "num-col" }, going ? null
                : h("button", { class: "btn small plain", type: "button", onclick: () => startTimeEdit(t) }, "Change")));
            return D.tedit && D.tedit.id === t.id ? [row, timeEditForm()] : row;
          }))) : h("p", { class: "hint" }, "None yet.")));
  }

  // ---------------------------------------------------------------- the page

  function page() {
    const tab = (key, label) => h("button", { class: "tab" + (D.tab === key ? " on" : ""), type: "button", role: "tab",
                                              "aria-selected": D.tab === key ? "true" : "false", onclick: () => go(key) }, label);
    return h("div", { class: "page directors" },
      header(),
      D.ready ? glance() : null,
      D.ready ? runningBar() : null,
      h("div", { class: "tabs", role: "tablist" }, tab("designs", "Designs"), tab("people", "People"), tab("entries", "Entries"), tab("time", "Directors' time")),
      D.error ? h("p", { class: "error", role: "alert" }, D.error) : null,
      !D.ready ? h("p", { class: "loading" }, "Loading...")
        : D.tab === "designs" ? designsTab() : D.tab === "people" ? peopleTab() : D.tab === "time" ? timeTab() : entriesTab());
  }

  return { open, page };
};
