# AGENTS.md — GreenWave V2V Engineering Contract

This repository is a zero-mock, web-first cooperative V2V/V2I cockpit. Every module below is
expected to compile under `strict: true` and to perform real computation. No placeholder
branches, no hard-coded "demo results" in core logic, and no network dependency that can
prevent the app from booting offline.

## Commands

```bash
npm install
npm run typecheck        # tsc --noEmit
npm run test:unit        # core + navigation + speed-limit + camera unit suites
npm run test:nav         # OSRM parse/projection/announcements, Photon coordinate fallback
npm run test:speed       # OSM maxspeed parsing, nearest way, cache/TTL
npm run test:camera      # camera MIME/retention helpers and fail-closed state
npm run build            # vite production build
npm run dev              # local cockpit
npm run preview          # production preview
npm run relay            # optional zero-dependency geohash WebSocket relay (port 8787)
npx playwright test      # E2E, Chromium + two-tab BroadcastChannel mesh + mocked OSRM/OSM
```

## Non-negotiable safety invariants

1. **OBD-II is READ-ONLY.** The ELM327 transport may only issue:
   - initialization commands `ATZ, ATE0, ATL0, ATS1, ATH1, ATSP0, ATDPN, ATIGN`
   - read-only adapter queries `ATPIDS`, `ATRV`
   - Mode 01 (`01xx`) live PID reads
   - Mode 03 (stored DTC read)
   - Mode 09 (`09xx`) vehicle information reads
   Mode 04 (clear DTC), Mode 2F, Mode 31, and all writes are rejected before transmission.
2. **Never trust a packet until the ECDSA P-256 signature verifies** over the exact 64-byte
   payload (including CRC) and the Hashcash proof-of-work for its signer epoch verifies.
   Announcements additionally carry an ECDSA proof-of-possession over their canonical fields;
   a future epoch, unsigned key replacement, or key-downgrade replay is rejected. Signature
   freshness is checked **after** authentication. No unauthenticated failure may mutate a
   signer's trust track or quarantine a claimed signer ID (that would be a remote safety-alert
   DoS); unauthenticated failures count only as rejected frames.
3. **Never actuate/advise from a single unverified source.** Emergency braking may use one
   kinematically corroborated source that already has at least two accepted **non-brake** states;
   a brake packet never establishes the state used to corroborate itself. Static hazards
   (pothole/hydroplaning/debris) require two distinct, non-quarantined signers with trust ≥0.35
   inside the same geohash-7 cell and a rolling four-second window; static reporters do not
   need a vehicle track. Quorum contributions expire individually; a quarantined or stale
   contributor stops counting.
4. **Phone-in-cupholder impacts are not collisions.** Any high-G brake/collision claim without
   matching forward Δv is reported as a rejected false alarm. Never surface it as a
   forward-collision warning. The IMU pipeline must preserve vertical specific force; the
   cupholder screen is not applied to static road-hazard reports.
5. **Advisory only.** GLOSA output is clamped to the legal speed limit and
   `[0, min(limit, 130 km/h)]`; a low legal limit is never raised to a coasting floor. Amber is
   not green. Advisories are slew-limited and must never issue braking commands.
6. **Replay & spoof quarantine.** Frames older than 8 s, future-dated beyond 2 s, duplicate
   `(signerId, seq)` pairs, non-monotonic vehicle timestamps, impossible kinematics, or
   unknown keys are rejected. Authenticated impossible kinematics may quarantine the signer;
   unauthenticated forged frames are quarantined as frames and counted globally.
7. **Privacy.** No cloud account, no trip upload and no signed V2V telemetry leaves the device
   unless the user explicitly exports a BlackBox archive or enables the relay. Navigation is an
   explicit, user-triggered exception: Photon receives search text (plus optional location bias),
   OSRM receives route endpoints, and Overpass receives the current position while the car is moving.
   Those requests are not signed V2V frames, are disclosed in the pre-drive/search UI, and are never
   stored as cloud trip history. Ephemeral keys rotate every 10 minutes; only the first 4 bytes of the
   key digest are transmitted.
8. **Sybil floor & key admission.** Announcements must declare at least the 13-bit network
   Hashcash difficulty and carry an ECDSA proof-of-possession. A sender may not lower its own PoW
   requirement or claim a future epoch. Local keys are never evicted; remote admission uses
   per-source quotas and recycles stale, crowded or least-recently-active keys so one source's
   flood cannot lock out new vehicles.
