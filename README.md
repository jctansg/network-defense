# Network Defense

A browser tower-defense game: hostile packets travel a cyan conduit from the internet to your corporate database. Deploy firewalls, antivirus gateways, IPS and IDS sensors on the dark grid cells and survive 20 escalating waves.

**Live:** https://jctansg.github.io/network-defense/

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

English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt.

## Run locally

```bash
python3 -m http.server 8000
# → http://localhost:8000/network-defense/index.html
```

No build step and no signup. The contact endpoint only accepts requests from the published GitHub Pages origin, so submit failures in a localhost preview are expected.

## Structure

```
network-defense/
├── index.html … vn.html   # one page per language
├── style.css              # original game styles + shared topbar/contact chrome
├── app.js                 # simulation, renderer, audio, input, page wiring (ES module)
├── i18n.js                # 12 dictionaries + t()/applyStaticI18n()
├── sw.js                  # service worker: network-first app shell, cache-first fonts
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

Migrated from the single-file original at `network-defense.html`, which remains unchanged. The JS keeps one simulation tick in `step(dt)` and all painting in `render()` so speed changes cannot alter game logic; i18n uses `tr(...)` for generated strings and `data-i18n*` attributes for static markup.

## License

MIT
