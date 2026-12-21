// Fills the clock's "designs" table from the CRM. READ ONLY on the CRM: it only ever sends GET.
//
// Which cards become designs (decided 18/12/26):
//   open     = the card is Active and sits in one of the design columns
//   finished = the card has moved on past the design columns (or is Complete)
//   stopped  = the card stopped being Active while it was still a design (client did not continue)
// A card that is further along when first seen is taken in as "finished" if it has a design fee,
// so late changes to it can still be logged.
// crm_active says whether the card is still Active: the clock offers every design that is.
//
// The CRM key comes from the project's secrets. Nothing here prints a name, a fee or a key.
//
// Deployed with "Verify JWT" OFF: the public page key would pass that check, so it protects
// nothing. The job checks its own key instead (x-job-key), which only the database holds.

import { createClient } from "npm:@supabase/supabase-js@2";

const BASE = "appymPEcvWvlv8T6N";
const CARDS = "tblhrLdyfVW8zQchA";
const F = {
  name: "fld94ZrpnsYT0Bw9a",
  status: "fldmBaPkcXzcLjlHL",
  list: "fldqEdoSsR6whYUXd",
  fee: "fld9W756y7QIlvWmx",
  designBy: "fldLhfftYdGyuc8VE",
  survey: "fld8IBzsU4teDxTpq",     // "Survey Date": the day a design is taken to have started (Neal, 21/12/26)
};

const DESIGN_COLUMNS = new Set([
  "Design Accepted", "Design Contract", "Planting Design", "Survey Booked", "To Send Brief",
  "Waiting On Topo", "Design To Start", "Designing", "Concept Cost", "Feedback Due",
  "Concept Done - To Update", "Final Booklet", "Order Booklet",
]);
const BEFORE_ACCEPTED = new Set([
  "Inquiries", "2nd Contact", "Waiting", "Enquiry Bin", "Photo To Review", "Consult Booked",
  "Estimate Needed", "Estimate Sent", "Quote Booked",
]);

const MIN_GAP_SECONDS = 120;

type Card = { id: string; fields: Record<string, unknown> };
type Existing = { crm_card_id: string; state: string; finished_on: string | null };

function londonToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
}

// The London date of a date-and-time from the CRM, or nothing if the card has none.
function londonDateOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(t);
}

async function readCards(token: string): Promise<Card[]> {
  const cards: Card[] = [];
  let offset: string | undefined;
  do {
    const url = new URL(`https://api.airtable.com/v0/${BASE}/${CARDS}`);
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("returnFieldsByFieldId", "true");
    for (const id of Object.values(F)) url.searchParams.append("fields[]", id);
    if (offset) url.searchParams.set("offset", offset);
    const res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`CRM read failed with status ${res.status}`);
    const page = await res.json();
    cards.push(...page.records);
    offset = page.offset;
  } while (offset);
  return cards;
}

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const token = Deno.env.get("AIRTABLE_CRM_READ_TOKEN");
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!token || !url || !key) return reply(500, { ok: false, error: "A setting is missing" });

  const db = createClient(url, key, { auth: { persistSession: false } });

  // Only the database's own timer may run this. It sends a key that is made and kept inside
  // the database (see 003_design_list_timer.sql); the database says yes or no to it.
  const sent = req.headers.get("x-job-key") ?? "";
  if (sent.length < 32) return reply(401, { ok: false });
  const allowed = await db.rpc("job_key_ok", { candidate: sent });
  if (allowed.error || allowed.data !== true) return reply(401, { ok: false });

  // Never back to back, whatever calls it.
  const last = await db.from("sync_runs").select("ran_at").order("ran_at", { ascending: false }).limit(1);
  if (last.error) return reply(500, { ok: false, error: "Could not read the run log" });
  if (last.data.length && Date.now() - new Date(last.data[0].ran_at).getTime() < MIN_GAP_SECONDS * 1000) {
    return reply(200, { ok: true, skipped: "ran less than two minutes ago" });
  }

  try {
    const cards = await readCards(token);

    const had = await db.from("designs").select("crm_card_id, state, finished_on");
    if (had.error) throw new Error("Could not read the design list");
    const existing = new Map<string, Existing>(had.data.map((d: Existing) => [d.crm_card_id, d]));

    const today = londonToday();
    const now = new Date().toISOString();
    const seen = new Set<string>();
    const rows: Record<string, unknown>[] = [];
    const count = { open: 0, finished: 0, stopped: 0, noFee: 0 };

    for (const card of cards) {
      const f = card.fields;
      const status = f[F.status] as string | undefined;
      const list = (f[F.list] as string | undefined) ?? "";
      const fee = typeof f[F.fee] === "number" ? (f[F.fee] as number) : null;
      const was = existing.get(card.id);

      const active = status === "Active";
      const inDesign = DESIGN_COLUMNS.has(list);
      const movedOn = list !== "" && !inDesign && !BEFORE_ACCEPTED.has(list);

      let state: "open" | "finished" | "stopped" | null = null;
      if (active && inDesign) state = "open";
      else if (active && movedOn && ((fee ?? 0) > 0 || was)) state = "finished";
      else if (was) state = status === "Complete" ? "finished" : "stopped";
      if (!state) continue;

      seen.add(card.id);
      let finishedOn: string | null = null;
      if (state !== "open") finishedOn = was ? (was.state === "open" ? today : was.finished_on) : null;

      count[state]++;
      if (state === "open" && !((fee ?? 0) > 0)) count.noFee++;

      rows.push({
        crm_card_id: card.id,
        name: ((f[F.name] as string | undefined) ?? "").trim() || "(no name on the card)",
        design_by: (f[F.designBy] as string | undefined) ?? null,
        fee_ex_vat: fee,
        survey_date: londonDateOf(f[F.survey]),
        crm_list: list || null,
        crm_active: active,
        state,
        finished_on: finishedOn,
        updated_at: now,
      });
    }

    // A design whose card has gone from the CRM altogether is treated as stopped.
    let gone = 0;
    for (const [id, was] of existing) {
      if (seen.has(id)) continue;
      const change = was.state === "open"
        ? { state: "stopped", crm_active: false, finished_on: today, updated_at: now }
        : { crm_active: false };
      const upd = await db.from("designs").update(change).eq("crm_card_id", id);
      if (upd.error) throw new Error("Could not mark a removed design as stopped");
      if (was.state === "open") gone++;
    }

    if (rows.length) {
      const up = await db.from("designs").upsert(rows, { onConflict: "crm_card_id" });
      if (up.error) throw new Error("Could not save the design list");
    }

    const summary = { cardsRead: cards.length, ...count, removedFromCrm: gone };
    await db.from("sync_runs").insert({ ok: true, summary });
    return reply(200, { ok: true, ...summary });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    await db.from("sync_runs").insert({ ok: false, summary: { error: message } });
    return reply(500, { ok: false, error: message });
  }
});
