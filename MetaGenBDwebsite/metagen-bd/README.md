# MetaGen BD — Stock Metadata Generator

A free, English-only web tool that generates stock-photo metadata
(title, description, keywords, category) for your images, vectors and
videos using Google Gemini, and exports ready-to-upload CSV files for
Adobe Stock, Shutterstock, Magnific, Vecteezy, Depositphotos, 123RF,
Dreamstime and a general format. It also has an Image-to-Prompt mode.

## Important notes

- **No login.** The tool opens directly — there is no account, pricing
  or credits system.
- **Bring your own Gemini API key.** Each user pastes their own free
  key from Google AI Studio (https://aistudio.google.com/app/apikey)
  into "API Key Settings" in the sidebar. Use the **Paste** button next
  to the key box (or paste into the box) and the key saves
  automatically. The eye button shows/hides the key.
- **The key never leaves the user's browser.** It is saved only in
  that browser's local storage (with an IndexedDB backup) and restored
  automatically on reopen. Images are sent directly from the browser
  to Google Gemini using that key — there is no server storing keys,
  files or metadata.
- **English-only** interface and output.
- Unlimited files can be added; 10 process at a time in a rolling
  queue. Files are sent in original quality — never compressed or
  resized. CSV filenames exactly match the uploaded file's name (only
  the extension changes with the EPS/AI format selector), so metadata
  attaches to the matching vector file on stock sites.
- If the Gemini API limit is reached, processing pauses with a banner
  (wait for the reset, or add a new API key) instead of failing files.

## Easiest way to deploy (no build needed)

This package already contains a production build in `client/dist/`.
Upload the **contents** of `client/dist/` (the `index.html` file and
the `assets/` folder) to any static host — for example Netlify,
Vercel, Cloudflare Pages, GitHub Pages, or any normal web hosting —
and the site is live. It is a fully static site; no server, database
or environment variables are needed.

To try it locally without hosting, serve that folder, e.g.:

```bash
cd client/dist
python3 -m http.server 8080
# then open http://localhost:8080
```

(Note: opening `index.html` directly as a `file://` page may not work
in every browser — use a local server or a static host. Clipboard
Paste and local-storage key saving also work best on a real
`https://` site; if the browser blocks clipboard access, long-press
the key box and tap Paste — it still saves automatically.)

## Source layout

```
client/
  index.html          Page shell
  build.mjs           Client build entry
  src/
    App.tsx           Whole UI (sidebar, upload, queue, exports)
    lib.ts            Gemini calls, Auto Model scoring, CSV/TXT builders
    lib.filename.test.ts  Filename-matching tests
    main.tsx          React entry
    api.ts            Typed client for the (minimal) server action
    theme.css         Tailwind theme + slider styles
  dist/               Production build (ready to deploy, see above)
server/
  src/actions.ts      Minimal server action (app info only; stores nothing)
  src/schema.ts       Empty schema — all state is client-side
drizzle/              Database migrations for the Muse runtime (no user data)
package.json          Dependencies and scripts (Bun)
bun.lock              Lockfile
space.json            Muse Space metadata
icon.webp             App icon
```

## Building from source

The source is a TypeScript web artifact built for the Muse runtime:
`package.json` depends on `@hatch/space-sdk` (a `file:` path inside
the Muse environment), which provides the client bundler
(`client/build.mjs`), the safe-area helpers used in
`client/src/main.tsx` / `App.tsx`, and the server-action plumbing.
Inside that environment:

```bash
bun install
bun run build        # builds server + client into client/dist
bun run typecheck    # TypeScript check (client + server)
bun test client/src/lib.filename.test.ts
```

To rebuild outside Muse, use the included `client/dist/` build as-is
(recommended), or port the three small SDK touch-points to a standard
setup (e.g. Vite + React): replace `spaceQueryClient` with your own
React Query `QueryClient`, replace `SafeAreaTopScrim` with a plain
spacer div, and drop `client/src/api.ts` + `server/` (the UI does not
need them — generation is browser-direct). The core logic in
`client/src/lib.ts` has no SDK dependency.

## How users use it

1. Get a free Gemini API key from Google AI Studio.
2. Press **Paste** next to the Gemini API Key box (or paste into the
   box) — the key saves in the browser automatically. Gemini Auto
   Model picks the best available model for the key on its own.
3. Choose a platform, add unlimited images/vectors/videos (click,
   drag & drop, or Ctrl+V), and press **Process All**.
4. Review/edit titles and keywords, then download the CSV/TXT and
   upload it with your files on the stock site.
