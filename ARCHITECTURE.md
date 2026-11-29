# GreenWave V2V — Architecture & Mathematics

## 1. System topology

```
┌──────────────────────────── one browser tab / vehicle ────────────────────────────┐
│ IdentityManager(10-min ECDSA P-256)   GLOSA SPaT learner    Yjs corridor CRDT     │
│        │                                   ▲                       ▲               │
│  signPacket ◄── HighwaySwarmSim / real sensors                   │               │
│        │                                   │                       │               │
│        ▼                                   └──── quorum confirm ───┘               │
│  TriPathMesh ── BroadcastChannel (same-origin tabs, 0 ms)                         │
│              ── Trystero/nostr WebRTC (global, on demand)                          │
│              ── WebSocket relay:8787 (symmetric CGNAT fallback)                    │
│              ── BLE advertisement (native bridge contract)                          │
└───────────────────────────────────────────────────────────────────────────────────┘
```

The mesh room is the **geohash-6** cell of the vehicle (≈1.2 km × 0.6 km). Hazard quorum is
evaluated per **geohash-7** sub-cell (≈153 m × 153 m). Paths share the same signed frames;
no transport-specific trust path exists.

## 2. Ephemeral identity, PoW and signatures

Per key epoch `e = floor(now / 600000)` the device mints a **fresh ECDSA P-256 key pair**.
`signerId = big-endian uint32 of SHA-256(rawPublicKey)[0..3]`. The 65-byte uncompressed
public key is announced out-of-band on the mesh control channel.

**Hashcash:** `nonce` is a 32-bit value such that

```
SHA-256("GW-POW" ‖ signerId(4B) ‖ epoch(4B) ‖ nonce(4B))
```

has at least `D` leading zero bits. The network floor is `D = 13`; a sender-declared lower
difficulty is rejected by every verifier. Minting is bounded async work and occurs once per
epoch; verification is cached per `(signerId, epoch, nonce, bits)`. The PoW binds the ephemeral
key epoch to CPU work, making Sybil key rotation measurably expensive while staying instant on
mobile. Announcements older than two epochs are rejected, and an older announcement cannot
downgrade a newer epoch for the same key. Local keys are protected from the 256-entry peer key
cache eviction.

**Signature:** WebCrypto ECDSA over SHA-256 of the full 64-byte payload. WebCrypto emits the
IEEE P1363 `r‖s` 64-byte form directly, which the frame stores verbatim.

**Proof-of-possession:** a public-key announcement is ECDSA-signed by the corresponding private
key over canonical `{signerId, publicKey, keyEpoch, powNonce, powBits, label}` bytes. Any future
epoch is rejected. This prevents an attacker from replacing a victim's announcement with a
freshly minted higher-epoch key they do not control. Announcements are per-source rate-limited
(16 per 10 s per transport peer), each source may hold at most 12 keys, and each source's old
keys are displaced by its own rotations. The 256-key registry expires stale epochs and silent
keys; when saturated, admission evicts a stale key first, then a key from the most crowded
source, then the least-recently-active remote key. Local identities are never evicted. A junk
flood from one source therefore cannot block other vehicles' key rotation or first join.

## 3. Binary frame — 128 bytes

### 3.1 Payload (64 bytes, little-endian DataView)

| Offset | Type | Field | Units / encoding |
| ---: | --- | --- | --- |
| 0 | u16 | magic | `0x4757` ("GW") |
| 2 | u8 | version | `1` |
| 3 | u8 | type | 1 heartbeat, 2 brake, 3 hazard, 4 pothole, 5 hydroplane, 6 convoy, 7 GLOSA, 8 SPaT, 9 ack |
| 4 | u8 | flags | b0 emergency, b1 relayed, b2 BLE, b3 simulated |
| 5 | u8 | severity | 0–100 |
| 6 | u16 | seq | per-signer wrapping counter |
| 8 | f64 | timestampMs | Unix epoch ms |
| 16 | i32 | latE7 | degrees × 1e7 |
| 20 | i32 | lonE7 | degrees × 1e7 |
| 24 | u16 | speedCmS | cm/s (0.01 m/s) |
| 26 | u16 | headingCdeg | centidegrees |
| 28 | i16 | accelXMg | milli-g, body longitudinal |
| 30 | i16 | accelYMg | milli-g, body lateral |
| 32 | i16 | accelZMg | milli-g, body vertical |
| 34 | i16 | yawRateCdegS | centideg/s |
| 36 | u8 | brakePct | 0–100 |
| 37 | u8 | confidencePct | 0–100 |
| 38 | u8 | quorum | current corroboration count |
| 39 | u8 | reserved | 0 |
| 40 | u32 | geohash30 | six geohash chars packed, 5 bits each |
| 44 | u16 | targetSpeedCmS | GLOSA advisory (cm/s) |
| 46 | u16 | ttlMs | advisory/event lifetime |
| 48 | u32 | powNonce | epoch Hashcash nonce |
| 52 | u32 | keyEpoch | `floor(ms/600000)` |
| 56 | u32 | signerId | truncated key digest |
| 60 | u32 | crc32 | over payload bytes 0..59 |

