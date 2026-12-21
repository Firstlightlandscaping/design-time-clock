// Sends the clock's reminders to people's browsers. The database decides what is due and to whom
// (supabase/011_reminders.sql); this only delivers what it is handed.
//
// Nothing here prints a name, a message or a key: the replies and the log carry counts only.
//
// Deployed with "Verify JWT" OFF, like sync-designs: the public page key would pass that check,
// so it protects nothing. The job checks its own key instead (x-job-key), which only the
// database holds.

import { createClient } from "npm:@supabase/supabase-js@2";
import { newKeys, send } from "./webpush.ts";

// The delivery services ask for somewhere to complain to. The page's own address, not a person's.
const CONTACT = "https://firstlightlandscaping.github.io/design-time-clock/";

// Only the browser makers' own delivery services (the database checks the same when a browser signs up).
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/,
];

type Row = {
  reminder_id: number; subscription_id: number; endpoint: string; p256dh: string; auth: string;
  kind: string; title: string; body: string; ttl_seconds: number;
};

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return reply(500, { ok: false, error: "A setting is missing" });

  const db = createClient(url, key, { auth: { persistSession: false } });

  // Only the database's own timer may run this (see 003_design_list_timer.sql).
  const sent = req.headers.get("x-job-key") ?? "";
  if (sent.length < 32) return reply(401, { ok: false });
  const allowed = await db.rpc("job_key_ok", { candidate: sent });
  if (allowed.error || allowed.data !== true) return reply(401, { ok: false });

  try {
    // The clock's key pair: made here on the first run, kept in the database's locked store.
    let keys = await db.rpc("push_keys");
    if (keys.error) throw new Error("Could not read the reminder key");
    if (!keys.data || !keys.data.private_jwk) {
      const made = await newKeys();
      const kept = await db.rpc("push_keys_init", { p_public: made.publicKey, p_private: made.privateJwk });
      if (kept.error) throw new Error("Could not keep the reminder key");
      keys = await db.rpc("push_keys");
      if (keys.error || !keys.data || !keys.data.private_jwk) throw new Error("Could not read the reminder key");
    }
    const pair = { publicKey: keys.data.public_key as string, privateJwk: keys.data.private_jwk as string };

    const due = await db.rpc("reminders_to_send");
    if (due.error) throw new Error("Could not read the reminders");
    const rows = (due.data ?? []) as Row[];

    const delivered = new Set<number>(), ok = new Set<number>(), gone = new Set<number>();
    let failed = 0;
    for (const r of rows) {
      let status = 0;
      try {
        const host = new URL(r.endpoint).hostname;
        if (!r.endpoint.startsWith("https://") || !PUSH_HOSTS.some((h) => h.test(host))) { gone.add(r.subscription_id); continue; }
        status = await send(r, { title: r.title, body: r.body, tag: "design-clock-" + r.kind },
          r.ttl_seconds, "design-clock-" + r.kind, pair, CONTACT);
      } catch (_e) {
        status = 0;
      }
      if (status >= 200 && status < 300) { delivered.add(r.reminder_id); ok.add(r.subscription_id); }
      else if (status === 404 || status === 410) gone.add(r.subscription_id);
      else { failed++; console.error(`A delivery service answered ${status}`); }
    }

    const done = await db.rpc("reminders_done", { p_sent: [...delivered], p_ok: [...ok], p_gone: [...gone] });
    if (done.error) throw new Error("Could not record what was sent");

    return reply(200, { ok: true, to_send: rows.length, taken: ok.size, reminders_sent: delivered.size, browsers_gone: gone.size, failed });
  } catch (e) {
    return reply(500, { ok: false, error: e instanceof Error ? e.message : "Unknown error" });
  }
});
