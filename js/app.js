// The designer's screen. One page: log in, pick a design, press what you are doing, the clock runs.
// It never decides who may see what and never sends a time: the database does both (see supabase/).
(function () {
  "use strict";

  const cfg = window.CLOCK_CONFIG;
  const demo = new URLSearchParams(location.search).has("demo");
  const api = demo ? window.makeDemoApi(new URLSearchParams(location.search).get("demo")) : window.makeApi(cfg);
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
  // why a working day has no clock, and why a day is shorter than the person's hours
  const OFF_REASONS = [["holiday", "Holiday"], ["sick", "Sick"], ["other", "Other"]];
  const SHORT_REASONS = [["holiday", "Holiday"], ["sick", "Sick"], ["appointment", "Appointment"], ["other", "Other"]];
  const REASON = Object.fromEntries(SHORT_REASONS);
  const NEAR_SHARE = 0.15;      // "close to its hours" when under 15% is left
  const NUDGE_MINUTES = 30;     // remind when nothing has been on the clock this long
  const REFRESH_MS = 60 * 1000;
  const STOP_TIME = "16:30";    // a clock still running then is stopped by the database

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
      else if (k === "style") el.style.cssText = v;   // set from script: the page's rules forbid style attributes
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const pad = (n) => String(n).padStart(2, "0");
  const iso = (ms) => new Date(ms).toISOString();

  // Every time on the page is London time, whatever the computer is set to.
  const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
  const nameFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
  const hhmm = (t) => timeFmt.format(new Date(t));
  const londonDate = (ms) => dateFmt.format(new Date(ms));                       // "2026-12-18"
  const dayName = (date) => nameFmt.format(new Date(date + "T12:00:00Z")).replace(",", "");   // "Friday 18 December"

  // "2026-12-18" and "15:48" in London -> the moment, in ms
  function londonMs(date, hm) {
    const [y, mo, d] = date.split("-").map(Number);
    const [hh, mm] = hm.split(":").map(Number);
    const guess = Date.UTC(y, mo - 1, d, hh, mm);
    const shown = Date.parse(londonDate(guess) + "T" + hhmm(guess) + ":00Z");
    return guess - (shown - guess);
  }

  // what someone typed in a time box -> ms on that date, or null
  function typedTime(date, text) {
    const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(text || "");
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    return londonMs(date, pad(Number(m[1])) + ":" + m[2]);
  }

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

  const emptyPick = () => ({ group: null, kind: null, designId: null, note: "" });

  const S = {
    screen: "loading",          // loading | login | noperson | clock
    view: "clock",              // clock | directors (directors only)
    person: null,
    designs: [],
    totals: {},                 // design id -> seconds worked by everyone, as at totalsAt
    totalsAt: 0,
    running: null,
    entries: [],
    day: null,
    stale: null,                // an earlier day that was never finished: { day, entries, expected }
    missed: [],                 // earlier working days with no clock and no answer, oldest first
    expectedToday: null,        // seconds this person is expected to work today, or null
    shortLimitMs: 15 * 60 * 1000,   // a day this much shorter than the hours must be explained
    gapMs: 10 * 60 * 1000,      // a stretch with no clock longer than this must be explained
    offset: 0,                  // database time minus this computer's time, in ms
    lastSync: 0,
    selected: store.get("design"),
    paused: store.get("paused"),
    noteFor: null,              // "design" | "other" while the "Other" note box is open
    noteText: "",
    // the gap question
    gapKey: null,
    pick: emptyPick(),
    splitOn: false,
    splitAt: "",
    rest: null,                 // what is left of a gap after "it was more than one thing"
    // finishing a day
    finishOpen: false,          // today's Finish day form
    tailOpen: false,            // explaining the stretch between the last clock and now
    morningAt: null,            // the finish time chosen for the day left open, in ms
    timeText: "",
    // a working day with no clock
    offPick: null,              // "worked" | "holiday" | "sick" | "other"
    offNote: "",
    offStart: "",
    offAll: false,
    // a day shorter than the hours
    shortPick: null,
    shortNote: "",
    earlyOpen: false,
    earlyText: "",
    shortEnd: null,             // the finish time typed for a clock the database stopped, while "why short" is asked
    error: "",
    offline: false,
    pip: null,
    nudgedFor: null,
    nudge: null,
  };

  const now = () => Date.now() + S.offset;
  const designById = (id) => S.designs.find((d) => d.id === id) || null;
  const endOf = (e) => (e.ended_at ? Date.parse(e.ended_at) : now());
  const startOf = (e) => Date.parse(e.started_at);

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

  const oneLine = (thing) => { const d = describe(thing); return thing.design_id ? d.main + ", " + d.sub : d.main; };

  function lastEntry(entries) {
    return entries.reduce((a, b) => (!a || startOf(b) > startOf(a) ? b : a), null);
  }

  function lastStopMs() {
    const ends = S.entries.filter((e) => e.ended_at).map((e) => Date.parse(e.ended_at));
    return ends.length ? Math.max(...ends) : null;
  }

  // The day's last clock, if the database stopped it and the person has not yet said when they
  // really finished. On a day left open, a clock still running counts the same.
  function unconfirmed(entries, earlierDay) {
    const e = lastEntry(entries);
    if (!e) return null;
    if (e.force_stopped && !e.end_confirmed_at) return e;
    if (earlierDay && !e.ended_at) return e;
    return null;
  }

  // Stretches with no clock longer than the limit. endMs: where the day ends, to check the last stretch too.
  // fromIso and toIso are the database's own times for the two ends. They are finer than the
  // millisecond this page counts in, and are sent back as they came so nothing overlaps.
  // day: the day itself, so the stretch between its start and its first clock is checked as well.
  function findGaps(entries, endMs, day) {
    const list = entries.slice().sort((a, b) => startOf(a) - startOf(b));
    const gaps = [];
    const dayStart = day ? Date.parse(day.started_at) : null;
    if (dayStart !== null && list.length && startOf(list[0]) - dayStart > S.gapMs) {
      gaps.push({ from: dayStart, to: startOf(list[0]), fromIso: day.started_at, toIso: list[0].started_at, lead: true });
    }
    if (dayStart !== null && !list.length && endMs !== null && endMs - dayStart > S.gapMs) {
      gaps.push({ from: dayStart, to: endMs, fromIso: day.started_at, tail: true });
    }
    for (let i = 1; i < list.length; i++) {
      const from = endOf(list[i - 1]), to = startOf(list[i]);
      if (to - from > S.gapMs) gaps.push({ from, to, fromIso: list[i - 1].ended_at, toIso: list[i].started_at });
    }
    if (endMs !== null && list.length) {
      const last = list.reduce((a, b) => (endOf(b) > endOf(a) ? b : a));
      const from = endOf(last);
      if (endMs - from > S.gapMs) gaps.push({ from, to: endMs, fromIso: last.ended_at, tail: true });
    }
    return gaps;
  }

  // The day left open, as it will be once the chosen finish time is applied.
  function staleEntries() {
    const pend = unconfirmed(S.stale.entries, true);
    if (!pend || S.morningAt === null) return S.stale.entries;
    return S.stale.entries.map((e) => (e === pend ? { ...e, ended_at: iso(S.morningAt) } : e));
  }

  // The one question that must be answered now, or null.
  function currentGap() {
    if (S.rest) return S.rest;
    if (S.stale) {
      if (S.morningAt === null) return null;
      const g = findGaps(staleEntries(), S.morningAt, S.stale.day)[0];
      return g ? { ...g, dayId: S.stale.day.id } : null;
    }
    if (!S.day || S.day.closed_at) return null;
    const inner = findGaps(S.entries, null, S.day)[0];
    if (inner) return { ...inner, dayId: S.day.id };
    if (S.tailOpen && !S.running) {
      const tail = findGaps(S.entries, now(), S.day).find((g) => g.tail);
      if (tail) return { ...tail, dayId: S.day.id, toNow: true };
    }
    return null;
  }

  // How far a day falls short of the person's hours, in ms; 0 if it does not, or they have no set hours.
  function shortOf(expectedSeconds, day, endMs) {
    if (!expectedSeconds || !day) return 0;
    const lack = expectedSeconds * 1000 - (endMs - Date.parse(day.started_at));
    return lack > S.shortLimitMs ? lack : 0;
  }

  // ---------------------------------------------------------------- talking to the database

  async function load() {
    const [st, designs, totals] = await Promise.all([api.state(), api.designs(), api.totals()]);
    S.offset = Date.parse(st.now) - Date.now();
    S.totalsAt = Date.parse(st.now);
    S.lastSync = Date.now();
    S.person = st.person;
    S.day = st.day;
    S.running = st.running;
    S.entries = st.entries || [];
    S.stale = st.stale || null;
    S.missed = st.missed || [];
    S.expectedToday = st.expected_today || null;
    if (st.gap_seconds) S.gapMs = st.gap_seconds * 1000;
    if (st.short_seconds) S.shortLimitMs = st.short_seconds * 1000;
    if (!S.stale) S.morningAt = null;
    S.designs = designs;
    S.totals = Object.fromEntries(totals.map((t) => [t.design_id, Number(t.worked_seconds)]));
    if (S.selected && !designById(S.selected)) S.selected = null;
    if (!S.selected && S.running && S.running.design_id) S.selected = S.running.design_id;
    if (S.running) setPaused(null);
    S.offline = false;
    clearReminders();
  }

  function signature() {
    const g = currentGap();
    return JSON.stringify([S.screen, S.running && S.running.id, S.entries.length,
      S.entries.map((e) => [e.ended_at, e.end_confirmed_at]),
      S.designs.map((d) => [d.id, d.name, d.hours_quoted]), S.selected, S.paused, S.noteFor, S.error, S.offline,
      !!S.pip, S.person && S.person.id, S.day && S.day.closed_at, S.stale && S.stale.day.id,
      S.stale && S.stale.entries.length, g && [g.dayId, g.from, g.toNow ? 0 : g.to], S.finishOpen, S.morningAt,
      S.missed, S.day && [S.day.started_at, S.day.short_reason], S.stale && [S.stale.day.started_at, S.stale.day.short_reason]]);
  }

  async function refresh() {
    if (S.screen !== "clock") return;
    const before = signature();
    try { await load(); } catch (e) { S.offline = true; }
    if (signature() !== before && S.view !== "directors") render();
    tick();
  }

  // After every action: if the day left open has a finish time and nothing left to explain, close it.
  async function advance() {
    if (!S.stale || S.morningAt === null || currentGap()) return;
    if (shortOf(S.stale.expected, S.stale.day, S.morningAt) && !S.stale.day.short_reason) return;   // the screen asks why
    try {
      await api.finishDay(S.stale.day.id, iso(S.morningAt));
      S.timeText = "";
    } catch (e) {
      S.error = e.message || "That did not work. Try again.";
    }
    S.morningAt = null;
    await load();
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
    try { await load(); await advance(); } catch (e) { S.offline = true; }
    document.body.classList.remove("busy");
    render();
  }

  function setPaused(p) {
    S.paused = p;
    store.set("paused", p);
  }

  function fail(message) {
    S.error = message;
    render();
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
    if (S.day && S.day.closed_at) return fail("Your day is finished. If that was a mistake, ask Neal or Liam to open it again.");
    if (group === "design" && !S.selected) return fail("Choose the design first (step 1), then press what you are doing.");
    const designId = group === "design" ? S.selected : null;
    if (kind === "design_other" || kind === "other") {
      S.noteFor = group;
      S.noteText = "";
      render();
      return;
    }
    S.noteFor = null;
    if (S.running && S.running.kind === kind && (S.running.design_id || null) === designId) { render(); return; } // already on it
    askForReminders();
    act(() => api.start(designId, kind, null));
  }

  function startOther() {
    const note = S.noteText.trim();
    if (note.length < 2) return fail("Type what it was first, then press Start.");
    const group = S.noteFor;
    S.noteFor = null;
    askForReminders();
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

  // what "Resume" would start again: what was paused, or the clock the database stopped at 16:30
  function resumable() {
    if (S.paused) return S.paused;
    const f = !S.running && S.day && !S.day.closed_at && unconfirmed(S.entries, false);
    return f ? { design_id: f.design_id || null, kind: f.kind, note: f.note || null } : null;
  }

  function resume() {
    const p = resumable();
    if (!p) return;
    if (p.design_id && !designById(p.design_id)) {
      setPaused(null);
      return fail("That design is not on the list any more. Choose what you are doing.");
    }
    askForReminders();
    act(() => api.start(p.design_id, p.kind, p.note));
  }

  // ---- the gap question

  function pickKind(group, kind) {
    S.pick.group = group;
    S.pick.kind = kind;
    S.error = "";
    render();
  }

  function saveGap() {
    const g = currentGap();
    if (!g) return;
    const p = S.pick;
    if (!p.kind) return fail("Press what it was, then Save.");
    if (p.group === "design" && !p.designId) return fail("Choose which design it was on, then Save.");
    const note = p.note.trim();
    if ((p.kind === "design_other" || p.kind === "other") && note.length < 2) return fail("Type a few words saying what it was, then Save.");

    const to = g.toNow ? now() - 1000 : g.to;
    let until = to;
    if (S.splitOn) {
      until = typedTime(londonDate(g.from), S.splitAt);
      const first = g.from + 60000, last = to - 60000;
      if (until === null || until < first || until > last) {
        return fail("Give the time the first part ended, between " + hhmm(first + 59000) + " and " + hhmm(last) + ".");
      }
    }
    const split = S.splitOn;
    act(async () => {
      const fromIso = g.fromIso || iso(g.from);
      const toIso = split || g.toNow ? iso(until) : g.toIso || iso(g.to);
      await api.fillGap(g.dayId, fromIso, toIso, p.group === "design" ? p.designId : null, p.kind,
        p.kind === "design_other" || p.kind === "other" ? note : null);
      S.rest = split ? { dayId: g.dayId, from: until, to: g.to, toIso: g.toIso, toNow: g.toNow, tail: g.tail } : null;
      if (!split) S.tailOpen = false;
      S.gapKey = null;
    });
  }

  // ---- finishing today

  function resetShort() {
    S.shortPick = null;
    S.shortNote = "";
    S.earlyOpen = false;
    S.earlyText = "";
  }

  function openFinish() {
    S.finishOpen = true;
    S.tailOpen = false;
    S.shortEnd = null;
    resetShort();
    S.timeText = "";
    S.error = "";
    render();
  }

  function closeFinish() {
    S.finishOpen = false;
    S.tailOpen = false;
    S.shortEnd = null;
    resetShort();
    S.rest = null;
    S.error = "";
    render();
  }

  function closeDay() {
    const pend = !S.running && unconfirmed(S.entries, false);
    let at = null;
    if (pend) {
      at = S.shortEnd !== null ? S.shortEnd : stopTimeFrom(pend, S.timeText);
      if (at === null) return;
    }
    // shorter than the person's hours: the form asks why before the day can close
    if (shortOf(S.expectedToday, S.day, at === null ? now() : at) && !S.day.short_reason) {
      if (pend) S.shortEnd = at;
      S.error = "";
      return render();
    }
    act(async () => {
      await api.finishDay(S.day.id, at === null ? null : iso(at));
      S.finishOpen = false;
      S.shortEnd = null;
      setPaused(null);
    });
  }

  // ---- a day shorter than the person's hours

  function saveShort(day) {
    const p = S.shortPick;
    if (!p) return fail("Press why the day is short, then Save.");
    const note = S.shortNote.trim();
    if (p === "other" && note.length < 2) return fail("Type a few words saying why, then Save.");
    act(async () => {
      await api.sayShort(day.id, p, p === "other" ? note : null);
      resetShort();
    });
  }

  // "I started earlier" was given the wrong time: put the start back to the day's first clock
  function undoEarlier(g) {
    act(async () => {
      await api.startEarlier(g.dayId, g.toIso);
      S.gapKey = null;
    });
  }

  function saveEarlier(day) {
    const start = Date.parse(day.started_at);
    const at = typedTime(day.day, S.earlyText);
    if (at === null || at >= start) return fail("Give the time you started, before " + hhmm(start) + ".");
    act(async () => {
      await api.startEarlier(day.id, iso(at));
      resetShort();
    });
  }

  // ---- a working day with no clock

  function resetOff() {
    S.offPick = null;
    S.offNote = "";
    S.offStart = "";
    S.offAll = false;
  }

  function saveOff() {
    const day = S.missed[0], p = S.offPick;
    if (!p) return fail("Press what the day was.");
    if (p === "worked") {
      const at = typedTime(day, S.offStart);
      if (at === null) return fail("Give the time you started that day, like 08:00.");
      return act(async () => {
        await api.openMissedDay(day, iso(at));
        resetOff();
        S.timeText = "";
      });
    }
    const note = S.offNote.trim();
    if (p === "other" && note.length < 2) return fail("Type a few words saying what it was, then Save.");
    act(async () => {
      await api.dayOff(day, p, p === "other" ? note : null, S.offAll && S.missed.length > 1);
      resetOff();
    });
  }

  function notWorkedAfterAll() {
    const day = S.stale.day;
    act(async () => {
      await api.unopenMissedDay(day.id);
      S.morningAt = null;
      S.timeText = "";
    });
  }

  // a typed time for a clock the database stopped: after it started, no later than the stop
  function stopTimeFrom(pend, text) {
    const date = londonDate(startOf(pend));
    let at = typedTime(date, text);
    const stop = pend.ended_at ? Date.parse(pend.ended_at) : Math.min(now(), londonMs(date, "23:59"));
    if (at !== null && at > stop && hhmm(at) === hhmm(stop)) at = stop;
    if (at === null || at <= startOf(pend) || at > stop) {
      fail("Give the time you finished, after " + hhmm(startOf(pend)) + " and no later than " + hhmm(stop) + ".");
      return null;
    }
    return at;
  }

  // ---- the day that was left open

  function useMorningTime(ms) {
    S.morningAt = ms;
    S.rest = null;
    act(async () => {});
  }

  function submitMorning() {
    const day = S.stale.day;
    const pend = unconfirmed(S.stale.entries, true);
    if (pend) {
      const at = stopTimeFrom(pend, S.timeText);
      if (at !== null) useMorningTime(at);
      return;
    }
    const lastEnd = Math.max(Date.parse(day.started_at), ...S.stale.entries.map(endOf));
    let at = typedTime(day.day, S.timeText);
    if (!S.stale.entries.length) {
      if (at === null || at <= lastEnd) return fail("Give the time you finished, after " + hhmm(lastEnd) + ".");
    } else {
      if (at !== null && at < lastEnd && hhmm(at) === hhmm(lastEnd)) at = lastEnd;
      if (at === null || at < lastEnd) return fail("Give the time you finished, " + hhmm(lastEnd) + " or later.");
    }
    if (at > now()) return fail("That time has not happened yet.");
    useMorningTime(at);
  }

  function changeMorningTime() {
    S.morningAt = null;
    resetShort();
    S.rest = null;
    S.error = "";
    render();
  }

  // ---- logging in and out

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
    S.view = "clock";
    S.screen = "login";
    S.person = null;
    S.error = "";
    render();
  }

  async function enter() {
    await load();
    S.screen = S.person ? "clock" : "noperson";
    render();
    keepSubscribed();
    clearReminders();
  }

  // ---------------------------------------------------------------- reminders and the corner window

  const canNotify = "Notification" in window;

  // Chrome shows a reminder only if the person has allowed it, once on each computer. Ask the first
  // time a clock is started, so there is no button to find. Must be called from a button press.
  function askForReminders() {
    if (!canNotify || Notification.permission !== "default") return;
    try {
      const asked = Notification.requestPermission();
      if (asked && asked.then) asked.then(() => { keepSubscribed(); render(); }, () => {});
    } catch (e) { /* notifications not available here */ }
  }

  function remindersBlocked() {
    S.error = "Chrome is blocking reminders for this page. Click the icon to the left of the web address, then allow Notifications.";
    render();
  }

  // Reminders that arrive with this page closed. Once the person has allowed reminders, this browser
  // is signed up with Chrome's own delivery service and the database is told where to send them.
  // Told again once a day, so a browser the database has lost comes back by itself.
  const canPush = !demo && canNotify && "serviceWorker" in navigator && "PushManager" in window;
  const b64u = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function keepSubscribed() {
    if (!canPush || Notification.permission !== "granted" || !S.person) return;
    try {
      const key = await api.pushKey();
      if (!key) return;
      const reg = await navigator.serviceWorker.register("sw.js");
      await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options.applicationServerKey && b64u(sub.options.applicationServerKey) !== key) {
        await sub.unsubscribe();
        sub = null;
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const j = sub.toJSON();
      const mark = S.person.id + "|" + j.endpoint + "|" + londonDate(now());
      if (store.get("push") === mark) return;
      await api.pushSubscribe(j.endpoint, j.keys.p256dh, j.keys.auth);
      store.set("push", mark);
    } catch (e) {
      console.warn("Reminders with the page closed are not set up: " + e.message);
    }
  }

  // Take a reminder off the screen once it no longer applies.
  async function clearReminders(extra) {
    if (!canPush || S.screen !== "clock") return;
    const gone = extra ? [extra] : [];
    const settled = !S.stale && !S.missed.length;
    if (S.day) gone.push("design-clock-start");
    if (S.day && S.day.closed_at) gone.push("design-clock-finish");
    if (S.running || (settled && (!S.day || S.day.closed_at))) gone.push("design-clock-five");
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return;
      for (const n of await reg.getNotifications()) if (gone.includes(n.tag)) n.close();
    } catch (e) { /* nothing to clear */ }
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
    const closed = S.day && S.day.closed_at;
    let body;
    if (S.stale || S.missed.length || currentGap()) {
      body = [
        h("div", { class: "pip-what" }, h("span", { class: "dot stop" }), h("b", {}, "A question for you")),
        h("div", { class: "pip-sub" }, "The clock page needs an answer before you carry on."),
        h("button", { class: "btn small on", onclick: () => window.focus() }, "Open it"),
      ];
    } else if (S.running) {
      body = [
        h("div", { class: "pip-what" }, h("span", { class: "dot go" }), h("b", {}, d.main)),
        h("div", { class: "pip-sub" }, d.sub),
        h("div", { class: "pip-clock", live: "clock" }),
        h("div", { class: "pip-over", live: "over" }),
        h("button", { class: "btn small", onclick: pause }, "Pause"),
      ];
    } else {
      body = [
        h("div", { class: "pip-what" }, h("span", { class: "dot stop" }), h("b", {}, closed ? "Day finished" : "No clock running")),
        h("div", { class: "pip-sub", live: "idle" }),
        closed ? null
          : resumable() ? h("button", { class: "btn small on", onclick: resume }, "Resume")
          : h("button", { class: "btn small on", onclick: () => window.focus() }, "Start"),
      ];
    }
    doc.body.replaceChildren(h("div", { class: "pip-box" + (S.running ? "" : " idle") }, body));
  }

  // ---------------------------------------------------------------- the numbers that move every second

  function liveValues() {
    const v = { clock: "0:00:00", over: "", idle: "", worked: "", left: "", leftState: "", leftLabel: "Left",
                bar: 0, nowTime: "now", todayDesigns: "", todayOther: "", todayTotal: "", runningFor: "" };
    const t = now();

    if (S.running) {
      const secs = (t - startOf(S.running)) / 1000;
      v.clock = clockText(secs);
      v.runningFor = hoursText(secs);
      const d = S.running.design_id && designById(S.running.design_id);
      if (d && d.hours_quoted !== null) {
        const over = workedSeconds(d.id) - d.hours_quoted * 3600;
        if (over > 0) v.over = hoursText(over) + " over its hours";
      }
    } else if (S.day && S.day.closed_at) {
      v.idle = "Finished at " + hhmm(S.day.finished_at) + ". See you tomorrow.";
    } else if (S.day) {
      const since = lastStopMs() || Date.parse(S.day.started_at);
      v.idleMinutes = Math.floor((t - since) / 60000);
      const stopped = unconfirmed(S.entries, false);
      v.idle = stopped ? "Every clock is stopped at " + hhmm(stopped.ended_at) + ". Press Resume if you are carrying on."
        : v.idleMinutes < 1 ? "Stopped just now." : "Nothing on the clock for " + hoursText(v.idleMinutes * 60) + ".";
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
      const secs = (endOf(e) - startOf(e)) / 1000;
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

    const open = S.day && !S.day.closed_at && !S.stale && !S.missed.length;
    const late = !!open && !S.running && v.idleMinutes >= NUDGE_MINUTES;
    document.body.classList.toggle("late", late);
    if (S.pip) S.pip.document.body.classList.toggle("late", late);

    const d = describe(S.running);
    document.title = S.stale || S.missed.length || currentGap() ? "A question for you - Design clock"
      : S.running ? v.clock.slice(0, -3) + " - " + d.main
      : S.day && S.day.closed_at ? "Day finished - Design clock" : "No clock running - Design clock";

    // the database stops a forgotten clock at 16:30: look again just after, so the page shows it
    if (S.running) {
      const t = now(), hm = hhmm(t);
      const before = londonDate(startOf(S.running)) < londonDate(t) || hhmm(startOf(S.running)) < STOP_TIME;
      if (before && hm >= STOP_TIME && hm < "16:45" && Date.now() - S.lastSync > 20000) { S.lastSync = Date.now(); refresh(); }
    }

    // one reminder for each stretch with nothing on the clock
    if (late && canNotify && Notification.permission === "granted") {
      const key = String(lastStopMs() || S.day.started_at);
      if (S.nudgedFor !== key) {
        S.nudgedFor = key;
        try {
          // stays on screen until it is clicked or a clock is started; clicking it brings the page forward
          const n = new Notification("No clock running", {
            body: "Nothing has been on the clock for " + NUDGE_MINUTES + " minutes. Click here to open the clock.",
            requireInteraction: true, tag: "design-clock-idle" });
          n.onclick = () => { window.focus(); n.close(); };
          S.nudge = n;
        } catch (e) { /* notifications not available here */ }
      }
    }
    if (!late && S.nudge) { try { S.nudge.close(); } catch (e) { /* already gone */ } S.nudge = null; }
  }

  // ---------------------------------------------------------------- drawing the screens

  function render() {
    // a new question starts with nothing chosen
    const g = S.screen === "clock" ? currentGap() : null;
    const key = g ? g.dayId + ":" + g.from : null;
    if (key !== S.gapKey) {
      S.gapKey = key;
      S.pick = emptyPick();
      S.pick.designId = S.selected;
      S.splitOn = false;
      S.splitAt = "";
    }

    if (S.screen === "loading") root.replaceChildren(h("p", { class: "loading" }, "Loading..."));
    else if (S.screen === "login") root.replaceChildren(loginScreen());
    else if (S.screen === "noperson") root.replaceChildren(noPersonScreen());
    else if (S.view === "directors" && S.person.is_director) root.replaceChildren(directors.page());
    else root.replaceChildren(S.stale ? morningScreen(g) : S.missed.length ? missedScreen() : clockScreen(g));

    const focus = document.querySelector(".overlay [data-focus]") || document.querySelector("[data-focus]");
    if (focus) { focus.focus(); if (focus.type === "text") focus.setSelectionRange(focus.value.length, focus.value.length); }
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

  function designOptions(selectedId) {
    const mine = new Set((S.person.crm_names || []).map((n) => n.toLowerCase()));
    const groups = { "Your designs": [], "Other designs": [], "Past the design stage (late changes)": [] };
    for (const d of S.designs) {
      const key = d.state !== "open" ? "Past the design stage (late changes)"
        : mine.has((d.design_by || "").toLowerCase()) ? "Your designs" : "Other designs";
      groups[key].push(d);
    }
    return [
      h("option", { value: "" }, "Choose a design..."),
      Object.entries(groups).filter(([, list]) => list.length).map(([title, list]) =>
        h("optgroup", { label: title }, list.map((d) =>
          h("option", { value: d.id, selected: d.id === selectedId },
            d.name + (d.hours_quoted === null ? "  (no fee on the card)" : ""))))),
    ];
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
    const closed = S.day && S.day.closed_at;
    return h("div", { class: "kinds" }, kinds.map(([kind, label]) => {
      const on = S.running && S.running.kind === kind && (S.running.design_id || null) === designId
        && (group === "other" || !!designId);
      const noting = S.noteFor === group && (kind === "design_other" || kind === "other");
      return h("button", { class: "btn" + (on ? " on" : "") + (noting ? " noting" : ""), type: "button", disabled: !!closed,
                           "aria-pressed": on ? "true" : "false", onclick: () => pressKind(group, kind) }, label);
    }));
  }

  function noteBox(group) {
    if (S.noteFor !== group) return null;
    return h("form", { class: "note", onsubmit: (ev) => { ev.preventDefault(); startOther(); } },
      h("label", { for: "note" }, "What was it? A few words."),
      h("div", { class: "note-row" },
        h("input", { id: "note", type: "text", maxlength: "120", value: S.noteText, autocomplete: "off", "data-focus": true,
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
    if (S.day && S.day.closed_at) {
      return h("section", { class: "panel idle" },
        h("div", { class: "panel-what" }, h("span", { class: "dot stop" }), h("b", {}, "Day finished")),
        h("div", { class: "panel-sub", live: "idle" }),
        h("div", { class: "panel-since" }, "Finished by mistake? Ask Neal or Liam to open the day again."));
    }
    const r = resumable();
    const p = r && describe(r);
    return h("section", { class: "panel idle" },
      h("div", { class: "panel-what" }, h("span", { class: "dot stop" }), h("b", {}, "No clock running")),
      h("div", { class: "panel-sub", live: "idle" }),
      h("div", { class: "big-clock dim" }, "0:00:00"),
      p
        ? h("div", { class: "panel-buttons" },
            h("button", { class: "btn on", type: "button", onclick: resume }, "Resume"),
            h("span", { class: "panel-paused" }, (S.paused ? "Paused: " : "Was on: ") + p.main + (r.design_id ? ", " + p.sub : "")))
        : h("div", { class: "panel-since" }, "Press what you are doing to start the clock."));
  }

  function entryTable(entries) {
    const list = entries.slice().sort((a, b) => startOf(a) - startOf(b));
    return h("table", {},
      h("tbody", {}, list.map((e) => {
        const d = describe(e);
        const secs = e.ended_at ? (Date.parse(e.ended_at) - startOf(e)) / 1000 : null;
        const tag = e.force_stopped && !e.end_confirmed_at ? "stopped by the clock"
          : e.how === "filled_in_after" ? "filled in after" : null;
        return h("tr", { class: e.ended_at ? "" : "live-row" },
          h("td", { class: "t-time" }, hhmm(e.started_at) + " - " + (e.ended_at ? hhmm(e.ended_at) : "now")),
          h("td", {}, e.design_id ? [h("b", {}, d.main), " ", h("span", { class: "muted" }, d.sub)] : d.main,
            tag ? [" ", h("span", { class: "mark" }, tag)] : null),
          secs === null ? h("td", { class: "t-len", live: "runningFor" }) : h("td", { class: "t-len" }, hoursText(secs)));
      })));
  }

  function todayList() {
    if (!S.entries.length) return h("section", { class: "today" }, h("h2", {}, "Today so far"), h("p", { class: "hint" }, "Nothing yet."));
    const closed = S.day && S.day.closed_at;
    return h("section", { class: "today" },
      h("h2", {}, closed ? "Today" : "Today so far"),
      entryTable(S.entries),
      h("p", { class: "today-sum" },
        "On designs ", h("b", { live: "todayDesigns" }), "   Non-billable ", h("b", { live: "todayOther" }),
        "   Total ", h("b", { live: "todayTotal" })),
      closed ? null : h("div", { class: "finish-row" },
        h("span", { class: "hint" }, "Going home? Finish your day so it is not left open."),
        h("button", { class: "btn", type: "button", onclick: openFinish }, "Finish day")));
  }

  // ---- the gap question

  function gapForm(g) {
    const to = g.toNow ? now() : g.to;
    const today = londonDate(g.from) === londonDate(now());
    const p = S.pick;
    const btn = (group) => ([kind, label]) => {
      const on = p.group === group && p.kind === kind;
      return h("button", { class: "btn" + (on ? " on" : ""), type: "button", "aria-pressed": on ? "true" : "false",
                           onclick: () => pickKind(group, kind) }, label);
    };
    const other = p.kind === "design_other" || p.kind === "other";
    return h("div", { class: "overlay" },
      h("form", { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "gap-title",
                  onsubmit: (ev) => { ev.preventDefault(); saveGap(); } },
        h("h2", { id: "gap-title" }, "No clock for " + hoursText((to - g.from) / 1000)),
        h("p", { class: "lead" }, hhmm(g.from) + " to " + hhmm(to) + (today ? " today" : " on " + dayName(londonDate(g.from))) + ". What was that?"),
        h("h3", {}, "A design"),
        h("select", { id: "gap-design", "aria-label": "Which design", onchange: (ev) => { p.designId = ev.target.value || null; } },
          designOptions(p.designId)),
        h("div", { class: "kinds" }, DESIGN_KINDS.map(btn("design"))),
        h("p", { class: "hint" }, "Visit or meeting: face to face, at theirs or in the office, travel included. Calls and emails: at the desk."),
        h("h3", {}, "Non-billable work"),
        h("div", { class: "kinds" }, OTHER_KINDS.map(btn("other"))),
        other ? h("div", { class: "note" },
          h("label", { for: "gap-note" }, "What was it? A few words."),
          h("input", { id: "gap-note", type: "text", maxlength: "120", value: p.note, autocomplete: "off", "data-focus": true,
                       oninput: (ev) => { p.note = ev.target.value; } })) : null,
        S.splitOn
          ? h("div", { class: "note" },
              h("label", { for: "gap-split" }, "The first part ran from " + hhmm(g.from) + " until"),
              h("div", { class: "note-row" },
                h("input", { id: "gap-split", type: "time", value: S.splitAt, "data-focus": other ? null : true,
                             oninput: (ev) => { S.splitAt = ev.target.value; } }),
                h("button", { class: "btn plain", type: "button", onclick: () => { S.splitOn = false; S.error = ""; render(); } }, "It was one thing")),
              h("p", { class: "hint" }, "Pick what the first part was above. The rest is asked next."))
          : null,
        errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, "Save"),
          S.splitOn ? null
            : h("button", { class: "btn plain", type: "button", onclick: () => { S.splitOn = true; S.error = ""; render(); } }, "It was more than one thing"),
          S.stale && g.tail && !S.rest
            ? h("button", { class: "btn plain", type: "button", onclick: changeMorningTime }, "Change the finish time") : null,
          g.lead && !S.rest
            ? h("button", { class: "btn plain", type: "button", onclick: () => undoEarlier(g) }, "I did not start at " + hhmm(g.from)) : null,
          !S.stale && g.toNow
            ? h("button", { class: "btn plain", type: "button", onclick: closeFinish }, "Not yet, go back") : null)));
  }

  // ---- Finish day

  function daySummary(entries) {
    const designs = new Map(), other = new Map();
    let clocked = 0, filled = 0;
    for (const e of entries) {
      const secs = (endOf(e) - startOf(e)) / 1000;
      const [map, key, label] = e.design_id
        ? [designs, e.design_id + "|" + e.kind, describe(e).main + ", " + LABEL[e.kind]]
        : [other, e.kind, LABEL[e.kind]];
      const row = map.get(key) || { label, secs: 0 };
      row.secs += secs;
      map.set(key, row);
      if (e.how === "filled_in_after") filled += secs; else clocked += secs;
    }
    const sum = (map) => [...map.values()].reduce((s, r) => s + r.secs, 0);
    return { designs: [...designs.values()], other: [...other.values()], onDesigns: sum(designs), onOther: sum(other), clocked, filled };
  }

  function summaryBlock(entries) {
    const s = daySummary(entries);
    const total = s.onDesigns + s.onOther;
    const rows = (list) => list.sort((a, b) => b.secs - a.secs).map((r) =>
      h("tr", {}, h("td", {}, r.label), h("td", { class: "t-len" }, hoursText(r.secs))));
    return h("div", { class: "summary" },
      h("div", { class: "split-bar", "aria-hidden": "true" },
        h("div", { class: "split-designs", style: "width:" + (total ? (s.onDesigns / total) * 100 : 0) + "%" }),
        h("div", { class: "split-other", style: "width:" + (total ? (s.onOther / total) * 100 : 0) + "%" })),
      h("p", { class: "split-key" }, h("span", { class: "key designs" }), "Designs", h("span", { class: "key other" }), "Non-billable"),
      s.designs.length ? [h("h3", {}, "Designs, " + hoursText(s.onDesigns)), h("table", {}, h("tbody", {}, rows(s.designs)))] : null,
      s.other.length ? [h("h3", {}, "Non-billable work, " + hoursText(s.onOther)), h("table", {}, h("tbody", {}, rows(s.other)))] : null,
      h("p", { class: "hint" }, "Clocked " + hoursText(s.clocked) + "." + (s.filled > 0 ? " Filled in after " + hoursText(s.filled) + "." : "")));
  }

  function stopQuestion(pend, today) {
    const stop = pend.ended_at ? hhmm(pend.ended_at) : null;
    return [
      h("p", { class: "lead" }, "Your clock on " + oneLine(pend) +
        (stop ? " was still running at " + stop + " and was stopped." : " was left running.")),
      h("label", { for: "finish-time", class: "strong" }, today ? "When did you finish?" : "When did you finish that day?"),
      h("div", { class: "note-row" },
        h("input", { id: "finish-time", type: "time", value: S.timeText, required: true, "data-focus": true,
                     oninput: (ev) => { S.timeText = ev.target.value; } })),
      h("p", { class: "hint" }, "Give a time after " + hhmm(pend.started_at) + (stop ? " and no later than " + stop : "") + "."),
    ];
  }

  function finishForm() {
    const t = now();
    const start = Date.parse(S.day.started_at);
    const pend = !S.running && unconfirmed(S.entries, false);
    const end = pend && S.shortEnd !== null ? S.shortEnd : t;
    const tail = !S.running && !pend ? findGaps(S.entries, t, S.day).find((g) => g.tail) : null;
    const lack = S.day.short_reason ? 0 : shortOf(S.expectedToday, S.day, end);
    const head = h("p", { class: "lead" }, dayName(S.day.day) + ". " + hhmm(start) + " to " + hhmm(end) + ", " + hoursText((end - start) / 1000));
    let body;
    if (pend && S.shortEnd === null) {
      body = [stopQuestion(pend, true), errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, "Close my day"),
          h("button", { class: "btn plain", type: "button", onclick: closeFinish }, "Not yet, go back"))];
    } else if (tail) {
      body = [head,
        h("div", { class: "blocked" },
          h("b", {}, hoursText((tail.to - tail.from) / 1000) + " with no clock"),
          h("span", {}, hhmm(tail.from) + " to " + hhmm(tail.to) + ". Say what it was before the day can close.")),
        errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "button", "data-focus": true, onclick: () => { S.tailOpen = true; S.error = ""; render(); } }, "Say what it was"),
          h("button", { class: "btn plain", type: "button", onclick: closeFinish }, "Not yet, go back"))];
    } else if (lack) {
      body = [shortQuestion(S.day, end, S.expectedToday, false), errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "button", onclick: () => saveShort(S.day) }, "Save"),
          h("button", { class: "btn plain", type: "button", onclick: closeFinish }, "Not yet, go back"))];
    } else {
      body = [head, summaryBlock(S.entries),
        S.day.short_reason && shortOf(S.expectedToday, S.day, end)
          ? h("p", { class: "hint" }, "Shorter than your hours: " + REASON[S.day.short_reason] + (S.day.short_note ? ", " + S.day.short_note : "") + ".") : null,
        S.running ? h("p", { class: "hint" }, "Your clock on " + oneLine(S.running) + " stops when you close the day.") : null,
        errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, "Close my day"),
          h("button", { class: "btn plain", type: "button", onclick: closeFinish }, "Not yet, go back")),
        h("p", { class: "hint" }, "Once closed, only Neal or Liam can change it.")];
    }
    return h("div", { class: "overlay" },
      h("form", { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "finish-title",
                  onsubmit: (ev) => { ev.preventDefault(); closeDay(); } },
        h("h2", { id: "finish-title" }, "Finish day"), body));
  }

  // A day shorter than the person's hours: add the time, or say why. Used by Finish day and by
  // the day that was left open.
  function shortQuestion(day, endMs, expected, earlier) {
    const start = Date.parse(day.started_at);
    const lack = shortOf(expected, day, endMs);
    const other = S.shortPick === "other";
    return [
      h("div", { class: "blocked" },
        h("b", {}, hoursText(lack / 1000) + " short of your " + hoursText(expected) + " day"),
        h("span", {}, dayName(day.day) + ": " + hhmm(start) + " to " + hhmm(endMs) + " is " + hoursText((endMs - start) / 1000) + ". Add the time, or say why.")),
      h("h3", {}, "I worked longer than that"),
      S.earlyOpen
        ? h("div", { class: "note" },
            h("label", { for: "early-time" }, "I started at"),
            h("div", { class: "note-row" },
              h("input", { id: "early-time", type: "time", value: S.earlyText, "data-focus": true, oninput: (ev) => { S.earlyText = ev.target.value; } }),
              h("button", { class: "btn on", type: "button", onclick: () => saveEarlier(day) }, "Use this time"),
              h("button", { class: "btn plain", type: "button", onclick: () => { S.earlyOpen = false; S.error = ""; render(); } }, "Cancel")),
            h("p", { class: "hint" }, "Next you say what that time was."))
        : h("div", { class: "modal-buttons flat" },
            h("button", { class: "btn", type: "button", onclick: () => { S.earlyOpen = true; S.shortPick = null; S.error = ""; render(); } }, "I started earlier"),
            earlier ? h("button", { class: "btn", type: "button", onclick: changeMorningTime }, "I finished later") : null),
      h("h3", {}, "I was not working the rest of the day"),
      h("div", { class: "kinds four" }, SHORT_REASONS.map(([key, label]) =>
        h("button", { class: "btn" + (S.shortPick === key ? " on" : ""), type: "button", "aria-pressed": S.shortPick === key ? "true" : "false",
                      onclick: () => { S.shortPick = key; S.earlyOpen = false; S.error = ""; render(); } }, label))),
      other ? h("div", { class: "note" },
        h("label", { for: "short-note" }, "Why? A few words."),
        h("input", { id: "short-note", type: "text", maxlength: "120", value: S.shortNote, autocomplete: "off", "data-focus": true,
                     oninput: (ev) => { S.shortNote = ev.target.value; } })) : null,
    ];
  }

  // An earlier working day has no clock at all. Nothing else can be done until it is answered.
  function missedScreen() {
    const day = S.missed[0], more = S.missed.length - 1;
    const short = dayName(day).split(" ")[0];
    const p = S.offPick;
    const pick = (key, label) => h("button", { class: "btn" + (p === key ? " on" : ""), type: "button", "aria-pressed": p === key ? "true" : "false",
                                               onclick: () => { S.offPick = key; S.error = ""; render(); } }, label);
    return h("div", { class: "page" },
      demo ? h("p", { class: "demo-bar" }, "Demo. Made-up designs. Nothing is saved.") : null,
      pageHeader(false),
      S.offline ? h("p", { class: "offline" }, "Not connected. Showing what was last known; it will catch up by itself.") : null,
      h("form", { class: "card morning", onsubmit: (ev) => { ev.preventDefault(); saveOff(); } },
        h("h2", {}, "No clock on " + dayName(day)),
        h("p", { class: "lead" }, short + " is one of your working days. What was it?"),
        more ? h("p", { class: "hint" }, (more + 1) + " working days have no clock, up to " + dayName(S.missed[more]) + ". This is the first.") : null,
        h("div", { class: "kinds four" }, pick("worked", "I worked"), OFF_REASONS.map(([key, label]) => pick(key, label))),
        p === "worked" ? h("div", { class: "note" },
          h("label", { for: "off-start" }, "When did you start that day?"),
          h("div", { class: "note-row" },
            h("input", { id: "off-start", type: "time", value: S.offStart, "data-focus": true, oninput: (ev) => { S.offStart = ev.target.value; } })),
          h("p", { class: "hint" }, "Next you say when you finished and what the time was. It will show as filled in afterwards.")) : null,
        p === "other" ? h("div", { class: "note" },
          h("label", { for: "off-note" }, "What was it? A few words."),
          h("input", { id: "off-note", type: "text", maxlength: "120", value: S.offNote, autocomplete: "off", "data-focus": true,
                       oninput: (ev) => { S.offNote = ev.target.value; } })) : null,
        more && p && p !== "worked" ? h("label", { class: "check" },
          h("input", { type: "checkbox", checked: S.offAll, onchange: (ev) => { S.offAll = ev.target.checked; } }),
          "The same for all " + (more + 1) + " days") : null,
        errorBar(),
        h("div", { class: "modal-buttons" },
          h("button", { class: "btn on", type: "submit" }, p === "worked" ? "Continue" : "Save")),
        h("p", { class: "hint" }, "Today's clock starts once this is answered.")));
  }

  // ---- the pages

  function pageHeader(full) {
    const reminders = !canNotify || !full ? null
      : Notification.permission === "granted" ? h("span", { class: "tag" }, "Reminders on")
      : Notification.permission === "denied" ? h("button", { class: "btn small plain", type: "button", onclick: remindersBlocked }, "Reminders blocked")
      : null;
    return h("header", {},
      logo(),
      h("div", { class: "head-right" },
        h("span", { class: "who" }, S.person.name),
        S.person.is_director
          ? h("button", { class: "btn small", type: "button", onclick: toggleView }, S.view === "directors" ? "My clock" : "Directors' page")
          : null,
        canPip && full ? h("button", { class: "btn small", type: "button", onclick: toggleCorner }, S.pip ? "Close corner window" : "Corner window") : null,
        reminders,
        h("button", { class: "btn small plain", type: "button", onclick: logOut }, "Log out")));
  }

  function clockScreen(g) {
    const over = g ? gapForm(g) : S.finishOpen && S.day && !S.day.closed_at ? finishForm() : null;
    const behind = h("div", { inert: !!over },
      demo ? h("p", { class: "demo-bar" }, "Demo. Made-up designs. Nothing is saved.") : null,
      pageHeader(true),
      S.offline ? h("p", { class: "offline" }, "Not connected. Showing what was last known; it will catch up by itself.") : null,
      over ? null : errorBar(),
      h("div", { class: "columns" },
        h("div", { class: "col" },
          h("section", { class: "card" },
            h("h2", {}, "On a design"),
            h("label", { class: "step", for: "design" }, h("span", { class: "num" }, "1"), "Which design"),
            h("select", { id: "design", onchange: (ev) => chooseDesign(ev.target.value) }, designOptions(S.selected)),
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
    return h("div", { class: "page" }, behind, over);
  }

  // An earlier day was never finished. Nothing else can be done until it is.
  function morningScreen(g) {
    const day = S.stale.day;
    const yesterday = day.day === londonDate(now() - 24 * 3600 * 1000);
    const pend = unconfirmed(S.stale.entries, true);
    const lastEnd = Math.max(Date.parse(day.started_at), ...S.stale.entries.map(endOf));
    const short = dayName(day.day).split(" ")[0];
    const empty = !S.stale.entries.length;
    const lack = S.morningAt !== null && !g && !day.short_reason ? shortOf(S.stale.expected, day, S.morningAt) : 0;
    const question = lack
      ? h("form", { onsubmit: (ev) => { ev.preventDefault(); saveShort(day); } },
          shortQuestion(day, S.morningAt, S.stale.expected, true),
          errorBar(),
          h("div", { class: "modal-buttons" }, h("button", { class: "btn on", type: "submit" }, "Save")))
      : empty
      ? h("form", { onsubmit: (ev) => { ev.preventDefault(); submitMorning(); } },
          h("p", { class: "lead" }, dayName(day.day) + ". You started at " + hhmm(lastEnd) + ". When did you finish?"),
          h("div", { class: "morning-row" },
            h("input", { id: "finish-time", type: "time", "aria-label": "Finish time", value: S.timeText, "data-focus": true,
                         oninput: (ev) => { S.timeText = ev.target.value; } }),
            h("button", { class: "btn on", type: "submit" }, "Use this time"),
            h("button", { class: "btn plain", type: "button", onclick: notWorkedAfterAll }, "I did not work that day")),
          g ? null : errorBar())
      : pend
      ? h("form", { onsubmit: (ev) => { ev.preventDefault(); submitMorning(); } },
          h("p", { class: "lead" }, dayName(day.day) + "."),
          stopQuestion(pend, false),
          g ? null : errorBar(),
          h("div", { class: "modal-buttons" }, h("button", { class: "btn on", type: "submit" }, "Use this time")))
      : h("form", { onsubmit: (ev) => { ev.preventDefault(); submitMorning(); } },
          h("p", { class: "lead" }, dayName(day.day) + ". Your last clock stopped at " + hhmm(lastEnd) + ". When did you finish?"),
          h("div", { class: "morning-row" },
            h("button", { class: "btn on", type: "button", "data-focus": true, onclick: () => useMorningTime(lastEnd) }, "At " + hhmm(lastEnd)),
            h("span", {}, "or later, at"),
            h("input", { id: "finish-time", type: "time", "aria-label": "A later finish time", value: S.timeText,
                         oninput: (ev) => { S.timeText = ev.target.value; } }),
            h("button", { class: "btn", type: "submit" }, "Use this time")),
          g ? null : errorBar());
    const behind = h("div", { inert: !!g },
      demo ? h("p", { class: "demo-bar" }, "Demo. Made-up designs. Nothing is saved.") : null,
      pageHeader(false),
      S.offline ? h("p", { class: "offline" }, "Not connected. Showing what was last known; it will catch up by itself.") : null,
      h("section", { class: "card morning" },
        h("h2", {}, day.opened_after ? "Filling in " + dayName(day.day) : yesterday ? "Yesterday was left open" : dayName(day.day) + " was left open"),
        question,
        h("p", { class: "hint" }, short + " closes, then today's clock starts.")),
      h("section", { class: "today morning" },
        h("h2", {}, "What is on the clock for " + short),
        S.stale.entries.length ? entryTable(S.stale.entries) : h("p", { class: "hint" }, "Nothing.")));
    return h("div", { class: "page" }, behind, g ? gapForm(g) : null);
  }

  // ---------------------------------------------------------------- the directors' page (js/directors.js)

  const directors = window.makeDirectorsPage({
    api, h, hoursText, hhmm, dayName, londonDate, londonMs, typedTime, LABEL, REASON, OFF_REASONS, DESIGN_KINDS, OTHER_KINDS, now,
    redraw: () => render(), header: () => pageHeader(false), me: () => S.person,
  });

  function toggleView() {
    S.error = "";
    if (S.view === "directors") {
      S.view = "clock";
      act(async () => {});          // read the clock again: entries may have been changed
    } else {
      S.view = "directors";
      askForReminders();
      clearReminders("design-clock-directors");
      render();
      directors.open();
    }
  }

  // ---------------------------------------------------------------- start

  async function boot() {
    try {
      if (await api.loggedIn()) await enter();
      else { S.screen = "login"; render(); }
    } catch (e) {
      console.error(e);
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