### 3.2 Signature block (64 bytes)

`r (32) ‖ s (32)`, ECDSA P-256/SHA-256 over bytes 0..63. Total frame = 128 bytes.
The codec uses a reusable scratch `DataView` on the hot path and returns a copy only when
the frame crosses a transport boundary.

## 4. Geohash-6 and lookahead rooms

Geohash is the standard interleaved base-32 bisection code. At precision 6, a cell is
≈1.2 km × 0.6 km at mid latitudes. Our implementation decodes a cell bbox and derives the
eight neighbors by offsetting the bbox center exactly one cell width/height in each direction,
which lands on adjacent cell centers and handles antimeridian wrap. Heading lookahead projects
the vehicle position along its bearing with the spherical destination formula

```
φ₂ = asin(sinφ₁ cosδ + cosφ₁ sinδ cosθ)
λ₂ = λ₁ + atan2(sinθ sinδ cosφ₁, cosδ − sinφ₁ sinφ₂)
δ = distance / R,  R = 6371008.8 m
```

Rooms: `current`, `ahead_1` (+1.5 km), `ahead_2` (+3.0 km). When the remaining time in the
current cell is < **15 s** (or the projection enters a new cell), the roamer pre-warms the
next room and performs a 2-second hysteresis handover, retaining the old room for late frames.

## 5. Kinematic trust

For each signer we persist the previous accepted state `(t₀, p₀, v₀, h₀)`. For a new state:

```
dt                 = (t₁ − t₀) / 1000
t₁ > t₀            (non-monotonic timestamps are dropped)
impliedSpeed       = distanceHaversine(p₀, p₁) / dt
speedResidual      = |impliedSpeed − v₁|
headingResidual    = angularDiff(h₁, h₂)
longitudinalAccel  = (v₁ − v₀) / dt
plausible          = 0 ≤ impliedSpeed ≤ 100 m/s
                   ∧ speedResidual ≤ max(8 m/s, 0.6 v₁ + 4)
                   ∧ |longitudinalAccel| ≤ 14 m/s²
                   ∧ headingResidual ≤ 45° + 4°/s · dt
```

Replay protection is an LRU of `(signerId, seq)` over 10 s plus an 8 s past / 2 s future
timestamp window. Freshness is checked only after ECDSA authentication, so a forged frame
cannot silence the signer it claims to be. A single severe authenticated violation quarantines
the signer; unauthenticated crypto failures increment `invalidFrames` and never mutate trust.

**Quorum:** pothole/hydroplaning/debris events are bucketed by `(geohash7, packetType)` and
require ≥2 distinct, currently-trusted signer IDs whose reports fall within a rolling four-second
window. Clusters are reused while reports are no more than four seconds apart, and each
contributor expires individually; stale, low-trust (<0.35) or quarantined contributors are
pruned before counting. Static reporters do not need a vehicle track. Emergency braking may use
one signer only after at least two previously accepted **non-brake** states; brake packets never
advance the kinematic baseline used to corroborate themselves. Static road-hazard reports
reference the hazard location, not the reporter's instantaneous GNSS fix; they therefore skip
the displacement continuity test but are still rejected if the reported point is >2.5 km from the
signer's last tracked vehicle state. They never update the kinematic track and remain bound by
signature, PoW, timestamp, sequence, trust and quorum checks.

## 6. Kalman motion & cupholder rejection

