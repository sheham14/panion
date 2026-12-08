# Panion Capture

A browser extension for keeping Walmart and Sobeys (Voilà) prices current in
Panion. You browse walmart.ca or voila.ca as usual. Each results page you open
is read and queued for review on Panion's `/admin/import`. No price changes
until you approve it there.

## What it does and doesn't do

- **Reads only pages you open.** It never fetches a store page, opens a tab,
  scrolls, clicks or pages through results.
- **Moves only when you press "Next search".** The panel on the page offers
  the next search from Panion's worklist: products the store has no price for,
  or a price older than 7 days. Pressing the button opens that search in the
  same tab. Nothing advances on its own.
- **Stops at a bot check.** On Walmart's "Robot or human?" page, or any similar
  page, it pauses and does nothing until you press Resume. It never interacts
  with the check.
- **Queues each product at each price once.** A product already queued at the
  same price in the last 12 hours is skipped. It sends at most 100 captures an
  hour; Panion accepts 120 on one key.
- **Can only queue.** The capture key lets it add captures to the review queue.
  It cannot read or write prices. The key stays in the extension's background
  worker; the store's page never sees it.

## Refreshing the Sobeys session

Panion's weekly Sobeys scrape needs a voila.ca session set to the St. John's
store, and those sessions stop working after a while. To refresh it: open
voila.ca, choose the St. John's store, click the extension's icon and press
**Refresh Sobeys session**. You must be signed in to Panion as the owner in the
same browser.

- It reads only Voilà's `global_sid`, `VISITORID` and `language` cookies, and
  only when you press the button. That is what the `cookies` permission is for.
- Panion runs one test search with them and keeps them only if it gets St.
  John's prices (Central Dairies or Scotsburn milk). A session for another
  region is refused, and the working one stays.
- Once saved, Panion starts the Sobeys price refresh straight away, while
  the session is fresh (about 10 minutes; it emails you if it fails). Not if
  Sobeys prices were refreshed in the last 48 hours, by this or by the
  Thursday schedule.
- While the refresh runs, the extension's icon shows how far it has got
  (`44%`), then `✓` or a red `!` for half an hour. The menu shows a progress
  bar and "72 of 160 searches", then what changed. The worker checks Panion
  every 10 seconds while a refresh runs (the `alarms` permission wakes it if
  Chrome put it to sleep), and not at all otherwise. It never touches a tab
  or a store page on a timer.
- The menu shows when the session was saved and when a scrape last confirmed
  it, or that it has stopped working.
- Never sign in to voila.ca for this. Prices come from a logged-out session.

The page reader (`extractor.js`) is generated from the bookmarklet's source in
`src/lib/capture/bookmarklet.ts`, so both read pages the same way. After
changing that file, run `npm run extension:build`. A test fails while they
differ.

## Install (Chrome, unpacked)

1. On Panion, open `/admin/import` and press **Generate** (or **Regenerate**)
   under "Auto-submit key". Copy the key it shows. This replaces the key in
   your bookmarklet too, so re-drag the button if you still use it.
2. Open `chrome://extensions`, turn on **Developer mode**, press **Load
   unpacked** and choose this `extension` folder.
3. Click the extension's icon, paste the key, and save. The address defaults to
   `https://www.panion.dev`. For local development use `http://localhost:3000`.
4. Stay signed in to Panion in the same browser. The search list is loaded
   with your Panion sign-in, not the capture key.

After pulling changes, press the reload icon on the extension's card in
`chrome://extensions`.

## Firefox for Android (later)

Written against APIs Firefox supports: `scripting.executeScript` in the page's
main world, `storage`, a background `scripts` entry beside the
`service_worker`, and no Chrome-only APIs. Not yet tested there.
