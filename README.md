# Expense Ledger: phone app

A home-screen app for Android and iPhone that tracks expenses, monthly budgets (the month starts on the 25th by default) and optional receipt photos. It works offline, and all data stays on your phone.

## 1. Put it online (free, one time)

The app has to be opened from a web address once so your phone can install it. Pick one option.

**Netlify Drop (easiest, about 2 minutes)**
1. On a computer, go to https://app.netlify.com/drop and sign up free.
2. Unzip `expense-app.zip` and drag the **expense-app** folder onto the page.
3. Netlify gives you a link such as `https://something.netlify.app`. In Site settings you can rename it.

**GitHub Pages**
1. Create a new public repository and upload all the files in this folder (index.html, sw.js, manifest.webmanifest, icons/).
2. Go to Settings → Pages → Source: "Deploy from a branch", branch `main`, folder `/ (root)`.
3. Your app will be at `https://<your-username>.github.io/<repo-name>/`.

The link must start with **https://**. Otherwise the phone won't install the app or let it work offline.

## 2. Install it on your phone

**Android (Chrome):** open the link, then tap **Install app** in the card at the top of the app, or open the ⋮ menu and tap **Install app** / **Add to Home screen**.

**iPhone (Safari):** open the link in **Safari**, tap the **Share** button, then **Add to Home Screen** → **Add**.

A "Ledger" icon appears. Open it from there from now on. It runs full screen and works without internet.

## 3. Daily use
- Tap **Add expense**, enter the amount, pick a category and save. **Take photo** or **From gallery** attaches a receipt (optional).
- Tap any entry to edit it, view or replace its receipt, or delete it.
- Swipe left or right, or use the arrows, to move between budget months.
- **Settings:** month start day, currency, categories and budgets, backup, restore and CSV export.

## Keep a backup
Your data lives only on that phone. Use **Settings → Back up** now and then and save the file somewhere safe, such as Google Drive, iCloud or email. **Restore** loads it on a new phone. **Export CSV** opens in Excel or the Monthly_Expense_Tracker spreadsheet.

## Updating the app later
If the app files change, upload the new files to the same place and change the `VERSION` line at the top of `sw.js`, for example to `ledger-v2`. Phones pick up the update the next time the app is opened online.
