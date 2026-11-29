# GreenWave V2V

**A live in-car navigation cockpit, cooperative hazard mesh, local dashcam and GLOSA green-light lab — installable as an app.**

GreenWave is a web-first, zero-paid-backend TypeScript PWA. **Live Drive** turns a mounted phone into a
real navigation cockpit: OSM/OSRM road routing, OSM speed limits, spoken turn-by-turn guidance, route
scoring against confirmed peer hazards, and signed GPS/IMU telemetry into a nearby geohash mesh. The
**Swarm Lab** adds a deterministic six-car cooperative traffic simulator, while the **BlackBox Vault**
keeps a 60-second telemetry + HUD + camera evidence loop on the device.

**Try it live:** https://noahsh.github.io/greenwave-v2v/

- **No account, no ads, no cloud trip history, no paid backend.**
- **Live navigation:** OSM place search, OSRM road routes with up to three alternatives, auto-reroute
  when you leave the line, ETA/remaining time, spoken maneuvers, heading-up or north-up map, and
  P2P-hazard-aware route scoring.
- **Road intelligence:** live OSM speed limits with over-speed warnings, pothole/hydroplane/debris
  reports from signed peers, panic-brake and impact detection, and a local 60-second camera + telemetry
  BlackBox.
- **Real cryptography:** ephemeral ECDSA P-256, 32-bit Hashcash nonce space, 128-byte binary frames,
  proof-of-possession key announcements.
- **Real physics:** six independent IDM vehicles, 60 Hz IMU conditioning, 10 Hz telemetry.
- **Real transports:** BroadcastChannel (same-origin tabs), Trystero/nostr WebRTC (global, opt-in), and an
  optional zero-dependency Node WebSocket relay for symmetric CGNAT.
- **Installable PWA:** offline boot, Android/desktop install prompt, iOS Home Screen instructions.

## What is different from Waze or Google Maps

This is not a clone of a cloud traffic service, and it does not pretend to have live city congestion or
SPaT feeds it cannot legally obtain. It wins where a privacy-first, evidence-first cockpit matters:

| GreenWave | Waze / Google Maps |
| --- | --- |
| No account, no ads, no trip upload | Account and cloud trip history |
| Signed peer-to-peer V2V hazard frames | Centralised crowd reports |
| Routes scored against confirmed mesh hazards | Traffic/congestion scoring from a vendor cloud |
| Local camera + HUD + telemetry evidence ZIP | No equivalent local evidence vault |
| Open OSM/OSRM stack with offline fallback | Proprietary routing and map data |
| Your phone is the sensor and the relay | Vendor servers in the loop |

The trade-off is honest: Waze and Google Maps have vastly richer POI search and live congestion data.
GreenWave is the better fit when you want navigation, V2V safety, and evidence that stay on your phone.

## Install it in your car

1. Open **https://noahsh.github.io/greenwave-v2v/** on your phone.
2. **Android:** browser menu → **Install app** (or the in-app **Install App** button).
   **iPhone:** Safari → **Share** → **Add to Home Screen**.
3. Mount the phone before driving. Open **Live Drive**, search a destination, accept the safety consent,
   and tap **Start Live Drive · Navigate**.
   Leave **Join internet mesh** checked if you want phones in the same geohash to discover each other over
   public WebRTC signaling; disable it for a local-only mesh.
4. Allow precise location (and motion on iOS) so the cockpit can sign real telemetry and route from your
   position.

Search and routing use public OpenStreetMap services (Photon, OSRM, Overpass). The query and route
endpoints leave the phone for those requests; signed V2V telemetry remains peer-to-peer. Live Drive does
**not** invent traffic-light phases. City SPaT/crowd signal data is not available, so GLOSA is labelled
offline in live mode; the demo corridor still demonstrates the solver. Hazard reporting is for a
passenger or a parked car. Never interact with the phone while driving.

## Quick start

```bash
npm install
npm run dev          # http://localhost:5173
```

Optional CGNAT relay (the UI can enable it from Swarm Lab):

```bash
npm run relay        # ws://localhost:8787 · /health
```

Production:

```bash
npm run build
npm run preview
```

Verification:

```bash
npm run typecheck
npm run test:unit     # 37 Node/WebCrypto tests: core + nav + speed limits + camera
npm run test:nav      # OSRM parse/projection/announcement, Photon coordinate fallback
npm run test:speed    # OSM maxspeed parsing, nearest way, cache/TTL
npm run test:camera   # MIME choice, 60 s retention, fail-closed camera state
npx playwright test   # 15 E2E tests, Chromium: navigation, live GPS, mesh, OBD, vault
npm run test:all      # full gate: typecheck + unit + build + Playwright
```