9. **Live Drive is advisory-only, consent-gated.** Starting Live Drive requires the driver to
   confirm the phone is mounted and the car is parked. It broadcasts only signed telemetry and
   user/auto hazard reports; it never controls brakes, throttle or steering. The UI must show
   `NO SPaT` in live mode instead of inventing green phases. Manual hazard controls are for a
   passenger or parked use. Location broadcasts stop when Drive ends. Internet peer discovery is
   opt-out and must be disclosed before starting; no cloud account is used. Destination search is
   disabled above 9 km/h in the moving HUD. Speed-limit warnings and turn-by-turn speech are
   advisory; an unknown limit is `—`, never a fabricated number. Auto-reroute requires a sustained
   off-route deviation and must not react to a single bad GPS fix.
10. **The camera is off by default.** Arming it is an explicit tap, it records no audio, keeps a
    60-second local ring, releases tracks on stop, and never uploads frames. Camera evidence is
    included in an incident ZIP only when the user explicitly exports it.

## Module boundaries

| Module | Owns | Must not import |
| --- | --- | --- |
| `src/core/geohash.ts` | geohash encode/decode/neighbor/lookahead math | React, DOM |
| `src/core/cryptoIdentity.ts` | ECDSA P-256 keys, hashcash, signer IDs | React, UI |
| `src/core/packetCodec.ts` | 128-byte frame codec, CRC32 | React, net |
| `src/core/kinematicTrust.ts` | plausibility, replay, quorum, quarantine | React |
| `src/core/kalmanMotion.ts` | gravity removal, orientation, cupholder rejection | React |
| `src/core/glosaEngine.ts` | SPaT learning, green-wave solver | React |
| `src/core/yjsCorridorStore.ts` | CRDT persistence of lights/hazards | React |
| `src/net/*` | transport adapters, roaming | React, UI |
| `src/nav/*` | Photon search, OSRM routing, projection, speed limits, nav state | React, UI |
| `src/hardware/*` | device I/O, audio, camera, recording | React, UI |
| `src/sim/*` | deterministic physics + packet injection | React, UI |
| `src/runtime/liveDrive.ts` | GPS/IMU Drive controller, signed heartbeats/hazards | view components |
| `src/runtime/*` | orchestration, React external store | view components |
| `src/components/*` | presentation, interaction | decode/sign internals |

UI components consume the runtime snapshot; they do not construct signed frames. All
timestamps are Unix epoch milliseconds. SI units internally; km/h and g are display-only.

## Packet pipeline (single source of truth)

```
sensor / sim
  → MotionPipeline (gravity removal, cupholder screen)
  → V2VPacket payload + CRC
  → IdentityManager.sign (ECDSA P-256 + epoch PoW)
  → TriPathMesh (BroadcastChannel → Trystero WebRTC → WS relay → BLE)
  → verifyPacket (CRC, signature, PoW, replay)
  → KinematicTrustEngine (plausibility, cross-peer corroboration)
  → quorum confirmation
  → YjsCorridorStore + SpatialAudio + BlackBox + UI
```

A failure at any gate is counted and exposed in the trust ledger. Silent drops are forbidden.

## Navigation pipeline

```
destination search (Photon / direct coordinates)
  → OSRM driving route + alternatives (GeoJSON/steps)
  → projectOnRoute (nearest polyline segment, remaining distance)
  → P2P hazard projection (live alerts + CRDT corridor cache, ≤160 m)
  → route scoring / recommended alternative
  → turn-by-turn speech + OSM speed-limit lookup
  → off-route confirmation → auto-reroute
```

The offline fallback is a clearly labelled geodesic, not a fabricated road. Navigation never feeds
back into trust, quorum or packet-signing decisions.

## Design tokens

Use CSS custom properties from `src/styles.css`: `--obsidian #05070B`,
`--panel rgba(13,18,28,.78)`, `--emerald #00F59B`, `--cyan #00D2FF`,
`--amber #FFB020`, `--crimson #FF2A55`. Numeric telemetry uses tabular monospace.
New components must reuse `Panel`, `Readout`, `StatusDot` primitives where possible.

## Definition of done for a phase

- `npm run typecheck` exits 0.
- `npm run test:unit` exits 0.
- `npm run build` exits 0.
- No TODO/FIXME/placeholder strings in `src/`.
- New public functions documented with a one-line comment describing inputs, units, outputs.
- Safety-relevant behavior covered by an E2E selector (`data-testid`) and, for pure math,
  an exported debug hook (`window.__greenwaveDebug`).
