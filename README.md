# Network Defense

A browser tower-defense game: hostile packets travel a cyan conduit from the internet to your corporate database. Deploy firewalls, antivirus gateways, IPS and IDS sensors on the dark grid cells and survive 20 escalating waves.

**Live:** https://jctansg.github.io/network-defense/

## Requirements
- Node.js `>=22.23.4`
- npm

## Commands
Run these from the project root:

```sh
npm install
npm run dev       # local dev server at localhost:4321/network-defense/
npm run build     # production build into dist/
npm run preview   # preview dist/ locally
npm run astro ... # run Astro CLI commands
```

The deployable site is the `dist/` directory. It is deployed at `https://jctansg.github.io/network-defense/`, so `astro.config.mjs` sets `site` and `base`.

## Features

- 24 x 15 canvas board with a serpentine packet conduit; conduit cells are reserved so you cannot build on the path
- Four controls: Basic Firewall, Antivirus Gateway (beam + exposure), IPS (pierces armour and shields), IDS Array (support aura)
- Three threat classes: fast Worm swarms, armoured Trojans and shielded APT cores that regenerate
- 20 waves, wave composition preview, auto-launch countdown, manual launch, pause and 1x/2x/3x speed
- Upgrade to level 5 or sell a deployed node for 65% of the bandwidth invested
- Endless mode after victory, best score saved in localStorage, synthesised Web Audio effects
- Keyboard shortcuts (1-4 select, U upgrade, S sell, Space launch/pause) and touch input
- Twelve languages via the topbar selector, share button, contact sheet, PWA manifest and offline service worker

## Languages
English lives at `/`; the other eleven languages get their own routes (`/zh/`, `/hi/`, `/es/`, `/fr/`, `/id/`, `/pt/`, `/ru/`, `/ar/`, `/ja/`, `/ko/`, `/vi/`). `vn` is the internal code; it maps to the ISO `vi` prefix. Pick a language from the language menu to switch. Arabic renders right-to-left. The list of languages is English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt.

## Project structure
```text
src/
├── pageComponents/   Page body (NetworkDefense.astro)
├── layouts/          Base HTML document and head metadata
├── lib/              i18n dictionaries, locale helpers, SEO, sitemap
├── pages/            Routes (/, /[locale]/), 404 and sitemap.xml endpoint
├── scripts/          Application logic (app.js)
├── styles/           Global CSS
├── data/             Per-language head copy and metadata (seo.js)
└── content.js        Site identity and canonical URL
public/
├── icon.svg
├── og-image.png
├── manifest.webmanifest
└── sw.js             Service worker (PWA offline cache)
```

All twelve routes share one page component, one stylesheet and the same application code; changing tool logic or a translation is a single-file edit that takes effect on every language.

## Updating content
- Site identity and canonical URL: `SITE` in `src/content.js`
- Languages and URL prefixes: `src/lib/locales.js`
- Translations: dictionaries in `src/lib/i18n.js`
- Per-language head copy and JSON-LD metadata: `SEO` and `JSONLD` in `src/data/seo.js`
- Page copy and markup: `src/pageComponents/NetworkDefense.astro`
- Application logic: `src/scripts/app.js`
- Styles: `src/styles/global.css`
- Static files (icons, manifest, service worker, download payloads): `public/`

## Deployment
1. Run `npm run build`.
2. Upload the contents of `dist/` to the static host.
3. Confirm `SITE.url` in `src/content.js` and `base` in `astro.config.mjs` match the final public URL.

## License
MIT
