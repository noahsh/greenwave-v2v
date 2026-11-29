# GreenWave V2V

**A live in-car cockpit, cooperative hazard mesh and GLOSA green-light lab — installable as an app.**

GreenWave is a web-first, zero-paid-backend TypeScript PWA. **Live Drive** turns a mounted phone into a
GPS/IMU cockpit that signs its own speed, heading and hazards into a nearby geohash mesh. The **Swarm Lab**
adds a deterministic six-car cooperative traffic simulator, and the **BlackBox Vault** keeps a 60-second
telemetry + HUD evidence loop on the device.

**Try it live:** https://noahsh.github.io/greenwave-v2v/

- **No account, no cloud, no mandatory server.**
- **Live car mode:** real GPS speed/heading, IMU G-force, automatic hard-brake detection, signed P2P hazard
  reports, optional internet peer discovery, wake-lock and a full-screen mounted-phone HUD.
- **Real cryptography:** ephemeral ECDSA P-256, 32-bit Hashcash nonce space, 128-byte binary frames,
  proof-of-possession key announcements.
- **Real physics:** six independent IDM vehicles, 60 Hz IMU conditioning, 10 Hz telemetry.
- **Real transports:** BroadcastChannel (same-origin tabs), Trystero/nostr WebRTC (global, opt-in), and an
  optional zero-dependency Node WebSocket relay for symmetric CGNAT.
- **Installable PWA:** offline boot, Android/desktop install prompt, iOS Home Screen instructions.

## Install it in your car

1. Open **https://noahsh.github.io/greenwave-v2v/** on your phone.
2. **Android:** browser menu → **Install app** (or the in-app **Install App** button).
   **iPhone:** Safari → **Share** → **Add to Home Screen**.
3. Mount the phone before driving. Open **Live Drive**, accept the safety consent, and tap **Start Live Drive**.
   Leave **Join internet mesh** checked if you want phones in the same geohash to discover each other over
   public WebRTC signaling; disable it for a local-only mesh.
4. Allow precise location (and motion on iOS) so the cockpit can sign real telemetry.

Live Drive does **not** invent traffic-light phases. City SPaT/crowd signal data is not available, so GLOSA is
labelled offline in live mode; the demo corridor still demonstrates the solver. Hazard reporting is for a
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
npm run test:core     # 10 Node/WebCrypto core tests (codec, trust, IMU, GLOSA, OBD)
npx playwright test   # 14 E2E tests, Chromium, includes live GPS Drive + two-tab mesh
npm run test:all      # full gate: typecheck + core + build + Playwright
```

Production offline: after the first preview visit the service worker precaches every manifest
chunk; a reload with the network disabled boots the cockpit and the 3D swarm map from cache.

## The five modes

| Mode | What it does |
| --- | --- |
| **Live Drive** | Full-screen mounted-phone HUD: real GPS speed/heading, IMU G-force, signed heartbeats, auto hard-brake/impact reports, hazard sharing, optional internet peer discovery, awake lock and a no-SPaT honesty label. |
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
AGENTS.md / ARCHITECTURE.md     safety contract + packet/math specification
src/core/                      geohash, crypto identity, 128-byte codec, trust, Kalman, GLOSA, Yjs
src/net/                       BroadcastChannel + Trystero + relay adapter, geohash roaming
src/hardware/                  read-only ELM327, HRTF WebAudio, circular BlackBox, native bridge
src/sim/                       six-car IDM corridor engine
src/runtime/liveDrive.ts       real GPS + IMU Drive controller, signed live heartbeats/hazards
src/runtime/                   imperative orchestrator + React external store
src/components/                Live Drive, cockpit, floating pill, swarm lab, convoy/vault, OBD modal
src/hooks/usePwaInstall.ts     Android install prompt + iOS Home Screen guidance
public/                        manifest, PNG icons, PWA screenshots, service worker, offline shell
relay/microEdgeRelay.ts        zero-dependency RFC6455 geohash relay
tests/greenwave.spec.ts        Playwright live-drive / multi-tab / chaos / export suite
```