### 6.1 Gravity removal

Each accelerometer axis is fed to a two-state (offset, drift) Kalman filter at 60 Hz with
`Q = diag(2.5e-4, 1e-6)` and `R = 0.04 m²/s⁴`; the state offset is the gravity estimate in
body coordinates. Linear acceleration is `a_lin = a_raw − ĝ`. A complementary tilt solution
uses the gravity direction to build orthonormal basis vectors; heading yaw rotates the
body vector into the corridor frame:

```
a_world = Rz(−heading) · tilt(a_lin)
```

Reported G = `‖a_lin‖ / 9.80665` (dynamic linear G; static vertical gravity is removed, so a
level stationary phone reports 0 g) for the friction ball, and longitudinal
`dot(a_lin, forward)`, lateral `dot(a_lin, right)`, vertical `dot(a_lin, up)` in a tilt basis
built from the gravity estimate. The vertical component must be preserved: a cupholder shock
disappears if it is projected out. The gravity estimate is frozen while the vehicle is moving
and a meaningful linear acceleration is present, and during large shocks, so normal forward
acceleration is not absorbed as if it were gravity.

### 6.2 Cupholder signature

A 2.4 s ring of 144 samples computes jerk (third difference), vertical share,
high-frequency energy ratio (first difference variance / low-pass variance), and GNSS
displacement. A drop is classified when

```
peakG > 1.6                      (hard phone impact)
∧ verticalShare > 0.55
∧ hfRatio > 0.42
∧ (speed < 2.5 m/s ∨ gnssDisplacement < 4 m)
∧ no brake press ∧ Δv_gnss < 1.2 m/s
```

Score is a logistic combination of those factors; ≥0.62 rejects the event as a false alarm.
A real crash has persistent Δv and displacement, so it fails the last two terms.

## 7. GLOSA / SPaT

The learner observes phase transitions `(green|amber|red, t)` per signal. It estimates green
and red durations with an exponential moving average plus a bounded sample window, then anchors
the current cycle:

```
cycle       = greenMean + redMean
elapsed     = (now − lastTransition) mod cycle
timeToGreen = (greenMean − elapsed) mod cycle
```

SPaT declarations re-anchor the cycle using the declared phase remaining. Amber is overlaid as
a non-green window and is never treated as a green arrival. The first observation is backdated
to the inferred phase start instead of polluting the learner with a partial interval.

Advisory solves for a constant coast speed arriving inside each of the next three green
windows. For candidate `s ∈ [0, min(36.11 m/s, legalLimit)]` in 0.25 m/s steps, arrival
`t = d/s`; the phase is evaluated analytically. Candidates are scored by `|s − v|` and a green
margin ≥ 3.5 s. The chosen speed is filtered by a first-order slew limiter (0.6 m/s² coast
change) and clamped to `[0, min(legalLimit, 130 km/h)]`. A low legal limit (e.g. 20 km/h) is
never raised to an advisory floor. A **lock** requires confidence ≥ 0.55, a green current
phase and `|suggested − current| ≤ 8 km/h`. Corridor "N GREENS" counts consecutive intersections
whose predicted phase at arrival (using the chosen speed iteratively) is green. Staleness is
evaluated against the observation reference time, not the future arrival time.

## 8. IDM highway physics

Each of the six simulated vehicles uses the Intelligent Driver Model:

```
s*  = s₀ + vT + vΔv / (2√(ab))
dv  = a [1 − (v/v₀)⁴ − (s*/s)²]
```

with `s₀=2 m`, `T=1.35 s`, `a=1.6 m/s²`, `b=2.2 m/s²`, length 4.6 m. Red/amber stop lines
become stationary virtual leaders. Chaos braking sets a 0.8 g deceleration for 2.2 s and
emits a TYPE_BRAKE frame at 20 Hz. Each car has its own ECDSA identity, so corroboration
and signature checks are genuine, not simulated booleans.

## 9. Transport details

- **Path A:** `BroadcastChannel("gw-frame:<room>")` carries raw `ArrayBuffer` frames. Tabs
  ignore echoes by hashing emitted frames and dedupe cross-path copies. Trystero/nostr joins
  the same room id on demand; new peers announce their public key.
