// Phone notifications (Web Push) shared by the main app and the admin app.
(function () {
  "use strict";
  function b64ToU8(s) {
    var pad = "=".repeat((4 - (s.length % 4)) % 4);
    var raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    var a = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i);
    return a;
  }
  function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); }
  function standalone() { return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true; }
  // ok | ios-install | denied | unsupported
  function support() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      return isIOS() && !standalone() ? "ios-install" : "unsupported";
    }
    if (Notification.permission === "denied") return "denied";
    return "ok";
  }
  function current() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return Promise.resolve(null);
    return navigator.serviceWorker.getRegistration().then(function (r) { return r ? r.pushManager.getSubscription() : null; }).catch(function () { return null; });
  }
  // Call straight from a tap: iPhone only shows the permission question then.
  function subscribe(sb, userId, app) {
    return Promise.resolve(Notification.requestPermission()).then(function (p) {
      if (p !== "granted") throw new Error(p === "denied" ? "denied" : "dismissed");
      return Promise.all([navigator.serviceWorker.ready, sb.rpc("vapid_public_key")]);
    }).then(function (r) {
      var reg = r[0], key = r[1] && r[1].data;
      if (!key) throw new Error("nokey");
      return reg.pushManager.getSubscription().then(function (s) {
        return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) });
      });
    }).then(function (sub) {
      var j = sub.toJSON();
      return sb.from("push_subscriptions").upsert({ endpoint: j.endpoint, user_id: userId, app: app, p256dh: j.keys.p256dh, auth: j.keys.auth })
        .then(function (res) { if (res.error) throw res.error; return true; });
    });
  }
  // Forget this phone's subscription for the signed-in person (used on sign-out).
  function forget(sb) {
    return current().then(function (sub) {
      if (!sub) return;
      return sb.from("push_subscriptions").delete().eq("endpoint", sub.endpoint).then(function () {}, function () {});
    });
  }
  function hasRow(sb) {
    return current().then(function (sub) {
      if (!sub) return false;
      return sb.from("push_subscriptions").select("endpoint").eq("endpoint", sub.endpoint).maybeSingle()
        .then(function (r) { return !!(r && r.data); }, function () { return false; });
    });
  }
  window.LedgerPush = { support: support, current: current, subscribe: subscribe, forget: forget, hasRow: hasRow, isIOS: isIOS, standalone: standalone };
})();