## Deploy the hosted PWA

The repository includes:

- `.github/workflows/pages.yml` — builds with the repository sub-path and deploys GitHub Pages.
- `netlify.toml` / `vercel.json` — zero-config static hosting alternatives.

For GitHub Pages, push the repo to `main`, set **Settings → Pages → Source: GitHub Actions**, and run the
workflow. The live site is then `https://<user>.github.io/<repo>/`. Every push re-runs typecheck, core tests
and the production build.

## Runtime and privacy

- Keys rotate every 10 minutes; only 4 bytes of the key digest travel in a frame. The public key is announced on
  the mesh control channel and validated against its Hashcash work.
- Frames older than 8 s, sequence replays, impossible kinematics, bad proofs-of-work, and unannounced keys are
  rejected/quarantined and exposed in the trust ledger.
- BlackBox telemetry never leaves the device unless you explicitly download an archive or clip. A copy of the
  current clip is mirrored to OPFS on incident capture when the browser supports it; incident exports freeze the
  telemetry window and clip at capture time.
- OBD-II is read-only at the transport boundary: Mode 01 PIDs, Mode 03 stored DTCs, Mode 09 info commands, and
  read-only adapter initialization. Mode 04 and all writes are blocked before transmission.
- GLOSA is advisory only and is clamped below the legal limit. It never commands brakes or throttle.

## Browser limits (by design)

- Live Drive needs HTTPS (or localhost) for geolocation. iOS requires a user gesture for motion permission;
  deny motion and the app continues GPS-only.
- Screen Wake Lock, Document Picture-in-Picture, Web Bluetooth, MediaRecorder and fullscreen depend on the
  browser. Each surface reports actual capability; the in-page dock and synthetic ELM327 emulator keep the
  app usable.
- BLE advertising and CarPlay widgets require a native shell. `capacitor.config.ts` is ready for iOS/Android;
  the `NativeBridge` interface and capability fallbacks are already wired.
- MapLibre renders a procedural offline corridor with no tile requests. If WebGL is unavailable, a Canvas
  fallback keeps telemetry visible.
- Global WebRTC is enabled by default for Live Drive (opt-out in the pre-drive checklist) because phone-to-phone
  geohash discovery needs signaling; the Swarm Lab keeps it opt-in. Local two-tab mesh and the road-physics
  demo work fully offline.
- Live city GLOSA requires an external SPaT signal feed; it is deliberately marked unavailable rather than
  fabricated.

## Verification status

- `npm run typecheck` — clean, `strict: true`, plus an additional `--noUnusedLocals --noUnusedParameters` audit.
- `npm run test:core` — 10/10: 128-byte codec/CRC, signature ordering, PoW floor/proof-of-possession,
  monotonic timestamps, brake self-corroboration prevention, rolling quorum window/trackless static quorum,
  geohash adjacency, vertical IMU cupholder classification/normal acceleration, GLOSA legal limits/amber/slew,
  OBD firewall and multi-frame ISO-TP DTC parsing.
- `npm run build` — production Vite build, plus a root/sub-path PWA build verified offline.
- `npx playwright test` — 14/14 passing: boot/all views, Live Drive GPS start/hazard/stop, true 128-byte
  frames, cupholder rejection, ECDSA frame quarantine without signer DoS, black-ice physics propagation,
  static-hazard quorum, two-tab BroadcastChannel propagation, OBD emulator parsing, relay fallback, recorder
  persistence across views, metadata-only incident restore, per-source announcement-flood admission,
  BlackBox ZIP integrity, and the 9:16 WebM renderer.
- **PWA installability** — Chrome CDP reports zero installability errors; service worker precaches every
  built chunk; offline reload reaches Live Drive setup and the swarm map.
