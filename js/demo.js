// A pretend database for trying the screen: add ?demo to the page address. Nothing is saved,
// nothing is sent anywhere, and every name here is made up. It offers the same calls as api.js.
window.makeDemoApi = function () {
  const me = { id: "demo-person", name: "Demo designer", is_director: false, crm_names: ["Demo designer"] };
  const hour = 3600;
  const designs = [
    { id: "d1", name: "Example garden, Ashby Road", design_by: "Demo designer", hours_quoted: 17, state: "open" },
    { id: "d2", name: "Example garden, Birch Lane", design_by: "Demo designer", hours_quoted: 10.5, state: "open" },
    { id: "d3", name: "Example garden, Cedar Close", design_by: "Demo designer", hours_quoted: 27, state: "open" },
    { id: "d4", name: "Example garden, Dale View", design_by: "Someone else", hours_quoted: 32, state: "open" },
    { id: "d5", name: "Example garden, Elm Court", design_by: "Demo designer", hours_quoted: null, state: "open" },
    { id: "d6", name: "Example garden, Fern Way", design_by: "Someone else", hours_quoted: 16, state: "finished" },
  ];
  // seconds already worked before today, by everyone
  const before = { d1: 9.2 * hour, d2: 9.4 * hour, d3: 29.5 * hour, d4: 6 * hour, d6: 15 * hour };
  const entries = [];
  let loggedIn = true;
  let day = null;
  let nextId = 1;

  const iso = (ms) => new Date(ms).toISOString();
  const running = () => entries.find((e) => e.ended_at === null) || null;

  return {
    demo: true,

    async loggedIn() { return loggedIn; },
    async signIn() { loggedIn = true; },
    async signOut() { loggedIn = false; },

    async state() {
      return {
        now: iso(Date.now()),
        today: iso(Date.now()).slice(0, 10),
        person: me,
        day,
        running: running(),
        entries: entries.slice(),
      };
    },

    async designs() { return designs.map((d) => ({ ...d })); },

    async totals() {
      const out = { ...before };
      for (const e of entries) {
        if (!e.design_id) continue;
        const end = e.ended_at ? Date.parse(e.ended_at) : Date.now();
        out[e.design_id] = (out[e.design_id] || 0) + (end - Date.parse(e.started_at)) / 1000;
      }
      return Object.entries(out).map(([design_id, s]) => ({ design_id, worked_seconds: Math.floor(s) }));
    },

    async start(designId, kind, note) {
      const designKinds = ["concept", "amendments", "final_pack", "visit_meeting", "calls_emails", "design_other"];
      if (designKinds.includes(kind) !== !!designId) throw new Error("Design work needs a design");
      if ((kind === "other" || kind === "design_other") && (note || "").trim().length < 2) {
        throw new Error("\"Other\" needs a note saying what it was");
      }
      const t = iso(Date.now());
      const r = running();
      if (r) r.ended_at = t;
      if (!day) day = { id: "demo-day", started_at: t, closed_at: null };
      const e = { id: "e" + nextId++, design_id: designId, kind, note: (note || "").trim() || null,
                  started_at: t, ended_at: null, how: "clocked" };
      entries.push(e);
      return e;
    },

    async stop() {
      const r = running();
      if (!r) return [];
      r.ended_at = iso(Date.now());
      return [r];
    },
  };
};
