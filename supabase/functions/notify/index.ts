// Ledger notify: sends phone notifications (Web Push).
// Called only by the database (private.notify), which signs each call with a
// secret kept in private.push_config. The push signing keys are created here on
// first run and stored in that private table, so they never leave Supabase.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const APP_URL = "https://tith24801.github.io/Expense_Tracker/";

type Cfg = { hook_secret: string; vapid_public: string | null; vapid_private: string | null; vapid_subject: string };
let cfg: Cfg | null = null;

async function config(): Promise<Cfg> {
  if (cfg && cfg.vapid_private) return cfg;
  const first = await sb.rpc("ledger_push_config");
  if (first.error) throw first.error;
  cfg = first.data as Cfg;
  if (!cfg.vapid_private) {
    const keys = webpush.generateVAPIDKeys();
    const set = await sb.rpc("ledger_set_vapid", { p_public: keys.publicKey, p_private: keys.privateKey });
    if (set.error) throw set.error;
    const again = await sb.rpc("ledger_push_config");
    if (again.error) throw again.error;
    cfg = again.data as Cfg;
  }
  return cfg;
}

function json(o: unknown, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  try {
    const c = await config();
    if (!c.hook_secret || req.headers.get("x-ledger-hook") !== c.hook_secret) return json({ error: "forbidden" }, 403);
    webpush.setVapidDetails(c.vapid_subject, c.vapid_public!, c.vapid_private!);

    const { type, user_id } = await req.json();
    if (type === "init") return json({ ok: true, has_keys: !!c.vapid_public });

    let ids: string[] = [];
    let app = "main";
    let payload: Record<string, string>;
    if (type === "new_request") {
      const { data: u } = await sb.from("user_access").select("email").eq("user_id", user_id).maybeSingle();
      const { data: admins } = await sb.from("app_admins").select("user_id");
      ids = (admins ?? []).map((a: { user_id: string }) => a.user_id);
      app = "admin";
      payload = { title: "New access request", body: `${u?.email || "Someone"} wants to use Ledger`, url: APP_URL + "admin/", tag: "request-" + user_id };
    } else if (type === "approved") {
      ids = [user_id];
      payload = { title: "You're approved", body: "You can now use Ledger. Tap to open.", url: APP_URL, tag: "approved" };
    } else if (type === "test_main" || type === "test_admin") {
      ids = [user_id];
      app = type.slice(5);
      payload = { title: "Notifications are on", body: "This is a test from Ledger.", url: app === "admin" ? APP_URL + "admin/" : APP_URL, tag: "test" };
    } else {
      return json({ error: "unknown type" }, 400);
    }
    if (!ids.length) return json({ sent: 0, subs: 0 });

    const { data: subs, error } = await sb.from("push_subscriptions").select("*").in("user_id", ids).eq("app", app);
    if (error) throw error;
    let sent = 0, removed = 0, failed = 0;
    await Promise.all((subs ?? []).map(async (s: { endpoint: string; p256dh: string; auth: string }) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload), { TTL: 86400, urgency: "high" });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) {
          await sb.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
          removed++;
        } else {
          failed++;
          console.error("push failed", code, (e as { body?: string }).body);
        }
      }
    }));
    return json({ sent, removed, failed, subs: (subs ?? []).length });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
