(function () {
  "use strict";

  // =====================================================================
  //  Constants and state
  // =====================================================================
  var DEFAULT_CATS = [
    ["Rent / Housing", 1200], ["Groceries", 400], ["Dining Out", 150], ["Transport", 150],
    ["Utilities & Bills", 200], ["Health", 80], ["Shopping", 150], ["Entertainment", 100],
    ["Savings / Investments", 300], ["Other", 100]
  ];
  var CURRENCIES = ["USD", "INR", "EUR", "GBP", "CAD", "AUD", "SGD", "AED", "JPY", "NZD", "ZAR"];
  var APP_URL = location.origin + location.pathname.replace(/index\.html$/, "");

  function defaultSettings() {
    return {
      currency: "USD", startDay: 25,
      categories: DEFAULT_CATS.map(function (c) { return c[0]; }),
      budgets: DEFAULT_CATS.reduce(function (o, c) { o[c[0]] = c[1]; return o; }, {}),
      dirty: false, rev: 0
    };
  }

  var state = {
    expenses: [],            // includes tombstones (deleted: true) waiting to sync
    settings: defaultSettings(),
    prefs: { lastCategory: "Groceries", lastMethod: "Debit card" },
    month: "", tab: "overview", filter: "",
    user: null,              // {id, email}
    household: null,         // {id, name, invite_code}
    members: [],             // [{user_id, display_name}]
    isAdmin: false, allowed: null,  // admin-only: list of emails allowed to sign up
    sync: "off",             // off | idle | syncing | offline | error
    syncError: ""
  };

  // =====================================================================
  //  Local storage (IndexedDB)
  // =====================================================================
  var db = null, memReceipts = {};
  function openDB() {
    return new Promise(function (res, rej) {
      if (!window.indexedDB) return rej(new Error("no idb"));
      var r = indexedDB.open("expense-ledger", 2);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains("expenses")) d.createObjectStore("expenses", { keyPath: "id" });
        if (!d.objectStoreNames.contains("receipts")) d.createObjectStore("receipts");
        if (!d.objectStoreNames.contains("settings")) d.createObjectStore("settings");
        if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta");
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function run(stores, mode, fn) {
    return new Promise(function (res, rej) {
      if (!db) { res(undefined); return; }
      var t = db.transaction(stores, mode), out;
      t.oncomplete = function () { res(out); };
      t.onerror = function () { rej(t.error); };
      t.onabort = function () { rej(t.error || new Error("aborted")); };
      var r = fn(t);
      if (r && "onsuccess" in r) r.onsuccess = function () { out = r.result; };
    });
  }
  function metaGet(k) { return run(["meta"], "readonly", function (t) { return t.objectStore("meta").get(k); }); }
  function metaSet(k, v) { return run(["meta"], "readwrite", function (t) { return t.objectStore("meta").put(v, k); }); }
  function putExpenses(list) {
    if (!db || !list.length) return Promise.resolve();
    return run(["expenses"], "readwrite", function (t) { var s = t.objectStore("expenses"); list.forEach(function (e) { s.put(e); }); });
  }
  function getLocalReceipt(id) {
    if (!db) return Promise.resolve(memReceipts[id] || null);
    return run(["receipts"], "readonly", function (t) { return t.objectStore("receipts").get(id); }).then(function (r) { return r || null; });
  }
  function putLocalReceipt(id, r) {
    if (!db) { memReceipts[id] = r; return Promise.resolve(); }
    return run(["receipts"], "readwrite", function (t) { return t.objectStore("receipts").put(r, id); });
  }
  function deleteLocalReceipt(id) {
    if (!db) { delete memReceipts[id]; return Promise.resolve(); }
    return run(["receipts"], "readwrite", function (t) { return t.objectStore("receipts").delete(id); });
  }
  function wipeLocal() {
    state.expenses = []; state.settings = defaultSettings(); memReceipts = {};
    Object.keys(thumbUrls).forEach(dropThumb);
    if (!db) return Promise.resolve();
    return run(["expenses", "receipts", "settings", "meta"], "readwrite", function (t) {
      ["expenses", "receipts", "settings", "meta"].forEach(function (s) { t.objectStore(s).clear(); });
    });
  }

  function saveSettingsLocal() {
    return run(["settings"], "readwrite", function (t) { return t.objectStore("settings").put(state.settings, "main"); })
      .catch(function () { toast("Settings weren't saved"); });
  }
  // Called whenever the person changes a shared setting
  function changeSettings() {
    if (cloudOn()) { state.settings.dirty = true; state.settings.rev = (state.settings.rev || 0) + 1; }
    saveSettingsLocal(); scheduleSync();
  }
  function savePrefs() { metaSet("prefs", state.prefs).catch(function () {}); }

  // Local change to one expense. receipt: undefined keep, null remove, {full, thumb} set.
  function saveExpense(exp, receipt) {
    var prev = byId(exp.id);
    exp.rev = ((prev && prev.rev) || 0) + 1;
    if (cloudOn()) {
      exp.dirty = true;
      exp.householdId = state.household.id;
      exp.createdBy = exp.createdBy || state.user.id;
      exp.receiptPath = prev ? prev.receiptPath || null : null;
      exp.receiptDirty = (prev && prev.receiptDirty) || receipt !== undefined;
    }
    var p = !db
      ? Promise.resolve(receipt === null ? delete memReceipts[exp.id] : receipt ? (memReceipts[exp.id] = receipt) : 0)
      : run(["expenses", "receipts"], "readwrite", function (t) {
          t.objectStore("expenses").put(exp);
          if (receipt === null) t.objectStore("receipts").delete(exp.id);
          else if (receipt) t.objectStore("receipts").put(receipt, exp.id);
        });
    return p.then(function () { replaceInState(exp); scheduleSync(); });
  }
  function deleteExpense(exp) {
    if (cloudOn()) {
      var tomb = Object.assign({}, exp, { deleted: true, dirty: true, hasReceipt: false, receiptDirty: !!exp.receiptPath, rev: (exp.rev || 0) + 1 });
      return Promise.all([putExpenses([tomb]), deleteLocalReceipt(exp.id)]).then(function () { replaceInState(tomb); scheduleSync(); });
    }
    if (!db) { delete memReceipts[exp.id]; removeFromState(exp.id); return Promise.resolve(); }
    return run(["expenses", "receipts"], "readwrite", function (t) {
      t.objectStore("expenses").delete(exp.id); t.objectStore("receipts").delete(exp.id);
    }).then(function () { removeFromState(exp.id); });
  }
  function byId(id) { for (var i = 0; i < state.expenses.length; i++) if (state.expenses[i].id === id) return state.expenses[i]; return null; }
  function replaceInState(exp) {
    var i = state.expenses.findIndex(function (x) { return x.id === exp.id; });
    if (i >= 0) state.expenses[i] = exp; else state.expenses.push(exp);
  }
  function removeFromState(id) { state.expenses = state.expenses.filter(function (x) { return x.id !== id; }); }
  function live() { return state.expenses.filter(function (e) { return !e.deleted; }); }

  // =====================================================================
  //  Cloud: Supabase auth + household + sync
  // =====================================================================
  var cfg = window.LEDGER_CONFIG || {};
  var sb = null;
  if (cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase && window.supabase.createClient) {
    try {
      sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "implicit" }
      });
    } catch (e) { sb = null; }
  }
  function cloudConfigured() { return !!sb; }
  function cloudOn() { return !!(sb && state.user && state.household); }

  var syncTimer = null, syncing = false, syncAgain = false, channel = null;
  function setSync(s, err) { state.sync = s; state.syncError = err || ""; renderSyncBar(); if (state.tab === "settings") renderAccount(); }
  function scheduleSync(delay) {
    if (!cloudOn()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, delay == null ? 900 : delay);
  }
  function syncNow() {
    if (!cloudOn()) return Promise.resolve();
    if (syncing) { syncAgain = true; return Promise.resolve(); }
    if (navigator.onLine === false) { setSync("offline"); return Promise.resolve(); }
    syncing = true; setSync("syncing");
    return pushChanges().then(pullChanges).then(function () {
      setSync("idle"); render();
    }).catch(function (e) {
      console.warn("sync failed", e);
      setSync(navigator.onLine === false ? "offline" : "error", e && e.message);
      render();
    }).then(function () {
      syncing = false;
      if (syncAgain) { syncAgain = false; scheduleSync(400); }
    });
  }
  function check(res) { if (res && res.error) throw res.error; return res ? res.data : null; }

  function pushChanges() {
    var hh = state.household.id, bucket = sb.storage.from("receipts");
    var dirty = state.expenses.filter(function (e) { return e.dirty; });
    var chain = Promise.resolve();
    dirty.forEach(function (orig) {
      chain = chain.then(function () {
        var e = Object.assign({}, orig), rev = orig.rev;
        var step = Promise.resolve();
        if (e.receiptDirty || (e.deleted && e.receiptPath)) {
          var old = e.receiptPath;
          if (e.hasReceipt && !e.deleted) {
            step = getLocalReceipt(e.id).then(function (r) {
              if (!r || !r.full) { e.hasReceipt = false; e.receiptPath = null; return; }
              var path = hh + "/" + e.id + "-" + Date.now().toString(36) + ".jpg";
              return bucket.upload(path, r.full, { upsert: true, contentType: r.full.type || "image/jpeg" }).then(check).then(function () {
                e.receiptPath = path;
                if (old && old !== path) return bucket.remove([old]).catch(function () {});
              });
            });
          } else if (old) {
            step = bucket.remove([old]).catch(function () {}).then(function () { e.receiptPath = null; });
          }
        }
        return step.then(function () {
          return sb.from("expenses").upsert({
            id: e.id, household_id: hh, created_by: e.createdBy || state.user.id,
            date: e.date, amount: e.amount, category: e.category, description: e.desc || "", method: e.method || "",
            receipt_path: e.receiptPath || null, deleted: !!e.deleted,
            created_at: new Date(e.createdAt || Date.now()).toISOString()
          }).then(check);
        }).then(function () {
          var cur = byId(e.id);
          if (!cur || cur.rev !== rev) {
            // edited again while uploading: keep it dirty but remember the new photo path
            if (cur) { cur.receiptPath = e.receiptPath; cur.receiptDirty = cur.receiptDirty && cur.rev !== rev; return putExpenses([cur]); }
            return;
          }
          if (e.deleted) { removeFromState(e.id); return run(["expenses"], "readwrite", function (t) { return t.objectStore("expenses").delete(e.id); }); }
          e.dirty = false; e.receiptDirty = false;
          replaceInState(e);
          return putExpenses([e]);
        });
      });
    });
    return chain.then(function () {
      if (!state.settings.dirty) return;
      var s = state.settings, rev = s.rev;
      return sb.from("household_settings").upsert({
        household_id: hh, currency: s.currency, start_day: s.startDay, categories: s.categories, budgets: s.budgets
      }).then(check).then(function () {
        if (state.settings.rev === rev) { state.settings.dirty = false; return saveSettingsLocal(); }
      });
    });
  }

  function pullChanges() {
    var hh = state.household.id;
    return metaGet("lastPull").then(function (cursor) {
      var first = true, newest = cursor || null;
      function page(after) {
        var q = sb.from("expenses").select("*").eq("household_id", hh).order("updated_at", { ascending: true }).limit(500);
        if (after) q = q.gt("updated_at", after);
        return q.then(check).then(function (rows) {
          rows = rows || [];
          var puts = [], removes = [], receiptDrops = [];
          rows.forEach(function (row) {
            newest = row.updated_at;
            var local = byId(row.id);
            if (local && local.dirty) return; // our unsent change wins; it will be pushed next
            if (row.deleted) { if (local) { removes.push(row.id); removeFromState(row.id); } return; }
            if (local && local.receiptPath !== row.receipt_path) receiptDrops.push(row.id);
            var rec = {
              id: row.id, householdId: hh, createdBy: row.created_by,
              date: String(row.date).slice(0, 10), amount: +row.amount, category: row.category,
              desc: row.description || "", method: row.method || "",
              createdAt: Date.parse(row.created_at) || Date.now(),
              hasReceipt: !!row.receipt_path, receiptPath: row.receipt_path || null,
              receiptDirty: false, dirty: false, deleted: false, rev: local ? local.rev || 0 : 0
            };
            puts.push(rec); replaceInState(rec);
          });
          receiptDrops.forEach(dropThumb);
          var write = !db ? Promise.resolve() : run(["expenses", "receipts"], "readwrite", function (t) {
            var es = t.objectStore("expenses"), rs = t.objectStore("receipts");
            puts.forEach(function (e) { es.put(e); });
            removes.forEach(function (id) { es.delete(id); rs.delete(id); });
            receiptDrops.forEach(function (id) { rs.delete(id); });
          });
          return write.then(function () {
            if (rows.length === 500) return page(newest);
          });
        });
      }
      // re-read the last few seconds each time so nothing committed at the boundary is missed
      var start = cursor ? new Date(Date.parse(cursor) - 5000).toISOString() : null;
      return page(start).then(function () { if (newest && newest !== cursor) return metaSet("lastPull", newest); });
    }).then(function () {
      return Promise.all([
        sb.from("household_settings").select("*").eq("household_id", hh).maybeSingle().then(check),
        sb.from("household_members").select("user_id, display_name, role").eq("household_id", hh).then(check),
        sb.from("households").select("id, name, invite_code").eq("id", hh).maybeSingle().then(check)
      ]);
    }).then(function (r) {
      var s = r[0];
      if (s && !state.settings.dirty) {
        var before = state.settings.startDay;
        state.settings = {
          currency: s.currency || "USD", startDay: +s.start_day || 25,
          categories: Array.isArray(s.categories) && s.categories.length ? s.categories : state.settings.categories,
          budgets: s.budgets && typeof s.budgets === "object" ? s.budgets : state.settings.budgets,
          dirty: false, rev: state.settings.rev || 0
        };
        if (!Array.isArray(s.categories) || !s.categories.length) { state.settings.dirty = true; scheduleSync(1500); }
        saveSettingsLocal();
        if (before !== state.settings.startDay && !state.navigated) state.month = periodKeyFor(todayISO());
      }
      if (r[1]) state.members = r[1];
      if (r[2]) state.household = r[2];
      metaSet("household", state.household); metaSet("members", state.members);
    });
  }

  function subscribeLive() {
    if (!sb || !state.household) return;
    if (channel) { sb.removeChannel(channel); channel = null; }
    var hh = state.household.id;
    channel = sb.channel("hh-" + hh)
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses", filter: "household_id=eq." + hh }, function () { scheduleSync(300); })
      .on("postgres_changes", { event: "*", schema: "public", table: "household_settings", filter: "household_id=eq." + hh }, function () { scheduleSync(300); })
      .subscribe();
  }

  // Receipt photo, fetched from the shared bucket the first time it's needed on this phone
  function getReceipt(id) {
    return getLocalReceipt(id).then(function (r) {
      if (r) return r;
      var e = byId(id);
      if (!sb || !e || !e.receiptPath || navigator.onLine === false) return null;
      return sb.storage.from("receipts").download(e.receiptPath).then(check).then(function (blob) {
        if (!blob) return null;
        return loadImage(blob).then(function (o) {
          return scaleTo(o.img, 200, 0.7).then(function (thumb) { URL.revokeObjectURL(o.url); return { full: blob, thumb: thumb || blob }; });
        }).catch(function () { return { full: blob, thumb: blob }; }).then(function (rec) {
          return putLocalReceipt(id, rec).then(function () { return rec; });
        });
      }).catch(function () { return null; });
    });
  }

  // ---------- auth + household flow ----------
  var entering = null;
  function enterSession(session) {
    if (entering) return entering;
    entering = enterSessionInner(session).then(function (v) { entering = null; return v; }, function (e) { entering = null; throw e; });
    return entering;
  }
  function enterSessionInner(session) {
    if (!session || !session.user) return showAuth("signin");
    var u = { id: session.user.id, email: session.user.email || "" };
    var sameUser = state.user && state.user.id === u.id;
    state.user = u;
    if (sameUser && state.household) return Promise.resolve();
    return metaGet("owner").then(function (owner) {
      // data on this phone belongs to someone else: clear it before showing anything
      if (owner && owner !== u.id) return wipeLocal().then(function () { return loadFromDB(); });
    }).then(function () { return metaSet("owner", u.id); })
      .then(function () { return checkAccess(); })
      .then(function (ok) { if (ok) return continueToHousehold(); });
  }
  function continueToHousehold() {
    return Promise.resolve().then(function () { return metaGet("household"); })
      .then(function (cached) {
        if (cached && cached.id) { state.household = cached; return metaGet("members").then(function (m) { state.members = m || []; }); }
      }).then(function () {
        if (state.household) { afterHousehold(); return refreshMembership(); }
        return refreshMembership();
      });
  }
  // Ask the server which household this person is in
  function refreshMembership() {
    if (navigator.onLine === false) { if (!state.household) showHousehold(); return Promise.resolve(); }
    return sb.from("household_members").select("household_id, display_name, households(id, name, invite_code)")
      .eq("user_id", state.user.id).limit(1).then(check).then(function (rows) {
        var row = rows && rows[0];
        if (!row || !row.households) {
          if (state.household) { // removed from household
            state.household = null; return metaSet("household", null).then(function () { showHousehold(); });
          }
          return showHousehold();
        }
        var had = state.household && state.household.id;
        state.household = row.households;
        metaSet("household", state.household);
        if (had !== state.household.id) { metaSet("lastPull", null); afterHousehold(); }
      }).catch(function () { if (!state.household) showHousehold("Can't reach the server. Check your internet and try again."); });
  }
  function afterHousehold() {
    hideOverlays();
    // expenses saved before signing in (or before joining) move into the shared ledger
    var hh = state.household.id, adopt = [];
    state.expenses.forEach(function (e) {
      if (e.householdId !== hh) {
        e.householdId = hh; e.createdBy = e.createdBy || state.user.id; e.dirty = true;
        e.receiptDirty = !!e.hasReceipt; e.receiptPath = null; e.rev = (e.rev || 0) + 1; adopt.push(e);
      }
    });
    putExpenses(adopt);
    if (adopt.length) toast("Uploading " + adopt.length + " saved expenses to your shared ledger");
    subscribeLive();
    render();
    scheduleSync(50);
    loadAdmin();
  }

  // ---------- admin link (requests are handled in the separate admin app) ----------
  function loadAdmin() {
    if (!sb || !state.user || navigator.onLine === false) return Promise.resolve();
    return sb.rpc("is_admin").then(function (r) {
      state.isAdmin = !r.error && r.data === true; renderAdmin();
    }).catch(function () {});
  }
  function renderAdmin() {
    var card = $("adminCard"); if (!card) return;
    card.hidden = !(state.isAdmin && state.tab === "settings");
  }

  // ---------- approval: new accounts wait until an admin approves them ----------
  var accessChannel = null;
  function checkAccess(note) {
    return metaGet("access").then(function (cached) {
      if (navigator.onLine === false) {
        if (cached === "approved") return true;
        showWait(cached || "pending", "You're offline. Connect to the internet to check your request."); return false;
      }
      return sb.from("user_access").select("status").eq("user_id", state.user.id).maybeSingle().then(check).then(function (row) {
        var st = row ? row.status : "pending";
        metaSet("access", st);
        if (st === "approved") { stopAccessWatch(); return true; }
        showWait(st, note); return false;
      }).catch(function () {
        if (cached === "approved") return true;
        showWait(cached || "pending", "Can't reach the server. Check your internet and tap Check again."); return false;
      });
    });
  }
  function showWait(status, note) {
    $("authScreen").hidden = true; $("hhScreen").hidden = true; $("waitScreen").hidden = false; document.body.classList.add("gated");
    var rejected = status === "rejected";
    $("waitTitle").textContent = rejected ? "Request not approved" : "Waiting for approval";
    $("waitText").textContent = rejected
      ? "Your request to use Ledger wasn't approved. If you think this is a mistake, contact the person who shared the app with you."
      : "Your request has been sent to the admin. You can use Ledger as soon as it's approved.";
    $("waitEmail").textContent = state.user ? state.user.email : "";
    $("waitNote").textContent = note || ""; $("waitNote").hidden = !note;
    $("waitNotifyCard").hidden = rejected;
    renderWaitNotify();
    watchAccess();
  }
  function renderWaitNotify() {
    var sup = window.LedgerPush ? LedgerPush.support() : "unsupported";
    var btn = $("waitNotify"), txt = $("waitNotifyText");
    btn.hidden = sup !== "ok";
    if (sup === "ios-install") txt.textContent = "To get a notification on iPhone, add Ledger to your Home Screen (Share → Add to Home Screen), open it from there, sign in and tap “Notify me”.";
    else if (sup === "denied") txt.textContent = "Notifications are blocked for this app. Allow them in your phone's settings, or just open Ledger later to check.";
    else if (sup === "unsupported") txt.textContent = "This browser can't show notifications. Open Ledger later to check if you're approved.";
    else {
      txt.textContent = "We'll send a notification to this phone as soon as you're approved.";
      LedgerPush.hasRow(sb).then(function (on) {
        if (on) { txt.textContent = "Notifications are on. We'll let you know on this phone when you're approved."; btn.hidden = true; }
      });
    }
  }
  function watchAccess() {
    if (accessChannel || !sb || !state.user) return;
    accessChannel = sb.channel("access-" + state.user.id)
      .on("postgres_changes", { event: "*", schema: "public", table: "user_access", filter: "user_id=eq." + state.user.id }, function (p) {
        if (p.new && p.new.status === "approved") afterApproved();
        else if (p.new && p.new.status) showWait(p.new.status);
      }).subscribe();
  }
  function stopAccessWatch() { if (accessChannel) { sb.removeChannel(accessChannel); accessChannel = null; } }
  function afterApproved() {
    stopAccessWatch(); metaSet("access", "approved");
    $("waitScreen").hidden = true; toast("You're approved. Welcome to Ledger!");
    continueToHousehold();
  }
  $("waitNotify").addEventListener("click", function () {
    var btn = this; btn.disabled = true;
    LedgerPush.subscribe(sb, state.user.id, "main").then(function () {
      toast("Notifications on"); renderWaitNotify();
    }).catch(function (e) {
      var m = (e && e.message) || "";
      toast(m === "denied" ? "Notifications are blocked. Allow them in your phone's settings." : m === "dismissed" ? "Notifications weren't allowed" : "Couldn't turn on notifications. Try again.");
      renderWaitNotify();
    }).then(function () { btn.disabled = false; });
  });
  $("waitCheck").addEventListener("click", function () {
    checkAccess().then(function (ok) { if (ok) afterApproved(); else toast("Still waiting for approval"); });
  });
  $("waitSignOut").addEventListener("click", signOut);

  // =====================================================================
  //  Date / money helpers
  // =====================================================================
  // always English whatever the phone language; local English so CAD shows "$", INR shows lakh grouping
  var LOCALES = { INR: "en-IN", CAD: "en-CA", GBP: "en-GB", EUR: "en-IE", AUD: "en-AU", NZD: "en-NZ", SGD: "en-SG", ZAR: "en-ZA", AED: "en-AE" };
  function LOC() { return LOCALES[state.settings.currency] || "en-US"; }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function todayISO() { var d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function shiftMonth(key, n) { var p = key.split("-"); var d = new Date(+p[0], +p[1] - 1 + n, 1); return d.getFullYear() + "-" + pad(d.getMonth() + 1); }
  function sd() { var s = +state.settings.startDay; return s >= 1 && s <= 28 ? s : 25; }
  function isoUTC(y, m0, d) { var x = new Date(Date.UTC(y, m0, d)); return x.getUTCFullYear() + "-" + pad(x.getUTCMonth() + 1) + "-" + pad(x.getUTCDate()); }
  function utc(s) { var p = s.split("-"); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function addDays(s, n) { var p = s.split("-"); return isoUTC(+p[0], +p[1] - 1, +p[2] + n); }
  function pStart(key) { var p = key.split("-"); return isoUTC(+p[0], +p[1] - 1, sd()); }
  function pNext(key) { return pStart(shiftMonth(key, 1)); }
  function daysIn(key) { return Math.round((utc(pNext(key)) - utc(pStart(key))) / 864e5); }
  function dayIndex(date, key) { return Math.round((utc(date) - utc(pStart(key))) / 864e5); }
  function inPeriod(date, key) { return !!date && date >= pStart(key) && date < pNext(key); }
  function periodKeyFor(date) { var p = date.split("-"), k = p[0] + "-" + p[1]; return +p[2] < sd() ? shiftMonth(k, -1) : k; }
  function fmtDate(s, opts) { var p = s.split("-"); return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(LOC(), opts); }
  function periodLabel(key) {
    if (sd() === 1) { var p = key.split("-"); return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString(LOC(), { month: "long", year: "numeric" }); }
    return fmtDate(pStart(key), { day: "numeric", month: "short" }) + " – " + fmtDate(addDays(pNext(key), -1), { day: "numeric", month: "short" });
  }
  function periodYear(key) { return pNext(key).slice(0, 4) === pStart(key).slice(0, 4) ? pStart(key).slice(0, 4) : pStart(key).slice(0, 4) + "–" + pNext(key).slice(2, 4); }

  var fmtCache = {};
  function money(n) {
    var cur = state.settings.currency || "USD";
    if (!fmtCache[cur]) {
      try { fmtCache[cur] = new Intl.NumberFormat(LOC(), { style: "currency", currency: cur }); }
      catch (e) { fmtCache[cur] = { format: function (v) { return cur + " " + v.toFixed(2); } }; }
    }
    return fmtCache[cur].format(n || 0);
  }
  function curSymbol() {
    try {
      var parts = new Intl.NumberFormat(LOC(), { style: "currency", currency: state.settings.currency }).formatToParts(0);
      var s = parts.find(function (p) { return p.type === "currency"; }); return s ? s.value : state.settings.currency;
    } catch (e) { return state.settings.currency; }
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function $(id) { return document.getElementById(id); }
  function sum(items) { return items.reduce(function (a, e) { return a + (+e.amount || 0); }, 0); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function ordinal(n) { var s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
  function personName(userId) {
    if (state.user && userId === state.user.id) return "You";
    var m = state.members.find(function (x) { return x.user_id === userId; });
    return m ? m.display_name : "Partner";
  }
  function shared() { return cloudOn() && state.members.length > 1; }
  // each category gets its own colour (a hue), used for its icon tile and budget bar
  var HUES = [152, 24, 340, 208, 42, 268, 190, 0, 96, 228, 316, 60];
  function catHue(c) {
    var i = state.settings.categories.indexOf(c);
    if (i < 0) { i = 0; for (var k = 0; k < String(c).length; k++) i = (i * 31 + String(c).charCodeAt(k)) >>> 0; }
    return HUES[i % HUES.length];
  }

  var toastTimer;
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 2800);
  }

  var thumbUrls = {};
  function thumbUrl(id) {
    if (thumbUrls[id]) return Promise.resolve(thumbUrls[id]);
    return getReceipt(id).then(function (r) {
      if (!r) return null;
      var b = r.thumb || r.full; if (!b) return null;
      thumbUrls[id] = URL.createObjectURL(b); return thumbUrls[id];
    });
  }
  function dropThumb(id) { if (thumbUrls[id]) { URL.revokeObjectURL(thumbUrls[id]); delete thumbUrls[id]; } }

  // =====================================================================
  //  Image processing
  // =====================================================================
  function loadImage(blob) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () { res({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error("decode")); };
      img.src = url;
    });
  }
  function scaleTo(img, max, q) {
    var w = img.naturalWidth, h = img.naturalHeight, s = Math.min(1, max / Math.max(w, h));
    var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
    var ctx = c.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return new Promise(function (res) { c.toBlob(function (b) { res(b); }, "image/jpeg", q); });
  }
  function processPhoto(file) {
    return loadImage(file).then(function (o) {
      return Promise.all([scaleTo(o.img, 1600, 0.72), scaleTo(o.img, 200, 0.7)]).then(function (r) {
        URL.revokeObjectURL(o.url);
        if (!r[0]) throw new Error("encode");
        return { full: r[0], thumb: r[1] || r[0] };
      });
    });
  }

  // =====================================================================
  //  Rendering
  // =====================================================================
  function render() {
    var key = state.month;
    var all = live();
    var items = all.filter(function (e) { return inPeriod(e.date, key); });
    $("periodLabel").textContent = periodLabel(key);
    var t = todayISO(), isCurrent = inPeriod(t, key), isFuture = pStart(key) > t;
    $("periodSub").textContent = isCurrent ? "This month · day " + (dayIndex(t, key) + 1) + " of " + daysIn(key) : periodYear(key);

    $("periodNav").hidden = state.tab === "settings";
    $("fab").hidden = state.tab === "settings";
    $("settingsTitle").hidden = state.tab !== "settings";
    ["overview", "entries", "settings"].forEach(function (n) {
      var pane = $("tab-" + n); pane.hidden = state.tab !== n; if (!pane.hidden) pane.style.display = "grid";
    });
    document.querySelectorAll(".tab").forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)); });

    if (state.tab === "overview") renderOverview(items, all, key, isCurrent, isFuture);
    if (state.tab === "entries") renderEntries(items);
    if (state.tab === "settings") renderSettings();
    renderSyncBar();
  }

  function renderSyncBar() {
    var bar = $("syncBar");
    if (!cloudOn() || state.tab === "settings") { bar.hidden = true; return; }
    var pending = state.expenses.filter(function (e) { return e.dirty; }).length + (state.settings.dirty ? 1 : 0);
    var text = "", cls = "sync-bar";
    if (state.sync === "offline") text = pending ? "Offline · " + pending + " change" + (pending === 1 ? "" : "s") + " will upload when you're back online" : "Offline · showing what's saved on this phone";
    else if (state.sync === "error") { text = "Couldn't sync. Tap to try again."; cls += " err"; }
    else if (state.sync === "syncing" && pending) text = "Syncing " + pending + " change" + (pending === 1 ? "" : "s") + "…";
    bar.className = cls;
    bar.textContent = text;
    bar.hidden = !text;
  }

  function setMeter(m, pct) {
    m.className = "meter" + (pct > 1 ? " over" : pct >= 0.8 ? " warn" : "");
    m.firstElementChild.style.width = Math.min(100, Math.max(0, pct * 100)) + "%";
  }

  function renderOverview(items, all, key, isCurrent, isFuture) {
    var s = state.settings, spent = sum(items);
    var total = s.categories.reduce(function (a, c) { return a + (+s.budgets[c] || 0); }, 0);
    var t = todayISO();
    var daysSoFar = isCurrent ? dayIndex(t, key) + 1 : (isFuture ? 0 : daysIn(key));
    $("sSpent").textContent = money(spent);
    setMeter($("sMeter"), total ? spent / total : 0);
    $("sBudget").textContent = total ? Math.round(spent / total * 100) + "% of " + money(total) + " budget · " + items.length + (items.length === 1 ? " expense" : " expenses")
      : items.length + " expenses · set budgets in Settings";

    var byBox = $("sBy");
    byBox.textContent = "";
    if (shared()) {
      var byP = {};
      items.forEach(function (e) { byP[e.createdBy] = (byP[e.createdBy] || 0) + (+e.amount || 0); });
      var ids = state.members.map(function (m) { return m.user_id; });
      ids.sort(function (a, b) { return a === state.user.id ? -1 : b === state.user.id ? 1 : 0; });
      ids.forEach(function (id) {
        var chip = el("span", "person-chip");
        chip.appendChild(el("span", null, personName(id)));
        chip.appendChild(el("b", "num", money(byP[id] || 0)));
        byBox.appendChild(chip);
      });
    }
    byBox.hidden = !shared();

    var left = total - spent;
    $("sLeft").textContent = money(left); $("sLeft").className = "v" + (left < 0 ? " up" : "");
    var daysLeft = isCurrent ? daysIn(key) - daysSoFar + 1 : 0;
    $("sLeftSub").textContent = isCurrent && left > 0 ? money(left / daysLeft) + "/day for " + daysLeft + "d" : (left < 0 ? "over budget" : "");
    var avg = daysSoFar ? spent / daysSoFar : 0;
    $("sAvg").textContent = money(avg);
    $("sAvgSub").textContent = isCurrent ? "pace " + money(avg * daysIn(key)) : (isFuture ? "not started" : daysSoFar + " days");
    var prevKey = shiftMonth(key, -1);
    var cutoff = isCurrent ? daysSoFar : 99;
    var prev = sum(all.filter(function (e) { return inPeriod(e.date, prevKey) && dayIndex(e.date, prevKey) < cutoff; }));
    if (prev > 0) {
      var d = spent - prev;
      $("sDelta").textContent = (d >= 0 ? "+" : "−") + money(Math.abs(d)).replace(/^-/, "");
      $("sDelta").className = "v " + (d > 0 ? "up" : "down");
      $("sDeltaSub").textContent = isCurrent ? "by day " + cutoff : "vs prior month";
    } else { $("sDelta").textContent = "—"; $("sDelta").className = "v"; $("sDeltaSub").textContent = "no data"; }

    var byCat = {};
    items.forEach(function (e) { byCat[e.category] = (byCat[e.category] || 0) + (+e.amount || 0); });
    var box = $("cats"); box.textContent = "";
    var cats = s.categories.slice();
    Object.keys(byCat).forEach(function (c) { if (cats.indexOf(c) < 0) cats.push(c); });
    cats.sort(function (a, b) { return (byCat[b] || 0) - (byCat[a] || 0); });
    cats.forEach(function (c) {
      var sp = byCat[c] || 0, b = +s.budgets[c] || 0;
      var row = el("div", "cat"), top = el("div", "cat-top");
      row.style.setProperty("--h", catHue(c));
      row.appendChild(el("span", "cat-ico", c.charAt(0).toUpperCase()));
      var lft = el("span", "cat-left");
      lft.appendChild(el("span", "cat-name", c));
      if (b > 0 && sp > 0) {
        var p = sp / b, chip = el("span", "chip " + (p > 1 ? "over" : p >= 0.8 ? "warn" : "ok"));
        chip.textContent = p > 1 ? "over " + money(sp - b) : Math.round(p * 100) + "%";
        lft.appendChild(chip);
      }
      top.appendChild(lft);
      var figs = el("span", "cat-figs"); figs.appendChild(el("b", "num", money(sp)));
      if (b > 0) figs.appendChild(document.createTextNode(" / " + money(b)));
      top.appendChild(figs); row.appendChild(top);
      var m = el("div", "meter"); m.appendChild(document.createElement("i")); setMeter(m, b ? sp / b : 0); row.appendChild(m);
      box.appendChild(row);
    });

    renderChart(items, key, avg, isCurrent ? daysSoFar : 0);
    renderInstallCard();
    renderStmtCard();
  }

  function renderChart(items, key, avg, todayIdx) {
    var n = daysIn(key), byDay = new Array(n + 1).fill(0);
    items.forEach(function (e) { var d = dayIndex(e.date, key) + 1; if (d >= 1 && d <= n) byDay[d] += (+e.amount || 0); });
    var max = Math.max.apply(null, byDay.concat([avg, 1]));
    var raw = max / 3, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
    var step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p, top = Math.ceil(max / step) * step;
    var W = 360, H = 170, L = 38, R = 6, T = 8, B = 20, pw = W - L - R, ph = H - T - B, bw = pw / n;
    var y = function (v) { return T + ph - (v / top) * ph; };
    var NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("class", "daily");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "Spending per day, " + periodLabel(key));
    function add(tag, a, text) { var e = document.createElementNS(NS, tag); for (var k in a) e.setAttribute(k, a[k]); if (text != null) e.textContent = text; svg.appendChild(e); return e; }
    var compact; try { compact = new Intl.NumberFormat(LOC(), { notation: "compact", maximumFractionDigits: 1 }); } catch (e) { compact = { format: function (v) { return String(Math.round(v)); } }; }
    for (var v = 0; v <= top + 1e-9; v += step) {
      add("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "grid" });
      add("text", { x: L - 5, y: y(v) + 3, "text-anchor": "end" }, compact.format(v));
    }
    for (var d = 1; d <= n; d++) {
      if (byDay[d] > 0) {
        var h = Math.max(1.5, byDay[d] / top * ph);
        add("rect", { x: L + (d - 1) * bw + bw * 0.15, y: T + ph - h, width: bw * 0.7, height: h, rx: 1.5, class: "bar" + (d === todayIdx ? " today" : "") });
      }
      if (d === 1 || d % 7 === 0) add("text", { x: L + (d - 0.5) * bw, y: H - 5, "text-anchor": "middle" }, fmtDate(addDays(pStart(key), d - 1), { day: "numeric", month: "short" }));
    }
    if (avg > 0) add("line", { x1: L, x2: W - R, y1: y(avg), y2: y(avg), class: "avg" });
    var box = $("chart"); box.textContent = ""; box.appendChild(svg);
  }

  function renderEntries(items) {
    var s = state.settings;
    var fr = $("filterRow"); fr.textContent = "";
    function pill(label, val) {
      var b = el("button", "pill", label); b.type = "button";
      b.setAttribute("aria-pressed", String(state.filter === val));
      b.addEventListener("click", function () { state.filter = val; render(); });
      fr.appendChild(b);
    }
    pill("All", "");
    if (shared()) state.members.forEach(function (m) { pill(m.user_id === state.user.id ? "Mine" : m.display_name, "__u:" + m.user_id); });
    var used = {}; items.forEach(function (e) { used[e.category] = true; });
    s.categories.filter(function (c) { return used[c]; }).forEach(function (c) { pill(c, c); });
    var withReceipts = items.filter(function (e) { return e.hasReceipt; }).length;
    if (withReceipts) pill("With receipt (" + withReceipts + ")", "__receipt");

    var shown = items.filter(function (e) {
      var f = state.filter;
      if (!f) return true;
      if (f === "__receipt") return e.hasReceipt;
      if (f.indexOf("__u:") === 0) return e.createdBy === f.slice(4);
      return e.category === f;
    }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (b.createdAt || 0) - (a.createdAt || 0); });

    var box = $("entries"); box.textContent = "";
    if (!shown.length) {
      var em = el("div", "empty card");
      em.appendChild(el("strong", null, live().length ? "Nothing here for " + periodLabel(state.month) : "No expenses yet"));
      em.appendChild(el("p", "muted small", "Tap “Add expense” to log a purchase. You can attach a photo of the receipt if you like."));
      box.appendChild(em); return;
    }
    var groups = {};
    shown.forEach(function (e) { (groups[e.date] = groups[e.date] || []).push(e); });
    Object.keys(groups).sort().reverse().forEach(function (date) {
      var g = el("div", "day"), head = el("div", "day-head");
      head.appendChild(el("span", null, fmtDate(date, { weekday: "short", day: "numeric", month: "short" })));
      head.appendChild(el("span", "num", money(sum(groups[date]))));
      g.appendChild(head);
      groups[date].forEach(function (e) {
        var row = el("button", "entry"); row.type = "button";
        var th = el("span", "thumb", (e.category || "?").charAt(0).toUpperCase());
        th.style.setProperty("--h", catHue(e.category));
        if (e.hasReceipt) thumbUrl(e.id).then(function (u) { if (u) { th.textContent = ""; var im = el("img"); im.alt = ""; im.src = u; th.appendChild(im); } });
        row.appendChild(th);
        var main = el("span", "entry-main");
        main.appendChild(el("span", "entry-desc", e.desc || e.category));
        var meta = el("span", "entry-meta");
        meta.appendChild(el("span", null, e.category + (e.method ? " · " + e.method : "")));
        if (shared()) meta.appendChild(el("span", "who" + (e.createdBy === state.user.id ? " me" : ""), personName(e.createdBy)));
        if (e.hasReceipt) {
          var clip = el("span", "clip");
          clip.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/></svg>';
          clip.appendChild(document.createTextNode("Receipt"));
          meta.appendChild(clip);
        }
        if (e.dirty && cloudOn()) meta.appendChild(el("span", "pending", "Not synced yet"));
        main.appendChild(meta);
        row.appendChild(main);
        row.appendChild(el("span", "entry-amt", money(+e.amount)));
        row.addEventListener("click", function () { openSheet(e); });
        g.appendChild(row);
      });
      box.appendChild(g);
    });
  }

  function renderSettings() {
    var s = state.settings;
    renderAccount();
    renderAdmin();
    if (state.isAdmin && !state.allowed) loadAdmin();
    var sdSel = $("startDay");
    if (!sdSel.options.length) for (var i = 1; i <= 28; i++) { var o = el("option", null, String(i)); o.value = String(i); sdSel.appendChild(o); }
    sdSel.value = String(sd());
    $("startDayHelp").textContent = (sd() === 1 ? "Budget months follow the calendar." :
      "Each budget month runs from the " + ordinal(sd()) + " to the " + ordinal(sd() - 1) + " of the next month.") +
      (shared() ? " Shared with everyone in your household." : "");
    var cur = $("currency");
    if (!cur.options.length) CURRENCIES.forEach(function (c) { var o = el("option", null, c); o.value = c; cur.appendChild(o); });
    cur.value = s.currency;

    var list = $("budgetList"); list.textContent = "";
    s.categories.forEach(function (c, idx) {
      var row = el("div", "budget-row");
      var name = el("label", null, c); name.htmlFor = "b-" + idx; name.style.overflowWrap = "anywhere"; name.style.minWidth = "0";
      row.appendChild(name);
      var inp = el("input", "input"); inp.id = "b-" + idx; inp.inputMode = "decimal"; inp.placeholder = "No budget";
      inp.value = s.budgets[c] ? String(s.budgets[c]) : "";
      inp.addEventListener("change", function () {
        var v = parseFloat(String(inp.value).replace(/,/g, ""));
        s.budgets = Object.assign({}, s.budgets); s.budgets[c] = isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0;
        changeSettings(); toast("Budget for " + c + " saved");
      });
      row.appendChild(inp);
      var del = el("button", "icon-btn"); del.type = "button"; del.style.width = "36px"; del.style.height = "36px";
      del.setAttribute("aria-label", "Remove category " + c);
      del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener("click", function () {
        if (s.categories.length <= 1) { toast("Keep at least one category"); return; }
        if (!confirm("Remove the category “" + c + "”? Past expenses keep their category.")) return;
        s.categories = s.categories.filter(function (x) { return x !== c; });
        s.budgets = Object.assign({}, s.budgets); delete s.budgets[c];
        changeSettings(); render();
      });
      row.appendChild(del);
      list.appendChild(row);
    });
    updateStorageInfo();
  }

  function renderAccount() {
    var box = $("accountBody"); if (!box) return;
    box.textContent = "";
    if (!cloudConfigured()) {
      $("accountTitle").textContent = "Sync";
      box.appendChild(el("p", "small muted", "Sync is off. Entries are saved only on this phone. To share with your partner, the app's online database needs to be set up first."));
      return;
    }
    $("accountTitle").textContent = "Account & sharing";
    if (!state.user) return;
    var who = el("div", "set-row");
    var whoL = el("div", null); whoL.style.minWidth = "0";
    whoL.appendChild(el("div", "small muted", "Signed in as"));
    var em = el("div", null, state.user.email); em.style.fontWeight = "600"; em.style.overflowWrap = "anywhere"; whoL.appendChild(em);
    who.appendChild(whoL);
    var st = el("span", "chip " + (state.sync === "error" ? "over" : state.sync === "offline" ? "warn" : "ok"),
      state.sync === "syncing" ? "Syncing…" : state.sync === "offline" ? "Offline" : state.sync === "error" ? "Sync failed" : "Synced");
    who.appendChild(st);
    box.appendChild(who);
    if (state.sync === "error" && state.syncError) box.appendChild(el("p", "small err-text", state.syncError));

    if (state.household) {
      var hh = el("div", "hh-box");
      hh.appendChild(el("div", "label", "Household"));
      hh.appendChild(el("div", "hh-name", state.household.name || "Our home"));
      var ml = el("ul", "members");
      state.members.forEach(function (m) {
        var li = el("li");
        li.appendChild(el("span", null, m.display_name + (m.user_id === state.user.id ? " (you)" : "")));
        if (m.user_id === state.user.id) {
          var rn = el("button", "link-btn", "Rename"); rn.type = "button";
          rn.addEventListener("click", function () {
            var nn = prompt("Your name, as your partner will see it:", m.display_name);
            if (!nn || !nn.trim()) return;
            sb.from("household_members").update({ display_name: nn.trim().slice(0, 30) }).eq("household_id", state.household.id).eq("user_id", state.user.id)
              .then(check).then(function () { m.display_name = nn.trim().slice(0, 30); metaSet("members", state.members); render(); toast("Name updated"); })
              .catch(function () { toast("Couldn't change your name. Check your internet."); });
          });
          li.appendChild(rn);
        }
        ml.appendChild(li);
      });
      hh.appendChild(ml);
      if (state.household.invite_code) {
        var inv = el("div", "invite");
        inv.appendChild(el("div", "small muted", state.members.length > 1 ? "Invite code" : "Invite your partner with this code"));
        inv.appendChild(el("div", "code num", state.household.invite_code));
        var share = el("button", "btn", "Share invite"); share.type = "button";
        share.addEventListener("click", shareInvite);
        inv.appendChild(share);
        hh.appendChild(inv);
      }
      box.appendChild(hh);
    }
    var row = el("div", "btn-row");
    var sync = el("button", "btn", "Sync now"); sync.type = "button";
    sync.addEventListener("click", function () { syncNow(); });
    var out = el("button", "btn btn-danger", "Sign out"); out.type = "button";
    out.addEventListener("click", signOut);
    row.appendChild(sync); row.appendChild(out);
    box.appendChild(row);
  }

  function shareInvite() {
    var code = state.household.invite_code;
    var text = "Join our shared expense ledger:\n1. Open " + APP_URL + "\n2. Create an account\n3. Choose “Join your partner” and enter code " + code;
    if (navigator.share) { navigator.share({ title: "Expense Ledger invite", text: text }).catch(function () {}); return; }
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast("Invite copied. Paste it in WhatsApp or a message."); }).catch(function () { prompt("Copy this invite:", text); });
    else prompt("Copy this invite:", text);
  }

  function updateStorageInfo() {
    var all = live(), n = all.length, r = all.filter(function (e) { return e.hasReceipt; }).length;
    var text = n + (n === 1 ? " expense" : " expenses") + ", " + r + (r === 1 ? " receipt photo" : " receipt photos") +
      (cloudOn() ? " in your shared ledger." : " saved on this phone.");
    $("storageInfo").textContent = text;
    $("dataHelp").textContent = cloudOn()
      ? "Your expenses and receipts are saved online in your household and copied to this phone so the app works offline. A backup file is still a good extra copy."
      : "Everything is stored only on this phone. Make a backup now and then so you don't lose it if the phone is lost or the app is removed.";
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (e) {
        if (e && e.usage != null) $("storageInfo").textContent = text + " Using about " + (e.usage / 1048576).toFixed(1) + " MB on this phone.";
      }).catch(function () {});
    }
    if (!db) $("storageInfo").textContent = "This browser isn't letting the app save data, so entries will be lost when you close it. Try opening it in Chrome or Safari.";
  }

  // =====================================================================
  //  Monthly statement (invoice-style summary of one budget month)
  // =====================================================================
  var stmtKey = null;
  function realName(id) {
    var m = state.members.find(function (x) { return x.user_id === id; });
    return m ? m.display_name : (state.user && id === state.user.id ? "Me" : "Partner");
  }
  function pct(n) { return (n >= 0 ? "" : "−") + Math.round(Math.abs(n) * 100) + "%"; }
  function fullDate(s) { return fmtDate(s, { day: "numeric", month: "short", year: "numeric" }); }
  function weekday(s) { var p = s.split("-"); return new Date(+p[0], +p[1] - 1, +p[2]).getDay(); }

  // Everything the statement shows, worked out once
  function statementData(key) {
    var all = live(), s = state.settings;
    var items = all.filter(function (e) { return inPeriod(e.date, key); })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt || 0) - (b.createdAt || 0); });
    var prevKey = shiftMonth(key, -1);
    var prevItems = all.filter(function (e) { return inPeriod(e.date, prevKey); });
    var t = todayISO(), isCurrent = inPeriod(t, key), isFuture = pStart(key) > t;
    var days = daysIn(key), elapsed = isCurrent ? dayIndex(t, key) + 1 : (isFuture ? 0 : days);
    var total = sum(items), prevTotal = sum(prevItems);
    // for a month still running, compare with the same number of days last month
    var prevSame = isCurrent ? sum(prevItems.filter(function (e) { return dayIndex(e.date, prevKey) < elapsed; })) : prevTotal;
    var budget = s.categories.reduce(function (a, c) { return a + (+s.budgets[c] || 0); }, 0);

    var cats = {};
    items.forEach(function (e) { cats[e.category] = (cats[e.category] || 0) + (+e.amount || 0); });
    var catRows = s.categories.concat(Object.keys(cats).filter(function (c) { return s.categories.indexOf(c) < 0; }))
      .map(function (c) { return { name: c, spent: cats[c] || 0, budget: +s.budgets[c] || 0 }; })
      .filter(function (r) { return r.spent > 0 || r.budget > 0; })
      .sort(function (a, b) { return b.spent - a.spent || b.budget - a.budget; });

    function groupBy(fn) {
      var g = {};
      items.forEach(function (e) { var k = fn(e) || "Other"; g[k] = g[k] || { name: k, total: 0, count: 0 }; g[k].total += +e.amount || 0; g[k].count++; });
      return Object.keys(g).map(function (k) { return g[k]; }).sort(function (a, b) { return b.total - a.total; });
    }
    var byDay = {};
    items.forEach(function (e) { byDay[e.date] = (byDay[e.date] || 0) + (+e.amount || 0); });
    var busiest = Object.keys(byDay).sort(function (a, b) { return byDay[b] - byDay[a]; })[0];

    return {
      key: key, items: items, prevKey: prevKey, prevItems: prevItems, isCurrent: isCurrent, isFuture: isFuture,
      days: days, elapsed: elapsed, total: total, prevTotal: prevTotal, prevSame: prevSame, budget: budget,
      catRows: catRows,
      byPerson: shared() ? groupBy(function (e) { return realName(e.createdBy); }) : [],
      byMethod: groupBy(function (e) { return e.method; }),
      top: items.slice().sort(function (a, b) { return b.amount - a.amount; }).slice(0, 5),
      busiest: busiest ? { date: busiest, total: byDay[busiest] } : null,
      receipts: items.filter(function (e) { return e.hasReceipt; }).length
    };
  }

  // Plain-language observations, most useful first
  function statementInsights(d) {
    var out = [];
    if (!d.items.length) return [{ tone: "info", text: d.isFuture ? "This budget month hasn't started yet." : "No expenses were recorded in this budget month." }];
    if (d.prevSame > 0) {
      var ch = (d.total - d.prevSame) / d.prevSame;
      if (Math.abs(ch) >= 0.02) out.push({ tone: ch > 0 ? "warn" : "good",
        text: "You spent " + pct(Math.abs(ch)) + (ch > 0 ? " more" : " less") + " than " + periodLabel(d.prevKey) + (d.isCurrent ? " at the same point (" + money(d.prevSame) + ")." : " (" + money(d.prevTotal) + ")."), score: 9 });
      else out.push({ tone: "info", text: "Spending is about the same as " + periodLabel(d.prevKey) + ".", score: 4 });
    }
    if (d.isCurrent && d.elapsed > 2 && d.budget > 0) {
      var pace = d.total / d.elapsed * d.days;
      out.push({ tone: pace > d.budget ? "warn" : "good", score: 8,
        text: "At this pace you'll spend about " + money(pace) + " by " + fmtDate(addDays(pNext(d.key), -1), { day: "numeric", month: "short" }) +
          (pace > d.budget ? ", " + money(pace - d.budget) + " over budget." : ", within your " + money(d.budget) + " budget.") });
    }
    var over = d.catRows.filter(function (r) { return r.budget > 0 && r.spent > r.budget; });
    if (over.length) out.push({ tone: "warn", score: 10, text: over.map(function (r) { return r.name + " went over by " + money(r.spent - r.budget); }).join("; ") + "." });
    else if (d.budget > 0 && !d.isCurrent) out.push({ tone: "good", score: 7, text: "Every category stayed within its budget." });
    var near = d.catRows.filter(function (r) { return r.budget > 0 && r.spent <= r.budget && r.spent >= 0.85 * r.budget; });
    if (near.length && d.isCurrent) out.push({ tone: "warn", score: 6, text: near.map(function (r) { return r.name; }).join(", ") + (near.length === 1 ? " has" : " have") + " used " + (near.length === 1 ? Math.round(near[0].spent / near[0].budget * 100) + "% of its" : "over 85% of their") + " budget." });
    var unbudgeted = d.catRows.filter(function (r) { return r.budget === 0 && r.spent > 0; });
    if (unbudgeted.length) out.push({ tone: "info", score: 5, text: money(sum(unbudgeted.map(function (r) { return { amount: r.spent }; }))) + " went to categories with no budget (" + unbudgeted.map(function (r) { return r.name; }).join(", ") + ")." });
    if (d.catRows[0] && d.total > 0) {
      var share = d.catRows[0].spent / d.total;
      if (share >= 0.4) out.push({ tone: "info", score: 6, text: d.catRows[0].name + " made up " + Math.round(share * 100) + "% of all spending." });
    }
    if (d.top[0] && d.items.length > 2) out.push({ tone: "info", score: 4, text: "Largest expense: " + (d.top[0].desc || d.top[0].category) + ", " + money(d.top[0].amount) + " on " + fmtDate(d.top[0].date, { day: "numeric", month: "short" }) + "." });
    var busiestIsTop = d.busiest && d.top[0] && d.busiest.date === d.top[0].date && d.top[0].amount >= 0.8 * d.busiest.total;
    if (d.busiest && d.items.length > 3 && !busiestIsTop) out.push({ tone: "info", score: 3, text: "Busiest day was " + fmtDate(d.busiest.date, { weekday: "long", day: "numeric", month: "short" }) + " with " + money(d.busiest.total) + "." });
    var wkItems = d.items.filter(function (e) { var w = weekday(e.date); return w === 0 || w === 6; });
    var wk = sum(wkItems), wkMax = Math.max.apply(null, wkItems.map(function (e) { return +e.amount || 0; }).concat([0]));
    if (d.total > 0 && d.items.length >= 6 && wk / d.total >= 0.45 && wkMax < 0.5 * wk && wkItems.length >= 3) out.push({ tone: "info", score: 3, text: Math.round(wk / d.total * 100) + "% of spending happened on weekends." });
    if (d.byPerson.length > 1) out.push({ tone: "info", score: 5, text: d.byPerson.map(function (p) { return p.name + " " + money(p.total) + " (" + Math.round(p.total / d.total * 100) + "%)"; }).join(" · ") });
    if (d.items.length >= 3) {
      var r = d.receipts / d.items.length;
      out.push({ tone: r >= 0.8 ? "good" : "info", score: 2, text: d.receipts + " of " + d.items.length + " expenses " + (d.receipts === 1 ? "has" : "have") + " a receipt photo" + (r < 0.5 ? ". Add receipts so the statement is easier to check." : ".") });
    }
    return out.sort(function (a, b) { return (b.score || 0) - (a.score || 0); }).slice(0, 6);
  }

  function tbl(headers, rows, cls) {
    var wrap = el("div", "p-tablewrap"), t = el("table", "p-table" + (cls ? " " + cls : ""));
    var thead = el("thead"), tr = el("tr");
    headers.forEach(function (h) { var th = el("th", h.cls || "", h.label); tr.appendChild(th); });
    thead.appendChild(tr); t.appendChild(thead);
    var tb = el("tbody");
    rows.forEach(function (r) { tb.appendChild(r); });
    t.appendChild(tb); wrap.appendChild(t); return { wrap: wrap, table: t };
  }
  function td(text, cls) { return el("td", cls || "", text); }
  function section(title, note) {
    var s = el("section", "p-sec");
    var h = el("div", "p-sec-head"); h.appendChild(el("h3", null, title)); if (note) h.appendChild(el("span", null, note));
    s.appendChild(h); return s;
  }

  function renderStatement(key) {
    var d = statementData(key), s = state.settings, paper = $("stmtPaper");
    paper.textContent = "";
    $("stmtBarSub").textContent = periodLabel(key) + ", " + periodYear(key);

    // ---- header ----
    var head = el("header", "p-head");
    var brand = el("div", "p-brand");
    var logo = el("img"); logo.src = "icons/icon-192.png?v=3"; logo.alt = ""; brand.appendChild(logo);
    var bt = el("div"); bt.appendChild(el("div", "p-brand-name", "Ledger")); bt.appendChild(el("div", "p-brand-sub", "Monthly statement")); brand.appendChild(bt);
    head.appendChild(brand);
    var meta = el("dl", "p-meta");
    function mrow(k, v, cls) { meta.appendChild(el("dt", null, k)); var dd = el("dd", cls || null); if (typeof v === "string") dd.textContent = v; else dd.appendChild(v); meta.appendChild(dd); }
    mrow("Statement", "LG-" + key.replace("-", ""));
    mrow("Period", fullDate(pStart(key)) + " – " + fullDate(addDays(pNext(key), -1)));
    mrow("Issued", fullDate(todayISO()));
    var st = el("span", "p-status " + (d.isCurrent ? "open" : d.isFuture ? "future" : "closed"),
      d.isCurrent ? "In progress · day " + d.elapsed + " of " + d.days : d.isFuture ? "Not started" : "Closed");
    mrow("Status", st);
    head.appendChild(meta);
    paper.appendChild(head);

    var bill = el("div", "p-bill");
    var b1 = el("div"); b1.appendChild(el("div", "p-k", "Prepared for"));
    b1.appendChild(el("div", "p-v", (state.household && state.household.name) || "My ledger"));
    if (state.members.length) b1.appendChild(el("div", "p-k2", state.members.map(function (m) { return m.display_name; }).join(" & ")));
    var b2 = el("div"); b2.style.textAlign = "right"; b2.appendChild(el("div", "p-k", "Currency")); b2.appendChild(el("div", "p-v", s.currency));
    b2.appendChild(el("div", "p-k2", d.items.length + (d.items.length === 1 ? " transaction" : " transactions")));
    bill.appendChild(b1); bill.appendChild(b2); paper.appendChild(bill);

    // ---- total band ----
    var band = el("div", "p-band");
    var left = el("div", "p-band-main");
    left.appendChild(el("div", "p-k", d.isCurrent ? "Spent so far" : "Total spent"));
    left.appendChild(el("div", "p-total", money(d.total)));
    if (d.budget > 0) {
      var pr = d.total / d.budget;
      var bar = el("div", "p-bar" + (pr > 1 ? " over" : pr >= 0.85 ? " warn" : "")); var fill = el("i"); fill.style.width = Math.min(100, pr * 100) + "%"; bar.appendChild(fill);
      left.appendChild(bar);
      left.appendChild(el("div", "p-k2", Math.round(pr * 100) + "% of " + money(d.budget) + " budget"));
    }
    band.appendChild(left);
    var grid = el("div", "p-band-grid");
    function cell(k, v, cls) { var c = el("div", "p-cell"); c.appendChild(el("div", "p-k", k)); c.appendChild(el("div", "p-v " + (cls || ""), v)); grid.appendChild(c); }
    var rem = d.budget - d.total;
    if (d.budget > 0) cell(rem >= 0 ? "Remaining" : "Over budget", money(Math.abs(rem)), rem >= 0 ? "good" : "bad");
    cell("Daily average", money(d.elapsed ? d.total / d.elapsed : 0));
    if (d.prevSame > 0) { var ch = (d.total - d.prevSame) / d.prevSame; cell("vs " + fmtDate(pStart(d.prevKey), { month: "short" }), (ch >= 0 ? "+" : "−") + Math.round(Math.abs(ch) * 100) + "%", ch > 0 ? "bad" : "good"); }
    else cell("Previous month", d.prevTotal ? money(d.prevTotal) : "—");
    cell("Receipts", d.receipts + " / " + d.items.length);
    band.appendChild(grid);
    paper.appendChild(band);

    // ---- highlights ----
    var ins = statementInsights(d);
    var hs = section("Highlights");
    var ul = el("ul", "p-insights");
    ins.forEach(function (i) { var li = el("li", "p-ins " + i.tone); li.appendChild(el("span", "p-dot")); li.appendChild(el("span", null, i.text)); ul.appendChild(li); });
    hs.appendChild(ul); paper.appendChild(hs);

    if (!d.items.length) { paper.appendChild(footer(d)); return d; }

    // ---- categories ----
    var cs = section("Spending by category", d.budget ? "Budget " + money(d.budget) : "");
    var rows = d.catRows.map(function (r) {
      var tr = el("tr"); tr.style.setProperty("--h", catHue(r.name));
      var c1 = el("td", "p-catcell"); c1.appendChild(el("span", "p-catdot")); c1.appendChild(el("span", null, r.name));
      var share = d.total ? r.spent / d.total : 0;
      var sb = el("div", "p-share"); var si = el("i"); si.style.width = Math.max(share > 0 ? 3 : 0, share * 100) + "%"; sb.appendChild(si);
      c1.appendChild(sb);
      tr.appendChild(c1);
      tr.appendChild(td(money(r.spent), "num r"));
      tr.appendChild(td(r.budget ? money(r.budget) : "—", "num r muted hide-sm"));
      var stc = el("td", "r"), chip;
      if (!r.budget) chip = el("span", "p-chip none", r.spent ? "No budget" : "—");
      else if (r.spent > r.budget) chip = el("span", "p-chip over", "Over " + money(r.spent - r.budget));
      else chip = el("span", "p-chip " + (r.spent >= 0.85 * r.budget ? "warn" : "ok"), Math.round(r.spent / r.budget * 100) + "%");
      stc.appendChild(chip); tr.appendChild(stc);
      return tr;
    });
    var ct = tbl([{ label: "Category" }, { label: "Spent", cls: "r" }, { label: "Budget", cls: "r hide-sm" }, { label: "Status", cls: "r" }], rows);
    var tf = el("tfoot"), ftr = el("tr");
    ftr.appendChild(td("Total")); ftr.appendChild(td(money(d.total), "num r")); ftr.appendChild(td(d.budget ? money(d.budget) : "—", "num r hide-sm")); ftr.appendChild(td(d.budget ? Math.round(d.total / d.budget * 100) + "%" : "", "r"));
    tf.appendChild(ftr); ct.table.appendChild(tf);
    cs.appendChild(ct.wrap); paper.appendChild(cs);

    // ---- who + how ----
    var two = el("div", "p-two");
    function mini(title, list) {
      var sec = section(title);
      var t = tbl([{ label: title === "Paid by" ? "Person" : "Method" }, { label: "Count", cls: "r" }, { label: "Amount", cls: "r" }],
        list.map(function (g) { var tr = el("tr"); tr.appendChild(td(g.name)); tr.appendChild(td(String(g.count), "num r muted")); tr.appendChild(td(money(g.total), "num r")); return tr; }));
      sec.appendChild(t.wrap); return sec;
    }
    if (d.byPerson.length > 1) two.appendChild(mini("Paid by", d.byPerson));
    two.appendChild(mini("Payment method", d.byMethod));
    paper.appendChild(two);

    // ---- largest ----
    if (d.items.length > 3) {
      var ls = section("Largest expenses");
      var ol = el("ol", "p-top");
      d.top.forEach(function (e) {
        var li = el("li"); li.style.setProperty("--h", catHue(e.category));
        var l = el("div", "p-top-l"); l.appendChild(el("span", "p-catdot"));
        var tx = el("div"); tx.appendChild(el("div", "p-top-name", e.desc || e.category)); tx.appendChild(el("div", "p-k2", e.category + " · " + fmtDate(e.date, { day: "numeric", month: "short" })));
        l.appendChild(tx); li.appendChild(l);
        li.appendChild(el("span", "num p-top-amt", money(e.amount)));
        ol.appendChild(li);
      });
      ls.appendChild(ol); paper.appendChild(ls);
    }

    // ---- itemised list ----
    var is = section("All transactions", d.items.length + " items");
    var irows = [], lastDate = null;
    d.items.forEach(function (e) {
      var tr = el("tr", e.date !== lastDate ? "p-newday" : "");
      tr.appendChild(td(e.date !== lastDate ? fmtDate(e.date, { day: "numeric", month: "short" }) : "", "p-date"));
      lastDate = e.date;
      var det = el("td", "p-det"); det.style.setProperty("--h", catHue(e.category));
      var line1 = el("div", "p-det-1", e.desc || e.category);
      if (e.hasReceipt) line1.appendChild(el("span", "p-rcpt", "Receipt"));
      det.appendChild(line1);
      var bits = [e.category]; if (e.method) bits.push(e.method); if (shared()) bits.push(realName(e.createdBy));
      var l2 = el("div", "p-det-2"); l2.appendChild(el("span", "p-catdot")); l2.appendChild(document.createTextNode(bits.join(" · ")));
      det.appendChild(l2);
      tr.appendChild(det);
      tr.appendChild(td(money(e.amount), "num r p-amt"));
      irows.push(tr);
    });
    var it = tbl([{ label: "Date" }, { label: "Details" }, { label: "Amount", cls: "r" }], irows, "p-items");
    var itf = el("tfoot");
    [["Subtotal", money(d.total)], ["Total", money(d.total)]].forEach(function (r, i) {
      var tr = el("tr", i ? "p-grand" : ""); var a = td(r[0]); a.colSpan = 2; tr.appendChild(a); tr.appendChild(td(r[1], "num r")); itf.appendChild(tr);
    });
    it.table.appendChild(itf);
    is.appendChild(it.wrap); paper.appendChild(is);

    paper.appendChild(footer(d));
    return d;
  }
  function footer(d) {
    var f = el("footer", "p-foot");
    f.appendChild(el("div", null, "Covers expenses dated " + fullDate(pStart(d.key)) + " to " + fullDate(addDays(pNext(d.key), -1)) + ". Amounts in " + state.settings.currency + "."));
    f.appendChild(el("div", null, "Generated by Ledger on " + new Date().toLocaleString(LOC(), { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }) + "."));
    return f;
  }

  function openStatement(key) {
    stmtKey = key;
    var d = renderStatement(key);
    $("stmtWrap").hidden = false; document.body.classList.add("stmt-open");
    $("stmtScroll").scrollTop = 0;
    $("stmtCsv").disabled = !d.items.length;
    if (key === readyStatementKey()) { state.stmtSeen = key; metaSet("stmtSeen", key); renderStmtCard(); }
  }
  function closeStatement() { $("stmtWrap").hidden = true; document.body.classList.remove("stmt-open"); }

  // The month that just ended, while it's fresh (first 10 days of the new month)
  function readyStatementKey() {
    var t = todayISO(), cur = periodKeyFor(t), prev = shiftMonth(cur, -1);
    if (dayIndex(t, cur) > 9) return null;
    return live().some(function (e) { return inPeriod(e.date, prev); }) ? prev : null;
  }
  function renderStmtCard() {
    var ready = readyStatementKey();
    var show = ready && state.stmtSeen !== ready;
    $("stmtReady").hidden = !show;
    if (show) $("stmtReadySub").textContent = periodLabel(ready) + " · " + money(sum(live().filter(function (e) { return inPeriod(e.date, ready); })));
    var key = state.month, items = live().filter(function (e) { return inPeriod(e.date, key); });
    var t = todayISO();
    $("stmtCardSub").textContent = periodLabel(key) + " · " + (inPeriod(t, key) ? "in progress" : pStart(key) > t ? "not started" : "closed") + " · " + items.length + (items.length === 1 ? " item" : " items");
  }
  $("stmtCard").addEventListener("click", function () { openStatement(state.month); });
  $("stmtReady").addEventListener("click", function () { var k = readyStatementKey(); if (k) openStatement(k); });
  $("stmtClose").addEventListener("click", closeStatement);
  $("stmtPrev").addEventListener("click", function () { openStatement(shiftMonth(stmtKey, -1)); });
  $("stmtNext").addEventListener("click", function () { openStatement(shiftMonth(stmtKey, 1)); });
  $("stmtPrint").addEventListener("click", function () {
    var old = document.title;
    document.title = "Ledger statement " + periodLabel(stmtKey) + " " + periodYear(stmtKey);
    try { window.print(); } catch (e) { toast("Printing isn't available here"); }
    setTimeout(function () { document.title = old; }, 1000);
  });
  $("stmtShare").addEventListener("click", function () {
    var d = statementData(stmtKey);
    var lines = ["Ledger statement · " + periodLabel(stmtKey) + ", " + periodYear(stmtKey),
      "Total spent: " + money(d.total) + (d.budget ? " of " + money(d.budget) + " budget (" + Math.round(d.total / d.budget * 100) + "%)" : ""),
      d.items.length + " transactions"];
    if (d.catRows.length) lines.push("", "By category:");
    d.catRows.filter(function (r) { return r.spent > 0; }).forEach(function (r) { lines.push("• " + r.name + ": " + money(r.spent) + (r.budget ? " / " + money(r.budget) : "")); });
    var ins = statementInsights(d);
    if (ins.length) { lines.push("", "Highlights:"); ins.forEach(function (i) { lines.push("• " + i.text); }); }
    var text = lines.join("\n");
    if (navigator.share) navigator.share({ title: "Ledger statement", text: text }).catch(function () {});
    else if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast("Summary copied"); }, function () { toast("Couldn't copy the summary"); });
  });
  $("stmtCsv").addEventListener("click", function () {
    var d = statementData(stmtKey);
    if (!d.items.length) return;
    shareOrDownload(new Blob([csvFor(d.items)], { type: "text/csv" }), "ledger-statement-" + stmtKey + ".csv");
  });
  (function () {
    var ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    $("stmtHint").textContent = ios
      ? "Save as PDF opens the print screen. Tap the Share button at the top of it, then Save to Files."
      : "Save as PDF opens the print screen. Choose “Save as PDF” as the printer.";
  })();

  // =====================================================================
  //  Install prompt
  // =====================================================================
  var deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); deferredPrompt = e; if (state.tab === "overview") renderInstallCard(); });
  function isStandalone() { return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true; }
  function renderInstallCard() {
    var card = $("installCard"), body = $("installBody");
    var dismissed = false; try { dismissed = localStorage.getItem("installDismissed") === "1"; } catch (e) {}
    if (isStandalone() || dismissed) { card.hidden = true; return; }
    body.textContent = "";
    var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (deferredPrompt) {
      body.appendChild(el("p", null, "Install it so it opens like a normal app, full screen and offline."));
      var b = el("button", "btn btn-primary", "Install app"); b.type = "button"; b.style.marginTop = "8px";
      b.addEventListener("click", function () { deferredPrompt.prompt(); deferredPrompt.userChoice.finally(function () { deferredPrompt = null; renderInstallCard(); }); });
      body.appendChild(b);
    } else {
      var ol = el("ol");
      (ios ? ["Open this page in Safari.", "Tap the Share button (square with an arrow).", "Tap “Add to Home Screen”, then “Add”."]
           : ["Open this page in Chrome.", "Tap the ⋮ menu at the top right.", "Tap “Install app” or “Add to Home screen”."])
        .forEach(function (t) { ol.appendChild(el("li", null, t)); });
      body.appendChild(ol);
      if (ios && cloudConfigured()) body.appendChild(el("p", "small muted", "After adding it, open Ledger from the Home Screen and sign in there once."));
    }
    card.hidden = false;
  }
  $("installDismiss").addEventListener("click", function () { try { localStorage.setItem("installDismissed", "1"); } catch (e) {} $("installCard").hidden = true; });

  // =====================================================================
  //  Add / edit sheet
  // =====================================================================
  var editing = null, pending = undefined, previewUrl = null, selectedCat = "";

  function openSheet(exp) {
    editing = exp || null; pending = undefined;
    var s = state.settings, p = state.prefs;
    $("sheetTitle").textContent = exp ? "Edit expense" : "New expense";
    $("scanBox").hidden = !!exp || !window.LedgerScan; $("scanResult").hidden = true; $("scanProgress").hidden = true; $("scanButtons").hidden = false;
    clearFilled(); scanMode = false;
    $("deleteBtn").hidden = !exp;
    $("formErr").textContent = "";
    $("curSym").textContent = curSymbol();
    $("fAmount").value = exp ? String(exp.amount) : "";
    $("fDesc").value = exp ? (exp.desc || "") : "";
    var t = todayISO();
    $("fDate").value = exp ? exp.date : (inPeriod(t, state.month) ? t : pStart(state.month));
    $("fMethod").value = exp ? (exp.method || "Other") : (p.lastMethod || "Debit card");
    selectedCat = exp ? exp.category : (s.categories.indexOf(p.lastCategory) >= 0 ? p.lastCategory : s.categories[0]);
    $("addedBy").hidden = !(exp && shared());
    if (exp && shared()) $("addedBy").textContent = "Added by " + personName(exp.createdBy).replace(/^You$/, "you");
    renderChips();
    setPreview(null);
    if (exp && exp.hasReceipt) {
      $("rPick").hidden = true; $("rLoading").hidden = false;
      getReceipt(exp.id).then(function (r) {
        $("rLoading").hidden = true;
        if (editing !== exp || pending !== undefined) return;
        if (r) setPreview(r.thumb || r.full, "Receipt attached");
        else { $("rPick").hidden = false; $("formErr").textContent = "The receipt photo couldn't be loaded. Check your internet."; }
      });
    }
    $("sheetWrap").hidden = false;
    document.body.style.overflow = "hidden";
    if (!exp) setTimeout(function () { $("fAmount").focus(); }, 60);
  }
  function closeSheet() {
    $("sheetWrap").hidden = true; document.body.style.overflow = "";
    setPreview(null); editing = null; pending = undefined; $("rLoading").hidden = true;
    $("camInput").value = ""; $("galInput").value = "";
  }
  function renderChips() {
    var box = $("catChips"); box.textContent = "";
    var cats = state.settings.categories.slice();
    if (selectedCat && cats.indexOf(selectedCat) < 0) cats.push(selectedCat);
    cats.forEach(function (c) {
      var b = el("button", "pill cat-pill", c); b.type = "button"; b.setAttribute("role", "radio");
      b.style.setProperty("--h", catHue(c));
      b.setAttribute("aria-checked", String(c === selectedCat)); b.setAttribute("aria-pressed", String(c === selectedCat));
      b.addEventListener("click", function () { selectedCat = c; renderChips(); });
      box.appendChild(b);
    });
  }
  function setPreview(blob, info) {
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
    if (blob) {
      previewUrl = URL.createObjectURL(blob); $("rImg").src = previewUrl;
      $("rInfo").textContent = info || "Receipt attached"; $("rPreview").hidden = false; $("rPick").hidden = true;
    } else {
      $("rImg").removeAttribute("src"); $("rPreview").hidden = true; $("rPick").hidden = false;
    }
  }
  function onPhotoPicked(input) {
    var file = input.files && input.files[0]; input.value = "";
    if (!file) return;
    var wantScan = scanMode; scanMode = false;
    if (wantScan) runScan(file);
    $("rInfo").textContent = "Processing photo…";
    processPhoto(file).then(function (r) {
      pending = r; setPreview(r.thumb, "Receipt attached · " + Math.max(1, Math.round(r.full.size / 1024)) + " KB");
    }).catch(function () {
      if (file.size > 8 * 1048576) { $("formErr").textContent = "That photo couldn't be read and is too large to keep. Try a JPEG or PNG."; return; }
      pending = { full: file, thumb: file }; setPreview(file, "Receipt attached (original file)");
    });
  }
  $("rCamera").addEventListener("click", function () { scanMode = false; $("camInput").click(); });
  $("rGallery").addEventListener("click", function () { scanMode = false; $("galInput").click(); });

  // ---------- receipt scanning (on the phone, no online service) ----------
  var scanMode = false, scanning = false;
  $("scanCamera").addEventListener("click", function () { scanMode = true; $("camInput").click(); });
  $("scanGallery").addEventListener("click", function () { scanMode = true; $("galInput").click(); });
  function markFilled(id) {
    var node = id === "fAmount" ? $("fAmount").parentNode : $(id);
    node.classList.add("filled");
    var clear = function () { node.classList.remove("filled"); };
    if (id === "catChips") node.addEventListener("click", clear, { once: true });
    else $(id).addEventListener("input", clear, { once: true });
  }
  function clearFilled() { document.querySelectorAll("#sheet .filled").forEach(function (n) { n.classList.remove("filled"); }); }
  function scanProgress(status, p) {
    var label = /core|initial|api/i.test(status) ? "Getting the scanner ready (first time takes longer)…"
      : /traineddata|language/i.test(status) ? "Loading the reading model (first time only)…"
      : "Reading the receipt… " + Math.round(p * 100) + "%";
    $("scanStatus").textContent = label;
    var base = /recogniz/i.test(status) ? 30 + p * 70 : p * 30;
    $("scanBar").style.width = Math.max(4, Math.min(100, base)) + "%";
  }
  function runScan(file) {
    if (!window.LedgerScan || scanning) return;
    scanning = true;
    $("scanButtons").hidden = true; $("scanResult").hidden = true; $("scanProgress").hidden = false;
    $("scanStatus").textContent = "Starting the scanner…"; $("scanBar").style.width = "3%";
    $("sheetSave").disabled = true;
    var forSheet = editing; // ignore the result if the sheet was closed meanwhile
    LedgerScan.scan(file, { today: todayISO(), categories: state.settings.categories }, scanProgress).then(function (r) {
      if ($("sheetWrap").hidden || editing !== forSheet) return;
      showScanResult(r);
    }).catch(function () {
      $("scanResult").textContent = "";
      $("scanResult").appendChild(el("span", "warn", "The scanner couldn't start. The first scan needs an internet connection to load it (about 11 MB). Try again, or type the details in."));
      $("scanResult").hidden = false;
    }).then(function () {
      scanning = false;
      $("scanProgress").hidden = true; $("scanButtons").hidden = false; $("sheetSave").disabled = false;
    });
  }
  function showScanResult(r) {
    var box = $("scanResult"); box.textContent = "";
    clearFilled();
    var found = [];
    if (r.total) { $("fAmount").value = r.total.toFixed(2); markFilled("fAmount"); found.push(money(r.total)); }
    if (r.merchant && !$("fDesc").value.trim()) { $("fDesc").value = r.merchant; markFilled("fDesc"); found.unshift(r.merchant); }
    if (r.date) { $("fDate").value = r.date; markFilled("fDate"); found.push(fmtDate(r.date, { day: "numeric", month: "short", year: "numeric" })); }
    if (r.category) { selectedCat = r.category; renderChips(); markFilled("catChips"); found.push(r.category); }
    if (r.method) { $("fMethod").value = r.method; markFilled("fMethod"); found.push(r.method); }
    if (!r.total && !r.date && !r.merchant) {
      box.appendChild(el("span", "warn", "Couldn't read this receipt. Try a flat, sharp photo in good light with the whole receipt in view, or type the details in."));
    } else {
      box.appendChild(el("span", "ok", "Found: " + found.join(" · ")));
      var tips = [];
      if (!r.total) tips.push("Couldn't find the total. Type the amount in.");
      else if (!r.totalSure) tips.push("Couldn't see the word TOTAL, so this is a best guess. Check the amount.");
      if (!r.date) tips.push("No date found, so today is used.");
      if (!r.category) tips.push("Pick a category.");
      tips.push("Highlighted fields came from the receipt. Check them, then save.");
      tips.forEach(function (t) { box.appendChild(el("span", /best guess|Couldn't/.test(t) ? "warn" : "muted", t)); });
    }
    if (r.text) {
      var det = el("details"); det.appendChild(el("summary", null, "Show what the scanner read"));
      det.appendChild(el("pre", null, r.text)); box.appendChild(det);
    }
    box.hidden = false;
    if (r.total) $("fAmount").focus();
  }
  $("camInput").addEventListener("change", function () { onPhotoPicked(this); });
  $("galInput").addEventListener("change", function () { onPhotoPicked(this); });
  $("rRemove").addEventListener("click", function () { pending = null; setPreview(null); });
  $("rView").addEventListener("click", function () {
    if (pending) { openViewer(pending.full, "New receipt"); return; }
    if (editing) getReceipt(editing.id).then(function (r) { if (r) openViewer(r.full || r.thumb, editing.desc || editing.category); });
  });

  $("sheet").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var amt = parseFloat(String($("fAmount").value).replace(/,/g, ""));
    var date = $("fDate").value;
    if (!isFinite(amt) || amt <= 0) { $("formErr").textContent = "Enter an amount above zero, like 12.50."; $("fAmount").focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { $("formErr").textContent = "Pick a date for this expense."; return; }
    var base = editing ? Object.assign({}, byId(editing.id) || editing) : {};
    var exp = Object.assign(base, {
      id: editing ? editing.id : uid(),
      date: date, amount: Math.round(amt * 100) / 100, category: selectedCat,
      desc: $("fDesc").value.trim().slice(0, 120), method: $("fMethod").value,
      createdAt: editing ? editing.createdAt : Date.now(),
      hasReceipt: pending === undefined ? !!(editing && editing.hasReceipt) : !!pending
    });
    var wasNew = !editing, hadPending = pending;
    saveExpense(exp, pending).then(function () {
      if (hadPending !== undefined) dropThumb(exp.id);
      state.prefs.lastCategory = exp.category; state.prefs.lastMethod = exp.method; savePrefs();
      if (!inPeriod(date, state.month)) { state.month = periodKeyFor(date); state.navigated = true; }
      closeSheet(); render();
      toast((wasNew ? "Added " : "Updated ") + money(exp.amount) + (exp.hasReceipt ? " with receipt" : ""));
    }).catch(function (e) {
      $("formErr").textContent = e && e.name === "QuotaExceededError"
        ? "Your phone is out of space for this app. Free up space or remove old receipt photos."
        : "That expense wasn't saved. Try again.";
    });
  });
  $("sheetCancel").addEventListener("click", closeSheet);
  $("sheetWrap").addEventListener("click", function (e) { if (e.target === this) closeSheet(); });
  $("deleteBtn").addEventListener("click", function () {
    if (!editing) return;
    var ex = byId(editing.id) || editing;
    if (!confirm("Delete this expense" + (ex.hasReceipt ? " and its receipt photo" : "") + "?" + (shared() ? " It will be removed for everyone in your household." : ""))) return;
    deleteExpense(ex).then(function () {
      dropThumb(ex.id); closeSheet(); render(); toast("Expense deleted");
    }).catch(function () { $("formErr").textContent = "That expense wasn't deleted. Try again."; });
  });

  // ---------- photo viewer ----------
  var viewerUrl = null;
  function openViewer(blob, title) {
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = URL.createObjectURL(blob);
    $("viewerImg").src = viewerUrl; $("viewerTitle").textContent = title || "Receipt";
    $("viewer").hidden = false;
  }
  $("viewerClose").addEventListener("click", function () {
    $("viewer").hidden = true; if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
  });

  // =====================================================================
  //  Navigation and settings events
  // =====================================================================
  document.querySelectorAll(".tab").forEach(function (b) {
    b.addEventListener("click", function () { state.tab = b.dataset.tab; window.scrollTo(0, 0); render(); });
  });
  document.querySelectorAll("[data-goto]").forEach(function (b) {
    b.addEventListener("click", function () { state.tab = b.dataset.goto; window.scrollTo(0, 0); render(); });
  });
  $("prev").addEventListener("click", function () { state.month = shiftMonth(state.month, -1); state.navigated = true; render(); });
  $("next").addEventListener("click", function () { state.month = shiftMonth(state.month, 1); state.navigated = true; render(); });
  $("fab").addEventListener("click", function () { openSheet(null); });
  $("syncBar").addEventListener("click", function () { syncNow(); });
  window.addEventListener("scroll", function () { $("appbar").classList.toggle("scrolled", window.scrollY > 4); }, { passive: true });

  var sx = null, sy = null;
  document.querySelector("main").addEventListener("touchstart", function (e) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  document.querySelector("main").addEventListener("touchend", function (e) {
    if (sx == null || state.tab === "settings") return;
    var dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
    if (Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 2) { state.month = shiftMonth(state.month, dx < 0 ? 1 : -1); state.navigated = true; render(); }
  }, { passive: true });

  $("startDay").addEventListener("change", function () {
    state.settings.startDay = +this.value; changeSettings();
    state.month = periodKeyFor(todayISO()); render(); toast("Budget months now start on the " + ordinal(sd()));
  });
  $("currency").addEventListener("change", function () { state.settings.currency = this.value; changeSettings(); render(); });
  $("addCatForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var name = $("newCat").value.trim().slice(0, 40);
    if (!name) return;
    if (state.settings.categories.some(function (c) { return c.toLowerCase() === name.toLowerCase(); })) { toast("That category already exists"); return; }
    state.settings.categories = state.settings.categories.concat([name]);
    state.settings.budgets = Object.assign({}, state.settings.budgets); state.settings.budgets[name] = 0;
    $("newCat").value = ""; changeSettings(); render(); toast("Added " + name);
  });

  // =====================================================================
  //  Backup / restore / CSV
  // =====================================================================
  function blobToDataURL(b) { return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; r.readAsDataURL(b); }); }
  function dataURLToBlob(u) { return fetch(u).then(function (r) { return r.blob(); }); }
  function stamp() { var d = new Date(); return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()); }
  function shareOrDownload(blob, filename) {
    var file;
    try { file = new File([blob], filename, { type: blob.type }); } catch (e) { file = null; }
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      return navigator.share({ files: [file], title: filename }).catch(function (e) { if (e && e.name !== "AbortError") fallback(); });
    }
    fallback(); return Promise.resolve();
    function fallback() {
      var a = document.createElement("a"), u = URL.createObjectURL(blob);
      a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(u); }, 4000);
    }
  }

  $("csvBtn").addEventListener("click", function () {
    var all = live();
    if (!all.length) { toast("No expenses to export yet"); return; }
    shareOrDownload(new Blob([csvFor(all)], { type: "text/csv" }), "expenses-" + stamp() + ".csv");
  });
  function csvFor(all) {
    var head = ["Date", "Category", "Description", "Payment Method", "Amount", "Currency", "Has Receipt"];
    if (shared()) head.push("Added By");
    var rows = [head];
    all.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (e) {
      var r = [e.date, e.category, e.desc || "", e.method || "", (+e.amount).toFixed(2), state.settings.currency, e.hasReceipt ? "Yes" : "No"];
      if (shared()) r.push(personName(e.createdBy) === "You" ? (state.members.find(function (m) { return m.user_id === state.user.id; }) || {}).display_name || "Me" : personName(e.createdBy));
      rows.push(r);
    });
    var csv = "﻿" + rows.map(function (r) { return r.map(function (c) { c = String(c); return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(","); }).join("\r\n");
    return csv;
  }

  $("backupBtn").addEventListener("click", function () {
    toast("Preparing backup…");
    var receipts = {}, all = live();
    all.filter(function (e) { return e.hasReceipt; }).reduce(function (p, e) {
      return p.then(function () { return getReceipt(e.id); }).then(function (r) {
        if (!r) return;
        return Promise.all([blobToDataURL(r.full || r.thumb), blobToDataURL(r.thumb || r.full)]).then(function (u) { receipts[e.id] = { full: u[0], thumb: u[1] }; });
      });
    }, Promise.resolve()).then(function () {
      var s = state.settings;
      var data = { app: "expense-ledger", version: 2, exportedAt: new Date().toISOString(),
        settings: { currency: s.currency, startDay: s.startDay, categories: s.categories, budgets: s.budgets },
        expenses: all.map(function (e) { return { id: e.id, date: e.date, amount: e.amount, category: e.category, desc: e.desc, method: e.method, createdAt: e.createdAt, createdBy: e.createdBy || null }; }),
        receipts: receipts };
      return shareOrDownload(new Blob([JSON.stringify(data)], { type: "application/json" }), "ledger-backup-" + stamp() + ".json");
    }).catch(function () { toast("Backup failed. Try again."); });
  });

  $("restoreBtn").addEventListener("click", function () { $("restoreInput").click(); });
  $("restoreInput").addEventListener("change", function () {
    var file = this.files && this.files[0]; this.value = "";
    if (!file) return;
    file.text().then(function (txt) {
      var d = JSON.parse(txt);
      if (!d || d.app !== "expense-ledger" || !Array.isArray(d.expenses)) throw new Error("format");
      var msg = cloudOn()
        ? "Add the " + d.expenses.length + " expenses from this backup to your shared ledger? Entries already there are updated, nothing is removed."
        : "Replace everything on this phone with the backup from " + (d.exportedAt ? d.exportedAt.slice(0, 10) : "the file") + "? It has " + d.expenses.length + " expenses.";
      if (!confirm(msg)) return;
      var receipts = d.receipts || {};
      return Promise.all(Object.keys(receipts).map(function (id) {
        return Promise.all([dataURLToBlob(receipts[id].full), dataURLToBlob(receipts[id].thumb)]).then(function (b) { return [id, { full: b[0], thumb: b[1] }]; });
      })).then(function (pairs) {
        var expenses = d.expenses.filter(function (e) { return e && e.id && e.date && isFinite(+e.amount) && +e.amount > 0; }).map(function (e) {
          var rec = { id: String(e.id), date: String(e.date).slice(0, 10), amount: +e.amount, category: String(e.category || "Other"), desc: String(e.desc || ""), method: String(e.method || ""), createdAt: +e.createdAt || 0, hasReceipt: !!receipts[e.id], rev: 1 };
          if (cloudOn()) {
            var cur = byId(rec.id);
            Object.assign(rec, { householdId: state.household.id, createdBy: e.createdBy || state.user.id, dirty: true, receiptDirty: !!receipts[e.id], receiptPath: cur ? cur.receiptPath || null : null, rev: ((cur && cur.rev) || 0) + 1 });
          }
          return rec;
        });
        var bs = d.settings || {};
        var settings = Object.assign(defaultSettings(), { currency: bs.currency, startDay: bs.startDay, categories: bs.categories, budgets: bs.budgets });
        Object.keys(settings).forEach(function (k) { if (settings[k] == null) settings[k] = defaultSettings()[k]; });
        return run(["expenses", "receipts", "settings"], "readwrite", function (t) {
          var es = t.objectStore("expenses"), rs = t.objectStore("receipts");
          if (!cloudOn()) { es.clear(); rs.clear(); }
          expenses.forEach(function (e) { es.put(e); });
          pairs.forEach(function (p) { rs.put(p[1], p[0]); });
          if (!cloudOn()) t.objectStore("settings").put(settings, "main");
        }).then(function () {
          Object.keys(thumbUrls).forEach(dropThumb);
          if (cloudOn()) expenses.forEach(replaceInState);
          else { state.expenses = expenses; state.settings = settings; }
          state.month = periodKeyFor(todayISO()); render(); scheduleSync(100);
          toast("Restored " + expenses.length + " expenses");
        });
      });
    }).catch(function () { toast("That file isn't a Ledger backup"); });
  });

  // =====================================================================
  //  Sign-in screens
  // =====================================================================
  var authMode = "signin";
  function hideOverlays() { $("authScreen").hidden = true; $("hhScreen").hidden = true; $("waitScreen").hidden = true; document.body.classList.remove("gated"); }
  function showAuth(mode, msg) {
    authMode = mode || "signin";
    $("hhScreen").hidden = true; $("waitScreen").hidden = true; $("authScreen").hidden = false; document.body.classList.add("gated");
    var titles = { signin: "Sign in", signup: "Create your account", reset: "Reset your password", newpass: "Choose a new password" };
    $("authHeading").textContent = titles[authMode];
    $("authTabs").hidden = authMode === "reset" || authMode === "newpass";
    document.querySelectorAll("#authTabs button").forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.mode === authMode)); });
    $("authEmailRow").hidden = authMode === "newpass";
    $("authPassRow").hidden = authMode === "reset";
    $("authPass").autocomplete = authMode === "signin" ? "current-password" : "new-password";
    $("authPassLabel").textContent = authMode === "newpass" ? "New password" : "Password";
    $("authPassHint").hidden = authMode === "signin";
    $("authSubmit").textContent = { signin: "Sign in", signup: "Create account", reset: "Send reset link", newpass: "Save new password" }[authMode];
    $("authForgot").hidden = authMode !== "signin";
    $("authBack").hidden = authMode !== "reset";
    setAuthMsg(msg || "", false);
    return Promise.resolve();
  }
  function setAuthMsg(text, isErr) { var m = $("authMsg"); m.textContent = text; m.className = "auth-msg" + (isErr ? " err" : ""); m.hidden = !text; }
  function friendlyAuthError(e) {
    var m = (e && e.message) || "";
    if (/invalid login credentials/i.test(m)) return "Email or password is wrong.";
    if (/email not confirmed/i.test(m)) return "Confirm your email first: open the link we sent you, then sign in here.";
    if (/already registered|already been registered/i.test(m)) return "That email already has an account. Sign in instead.";
    if (/waiting for approval/i.test(m)) return "Your account is still waiting for approval.";
    if (/password should be at least/i.test(m)) return "Use a password of at least 8 characters.";
    if (/email rate limit/i.test(m)) return "We couldn't send the email right now because too many were sent recently. Try again in about an hour.";
    if (/rate limit|too many/i.test(m)) return "Too many tries. Wait a few minutes and try again.";
    if (/fetch|network/i.test(m)) return "Can't reach the server. Check your internet connection.";
    return m || "Something went wrong. Try again.";
  }
  document.querySelectorAll("#authTabs button").forEach(function (b) { b.addEventListener("click", function () { showAuth(b.dataset.mode); }); });
  $("authForgot").addEventListener("click", function () { showAuth("reset"); });
  $("authBack").addEventListener("click", function () { showAuth("signin"); });
  $("authShow").addEventListener("click", function () {
    var p = $("authPass"); p.type = p.type === "password" ? "text" : "password"; this.textContent = p.type === "password" ? "Show" : "Hide";
  });
  $("authForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var email = $("authEmail").value.trim(), pass = $("authPass").value;
    if (authMode !== "newpass" && !/^\S+@\S+\.\S+$/.test(email)) { setAuthMsg("Enter your email address.", true); return; }
    if ((authMode === "signup" || authMode === "newpass") && pass.length < 8) { setAuthMsg("Use a password of at least 8 characters.", true); return; }
    if (authMode === "signin" && !pass) { setAuthMsg("Enter your password.", true); return; }
    var btn = $("authSubmit"); btn.disabled = true; setAuthMsg("Please wait…", false);
    var p;
    if (authMode === "signin") p = sb.auth.signInWithPassword({ email: email, password: pass }).then(function (r) {
      if (r.error) throw r.error; return enterSession(r.data.session);
    });
    else if (authMode === "signup") p = sb.auth.signUp({ email: email, password: pass, options: { emailRedirectTo: APP_URL } }).then(function (r) {
      if (r.error) throw r.error;
      if (r.data.session) return enterSession(r.data.session);
      $("authPass").value = "";
      return showAuth("signin", "Almost done. We sent a confirmation link to " + email + ". Open it, then come back here and sign in.");
    });
    else if (authMode === "reset") p = sb.auth.resetPasswordForEmail(email, { redirectTo: APP_URL }).then(function (r) {
      if (r.error) throw r.error;
      setAuthMsg("If that email has an account, a reset link is on its way. Open it on this phone to choose a new password.", false);
    });
    else p = sb.auth.updateUser({ password: pass }).then(function (r) {
      if (r.error) throw r.error;
      toast("Password changed");
      return sb.auth.getSession().then(function (s) { return enterSession(s.data.session); });
    });
    p.catch(function (e) { setAuthMsg(friendlyAuthError(e), true); }).then(function () { btn.disabled = false; });
  });

  function showHousehold(msg) {
    $("authScreen").hidden = true; $("waitScreen").hidden = true; $("hhScreen").hidden = false; document.body.classList.add("gated");
    if (!$("hhMyName").value && state.user) {
      var guess = state.user.email.split("@")[0].replace(/[._\d]+/g, " ").trim();
      $("hhMyName").value = guess ? guess.charAt(0).toUpperCase() + guess.slice(1) : "";
    }
    $("hhMsg").textContent = msg || ""; $("hhMsg").hidden = !msg;
    return Promise.resolve();
  }
  function hhCall(fn, args, okMsg) {
    var name = $("hhMyName").value.trim().slice(0, 30);
    if (!name) { $("hhMsg").textContent = "Enter your name first."; $("hhMsg").hidden = false; $("hhMyName").focus(); return; }
    args.p_display_name = name;
    document.querySelectorAll("#hhScreen button").forEach(function (b) { b.disabled = true; });
    sb.rpc(fn, args).then(function (r) {
      if (r.error) throw r.error;
      return metaSet("lastPull", null).then(refreshMembership).then(function () {
        if (fn === "create_household") { state.settings.dirty = true; state.settings.rev = (state.settings.rev || 0) + 1; saveSettingsLocal(); }
        toast(okMsg); scheduleSync(50);
      });
    }).catch(function (e) {
      var m = (e && e.message) || "";
      $("hhMsg").textContent = /not found/i.test(m) ? "That invite code wasn't found. Check it with your partner." :
        /full/i.test(m) ? "That household is full." : friendlyAuthError(e);
      $("hhMsg").hidden = false;
    }).then(function () { document.querySelectorAll("#hhScreen button").forEach(function (b) { b.disabled = false; }); });
  }
  $("hhCreate").addEventListener("click", function () { hhCall("create_household", { p_name: $("hhName").value.trim() || "Our home" }, "Household created. Share the invite code from Settings."); });
  $("hhJoin").addEventListener("click", function () {
    var code = $("hhCode").value.trim();
    if (!code) { $("hhMsg").textContent = "Enter the invite code your partner shared."; $("hhMsg").hidden = false; return; }
    hhCall("join_household", { p_code: code }, "You've joined the household");
  });
  $("hhSignOut").addEventListener("click", signOut);

  function signOut() {
    var pending = state.expenses.filter(function (e) { return e.dirty; }).length;
    if (pending && !confirm(pending + " change" + (pending === 1 ? " hasn't" : "s haven't") + " uploaded yet and will be lost. Sign out anyway?")) return;
    if (!pending && !confirm("Sign out? Your shared ledger stays safe online; this phone's copy is cleared.")) return;
    if (channel) { sb.removeChannel(channel); channel = null; }
    stopAccessWatch();
    (window.LedgerPush ? LedgerPush.forget(sb) : Promise.resolve()).then(function () { return sb.auth.signOut(); }).catch(function () {}).then(function () {
      state.user = null; state.household = null; state.members = []; state.isAdmin = false; state.allowed = null;
      return wipeLocal();
    }).then(function () { state.month = periodKeyFor(todayISO()); state.tab = "overview"; render(); showAuth("signin"); setSync("off"); });
  }

  // =====================================================================
  //  Start-up
  // =====================================================================
  function loadFromDB() {
    return Promise.all([
      run(["expenses"], "readonly", function (t) { return t.objectStore("expenses").getAll(); }),
      run(["settings"], "readonly", function (t) { return t.objectStore("settings").get("main"); }),
      metaGet("prefs")
    ]).then(function (r) {
      state.expenses = r[0] || [];
      var s = r[1];
      if (s) {
        if (s.lastCategory && !r[2]) state.prefs = { lastCategory: s.lastCategory, lastMethod: s.lastMethod || "Debit card" };
        state.settings = Object.assign(defaultSettings(), { currency: s.currency, startDay: s.startDay, categories: s.categories, budgets: s.budgets, dirty: !!s.dirty, rev: s.rev || 0 });
        Object.keys(state.settings).forEach(function (k) { if (state.settings[k] == null) state.settings[k] = defaultSettings()[k]; });
      }
      if (r[2]) state.prefs = r[2];
      metaGet("stmtSeen").then(function (v) { state.stmtSeen = v || null; if (state.tab === "overview") renderStmtCard(); }).catch(function () {});
    });
  }

  function start() {
    openDB().then(function (d) { db = d; return loadFromDB(); })
      .catch(function () { db = null; toast("Can't save on this browser. Entries will be lost on close."); })
      .then(function () {
        state.month = periodKeyFor(todayISO());
        render();
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
        if (!sb) return;
        sb.auth.onAuthStateChange(function (event, session) {
          if (event === "PASSWORD_RECOVERY") { showAuth("newpass"); return; }
          if (event === "SIGNED_OUT") return;
          if (event === "SIGNED_IN" && session && (!state.user || state.user.id !== session.user.id) && $("authScreen").hidden === false && authMode !== "newpass") {
            setTimeout(function () { enterSession(session); }, 0);
          }
        });
        return sb.auth.getSession().then(function (r) {
          var session = r && r.data && r.data.session;
          if (location.hash.indexOf("type=recovery") >= 0) return showAuth("newpass");
          return session ? enterSession(session) : showAuth("signin");
        }).catch(function () { return showAuth("signin", "Can't reach the server. Check your internet connection."); });
      });
  }

  window.addEventListener("online", function () { scheduleSync(200); if (state.user && !state.household) refreshMembership(); });
  window.addEventListener("offline", function () { if (cloudOn()) setSync("offline"); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    scheduleSync(200);
    if (state.user && !$("waitScreen").hidden) checkAccess().then(function (ok) { if (ok) afterApproved(); });
  });
  setInterval(function () { if (document.visibilityState === "visible") scheduleSync(0); }, 60000);

  // Show the sign-in screen straight away when sync is set up, so nothing flashes before it
  if (sb) document.body.classList.add("gated");
  state.month = periodKeyFor(todayISO());
  render();
  start();

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
  }
})();