Production offline: after the first preview visit the service worker precaches every manifest
chunk; a reload with the network disabled boots the cockpit and the 3D swarm map from cache. Map tiles
themselves require a connection in Live Drive; if tiles fail, the route, car, hazards and an
`OFFLINE MAP` schematic remain usable.

## The five modes

| Mode | What it does |
| --- | --- |
| **Live Drive** | Full-screen navigation + safety HUD: OSM/OSRM routing with alternatives, auto-reroute, OSM speed limits, voice maneuvers, P2P-hazard route scoring, GPS speed/heading, IMU G-force, signed heartbeats, auto hard-brake/impact reports, local camera dashcam, BlackBox, optional internet peer discovery, wake lock and a no-SPaT honesty label. |
| **Cockpit HUD** | F1-style GLOSA target coast ribbon, speed, G-force friction ball, SPaT signal horizon, signed mesh radar, OBD rail, hazard feed, windshield-mirror projection. |
| **Floating Pill & PiP** | Document Picture-in-Picture speed/pill above other maps, with a draggable in-page dock fallback. |
| **Swarm Lab** | Six cars over a procedural 3D MapLibre corridor, IDM physics, real signed packets, chaos injectors, trust ledger, packet inspector, CGNAT fallback. |
| **Convoy & Vault** | One-link/QR convoy secret, live signed-peer distances, VRU 2-wheel shield, BlackBox incident vault, fflate ZIP export and 9:16 evidence clip renderer. |

Keyboard shortcuts: `1–4` cockpit/pill/swarm/convoy, `D` Live Drive, `M` mirrors the cockpit HUD,
`O` opens OBD diagnostics.

## Chaos tests in Swarm Lab

- **Car #1 0.8G Black-Ice Brake** — a real panic packet burst; cooperative followers pre-brake.
- **Drop Phone in Cupholder** — injected vertical G with no forward Δv; the classifier rejects it as a false alarm.
- **Inject Spoofed Troll Packet** — a fresh announcement plus a tampered signature; ECDSA quarantine.
- **Simulate CGNAT Relay Fallback** — connects the mesh to the WS relay.
- **Seed 2-Peer Pothole Quorum** — two distinct signers must agree in the same geohash-7 cell.

## Repository map

```
AGENTS.md / ARCHITECTURE.md     safety contract + packet/math/navigation specification
src/core/                      geohash, crypto identity, 128-byte codec, trust, Kalman, GLOSA, Yjs
src/nav/                       Photon search, OSRM routing, projection, speed limits, nav controller
src/net/                       BroadcastChannel + Trystero + relay adapter, geohash roaming
src/hardware/                  read-only ELM327, HRTF WebAudio, BlackBox, camera dashcam, native bridge
src/sim/                       six-car IDM corridor engine
src/runtime/liveDrive.ts       real GPS + IMU Drive controller, signed live heartbeats/hazards
src/runtime/                   imperative orchestrator + React external store
src/components/                Live Drive nav HUD, DriveMap, cockpit, pill, swarm lab, convoy/vault
src/hooks/usePwaInstall.ts     Android install prompt + iOS Home Screen guidance
public/                        manifest, PNG icons, PWA screenshots, service worker, offline shell
relay/microEdgeRelay.ts        zero-dependency RFC6455 geohash relay
tests/                         core, navigation, speed-limit, camera unit suites + Playwright E2E
```

## Navigation stack

- **Photon/OSM** place search (CORS, no key), including direct `lat, lon` input that works offline.
- **OSRM** driving routes with up to three alternatives, GeoJSON geometry, maneuvers and ETA.
- **Projection** snaps each GPS fix to the nearest polyline segment in a local equirectangular plane and
  derives travelled/remaining distance and the next maneuver.
- **Auto-reroute** after a sustained >55 m off-route deviation, with a 5 s confirmation window and a 15 s
  cooldown so one bad GPS fix cannot thrash the route.
- **P2P route scoring** projects confirmed live and CRDT-cached hazards onto each route candidate within
  160 m of the centreline, then labels the quickest option and a meaningfully clearer alternative.
- **OSM speed limits** use a small Overpass query, a geohash-7 cache and a 20 s global network floor.
  Unknown limits show `—`, never a fabricated value.
- **Voice** uses the browser SpeechSynthesis API; all prompts are advisory and can be muted in one tap.
- **Offline fallback** is an explicitly labelled straight-line geodesic, never a fake road route.
- **Self-hosting:** override `VITE_PHOTON_URL`, `VITE_OSRM_URL` and `VITE_OVERPASS_URL` at build time to
  use your own OSM stack. The defaults are shared community endpoints intended for light/personal use.