- **Path B:** `ws://<host>:8787` relay, hand-rolled RFC6455 framing. Client sends
  `{op:"join", room, peer}` then room-tagged binary frames (`u32 room tag ‖ frame`); relay
  fans out to the room and never parses payloads. Ping/pong keepalive at 20 s. Exponential
  reconnect backoff 1→15 s. A geohash handover re-sends the join to the relay and keeps the
  previous room in a 2.5 s delivery grace set. Pre-warmed BroadcastChannels are bounded to
  four rooms. Control messages carrying a room are dropped unless the room is active,
  pre-warmed or in the grace set.
- **Path C:** BLE advertising is routed through `nativeBridge`; web returns a precise
  capability result rather than pretending to advertise.

Latency is measured with mesh control ping/pong (median of last 8 RTTs). Runtime snapshot
emission is coalesced to ≤10 Hz.

Yjs corridor updates are wrapped in a control message and signed with the sender's ephemeral
ECDSA key over `{room, at, update}` before merge; messages older than 15 s or from a different
active room are dropped. The CRDT is a crowd cache for light timing and quorum hazards, not a
safety actuator; actuation still requires verified 128-byte frames and quorum. Convoy beacons
are likewise ECDSA-signed over a canonical JSON payload and verified against the announced key.

## 10. Recording & export

`MediaRecorder` (VP9/VP8, 30 fps) records a dedicated offscreen HUD canvas with 1 s timeslices,
so switching cockpit views never resets the loop. The recorder retains 64 chunks; the first
chunk of the session (WebM header) plus the last 60 s are kept. Telemetry is a 600-sample ring
at 10 Hz. Incident capture freezes its telemetry window and latest clip for export. After a
reload, incidents restore metadata only; the UI reports zero samples and no clip rather than
claiming RAM evidence that no longer exists. Incident export is a zero-dependency zip
(`fflate.zipSync`) containing `telemetry.json`, `manifest.json`, `incident.md`, optional
`clip.webm` and optional `camera.<ext>`. The 9:16 social clip is rendered on a 1080×1920 canvas
for 6 s and encoded with MediaRecorder, then downloaded. Local evidence clips are mirrored to
OPFS when available.

`CameraDashcam` is a separate local camera ring: `getUserMedia` (environment camera, no audio),
VP9→VP8→WebM→MP4 MIME fallback, 1 s timeslices, 64 chunks / 60 s retention, and up to three
frozen evidence clips. It is off until the user arms it, releases tracks on stop, and never
uploads frames. When active, an incident also snapshots the camera ring and adds it to the ZIP.

## 11. Runtime / UI

`GreenWaveRuntime` is an imperative orchestrator. It owns identity, mesh, trust, GLOSA,
Yjs, audio, OBD, navigation, the dashcam, the sim and the Live Drive controller, and exposes an
immutable snapshot through `useSyncExternalStore`. Emissions are coalesced to ≤10 Hz. The cockpit
demo feed is explicitly badged `SIM CORRIDOR`; **Live Drive** is a separate consent-gated source
that uses real GPS and device motion and pauses the demo trail. Live mode shows `NO SPaT` rather
than inventing a green phase.

## 12. Navigation

`NavigationController` owns search, route alternatives, progress, HUD guidance, speed limits,
voice and parking memory. It does not sign frames and never feeds routing decisions into trust or
quorum.

**Search / routing.** Photon (`photon.komoot.io`) supplies up to six OSM places; direct
`lat, lon` input resolves locally to a “Pinned location” without a network call. OSRM
(`router.project-osrm.org`, driving profile) is requested with `overview=full&geometries=geojson&steps=true&alternatives=2`.
Each candidate is parsed into a `NavRoute`; unusable responses are discarded. If no road route is
available, an explicitly labelled geodesic fallback is used. Routing requests are abortable and
capped at 9 s.

**Projection.** `projectOnRoute` caches a local equirectangular projection of the polyline and, per
fix, finds the nearest segment in one O(n) pass. It returns the snapped point, travelled/remaining
distance, off-route distance, next non-departure maneuver, ETA and `arrived` at `<25 m` remaining.

