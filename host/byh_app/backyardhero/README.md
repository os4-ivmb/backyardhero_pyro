This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/pages/api-reference/create-next-app).

See [3D previews](SIMULATION.md) for show settings, inventory effects and supported import formats.

## Inventory timing in the editor

When inventory timing differs from a saved show, **Editor** keeps the existing bars and flags the affected cues. Choose **Review changes** to compare durations and delays. **Reload items** updates those cues in one undoable edit and autosaves the show. **Keep current timing** leaves the warning available for later. Photo and quantity edits do not trigger the warning.

Start times and cue assignments stay in place. A delay change shifts the firing time. Older cues that lack a separate record of the additional delay retain their total delay. Use **Show Details → Refresh inventory** to check for changes manually.

## Loadout

Stage a show, then open **Loadout**. Desktop, mobile web and the Android show library use the same three stages.

1. **Inventory** shows quantities for the whole show. Shell quantities count individual shells and rack fuse quantities count runs.
2. **Racks** starts with the shell inventory by kit. Check each number after picking the quantity shown. Open a rack for its assigned positions. Tap a cell for details or double-tap to toggle it. A solid dot starts a run and hollow dots mark the other linked cells. A line passing through a blank cell has no dot there. Check the connection on the grid under the run.
3. **Receivers** groups assigned cues by receiver. Check the row after reviewing every item sharing that output. Double-tap the row or use its checkbox.

By default, progress is local to each device and separate from playback and hardware status. Use **Reset checks** before repeating the same show. **Print** and **Export PDF** produce a fresh blank checklist of all stages on Letter or A4, even when a different tab is selected. **Wire Labels** and **Spatial layout** remain separate desktop tools.

The [COBRA Show Creator reports](https://help.cobrafiringsystems.com/hc/en-us/articles/5782975707291-COBRA-Show-Creator-Version-1-4-0-Release-Notes) distinguish product picking from cue assignments. [Finale 3D rack diagrams](https://finale3d.com/documentation/rack-layout-diagrams-basic-instructions/) also support rack-specific sheets. These informed the stage order and keeping each diagram together when space permits.

### Helper sessions

In **Loadout**, choose **Create helper session** and sign in to the Contributor Hub if prompted. Pick a session password (6–128 characters), a limit of 1–50 concurrent helpers and a duration of 1–24 whole hours. The defaults are 8 helpers and 4 hours. **Start session** shares the current checklist, including existing checks labeled **Host**. Use **Share** to show the QR code again or copy the link. Give helpers the password separately.

Helpers open the link on a phone, enter a distinct name and the session password, and use the same three tabs. They can check and undo items and see each other’s names and elapsed times. Anyone with the link and password can join while there is space. **Leave** frees a place immediately. A disconnected helper’s place expires after a minute without contact.

The organizer sees the helper count and remaining time. Local edits after creation stay on the device. Use **Refresh** before closing or expiry to bring the shared checks back to this copy of the show. If the plan changes, create a new session to avoid applying checks to different items. **Close session** ends access for everyone. Helpers receive checklist display data only and have no access to playback or hardware controls.

### Hosting helper sessions

Deploy the cloud profile of this builder on the Contributor Hub before distributing the updated clients. It serves `/builder/helpers/<id>` and `/builder/api/loadout-session` on the existing cloud origin. The local app proxies organizer requests using its saved cloud sign-in. Android uses its cloud account directly. The cloud builder verifies both bearer tokens and same-origin account sessions with Supabase. No database migration is needed.

The current deployment runs one builder process. It keeps sessions in memory and discards them on close, timeout or process restart. Avoid restarting the service during active sessions. Multiple instances would require a shared session store and notification channel. The API accepts up to 2 MB and 10,000 tasks per loadout, with at most five simultaneous sessions per account and 100 per process.

For development, set `BYH_HELPER_ORIGIN` on both builder profiles to the cloud origin without `/builder`. The default is `https://cloud.backyard-hero.com`. HTTP is supported only for loopback testing. Both profiles must use the same Supabase project.

## Device cloud sign-in

On desktop and mobile web, **Settings → Cloud** and the cloud icon use the same device account. The app checks the session on focus, when the network returns, and once a minute while visible. It renews expiring tokens automatically. If the login expires, choose **Sign in again** in the top bar. You can reconnect without logging out. **Cloud unavailable** means the app couldn’t verify the login. It keeps the saved credentials and retries automatically.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `pages/index.js`. The page auto-updates as you edit the file.

[API routes](https://nextjs.org/docs/pages/building-your-application/routing/api-routes) can be accessed on [http://localhost:3000/api/hello](http://localhost:3000/api/hello). This endpoint can be edited in `pages/api/hello.js`.

The `pages/api` directory is mapped to `/api/*`. Files in this directory are treated as [API routes](https://nextjs.org/docs/pages/building-your-application/routing/api-routes) instead of React pages.

This project uses [`next/font`](https://nextjs.org/docs/pages/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn-pages-router) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/pages/building-your-application/deploying) for more details.

## Single Shot inventory

Under **Inventory → Single Shot**, choose **Add item** and select Single Shot, Single Shot Artillery, Comet or Mine. Quantity counts individual products. Keep numbered shell packs under **Artillery**. Each item can have a manufacturer, an optional fractional lift delay in seconds, a YouTube video with a whole-second start time, and its own 3D effect. Leave lift blank when it does not apply. Zero is saved explicitly.

Expand **3D simulation** to import an effect file or create a timeline, then save the item. The inventory video link opens at the saved start time. The show editor lists the four types individually.

## Pyro Library

Use **Inventory → Import from Pyro Library** to search by name, type or manufacturer and filter by 3D preview or YouTube availability. The on-device app downloads the public directory and keeps a validated copy in BYH_DATA_DIR for offline search. **Refresh** checks for a newer copy. Sign in under **Settings → Cloud** to import a full item or share one of your own. The cloud builder uses your existing browser login.

The optional manufacturer is stored in inventory metadata. **Share to Pyro Library** on an existing item asks for confirmation and publishes the current form as a snapshot. Normal saves and Cloud sync keep your inventory private. Imports copy saved visuals and start with zero stock. Editing a copy never updates the original.

For local development set BYH_PYRO_INDEX_URL to the public JSON location and BYH_PYRO_GATEWAY to the trusted gateway origin. The gateway must use the same Supabase project as Settings. These overrides are server-side only. The default endpoints are https://download.backyard-hero.com/download/pyro/index-v1.json and https://cloud.backyard-hero.com/api/pyro.
