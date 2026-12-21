// Everything the page asks the database for goes through here, so the screen code never talks
// to Supabase directly. demo.js offers the same list of calls with made-up data.
window.makeApi = function (cfg) {
  const client = window.supabase.createClient(cfg.url, cfg.publishableKey);

  function check(result) {
    if (result.error) {
      const m = result.error.message || "Something went wrong";
      // the database's own wording for two entries covering the same minutes
      throw new Error(m.includes("entries_no_overlap") ? "That overlaps time already on the clock" : m);
    }
    return result.data;
  }

  return {
    demo: false,

    async loggedIn() {
      const { data } = await client.auth.getSession();
      return !!data.session;
    },

    async signIn(name, password) {
      const typed = name.trim().toLowerCase();
      const email = typed.includes("@") ? typed : typed + "@" + cfg.loginDomain;
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) {
        if (/invalid login/i.test(error.message)) throw new Error("That name and password do not match.");
        throw new Error(error.message);
      }
    },

    async signOut() {
      await client.auth.signOut();
    },

    // who I am, the database's time, today's day, the running clock, today's entries, any day left open
    async state() {
      return check(await client.rpc("my_clock"));
    },

    async designs() {
      return check(await client.from("designs")
        .select("id, name, design_by, hours_quoted, state")
        .eq("crm_active", true)
        .order("name"));
    },

    // one number per design: seconds worked on it by everyone
    async totals() {
      return check(await client.rpc("design_totals"));
    },

    async start(designId, kind, note) {
      return check(await client.rpc("clock_start", { p_design: designId, p_kind: kind, p_note: note || null }));
    },

    async stop() {
      return check(await client.rpc("clock_stop"));
    },

    // say what a stretch with no clock was
    async fillGap(dayId, fromIso, toIso, designId, kind, note) {
      return check(await client.rpc("fill_gap", { p_day: dayId, p_from: fromIso, p_to: toIso,
                                                  p_design: designId, p_kind: kind, p_note: note || null }));
    },

    // finish a day: now, or at the time given (a day finished afterwards)
    async finishDay(dayId, finishedIso) {
      return check(await client.rpc("finish_day", { p_day: dayId, p_finished: finishedIso || null }));
    },

    // ---- set hours: a working day with no clock, and a day shorter than your hours

    // "I was not at work" on a working day with no clock; all = the same for every day still waiting
    async dayOff(date, reason, note, all) {
      return check(await client.rpc("day_off", { p_day: date, p_reason: reason, p_note: note || null, p_all: !!all }));
    },

    // "I worked" on a working day with no clock: open that day from the time given
    async openMissedDay(date, startIso) {
      return check(await client.rpc("open_missed_day", { p_day: date, p_start: startIso }));
    },

    // pressed "I worked" by mistake: take the empty day away again
    async unopenMissedDay(dayId) {
      return check(await client.rpc("unopen_missed_day", { p_day: dayId }));
    },

    // "I started before my first press"
    async startEarlier(dayId, startIso) {
      return check(await client.rpc("start_earlier", { p_day: dayId, p_start: startIso }));
    },

    async sayShort(dayId, reason, note) {
      return check(await client.rpc("say_short", { p_day: dayId, p_reason: reason, p_note: note || null }));
    },

    // ---- reminders that arrive with the page closed

    async pushKey() {
      return check(await client.rpc("push_public_key"));
    },

    async pushSubscribe(endpoint, p256dh, auth) {
      return check(await client.rpc("push_subscribe", { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth }));
    },

    // ---- the directors' page. The database refuses all of these to anyone who is not a director.

    async directorToday() {
      return check(await client.rpc("director_today"));
    },

    async directorDayOff(personId, date, reason, note) {
      return check(await client.rpc("director_day_off", { p_person: personId, p_day: date, p_reason: reason, p_note: note || null }));
    },

    async directorDayOffRemove(personId, date) {
      return check(await client.rpc("director_day_off_remove", { p_person: personId, p_day: date }));
    },

    async daysOff(date, personId) {
      let q = client.from("days_off").select("person_id, day, reason, note, said_by").eq("day", date);
      if (personId) q = q.eq("person_id", personId);
      return check(await q);
    },

    async directorDesigns() {
      return check(await client.rpc("director_designs"));
    },

    // Directors' own time on a design (the survey, meetings). Kept apart from everyone's clock.
    async directorTime() {
      return check(await client.from("director_time")
        .select("id, person_id, design_id, kind, note, day, started_at, seconds, how, left_running, design:designs(name), person:people!director_time_person_id_fkey(name)")
        .order("day", { ascending: false }).order("created_at", { ascending: false }).limit(200));
    },

    async directorTimeStart(designId, kind, note) {
      return check(await client.rpc("director_time_start", { p_design: designId, p_kind: kind, p_note: note || null }));
    },

    async directorTimeStop() {
      return check(await client.rpc("director_time_stop"));
    },

    async directorTimeAdd(designId, kind, note, day, minutes) {
      return check(await client.rpc("director_time_add", { p_design: designId, p_kind: kind, p_note: note || null, p_day: day, p_minutes: minutes }));
    },

    async directorTimeChange(id, designId, kind, note, day, minutes) {
      return check(await client.rpc("director_time_change", { p_id: id, p_design: designId, p_kind: kind, p_note: note || null, p_day: day, p_minutes: minutes }));
    },

    async directorTimeDelete(id) {
      return check(await client.rpc("director_time_delete", { p_id: id }));
    },

    async directorPeople(from, to) {
      return check(await client.rpc("director_people", { p_from: from, p_to: to }));
    },

    async people() {
      return check(await client.from("people").select("id, name").eq("active", true).order("name"));
    },

    // everyone's day (or one person's) on a date, with its entries
    async dayEntries(date, personId) {
      let q = client.from("days")
        .select("id, person_id, day, started_at, finished_at, closed_at, closed_next_day, clock_left_running, opened_after, short_reason, short_note, entries(*)")
        .eq("day", date);
      if (personId) q = q.eq("person_id", personId);
      return check(await q);
    },

    async changeEntry(id, patch) {
      const rows = check(await client.from("entries").update(patch).eq("id", id).select("id"));
      if (!rows.length) throw new Error("That entry could not be changed");
    },

    async deleteEntry(id) {
      const rows = check(await client.from("entries").delete().eq("id", id).select("id"));
      if (!rows.length) throw new Error("That entry could not be deleted");
    },

    async reopenDay(id) {
      return check(await client.rpc("reopen_day", { p_day: id }));
    },
  };
};
