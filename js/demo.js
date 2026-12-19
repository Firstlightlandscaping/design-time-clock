// A pretend database for trying the screen: add ?demo to the page address. Nothing is saved,
// nothing is sent anywhere, and every name here is made up. It offers the same calls as api.js
// and keeps the same rules as the real database, so the screens can be walked without it.
//
//   ?demo            a fresh morning
//   ?demo=gap        today, with 45 minutes that had no clock
//   ?demo=morning    yesterday was left open (last clock stopped at 15:48)
//   ?demo=left       yesterday a clock was left running and was stopped at 16:30
//   ?demo=stopped    today, the clock has just been stopped at 16:30
//   ?demo=director   logged in as a director, to see the directors' page
window.makeDemoApi = function (scenario) {
  const me = { id: "demo-person", name: "Demo designer", is_director: false, crm_names: ["Demo designer"] };
  const hour = 3600, minute = 60 * 1000;
  const GAP_SECONDS = 600;
  const designs = [
    { id: "d1", name: "Example garden, Ashby Road", design_by: "Demo designer", hours_quoted: 17, state: "open" },
    { id: "d2", name: "Example garden, Birch Lane", design_by: "Demo designer", hours_quoted: 10.5, state: "open" },
    { id: "d3", name: "Example garden, Cedar Close", design_by: "Demo designer", hours_quoted: 27, state: "open" },
    { id: "d4", name: "Example garden, Dale View", design_by: "Someone else", hours_quoted: 32, state: "open" },
    { id: "d5", name: "Example garden, Elm Court", design_by: "Demo designer", hours_quoted: null, state: "open" },
    { id: "d6", name: "Example garden, Fern Way", design_by: "Someone else", hours_quoted: 16, state: "finished" },
  ];
  const DESIGN_KINDS = ["concept", "amendments", "final_pack", "visit_meeting", "calls_emails", "design_other"];
  // seconds already worked before these days, by everyone
  const before = { d1: 9.2 * hour, d2: 9.4 * hour, d3: 29.5 * hour, d4: 6 * hour, d6: 15 * hour };

  const iso = (ms) => new Date(ms).toISOString();
  const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
  const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const londonDate = (ms) => dateFmt.format(new Date(ms));
  const hhmm = (ms) => timeFmt.format(new Date(ms));
  function at(date, hm) {                     // London date and time -> ms
    const [y, mo, d] = date.split("-").map(Number);
    const [hh, mm] = hm.split(":").map(Number);
    const guess = Date.UTC(y, mo - 1, d, hh, mm);
    const shown = Date.parse(londonDate(guess) + "T" + hhmm(guess) + ":00Z");
    return guess - (shown - guess);
  }

  let loggedIn = true;
  let nextId = 1;
  const days = [];                            // { id, day, started_at, finished_at, closed_at, ..., entries: [] }
  const todayDate = () => londonDate(Date.now());

  function addDay(date, startMs) {
    const d = { id: "day" + nextId++, person_id: me.id, day: date, started_at: iso(startMs), finished_at: null,
                closed_at: null, closed_next_day: false, clock_left_running: false, entries: [] };
    days.push(d);
    return d;
  }
  function addEntry(day, designId, kind, fromMs, toMs, extra) {
    const e = { id: "e" + nextId++, day_id: day.id, design_id: designId, kind, note: null, started_at: iso(fromMs),
                ended_at: toMs === null ? null : iso(toMs), how: "clocked", force_stopped: false, end_confirmed_at: null,
                ...(extra || {}) };
    day.entries.push(e);
    return e;
  }

  const yesterday = londonDate(Date.now() - 24 * hour * 1000);
  if (scenario === "gap") {
    const n = Date.now(), d = addDay(todayDate(), n - 180 * minute);
    addEntry(d, "d1", "concept", n - 180 * minute, n - 120 * minute);
    addEntry(d, null, "general_admin", n - 75 * minute, n - 20 * minute);
  } else if (scenario === "morning") {
    const d = addDay(yesterday, at(yesterday, "08:05"));
    addEntry(d, "d1", "concept", at(yesterday, "08:05"), at(yesterday, "12:10"));
    addEntry(d, "d2", "amendments", at(yesterday, "12:40"), at(yesterday, "15:48"));
  } else if (scenario === "left") {
    const d = addDay(yesterday, at(yesterday, "08:02"));
    d.clock_left_running = true;
    addEntry(d, null, "general_admin", at(yesterday, "08:02"), at(yesterday, "13:10"));
    addEntry(d, "d1", "concept", at(yesterday, "13:10"), at(yesterday, "16:30"), { force_stopped: true });
  } else if (scenario === "director") {
    me.is_director = true;
    me.name = "Demo director";
    const n = Date.now(), d = addDay(todayDate(), n - 200 * minute);
    addEntry(d, null, "general_admin", n - 200 * minute, n - 150 * minute);
    addEntry(d, "d1", "concept", n - 150 * minute, n - 60 * minute);
    addEntry(d, "d1", "amendments", n - 60 * minute, n - 30 * minute, { how: "filled_in_after" });
    d.finished_at = iso(n - 30 * minute);
    d.closed_at = iso(n - 30 * minute);
  } else if (scenario === "stopped") {
    const n = Date.now(), d = addDay(todayDate(), n - 200 * minute);
    d.clock_left_running = true;
    addEntry(d, null, "general_admin", n - 200 * minute, n - 150 * minute);
    addEntry(d, "d2", "amendments", n - 150 * minute, n - 4 * minute, { force_stopped: true });
  }

  const allEntries = () => days.flatMap((d) => d.entries);
  const running = () => allEntries().find((e) => e.ended_at === null) || null;
  const today = () => days.find((d) => d.day === todayDate()) || null;
  const stale = () => days.filter((d) => d.day < todayDate() && !d.closed_at).sort((a, b) => (a.day < b.day ? -1 : 1))[0] || null;
  const endOf = (e) => (e.ended_at ? Date.parse(e.ended_at) : Date.now());
  const unconfirmed = (e) => e.force_stopped && !e.end_confirmed_at;

  function checkKind(designId, kind, note) {
    if (DESIGN_KINDS.includes(kind) !== !!designId) throw new Error("Design work needs a design");
    if ((kind === "other" || kind === "design_other") && (note || "").trim().length < 2) {
      throw new Error("\"Other\" needs a note saying what it was");
    }
  }

  return {
    demo: true,

    async loggedIn() { return loggedIn; },
    async signIn() { loggedIn = true; },
    async signOut() { loggedIn = false; },

    async state() {
      const t = today(), s = stale();
      return {
        now: iso(Date.now()),
        today: todayDate(),
        gap_seconds: GAP_SECONDS,
        person: me,
        day: t ? { ...t, entries: undefined } : null,
        running: running(),
        entries: t ? t.entries.map((e) => ({ ...e })) : [],
        stale: s ? { day: { ...s, entries: undefined }, entries: s.entries.map((e) => ({ ...e })) } : null,
      };
    },

    async designs() { return designs.map((d) => ({ ...d })); },

    async totals() {
      const out = { ...before };
      for (const e of allEntries()) {
        if (!e.design_id || unconfirmed(e)) continue;
        out[e.design_id] = (out[e.design_id] || 0) + (endOf(e) - Date.parse(e.started_at)) / 1000;
      }
      return Object.entries(out).map(([design_id, s]) => ({ design_id, worked_seconds: Math.floor(s) }));
    },

    async start(designId, kind, note) {
      checkKind(designId, kind, note);
      if (stale()) throw new Error("An earlier day was left open. Say when you finished it first");
      let t = today();
      if (t && t.closed_at) throw new Error("That day is closed. Only a director can change it");
      const nowIso = iso(Date.now());
      const r = running();
      if (r) r.ended_at = nowIso;
      if (!t) t = addDay(todayDate(), Date.now());
      for (const e of t.entries) if (unconfirmed(e)) e.end_confirmed_at = nowIso;
      return addEntry(t, designId, kind, Date.now(), null, { note: (note || "").trim() || null });
    },

    async stop() {
      const r = running();
      if (!r) return [];
      r.ended_at = iso(Date.now());
      return [r];
    },

    async fillGap(dayId, fromIso, toIso, designId, kind, note) {
      const d = days.find((x) => x.id === dayId);
      if (!d) throw new Error("That is not one of your days");
      if (d.closed_at) throw new Error("That day is closed. Only a director can change it");
      checkKind(designId, kind, note);
      const from = Date.parse(fromIso), to = Date.parse(toIso);
      if (!(to > from)) throw new Error("That stretch ends before it starts");
      if (to > Date.now() + 2 * minute) throw new Error("Time cannot be recorded in the future");
      if (d.entries.some((e) => from < endOf(e) && to > Date.parse(e.started_at))) {
        throw new Error("That overlaps time already on the clock");
      }
      return addEntry(d, designId, kind, from, to, { how: "filled_in_after", note: (note || "").trim() || null });
    },

    async finishDay(dayId, finishedIso) {
      const d = days.find((x) => x.id === dayId);
      if (!d) throw new Error("That is not one of your days");
      if (d.closed_at) throw new Error("That day is already finished");
      const isToday = d.day === todayDate();
      const list = d.entries.slice().sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
      const last = list[list.length - 1] || null;
      const live = isToday ? list.find((e) => e.ended_at === null) : null;
      const pend = last && (unconfirmed(last) || (!isToday && last.ended_at === null)) ? last : null;
      let leftRunning = false;
      const finished = finishedIso ? Date.parse(finishedIso) : null;
      let pendEnd = null;
      if (pend) {
        if (finished === null) throw new Error("Say when you finished");
        if (finished <= Date.parse(pend.started_at)) throw new Error("That clock started at " + hhmm(Date.parse(pend.started_at)) + ". Give a time after that");
        if (pend.ended_at && finished > Date.parse(pend.ended_at)) throw new Error("That clock was stopped at " + hhmm(Date.parse(pend.ended_at)) + ". Give a time up to then");
        pendEnd = finished;
        leftRunning = true;
      }
      const t = finished === null ? Date.now() : finished;
      const ends = list.map((e) => (e === pend ? pendEnd : e === live ? Date.now() : endOf(e)));
      const lastEnd = ends.length ? Math.max(...ends) : null;
      if (lastEnd !== null) {
        if (t < lastEnd - 1000) throw new Error("You had a clock running until " + hhmm(lastEnd));
        let gapFrom = null;
        for (let i = 1; i < list.length && gapFrom === null; i++) {
          if (Date.parse(list[i].started_at) - ends[i - 1] > GAP_SECONDS * 1000) gapFrom = ends[i - 1];
        }
        if (gapFrom === null && t - lastEnd > GAP_SECONDS * 1000) gapFrom = lastEnd;
        if (gapFrom !== null) throw new Error("There is time with no clock from " + hhmm(gapFrom) + ". Say what it was first");
      }
      if (t > Date.now() + 2 * minute) throw new Error("The finish time cannot be in the future");
      if (londonDate(t) !== d.day) throw new Error("The finish time must be on the day itself");
      if (live) live.ended_at = iso(Date.now());
      if (pend) { pend.ended_at = iso(pendEnd); pend.end_confirmed_at = iso(Date.now()); }
      d.finished_at = iso(t);
      d.closed_at = iso(Date.now());
      d.closed_next_day = !isToday;
      d.clock_left_running = d.clock_left_running || leftRunning;
      return { ...d, entries: undefined };
    },

    // ---- the directors' page

    async directorDesigns() {
      if (!me.is_director) throw new Error("Directors only");
      const worked = Object.fromEntries((await this.totals()).map((t) => [t.design_id, t.worked_seconds]));
      const amend = { d1: 1.5 * hour, d3: 6 * hour, d6: 2 * hour };
      const month = (back) => { const t = new Date(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() - back); return t.toISOString().slice(0, 10); };
      const rows = designs.map((g) => ({
        design_id: g.id, name: g.name, design_by: g.design_by, hours_quoted: g.hours_quoted, state: g.state, crm_active: true,
        finished_on: g.state === "open" ? null : month(0), worked_seconds: worked[g.id] || 0,
        amendments_seconds: amend[g.id] || 0, unconfirmed_seconds: g.id === "d2" ? 3.3 * hour : 0,
      }));
      rows.push({ design_id: "d7", name: "Example garden, Gorse Hill", design_by: "Demo designer", hours_quoted: 19, state: "finished",
                  crm_active: false, finished_on: month(1), worked_seconds: 26.7 * hour, amendments_seconds: 9 * hour, unconfirmed_seconds: 0 });
      rows.push({ design_id: "d8", name: "Example garden, Hazel Bank", design_by: "Someone else", hours_quoted: 22, state: "stopped",
                  crm_active: false, finished_on: month(1), worked_seconds: 20.25 * hour, amendments_seconds: 0, unconfirmed_seconds: 0 });
      return rows;
    },

    async directorPeople(from) {
      if (!me.is_director) throw new Error("Directors only");
      const t = new Date(todayDate() + "T12:00:00Z");
      t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
      if (from !== t.toISOString().slice(0, 10)) return [];
      return [
        { person_id: "p2", name: "Designer A", design_seconds: 23.4 * hour, other_seconds: 8.25 * hour, filled_seconds: 2.8 * hour,
          unconfirmed_seconds: 0, days: 4, days_not_closed_on_the_day: 0, days_clock_left_running: 0 },
        { person_id: "p3", name: "Designer B", design_seconds: 14.75 * hour, other_seconds: 9.5 * hour, filled_seconds: 7.75 * hour,
          unconfirmed_seconds: 3.3 * hour, days: 4, days_not_closed_on_the_day: 2, days_clock_left_running: 1 },
      ];
    },

    async people() {
      return [{ id: me.id, name: me.name }, { id: "p2", name: "Designer A" }, { id: "p3", name: "Designer B" }];
    },

    async dayEntries(date, personId) {
      return days.filter((x) => x.day === date && (!personId || personId === me.id))
        .map((x) => ({ ...x, entries: x.entries.map((e) => ({ ...e })) }));
    },

    async changeEntry(id, patch) {
      const e = allEntries().find((x) => x.id === id);
      if (!e) throw new Error("That entry could not be changed");
      const next = { ...e, ...patch };
      checkKind(next.design_id, next.kind, next.note);
      if (next.ended_at && !(Date.parse(next.ended_at) > Date.parse(next.started_at))) throw new Error("That entry ends before it starts");
      const day = days.find((x) => x.id === e.day_id);
      if (day.entries.some((o) => o !== e && Date.parse(next.started_at) < endOf(o) && endOf(next) > Date.parse(o.started_at))) {
        throw new Error("That overlaps time already on the clock");
      }
      Object.assign(e, patch);
    },

    async deleteEntry(id) {
      for (const day of days) {
        const i = day.entries.findIndex((x) => x.id === id);
        if (i >= 0) { day.entries.splice(i, 1); return; }
      }
      throw new Error("That entry could not be deleted");
    },

    async reopenDay(id) {
      const day = days.find((x) => x.id === id);
      if (!day || !day.closed_at) throw new Error("That day is not finished, so there is nothing to open");
      day.closed_at = null;
      day.finished_at = null;
      day.closed_next_day = false;
      return { ...day, entries: undefined };
    },
  };
};
