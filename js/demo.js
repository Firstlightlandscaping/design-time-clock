// A pretend database for trying the screen: add ?demo to the page address. Nothing is saved,
// nothing is sent anywhere, and every name here is made up. It offers the same calls as api.js
// and keeps the same rules as the real database, so the screens can be walked without it.
//
//   ?demo            a fresh morning
//   ?demo=gap        today, with 45 minutes that had no clock
//   ?demo=morning    yesterday was left open (last clock stopped at 15:48)
//   ?demo=left       yesterday a clock was left running and was stopped at 16:30
//   ?demo=stopped    today, the clock has just been stopped at 16:30
//   ?demo=director   logged in as a director, to see the directors' page (also the Directors' time tab)
//   ?demo=missed     set hours of 8 a day; the last two working days have no clock at all
//   ?demo=short      set hours of 8 a day; today started three hours ago, so finishing now is short
window.makeDemoApi = function (scenario) {
  const me = { id: "demo-person", name: "Demo designer", is_director: false, crm_names: ["Demo designer"] };
  const hour = 3600, minute = 60 * 1000;
  const GAP_SECONDS = 600, SHORT_SECONDS = 900;
  let dayHours = null;                        // the demo person's set hours; null = none (no "missed", no "short")
  const daysOff = [];                         // { person_id, day, reason, note, said_by }
  const waitingOff = new Set();               // the directors' demo: days already answered there
  const directorTime = [];                    // directors' own time on a design; never part of its hours
  let timeSeq = 0;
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
                closed_at: null, closed_next_day: false, clock_left_running: false, opened_after: false,
                short_reason: null, short_note: null, entries: [] };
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
  const daysBack = (n) => londonDate(Date.now() - n * 24 * hour * 1000);
  const weekday = (date) => { const g = new Date(date + "T12:00:00Z").getUTCDay(); return g >= 1 && g <= 5; };
  // the demo person's working days are Monday to Friday
  const expectedOn = (date) => (dayHours && weekday(date) ? dayHours * hour : null);
  function missed() {
    if (!dayHours || !days.length) return [];
    const first = days.reduce((a, d) => (d.day < a ? d.day : a), days[0].day);
    const out = [];
    for (let n = 30; n >= 1; n--) {
      const date = daysBack(n);
      if (date > first && weekday(date) && !days.some((d) => d.day === date)
          && !daysOff.some((o) => o.person_id === me.id && o.day === date)) out.push(date);
    }
    return out;
  }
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
    const typed = (design_id, kind, note, back, hours, who) => ({ id: "t" + (++timeSeq), n: timeSeq, person_id: who || me.id, design_id, kind, note,
      day: daysBack(back), started_at: null, seconds: hours * hour, how: "typed", left_running: false });
    directorTime.push(typed("d1", "survey", null, 48, 2.5), typed("d1", "meeting", null, 20, 1, "p9"), typed("d3", "survey", null, 120, 3),
      { ...typed("d3", "meeting", null, 6, 14.5), how: "clocked", left_running: true, started_at: iso(Date.now() - 6 * 24 * hour * 1000) });
    const n = Date.now(), d = addDay(todayDate(), n - 200 * minute);
    addEntry(d, null, "general_admin", n - 200 * minute, n - 150 * minute);
    addEntry(d, "d1", "concept", n - 150 * minute, n - 60 * minute);
    addEntry(d, "d1", "amendments", n - 60 * minute, n - 30 * minute, { how: "filled_in_after" });
    d.finished_at = iso(n - 30 * minute);
    d.closed_at = iso(n - 30 * minute);
  } else if (scenario === "missed") {
    dayHours = 8;
    // a finished day a few working days back, then nothing since
    let n = 1, gone = 0;
    while (gone < 3) { if (weekday(daysBack(n))) gone++; if (gone < 3) n++; }
    const date = daysBack(n), d = addDay(date, at(date, "08:00"));
    addEntry(d, "d1", "concept", at(date, "08:00"), at(date, "16:00"));
    d.finished_at = iso(at(date, "16:00"));
    d.closed_at = iso(at(date, "16:00"));
  } else if (scenario === "short") {
    dayHours = 8;
    const n = Date.now(), d = addDay(todayDate(), n - 180 * minute);
    addEntry(d, "d1", "concept", n - 180 * minute, n - 60 * minute);
    addEntry(d, "d2", "amendments", n - 60 * minute, null);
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
        short_seconds: SHORT_SECONDS,
        person: { ...me, day_hours: dayHours },
        expected_today: expectedOn(todayDate()),
        missed: missed(),
        day: t ? { ...t, entries: undefined } : null,
        running: running(),
        entries: t ? t.entries.map((e) => ({ ...e })) : [],
        stale: s ? { day: { ...s, entries: undefined }, expected: expectedOn(s.day), entries: s.entries.map((e) => ({ ...e })) } : null,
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
      if (!t && missed().length) throw new Error("A working day has no clock. Say what it was first");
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
      if (from < Date.parse(d.started_at) - minute) throw new Error("That is before your day started");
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
      const dayStart = Date.parse(d.started_at);
      if (lastEnd !== null && t < lastEnd - 1000) throw new Error("You had a clock running until " + hhmm(lastEnd));
      let gapFrom = null;
      if (list.length && Date.parse(list[0].started_at) - dayStart > GAP_SECONDS * 1000) gapFrom = dayStart;
      for (let i = 1; i < list.length && gapFrom === null; i++) {
        if (Date.parse(list[i].started_at) - ends[i - 1] > GAP_SECONDS * 1000) gapFrom = ends[i - 1];
      }
      const from = lastEnd === null ? dayStart : lastEnd;
      if (gapFrom === null && t - from > GAP_SECONDS * 1000) gapFrom = from;
      if (gapFrom !== null) throw new Error("There is time with no clock from " + hhmm(gapFrom) + ". Say what it was first");
      const expected = expectedOn(d.day);
      const isShort = expected !== null && (t - dayStart) / 1000 < expected - SHORT_SECONDS;
      if (isShort && !d.short_reason) throw new Error("That day is shorter than your hours. Add the time or say why first");
      if (!isShort) { d.short_reason = null; d.short_note = null; }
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

    // ---- set hours

    async dayOff(date, reason, note, all) {
      const list = missed();
      if (!list.includes(date)) throw new Error("That is not a working day waiting for an answer");
      if (reason === "other" && (note || "").trim().length < 2) throw new Error("\"Other\" needs a note saying what it was");
      const which = all ? list : [date];
      for (const day of which) daysOff.push({ person_id: me.id, day, reason, note: (note || "").trim() || null, said_by: me.id });
      return which.length;
    },

    async openMissedDay(date, startIso) {
      if (!missed().includes(date)) throw new Error("A day can only be started on the day itself");
      if (londonDate(Date.parse(startIso)) !== date) throw new Error("The start time must be on the day itself");
      const d = addDay(date, Date.parse(startIso));
      d.opened_after = true;
      return { ...d, entries: undefined };
    },

    async unopenMissedDay(dayId) {
      const i = days.findIndex((x) => x.id === dayId && x.opened_after && !x.closed_at && !x.entries.length);
      if (i < 0) throw new Error("That day already has time on it");
      days.splice(i, 1);
    },

    async startEarlier(dayId, startIso) {
      const d = days.find((x) => x.id === dayId && !x.closed_at);
      if (!d) throw new Error("That is not one of your open days");
      const t = Date.parse(startIso);
      if (londonDate(t) !== d.day) throw new Error("The start time must be on the day itself");
      const first = d.entries.length ? Math.min(...d.entries.map((e) => Date.parse(e.started_at))) : t;
      if (t > Date.parse(d.started_at) && t > first) throw new Error("The start of a day cannot be after its first clock");
      d.started_at = startIso;
      return { ...d, entries: undefined };
    },

    async sayShort(dayId, reason, note) {
      const d = days.find((x) => x.id === dayId && !x.closed_at);
      if (!d) throw new Error("That is not one of your open days");
      if (reason === "other" && (note || "").trim().length < 2) throw new Error("\"Other\" needs a note saying why");
      d.short_reason = reason;
      d.short_note = (note || "").trim() || null;
      return { ...d, entries: undefined };
    },

    async pushKey() { return null; },
    async pushSubscribe() {},

    // ---- the directors' page

    async directorToday() {
      if (!me.is_director) throw new Error("Directors only");
      const n = Date.now(), t = today();
      const back = [];                          // the last two working days
      for (let k = 1; back.length < 2; k++) if (weekday(daysBack(k))) back.push(daysBack(k));
      const waiting = [
        { person_id: "p2", name: "Designer A", day: back[1], what: "no_clock" },
        { person_id: "p3", name: "Designer B", day: back[0], what: "not_finished" },
      ].filter((w) => !waitingOff.has(w.person_id + w.day));
      return {
        now: iso(n), today: todayDate(),
        people: [
          { id: "p2", name: "Designer A", usual_start: "08:00:00", expected: 8 * hour, used: true, off: null, last_stop: null,
            day: { started_at: iso(n - 95 * minute), finished_at: null, closed_at: null, short_reason: null },
            running: { kind: "concept", design: "Example garden, Ashby Road", note: null, started_at: iso(n - 95 * minute) } },
          { id: "p3", name: "Designer B", usual_start: "00:00:00", expected: 6.5 * hour, used: true, off: null, last_stop: null,
            day: null, running: null },
          { id: "p4", name: "Designer C", usual_start: "08:00:00", expected: 8 * hour, used: true, off: null, last_stop: iso(n - 50 * minute),
            day: { started_at: iso(n - 170 * minute), finished_at: null, closed_at: null, short_reason: null }, running: null },
          { id: me.id, name: me.name, usual_start: null, expected: null, used: true, off: null,
            day: t ? { ...t, entries: undefined } : null, running: null, last_stop: null },
        ],
        waiting,
      };
    },

    async directorDayOff(personId, date, reason, note) {
      if (!me.is_director) throw new Error("Directors only");
      waitingOff.add(personId + date);
      daysOff.push({ person_id: personId, day: date, reason, note: (note || "").trim() || null, said_by: me.id });
    },

    async directorDayOffRemove(personId, date) {
      const i = daysOff.findIndex((o) => o.person_id === personId && o.day === date);
      if (i >= 0) daysOff.splice(i, 1);
      waitingOff.delete(personId + date);
    },

    async daysOff(date, personId) {
      return daysOff.filter((o) => o.day === date && (!personId || o.person_id === personId)).map((o) => ({ ...o }));
    },

    async directorTime() {
      if (!me.is_director) throw new Error("Directors only");
      const name = (id) => (designs.find((g) => g.id === id) || { name: "A design" }).name;
      return directorTime.slice().sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.n - a.n))
        .map((t) => ({ ...t, design: { name: name(t.design_id) }, person: { name: t.person_id === me.id ? me.name : "Other director" } }));
    },

    async directorTimeStart(designId, kind, note) {
      if (!me.is_director) throw new Error("Directors only");
      if (kind === "other" && (note || "").trim().length < 2) throw new Error("\"Other\" needs a few words saying what it was");
      const n = Date.now();
      for (const t of directorTime) if (t.seconds === null && t.person_id === me.id) t.seconds = Math.max(1, Math.floor((n - Date.parse(t.started_at)) / 1000));
      const r = running();
      if (r) r.ended_at = iso(n);
      directorTime.push({ id: "t" + (++timeSeq), n: timeSeq, person_id: me.id, design_id: designId, kind, note: (note || "").trim() || null,
                          day: todayDate(), started_at: iso(n), seconds: null, how: "clocked", left_running: false });
    },

    async directorTimeStop() {
      const t = directorTime.find((x) => x.seconds === null && x.person_id === me.id);
      if (!t) throw new Error("There is no clock running");
      t.seconds = Math.max(1, Math.floor((Date.now() - Date.parse(t.started_at)) / 1000));
    },

    async directorTimeAdd(designId, kind, note, day, minutes) {
      if (!me.is_director) throw new Error("Directors only");
      if (day > todayDate()) throw new Error("The date cannot be in the future");
      directorTime.push({ id: "t" + (++timeSeq), n: timeSeq, person_id: me.id, design_id: designId, kind, note: (note || "").trim() || null,
                          day, started_at: null, seconds: minutes * 60, how: "typed", left_running: false });
    },

    async directorTimeChange(id, designId, kind, note, day, minutes) {
      const t = directorTime.find((x) => x.id === id);
      if (!t) throw new Error("That entry is not there any more");
      Object.assign(t, { design_id: designId, kind, note: (note || "").trim() || null, day, seconds: minutes * 60, left_running: false });
    },

    async directorTimeDelete(id) {
      const i = directorTime.findIndex((x) => x.id === id);
      if (i < 0) throw new Error("That entry is not there any more");
      directorTime.splice(i, 1);
    },

    async directorDesigns() {
      if (!me.is_director) throw new Error("Directors only");
      const dirSecs = (id) => directorTime.filter((t) => t.design_id === id)
        .reduce((sum, t) => sum + (t.seconds === null ? Math.floor((Date.now() - Date.parse(t.started_at)) / 1000) : t.seconds), 0);
      const survey = { d1: daysBack(48), d2: daysBack(9), d3: daysBack(120), d4: daysBack(0), d6: daysBack(75) };
      const worked = Object.fromEntries((await this.totals()).map((t) => [t.design_id, t.worked_seconds]));
      const amend = { d1: 1.5 * hour, d3: 6 * hour, d6: 2 * hour };
      const month = (back) => { const t = new Date(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() - back); return t.toISOString().slice(0, 10); };
      const rows = designs.map((g) => ({
        design_id: g.id, name: g.name, design_by: g.design_by, hours_quoted: g.hours_quoted, state: g.state, crm_active: true,
        finished_on: g.state === "open" ? null : month(0), worked_seconds: worked[g.id] || 0,
        amendments_seconds: amend[g.id] || 0, unconfirmed_seconds: g.id === "d2" ? 3.3 * hour : 0,
        survey_date: survey[g.id] || null, directors_seconds: dirSecs(g.id),
      }));
      rows.push({ design_id: "d7", name: "Example garden, Gorse Hill", design_by: "Demo designer", hours_quoted: 19, state: "finished",
                  crm_active: false, finished_on: month(1), worked_seconds: 26.7 * hour, amendments_seconds: 9 * hour, unconfirmed_seconds: 0,
                  survey_date: daysBack(150), directors_seconds: 4 * hour });
      rows.push({ design_id: "d8", name: "Example garden, Hazel Bank", design_by: "Someone else", hours_quoted: 22, state: "stopped",
                  crm_active: false, finished_on: month(1), worked_seconds: 20.25 * hour, amendments_seconds: 0, unconfirmed_seconds: 0,
                  survey_date: null, directors_seconds: 0 });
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