**Hazard-aware options.** Confirmed live alerts and the Yjs corridor hazard cache are deduplicated
and projected onto each candidate route. A hazard counts when it is within 160 m of the
centreline. The route card shows the fastest option, any meaningfully clearer option (≥10 lower
risk within 20 % of the fastest duration) and the number of hazards. The route line is advisory;
the mesh remains the source of truth.

**Guidance.** Step announcements fire once per 600/200/60 m bucket using SpeechSynthesis. Confirmed
hazards within 450 m trigger one or two spoken warnings. The UI shows the next maneuver, distance,
ETA, remaining distance/time and a `P2P CLEAR` / hazard count badge. Search is disabled above
9 km/h in the moving HUD.

**Auto-reroute.** A deviation >55 m for 5 s while navigating triggers one reroute from the current
position, with a 15 s cooldown. A single bad fix does not reroute. Failures keep the old route and
surface an advisory notice.

**Speed limits.** `lookupSpeedLimit` posts a small Overpass query for `maxspeed` ways within 80 m,
picks the nearest centre and parses km/h, mph, knots, `walk`, conservative urban defaults and
`zoneNN` tags. Unknown values remain `—`. Results cache per geohash-7 cell for 10 minutes; a 20 s
global network floor prevents highway-speed cell churn from hammering public Overpass. Over-speed
warnings require a known limit and are advisory only.

**Parking memory.** Ending Drive stores the last WGS84 position and a local time label in
`localStorage`. The “Back to Parked Car” card can route to it by road. No server, plate or account.

## 13. Live Drive

`LiveDriveController` is only started from a direct tap after the driver checks the parked/mounted
consent box. It requests motion permission first (iOS requires a user gesture), then starts
`watchPosition` with high accuracy and a 15 s timeout. The session becomes active immediately and
shows `ACQUIRING GPS` until the first fix; no packet is broadcast without a fix.

At 10 Hz it pushes speed/heading/G-force telemetry into the BlackBox ring, feeds the same fix to
`NavigationController`, and draws the evidence canvas. At 2 Hz it signs a 128-byte heartbeat with
the primary ephemeral identity and broadcasts it to the current geohash-6 room. It switches rooms
using `GeohashRoamer` with the live position and pre-warms the next two cells. When online and the
pre-drive “Join internet mesh” box is checked, the runtime enables Trystero/nostr peer discovery
for the live geohash room (opt-out; local BroadcastChannel always remains). While Drive is active,
the runtime announces only the primary device key and stops announcing demo vehicle identities;
the demo corridor is paused. Ending the session stops location/motion watchers, stores the parked
position, releases the wake lock, disables auto-started signaling, returns to the demo room and
resumes the simulator.

Hard braking is detected from either IMU longitudinal deceleration above 0.35 g for 280 ms, or a
GPS speed drop above 3.2 m/s² when IMU orientation is unreliable. Impacts come from the
cupholder-screened `MotionPipeline`. Each event is debounced for 10–12 s, signs a panic-brake
hazard, and freezes a live incident in the vault. Manual pothole/hydroplane/debris reports are
one-tap signed frames intended for a passenger or a parked car. Live mode never actuates the car.

## 14. Camera dashcam

`CameraDashcam.start()` is called only from the camera sheet’s arm button. It requests a
1280×720@30 rear stream with no audio, starts a 1 s MediaRecorder loop and keeps the WebM header
plus recent clusters. The preview is muted/inline and attached through `attachPreview`. Stopping
releases every track and clears `srcObject`; the last 60 s remains available for a local download.
Incident capture freezes a copy, retains at most three, and the ZIP exporter includes it only when
the user exports evidence. The camera never enters the V2V packet path.

## 15. PWA & hosting

The manifest uses relative `start_url`/`scope`/icons so the same build works at a domain root or
under a GitHub Pages sub-path. `VITE_BASE` controls the Vite base; `sw.js` derives all cache URLs
from `self.registration.scope`. The `greenwave-shell-v6` service worker precaches the shell, every
Vite manifest chunk and the PNG icons, and applies a navigation fallback with query-string-insensitive
matching. Live map tiles are intentionally not precached; when they fail, the map keeps the background,
route, car, hazard and destination layers and shows `OFFLINE MAP`. Shared hosts (`netlify.toml`,
`vercel.json`) and a GitHub Pages workflow are included. Chrome's installability check reports zero
errors; the app boots offline into Live Drive setup.