## Deploy the hosted PWA

The repository includes:

- `.github/workflows/pages.yml` — builds with the repository sub-path and deploys GitHub Pages.
- `netlify.toml` / `vercel.json` — zero-config static hosting alternatives.

For GitHub Pages, push the repo to `main`, set **Settings → Pages → Source: GitHub Actions**, and run the
workflow. The live site is then `https://<user>.github.io/<repo>/`. Every push re-runs typecheck, all unit
suites and the production build.

## Runtime and privacy

- Keys rotate every 10 minutes; only 4 bytes of the key digest travel in a frame. The public key is announced on
  the mesh control channel and validated against its Hashcash work.
- Frames older than 8 s, sequence replays, impossible kinematics, bad proofs-of-work, and unannounced keys are
  rejected/quarantined and exposed in the trust ledger.
- **Navigation lookups are explicit user-triggered requests.** Photon receives the search text (and a location
  bias when available), OSRM receives route endpoints, and Overpass receives the current position while moving.
  They are not signed V2V telemetry and GreenWave keeps no cloud trip history. Use direct coordinates or the
  offline fallback if you do not want those requests.
- BlackBox telemetry and camera frames never leave the device unless you explicitly download an archive or clip.
  A copy of the current clip is mirrored to OPFS on incident capture when the browser supports it; incident
  exports freeze the telemetry window, HUD clip and camera clip at capture time.
- The camera is **off by default**. Arming it requires a tap, records no audio, keeps a 60-second local loop and
  releases the camera tracks when stopped.
- OBD-II is read-only at the transport boundary: Mode 01 PIDs, Mode 03 stored DTCs, Mode 09 info commands, and
  read-only adapter initialization. Mode 04 and all writes are blocked before transmission.
- GLOSA is advisory only and is clamped below the legal limit. It never commands brakes or throttle.

## Browser limits (by design)

- Live Drive needs HTTPS (or localhost) for geolocation. iOS requires a user gesture for motion permission;
  deny motion and the app continues GPS-only. SpeechSynthesis and camera support vary by browser and are
  reported honestly in the UI.
- Screen Wake Lock, Document Picture-in-Picture, Web Bluetooth, MediaRecorder and fullscreen depend on the
  browser. Each surface reports actual capability; the in-page dock and synthetic ELM327 emulator keep the
  app usable.
- BLE advertising and CarPlay widgets require a native shell. `capacitor.config.ts` is ready for iOS/Android;
  the `NativeBridge` interface and capability fallbacks are already wired.
- Live Drive uses key-free Esri dark raster tiles when online and a fitted schematic when the map cannot load.
  The Swarm Lab corridor remains fully procedural with no tile requests. Route line, car, hazards and destination
  stay visible if tiles fail.
- Global WebRTC is enabled by default for Live Drive (opt-out in the pre-drive checklist) because phone-to-phone
  geohash discovery needs signaling; the Swarm Lab keeps it opt-in. Local two-tab mesh and the road-physics
  demo work fully offline.
- Live city GLOSA requires an external SPaT signal feed; it is deliberately marked unavailable rather than
  fabricated.
- Search/route/speed-limit quality depends on public OSM data and endpoints; outages degrade to a labelled
  fallback instead of blocking the cockpit.

## Verification status

- `npm run typecheck` — clean, `strict: true`, plus an additional `--noUnusedLocals --noUnusedParameters` audit.
- `npm run test:unit` — 37/37: 10 core safety/crypto/IMU/GLOSA/OBD tests, 11 navigation/geocoder tests, 7 speed-limit
  tests and 9 camera tests.
- `npm run build` — production Vite build, plus a root/sub-path PWA build verified offline.
- `npx playwright test` — 15/15 passing: boot/all views, OSRM route search/planning/auto-navigation/speed-limit,
  Live Drive GPS start/hazard/stop, true 128-byte frames, cupholder rejection, ECDSA frame quarantine without
  signer DoS, black-ice physics propagation, static-hazard quorum, two-tab BroadcastChannel propagation, OBD
  emulator parsing, relay fallback, recorder persistence across views, metadata-only incident restore, per-source
  announcement-flood admission, BlackBox ZIP integrity, and the 9:16 WebM renderer.
- **PWA installability** — Chrome CDP reports zero installability errors; service worker precaches every
  built chunk; offline reload reaches Live Drive setup and the swarm map.
