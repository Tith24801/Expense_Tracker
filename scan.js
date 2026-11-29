// Receipt scanning on the phone, without any online service.
// Tesseract (bundled in vendor/tesseract) turns the photo into text; the rules below
// pick out the store, date, total, payment method and a likely category.
(function () {
  "use strict";
  var BASE = new URL("vendor/tesseract/", document.baseURI).href;
  var workerPromise = null, loading = null;

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script"); s.src = src; s.async = true;
      s.onload = res; s.onerror = function () { rej(new Error("load")); };
      document.head.appendChild(s);
    });
  }
  function getWorker(onProgress) {
    if (workerPromise) return workerPromise;
    loading = (window.Tesseract ? Promise.resolve() : loadScript(BASE + "tesseract.min.js"));
    workerPromise = loading.then(function () {
      return window.Tesseract.createWorker("eng", 1, {
        workerPath: BASE + "worker.min.js",
        corePath: BASE.replace(/\/$/, ""),
        langPath: BASE + "lang",
        workerBlobURL: false,
        logger: function (m) { if (onProgress && m && typeof m.progress === "number") onProgress(m.status || "", m.progress); }
      });
    }).then(function (w) {
      return w.setParameters({ tessedit_pageseg_mode: "6", preserve_interword_spaces: "1" }).then(function () { return w; });
    }).catch(function (e) { workerPromise = null; throw e; });
    return workerPromise;
  }

  // Grey, high-contrast copy at a size the recogniser reads well
  function prepare(blob) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        var w = img.naturalWidth, h = img.naturalHeight, target = 1600, s = Math.min(2, target / Math.max(w, h));
        var c = document.createElement("canvas"); c.width = Math.round(w * s); c.height = Math.round(h * s);
        var ctx = c.getContext("2d"); ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        try {
          var d = ctx.getImageData(0, 0, c.width, c.height), p = d.data, lo = 255, hi = 0, i, g;
          var hist = new Array(256).fill(0);
          for (i = 0; i < p.length; i += 4) { g = (p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114) | 0; p[i] = g; hist[g]++; }
          // stretch between the 2nd and 98th percentile
          var total = p.length / 4, acc = 0;
          for (i = 0; i < 256; i++) { acc += hist[i]; if (acc > total * 0.02) { lo = i; break; } }
          acc = 0;
          for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc > total * 0.02) { hi = i; break; } }
          var range = Math.max(1, hi - lo);
          for (i = 0; i < p.length; i += 4) {
            g = Math.max(0, Math.min(255, ((p[i] - lo) * 255 / range) | 0));
            p[i] = p[i + 1] = p[i + 2] = g;
          }
          ctx.putImageData(d, 0, 0);
        } catch (e) { /* keep the colour image */ }
        res(c);
      };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error("decode")); };
      img.src = url;
    });
  }

  // ---------------------------------------------------------------- parsing
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function iso(y, m, d) {
    if (y < 100) y += 2000;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    var dt = new Date(y, m - 1, d);
    if (dt.getMonth() !== m - 1) return null;
    return y + "-" + pad(m) + "-" + pad(d);
  }
  function plausible(s, today) {
    if (!s) return false;
    var t = Date.parse(today + "T12:00:00"), v = Date.parse(s + "T12:00:00");
    return v <= t + 2 * 864e5 && v >= t - 400 * 864e5;
  }

  function findDate(text, today) {
    var cands = [], m, re;
    // 2026-11-29, 2026/11/29
    re = /\b(20\d{2})[-\/.](\d{1,2})[-\/.](\d{1,2})\b/g;
    while ((m = re.exec(text))) cands.push(iso(+m[1], +m[2], +m[3]));
    // 29 Nov 2026, 29-Nov-26
    re = /\b(\d{1,2})[\s\-\/.]*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?[\s\-\/.,]*(\d{2,4})\b/gi;
    while ((m = re.exec(text))) cands.push(iso(+m[3], MONTHS[m[2].toLowerCase()], +m[1]));
    // Nov 29, 2026
    re = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s*(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{2,4})\b/gi;
    while ((m = re.exec(text))) cands.push(iso(+m[3], MONTHS[m[1].toLowerCase()], +m[2]));
    // 11/29/2026, 29/11/26 (month first unless that's impossible)
    re = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g;
    while ((m = re.exec(text))) {
      var a = +m[1], b = +m[2], y = +m[3];
      var mdy = iso(y, a, b), dmy = iso(y, b, a);
      if (mdy && plausible(mdy, today)) cands.push(mdy);
      else if (dmy) cands.push(dmy);
    }
    for (var i = 0; i < cands.length; i++) if (plausible(cands[i], today)) return cands[i];
    return null;
  }

  var AMOUNT = /(?:^|[^\d])(-?\$?\s?\d{1,3}(?:[ ,]\d{3})*[.,]\s?\d{2})(?!\d)/g;
  function amountsIn(line) {
    var out = [], m;
    AMOUNT.lastIndex = 0;
    while ((m = AMOUNT.exec(line))) {
      var raw = m[1].replace(/[$\s]/g, "");
      // "1,234.56" or "1 234,56" -> 1234.56
      var dec = raw.slice(-3, -2);
      var num = raw.slice(0, -3).replace(/[^\d-]/g, "") + "." + raw.slice(-2);
      if (dec !== "." && dec !== ",") continue;
      var v = parseFloat(num);
      if (isFinite(v) && v > 0 && v < 100000) out.push(v);
    }
    return out;
  }

  function findTotal(lines) {
    var best = null;
    var rules = [
      { re: /\b(grand\s*total|total\s*due|amount\s*due|balance\s*due|total\s*amount|amount\s*paid|total\s*paid|net\s*total|order\s*total)\b/i, score: 5 },
      { re: /\btotal\b/i, score: 4 },
      { re: /\b(amount|balance|montant|à payer)\b/i, score: 2 }
    ];
    var skip = /\b(sub\s*-?\s*total|subtotal|tax|gst|hst|pst|qst|savings?|saved|discount|change|tip|gratuity|points|rewards?|items?\s*sold|tendered|cash\s*back)\b/i;
    lines.forEach(function (line, idx) {
      if (skip.test(line)) return;
      for (var r = 0; r < rules.length; r++) {
        if (rules[r].re.test(line)) {
          var amts = amountsIn(line);
          // the amount is sometimes on the next line
          if (!amts.length && lines[idx + 1] && !skip.test(lines[idx + 1])) amts = amountsIn(lines[idx + 1]);
          if (amts.length) {
            var v = amts[amts.length - 1];
            // later lines win on ties (the final TOTAL comes after item lines)
            var sc = rules[r].score + idx / 1000;
            if (!best || sc > best.score) best = { value: v, score: sc, how: "label" };
          }
          break;
        }
      }
    });
    if (best) return best;
    // paid in cash: total = cash handed over minus change
    var cash = null, change = null;
    lines.forEach(function (line) {
      var a = amountsIn(line);
      if (!a.length) return;
      if (/\bchange\b/i.test(line)) change = a[a.length - 1];
      else if (/\b(cash|tendered)\b/i.test(line)) cash = a[a.length - 1];
    });
    if (cash !== null && change !== null && cash > change) return { value: Math.round((cash - change) * 100) / 100, score: 1, how: "cash" };
    // no "total" label: the largest amount that isn't cash handed over or change
    var max = 0;
    lines.forEach(function (line) {
      if (/\b(cash|tendered|change|tip)\b/i.test(line)) return;
      amountsIn(line).forEach(function (v) { if (v > max) max = v; });
    });
    return max ? { value: max, score: 0, how: "largest" } : null;
  }

  function findMethod(text) {
    if (/\b(visa|master\s*card|mastercard|amex|american\s*express|credit)\b/i.test(text)) return "Credit card";
    if (/\b(interac|debit|chequing|checking|savings\s*acct)\b/i.test(text)) return "Debit card";
    if (/\b(e-?transfer|upi|bank\s*transfer)\b/i.test(text)) return "UPI / Bank transfer";
    if (/\bcash\b/i.test(text) && !/\bcash\s*back\b/i.test(text)) return "Cash";
    return null;
  }

  var JUNK = /\b(welcome|thank|receipt|invoice|store\s*#|st#|tel|phone|www\.|http|\.com|gst\s*#|hst\s*#|reg\s*#|cashier|server|table|date|time|order|trans|ave\b|avenue|street|\bst\b|road|\brd\b|blvd|drive|\bdr\b|suite|unit|sk\b|saskatchewan)\b/i;
  function titleCase(s) {
    return s.toLowerCase().replace(/\b([a-z])/g, function (c) { return c.toUpperCase(); }).replace(/\b(Ii|Iii|Llc|Inc|Ltd)\b/g, function (w) { return w.toUpperCase(); });
  }
  function findMerchant(lines) {
    for (var i = 0; i < Math.min(lines.length, 6); i++) {
      var l = lines[i].replace(/[^A-Za-z0-9&'\- ]/g, " ").replace(/\s+/g, " ").trim();
      var letters = (l.match(/[A-Za-z]/g) || []).length;
      if (letters < 3 || letters / Math.max(1, l.length) < 0.5) continue;
      if (JUNK.test(l) || /\d{3}[-\s]?\d{3}[-\s]?\d{4}/.test(l)) continue;
      if (amountsIn(lines[i]).length) continue;
      // drop store numbers like "#1234" or "Store 0457"
      var name = l.replace(/\b(store|no|#)?\s*\d+\b/gi, " ").replace(/\s+/g, " ").trim();
      if ((name.match(/[A-Za-z]/g) || []).length < 3) continue;
      return titleCase(name).slice(0, 40);
    }
    return null;
  }

  // keyword -> which of the user's categories it belongs to
  var CAT_RULES = [
    { cat: /grocer/i, words: /\b(superstore|real canadian|sobeys|safeway|save[\s-]?on|no\s*frills|freshco|co-?op\s*food|loblaws|extra\s*foods|walmart\s*supercentre|costco|grocery|groceries|market|foods?\b|produce|bakery|t\s*&\s*t|metro|food\s*basics|whole\s*foods|trader|aldi|kroger|bigbasket|dmart)\b/i },
    { cat: /dining|restaurant|food/i, words: /\b(restaurant|cafe|caf[ée]|coffee|tim\s*hortons|starbucks|mcdonald|subway|pizza|a\s*&\s*w|wendy|burger|kitchen|grill|bistro|sushi|domino|kfc|taco|diner|pub|bar\b|eatery|bubble\s*tea|dairy\s*queen|popeyes|chipotle|skip\s*the\s*dishes|doordash|uber\s*eats|server|gratuity|tip)\b/i },
    { cat: /transport|travel|car|fuel|gas/i, words: /\b(petro|shell|esso|husky|chevron|fas\s*gas|co-?op\s*gas|gas\s*bar|fuel|gasoline|unleaded|diesel|litres?|liters?|uber|lyft|taxi|cab|transit|bus|parking|impark|car\s*wash|via\s*rail|westjet|air\s*canada)\b/i },
    { cat: /health|medical|pharm/i, words: /\b(pharmacy|pharmacie|drug\s*mart|shoppers|rexall|london\s*drugs|clinic|dental|dentist|optometr|physio|medical|prescription|rx\b)\b/i },
    { cat: /utilit|bill/i, words: /\b(sasktel|saskpower|saskenergy|energy|hydro|electric|internet|telus|rogers|bell|fido|koodo|freedom\s*mobile|virgin|phone\s*bill|water\s*bill|utility)\b/i },
    { cat: /entertain|fun|leisure/i, words: /\b(cineplex|cinema|movie|theatre|theater|netflix|spotify|disney|apple\s*tv|steam|playstation|xbox|bowling|concert|ticket|museum|arcade)\b/i },
    { cat: /shop/i, words: /\b(amazon|best\s*buy|canadian\s*tire|winners|homesense|ikea|dollarama|dollar\s*tree|home\s*depot|lowe'?s|rona|staples|walmart|target|h\s*&\s*m|old\s*navy|gap|sport\s*chek|marshalls|indigo|apparel|clothing|mall)\b/i },
    { cat: /rent|housing|home/i, words: /\b(rent|landlord|property\s*management|condo\s*fee|mortgage)\b/i }
  ];
  function findCategory(text, merchant, categories) {
    var hay = (merchant || "") + "\n" + text;
    for (var i = 0; i < CAT_RULES.length; i++) {
      if (!CAT_RULES[i].words.test(hay)) continue;
      for (var j = 0; j < categories.length; j++) if (CAT_RULES[i].cat.test(categories[j])) return categories[j];
    }
    return null;
  }

  function parse(text, opts) {
    opts = opts || {};
    var today = opts.today || new Date().toISOString().slice(0, 10);
    var lines = String(text || "").split(/\r?\n/).map(function (l) { return l.replace(/\s+/g, " ").trim(); }).filter(Boolean);
    var merchant = findMerchant(lines);
    var total = findTotal(lines);
    var date = findDate(lines.join("\n"), today);
    var method = findMethod(lines.join("\n"));
    var category = findCategory(lines.join("\n"), merchant, opts.categories || []);
    return {
      merchant: merchant, total: total ? Math.round(total.value * 100) / 100 : null,
      totalSure: !!(total && (total.how === "label" || total.how === "cash")),
      date: date, method: method, category: category,
      text: lines.join("\n"), lineCount: lines.length
    };
  }

  // Read as one block of text (keeps prices on the same line as their labels);
  // if no total turns up, read again treating the receipt as scattered text and fill the gaps.
  function scan(blob, opts, onProgress) {
    var canvasP = prepare(blob), worker;
    return getWorker(onProgress).then(function (w) {
      worker = w;
      return canvasP.then(function (c) { return w.recognize(c).then(function (r) { return { c: c, r: r }; }); });
    }).then(function (x) {
      var first = parse(x.r && x.r.data ? x.r.data.text : "", opts);
      if (first.total) return first;
      return worker.setParameters({ tessedit_pageseg_mode: "11" })
        .then(function () { return worker.recognize(x.c); })
        .then(function (r2) {
          var second = parse(r2 && r2.data ? r2.data.text : "", opts);
          ["merchant", "total", "date", "method", "category"].forEach(function (k) { if (!first[k] && second[k]) first[k] = second[k]; });
          if (second.total) first.totalSure = second.totalSure;
          return first;
        })
        .catch(function () { return first; })
        .then(function (res) { return worker.setParameters({ tessedit_pageseg_mode: "6" }).then(function () { return res; }, function () { return res; }); });
    });
  }

  window.LedgerScan = { scan: scan, parse: parse, warm: function () { return getWorker(); } };
})();
