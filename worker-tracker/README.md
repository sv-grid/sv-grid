# Worker Tracker

An Android app (Svelte 5 + Capacitor) that sends the worker's GPS position to
your server every 10 minutes, also with the screen off, after he taps
**Start sharing location**. The same Svelte build, opened in a browser, is
your viewer: last position, a map of today's trail, and a 7-day history grid.

```
phone app  --(every 10 min, HTTPS)-->  server/server.js  <--(browser)--  you
```

## 1. Run the server

The server is one file with no dependencies (Node 18+). It stores points in
`server/data/locations.jsonl` and deletes points older than `KEEP_DAYS` (30).

```bash
npm install
npm run build                     # builds the viewer page into dist/

# two different secret keys: one goes in the phone app, one is for you
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

WORKER_TOKEN=<first key> VIEWER_TOKEN=<second key> PORT=8787 npm run server
```

The phone needs to reach it over **HTTPS** (Android blocks plain HTTP by
default). Put it on any small Node host, or on your own machine behind a
reverse proxy that adds HTTPS, for example Caddy:

```
tracker.example.com {
  reverse_proxy localhost:8787
}
```

Open `https://tracker.example.com` in your browser and enter the viewer key.

## 2. Build and install the app

`app-debug.apk` is a ready debug build. To rebuild after a change you need
the Android SDK (`ANDROID_HOME`) and Java 17+:

```bash
npm install
npm run android:init    # once: generates the android/ project (not committed)
npm run android:apk
# -> android/app/build/outputs/apk/debug/app-debug.apk
```

To install it, copy the APK to the phone and open it (Android asks to allow
installs from that source once), or with a USB cable: `adb install app-debug.apk`.

## 3. Set up the worker's phone (once)

1. Open **Worker Tracker**, enter the server address
   (`https://tracker.example.com`) and the worker key, tap **Save**.
2. Tap **Start sharing location**. Allow location ("While using the app"
   is enough) and notifications.
3. Settings > Apps > Worker Tracker > Battery: set it to **Unrestricted**.
   Without this, some phones (Samsung, Xiaomi, Huawei) stop it after a while.

While sharing is on, a permanent notification shows "Location sharing is on".
That notification is what keeps tracking alive with the screen off.

## How it behaves

- A point is sent right away, then once every 10 minutes (`INTERVAL_MS` in
  `src/tracker.js`).
- No signal: points queue on the phone and are sent together when it is back
  online.
- Tracking stops when he taps **Stop sharing location**, swipes the app away
  from recent apps, or restarts the phone. He has to tap Start again after a
  restart.
- The viewer warns when there has been no update for over 20 minutes.
- Battery: the GPS stays on while sharing is on. Expect noticeably faster
  drain than normal; turn it off outside working hours.

## Before you use it

Tell the worker in writing what is collected, why, when, and who can see it.
Track only during working hours, and check the rules where you are (in the
EU/UK this is personal data under GDPR). The Stop button is there so he
controls when he is tracked.

## Files

| File | What it does |
| --- | --- |
| `src/tracker.js` | Background watcher, 10-minute throttle, offline queue, upload |
| `src/Worker.svelte` | Phone screen: settings, Start/Stop button, status |
| `src/Viewer.svelte` | Browser screen: last seen, map, history grid (SvGrid) |
| `server/server.js` | Stores and serves points, serves the viewer page |
| `capacitor.config.json` | App id/name; `useLegacyBridge` keeps updates flowing in the background |
