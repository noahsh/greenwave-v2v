import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { unzipSync, strFromU8 } from 'fflate';

type RuntimeSnapshotShape = {
  ready: boolean;
  vehicle: { speedMps: number; name: string };
  vehicles: { id: number; name: string; speedMps: number }[];
  glosa: { targetSpeedMps: number; greensAhead: number; message: string };
  drive: {
    active: boolean;
    lat: number | null;
    gpsAt: number | null;
    geohash: string;
    hazardsReported: number;
    gpsPermission: string;
  };
  nav: {
    phase: string;
    voiceEnabled: boolean;
    voiceSupported: boolean;
    speedLimitKmh: number | null;
    speedLimitSource: string | null;
    parkedAt: { lat: number; lon: number } | null;
    route: { distanceM: number; durationS: number; source: string } | null;
    routeOptions: { badge: string; hazardCount: number; recommended: boolean }[];
    progress: { distanceToNextM: number; remainingM: number; etaAt: number } | null;
    nextInstruction: string | null;
  };
  simRunning: boolean;
  mesh: { peers: number; relayActive: boolean; path: string; room: string };
  trust: {
    accepted: number;
    rejected: number;
    quarantined: number;
    cupholderRejects: number;
    spoofs: number;
    cryptoFailures: number;
    invalidFrames: number;
  };
  hazards: { type: string; message: string; quorum: number }[];
  packets: { bytes: number; status: string; reason: string }[];
  obd: { connected: boolean; values: { pid: string; value: number | string }[]; dtcs: string[] };
  incidents: { id: string; kind: string; telemetrySamples: number; clipAvailable: boolean }[];
  convoyRoom: string;
  recording: { active: boolean; bufferedSeconds: number };
  crdt: { lights: number; hazards: number; persisted: boolean };
  behavior: { windshieldMirror: boolean; vulnerableRoadUser: boolean };
};

declare global {
  interface Window {
    __greenwaveDebug?: unknown;
  }
}

const uniqueRoom = (): string =>
  `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

const EXTERNAL_ASSET_HOSTS = [
  'arcgisonline.com',
  'basemaps.cartocdn.com',
  'photon.komoot.io',
  'overpass-api.de',
  'router.project-osrm.org',
  'tile.openstreetmap.org',
  'relay.damus.io',
];

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    const source = message.location().url;
    // A public basemap, geocoder or Overpass outage is not an application
    // error: the cockpit must keep working offline. Only local/runtime errors
    // fail the suite.
    if (
      text.startsWith('Failed to load resource') &&
      (source === '' || EXTERNAL_ASSET_HOSTS.some((host) => source.includes(host)))
    ) {
      return;
    }
    errors.push(`console: ${text}${source ? ` (${source})` : ''}`);
  });
  return errors;
}

async function boot(page: Page, room: string): Promise<string[]> {
  const errors = collectErrors(page);
  await page.goto(`/?room=${encodeURIComponent(room)}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('app-root')).toHaveAttribute('data-ready', 'true', { timeout: 45_000 });
  await expect(page.getByTestId('glosa-ribbon')).toBeVisible();
  return errors;
}

async function snapshot(page: Page): Promise<RuntimeSnapshotShape> {
  return page.evaluate(() => {
    const debug = (window as unknown as {
      __greenwaveDebug?: { getSnapshot: () => RuntimeSnapshotShape };
    }).__greenwaveDebug;
    if (!debug) throw new Error('GreenWave debug hook missing');
    return debug.getSnapshot();
  });
}

async function go(page: Page, mode: 'drive' | 'cockpit' | 'pill' | 'swarm' | 'convoy'): Promise<void> {
  await page.getByTestId(`nav-${mode}`).click();
}

test.describe('GreenWave V2V — production runtime', () => {
  test('boots offline-capable, renders every cockpit mode, and uses signed 128-byte frames', async ({ page }) => {
    const nonLocalRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== 'http://127.0.0.1:5173' && !url.protocol.startsWith('data') && !url.protocol.startsWith('blob')) {
        nonLocalRequests.push(request.url());
      }
    });
    const errors = await boot(page, uniqueRoom());

    await expect(page.getByTestId('cockpit-speed')).toBeVisible();
    await expect(page.getByTestId('identity-timer')).toContainText(':');
    const target = Number((await page.getByTestId('glosa-target').textContent()) ?? '0');
    expect(target).toBeGreaterThanOrEqual(18);
    expect(target).toBeLessThanOrEqual(130);
    await expect(page.getByTestId('glosa-message')).not.toBeEmpty();

    const state = await snapshot(page);
    expect(state.ready).toBe(true);
    expect(state.vehicles).toHaveLength(6);
    expect(state.trust.accepted).toBeGreaterThan(0);
    expect(state.packets.every((packet) => packet.bytes === 128)).toBe(true);
    expect(state.mesh.room).toContain('test-');
    await expect.poll(async () => (await snapshot(page)).crdt.lights, { timeout: 10_000 }).toBeGreaterThan(0);

    // Windshield mirror and 2-wheel shield controls are real state toggles.
    await page.getByTestId('mirror-toggle').click();
    await expect(page.getByTestId('mirror-stage')).toHaveAttribute('data-mirrored', 'true');
    await expect(page.getByTestId('mirror-active')).toBeVisible();
    await page.getByTestId('mirror-toggle').click();
    await expect(page.getByTestId('mirror-stage')).toHaveAttribute('data-mirrored', 'false');

    // Floating pill preview + fallback.
    await go(page, 'pill');
    await expect(page.getByTestId('pip-preview')).toBeVisible();
    await expect(page.getByTestId('pip-fallback-pill')).toBeVisible();
    await expect(page.getByTestId('pip-launch')).toBeVisible();

    // Six-car simulator.
    await go(page, 'swarm');
    await expect(page.locator('[data-testid^="car-card-"]')).toHaveCount(6);
    const mapReady = (await page.locator('.maplibregl-canvas').count()) + (await page.locator('.fallback-map').count());
    expect(mapReady).toBeGreaterThan(0);
    await expect(page.getByTestId('packet-inspector')).toBeVisible();

    // Convoy QR, code, and live peer strip.
    await go(page, 'convoy');
    await expect(page.getByTestId('convoy-code')).toContainText(/^GW-/);
    await expect(page.getByTestId('convoy-qr')).toBeVisible();
    await expect(page.getByTestId('convoy-link')).toHaveValue(/#convoy=/);

    expect(errors).toEqual([]);
    expect(nonLocalRequests).toEqual([]);
  });

  test('rejects a phone-in-cupholder high-G claim without flagging a collision', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'swarm');
    await page.getByTestId('chaos-cupholder').click();

    await expect.poll(async () => (await snapshot(page)).trust.cupholderRejects, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.getByTestId('swarm-last-rejection')).toContainText('CUPHOLDER DROP REJECTED');
    const state = await snapshot(page);
    expect(state.trust.quarantined).toBe(0);
    expect(state.hazards.filter((hazard) => hazard.type === 'brake')).toHaveLength(0);
  });

  test('quarantines a spoofed ECDSA packet and exposes the verdict', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'swarm');
    await page.getByTestId('chaos-spoof').click();

    await expect.poll(async () => (await snapshot(page)).trust.invalidFrames, { timeout: 15_000 }).toBeGreaterThan(0);
    const state = await snapshot(page);
    expect(state.trust.quarantined).toBe(0);
    expect(state.trust.cryptoFailures).toBeGreaterThan(0);
    expect(state.packets.some((packet) => packet.status === 'quarantined' && packet.reason.includes('ECDSA'))).toBe(true);
    await expect(page.getByTestId('swarm-last-quarantine')).toContainText('SPOOF FRAME QUARANTINED');
    await expect(page.getByTestId('packet-inspector')).toContainText('QUARANTINED');
    await expect(page.getByTestId('swarm-quarantined')).not.toHaveText('0');
    const acceptedAfterSpoof = state.trust.accepted;
    await page.waitForTimeout(900);
    const later = await snapshot(page);
    expect(later.trust.accepted).toBeGreaterThan(acceptedAfterSpoof);
    expect(later.trust.quarantined).toBe(0);
  });

  test('black-ice panic brake propagates through physics and the quarantine pipeline', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'swarm');
    const before = await snapshot(page);
    const beforeSpeed = before.vehicles[1].speedMps;
    await page.getByTestId('chaos-brake').click();

    await expect.poll(async () => (await snapshot(page)).hazards.some((hazard) => hazard.type === 'brake'), { timeout: 15_000 }).toBe(true);
    await page.waitForTimeout(1_600);
    const after = await snapshot(page);
    const afterSpeed = after.vehicles[1].speedMps;
    expect(afterSpeed).toBeLessThan(beforeSpeed - 3);
    expect(after.incidents.length).toBeGreaterThan(0);
    expect(after.incidents[0].kind).toBe('hard-brake');
    await expect(page.getByTestId('swarm-accepted')).not.toHaveText('0');

    await go(page, 'cockpit');
    await expect(page.getByTestId('hazard-item').first()).toContainText('PANIC BRAKE');
  });

  test('confirms a static pothole only after 2 distinct peer signers', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'swarm');
    await page.getByTestId('chaos-pothole').click();

    await expect.poll(async () => {
      const state = await snapshot(page);
      return state.hazards.some((hazard) => hazard.type === 'pothole' && hazard.quorum >= 2);
    }, { timeout: 15_000 }).toBe(true);
    const state = await snapshot(page);
    const pothole = state.hazards.find((hazard) => hazard.type === 'pothole');
    expect(pothole?.message).toContain('2/2');
    expect(state.trust.rejected).toBe(0);
    expect(state.trust.quarantined).toBe(0);
  });

  test('propagates a panic brake to a second tab over the real BroadcastChannel mesh', async ({ page, context }) => {
    const room = uniqueRoom();
    const errors = await boot(page, room);
    const peer = await context.newPage();
    const peerErrors = await boot(peer, room);

    await expect.poll(async () => (await snapshot(peer)).mesh.peers, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await snapshot(page)).mesh.peers, { timeout: 20_000 }).toBeGreaterThan(0);
    // Allow the six peer key announcements to arrive before firing.
    await peer.waitForTimeout(2_000);

    await go(page, 'swarm');
    await go(peer, 'cockpit');
    await page.getByTestId('chaos-brake').click();

    await expect(peer.getByTestId('hazard-item').first()).toContainText('PANIC BRAKE', { timeout: 15_000 });
    const peerState = await snapshot(peer);
    expect(peerState.hazards.some((hazard) => hazard.type === 'brake')).toBe(true);
    expect(peerState.mesh.peers).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(peerErrors).toEqual([]);
  });

  test('connects the strict read-only ELM327 emulator and streams verified PIDs', async ({ page }) => {
    const errors = await boot(page, uniqueRoom());
    await page.getByTestId('obd-open').click();
    await expect(page.getByTestId('obd-modal')).toBeVisible();
    await expect(page.getByTestId('obd-verified-badge')).toContainText('READ-ONLY');
    await page.getByTestId('obd-connect-emulator').click();

    await expect.poll(async () => {
      const state = await snapshot(page);
      return state.obd.values.find((value) => value.pid === '0C')?.value;
    }, { timeout: 20_000 }).not.toBeUndefined();
    await expect(page.getByTestId('obd-pid-0C')).not.toHaveText('—');
    await expect(page.getByTestId('obd-pid-table')).toContainText('Engine RPM');
    await expect(page.getByTestId('obd-dtc-list')).toContainText('P0133');
    const state = await snapshot(page);
    expect(state.obd.connected).toBe(true);
    expect(errors).toEqual([]);
  });

  test('routes through the CGNAT relay when the fallback is engaged', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'swarm');
    await page.getByTestId('chaos-relay').click();
    await expect.poll(async () => (await snapshot(page)).mesh.relayActive, { timeout: 20_000 }).toBe(true);
    await expect(page.getByTestId('relay-state')).toContainText('RELAY UP');
    const state = await snapshot(page);
    expect(state.mesh.path).toBe('relay');
  });

  test('preserves the circular recorder across view switches and freezes evidence', async ({ page }) => {
    await boot(page, uniqueRoom());
    await go(page, 'cockpit');
    await page.waitForTimeout(3_600);
    const before = (await snapshot(page)).recording;
    expect(before.active).toBe(true);
    expect(before.bufferedSeconds).toBeGreaterThan(0);

    await go(page, 'pill');
    await page.waitForTimeout(400);
    await go(page, 'convoy');
    await page.waitForTimeout(1_600);
    const after = (await snapshot(page)).recording;
    expect(after.active).toBe(true);
    expect(after.bufferedSeconds).toBeGreaterThanOrEqual(before.bufferedSeconds);

    await page.getByTestId('vault-capture').click();
    await expect(page.getByTestId('incident-row').first()).toBeVisible();
    const state = await snapshot(page);
    expect(state.incidents[0].telemetrySamples).toBeGreaterThan(0);
    expect(state.incidents[0].clipAvailable).toBe(true);
  });

  test('captures a BlackBox incident and exports a verifiable ZIP', async ({ page }) => {
    await boot(page, uniqueRoom());
    await page.waitForTimeout(1_500);
    await go(page, 'convoy');
    await page.getByTestId('vault-capture').click();
    await expect(page.getByTestId('incident-row').first()).toBeVisible();
    const state = await snapshot(page);
    expect(state.incidents.length).toBeGreaterThan(0);
    expect(state.incidents[0].telemetrySamples).toBeGreaterThan(0);

    const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
    await page.getByTestId('export-zip').first().click();
    const download = await downloadPromise;
    const path = await download.path();
    expect(path).not.toBeNull();
    const archive = unzipSync(new Uint8Array(readFileSync(path as string)));
    expect(Object.keys(archive)).toEqual(expect.arrayContaining(['manifest.json', 'telemetry.json', 'incident.md']));
    const manifest = JSON.parse(strFromU8(archive['manifest.json'])) as {
      app: string;
      incident: { id: string };
      signerId: string;
      privacy: string;
    };
    expect(manifest.app).toBe('GreenWave V2V');
    expect(manifest.incident.id).toContain('INC-');
    expect(manifest.privacy).toContain('Locally generated');
    expect(archive['telemetry.json'].byteLength).toBeGreaterThan(10);
  });

  test('does not claim RAM evidence for a metadata-restored incident after reload', async ({ page }) => {
    const room = uniqueRoom();
    await boot(page, room);
    await go(page, 'convoy');
    await page.getByTestId('vault-capture').click();
    await expect(page.getByTestId('incident-row').first()).toBeVisible();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-ready', 'true', { timeout: 45_000 });
    await go(page, 'convoy');
    await expect(page.getByTestId('incident-row').first()).toBeVisible();
    const state = await snapshot(page);
    expect(state.incidents[0].telemetrySamples).toBe(0);
    expect(state.incidents[0].clipAvailable).toBe(false);
    await expect(page.getByTestId('incident-row').first()).toContainText('SAMPLES 0');
  });

  test('keeps new-key admission open while an attacker floods announcements from one source', async ({ page }) => {    await boot(page, uniqueRoom());
    const result = await page.evaluate(async () => {
      const debug = (window as unknown as {
        __greenwaveDebug: {
          admission: {
            makeAnnouncement: () => Promise<Record<string, unknown>>;
            admit: (announcement: Record<string, unknown>, source: string) => Promise<boolean>;
            keyCount: () => number;
          };
        };
      }).__greenwaveDebug;
      const helper = debug.admission;
      const before = helper.keyCount();
      const first = await helper.makeAnnouncement();
      const firstAdmitted = await helper.admit(first, 'legit-source-1');
      const junk = Array.from({ length: 24 }, (_, index) => ({
        signerId: 900_000 + index,
        publicKey: 'AAAA',
        keyEpoch: Math.floor(Date.now() / 600_000),
        powNonce: 1,
        powBits: 13,
        label: 'junk',
        signature: 'AAAA',
      }));
      await Promise.all(junk.map((item) => helper.admit(item, 'attacker-source')));
      const second = await helper.makeAnnouncement();
      const secondAdmitted = await helper.admit(second, 'legit-source-2');
      return {
        before,
        firstAdmitted,
        secondAdmitted,
        after: helper.keyCount(),
      };
    });
    expect(result.firstAdmitted).toBe(true);
    expect(result.secondAdmitted).toBe(true);
    expect(result.after).toBeGreaterThanOrEqual(result.before + 2);
  });

  test.describe('live drive', () => {
    test.use({
      permissions: ['geolocation'],
      geolocation: { latitude: 45.5231, longitude: -122.6765, accuracy: 6 },
    });

    test('plans a real OSRM route, scores P2P hazards, and navigates with OSM speed limits', async ({
      page,
    }) => {
      const osrmRoute = {
        distance: 4200,
        duration: 480,
        geometry: {
          type: 'LineString',
          coordinates: [
            [-122.6765, 45.5231],
            [-122.67, 45.526],
            [-122.662, 45.533],
            [-122.657, 45.541],
            [-122.653, 45.548],
            [-122.6505, 45.555],
          ],
        },
        legs: [
          {
            distance: 4200,
            duration: 480,
            steps: [
              {
                distance: 900,
                duration: 100,
                name: 'SE Powell Blvd',
                maneuver: { type: 'depart', modifier: 'east', location: [-122.6765, 45.5231] },
              },
              {
                distance: 1400,
                duration: 160,
                name: 'SE 52nd Ave',
                maneuver: { type: 'turn', modifier: 'left', location: [-122.67, 45.526] },
              },
              {
                distance: 1300,
                duration: 150,
                name: 'SE Powell Blvd',
                maneuver: { type: 'turn', modifier: 'right', location: [-122.662, 45.541] },
              },
              {
                distance: 600,
                duration: 70,
                name: 'Powell Butte',
                maneuver: { type: 'turn', modifier: 'left', location: [-122.653, 45.548] },
              },
              {
                distance: 0,
                duration: 0,
                name: 'Powell Butte',
                maneuver: { type: 'arrive', location: [-122.6505, 45.555] },
              },
            ],
          },
        ],
      };
      await page.route('**/photon.komoot.io/**', (route) =>
        route.fulfill({
          json: {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {
                  osm_id: 101,
                  osm_type: 'W',
                  name: 'Powell Butte',
                  street: 'SE Powell Blvd',
                  city: 'Portland',
                  state: 'Oregon',
                  country: 'United States',
                  osm_value: 'peak',
                },
                geometry: { type: 'Point', coordinates: [-122.6505, 45.555] },
              },
            ],
          },
        }),
      );
      await page.route('**/router.project-osrm.org/**', (route) =>
        route.fulfill({
          json: {
            code: 'Ok',
            routes: [
              osrmRoute,
              {
                ...osrmRoute,
                distance: 4700,
                duration: 600,
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [-122.6765, 45.5231],
                    [-122.69, 45.53],
                    [-122.688, 45.546],
                    [-122.67, 45.554],
                    [-122.6505, 45.555],
                  ],
                },
              },
            ],
            waypoints: [],
          },
        }),
      );
      await page.route('**/overpass-api.de/**', (route) =>
        route.fulfill({
          json: {
            version: 0.6,
            elements: [
              {
                type: 'way',
                id: 987,
                center: { lat: 45.5232, lon: -122.6764 },
                tags: { highway: 'primary', maxspeed: '35 mph', name: 'SE Powell Blvd' },
              },
            ],
          },
        }),
      );

      const errors = await boot(page, uniqueRoom());
      await go(page, 'drive');
      await expect(page.getByTestId('drive-setup')).toBeVisible();
      await page.getByTestId('nav-search-open').click();
      await page.getByTestId('drive-search-input').fill('Powell Butte');
      await expect(page.getByTestId('drive-search-result').first()).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('drive-search-result').first().click();
      await expect(page.getByTestId('nav-route-summary')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('nav-route-option')).toHaveCount(2);

      const planned = await snapshot(page);
      expect(planned.nav.phase).toBe('preview');
      expect(planned.nav.route?.source).toBe('osrm');
      expect(planned.nav.route?.distanceM).toBe(4200);
      expect(planned.nav.routeOptions[0].recommended).toBe(true);

      await page.getByTestId('drive-consent').check();
      await page.getByTestId('drive-internet-mesh').uncheck();
      await page.getByTestId('drive-start').click();
      await expect(page.getByTestId('drive-hud')).toBeVisible({ timeout: 25_000 });
      await expect.poll(async () => (await snapshot(page)).nav.phase, { timeout: 20_000 }).toBe(
        'navigating',
      );
      await expect(page.getByTestId('nav-instruction')).toContainText('Turn left onto SE 52nd Ave');
      await expect(page.getByTestId('nav-distance')).toContainText('900');
      await expect(page.getByTestId('nav-eta')).not.toHaveText('—');

      // Simulate a moving fix so the OSM speed-limit lookup is allowed; GPS speed
      // in the emulator is 0 until coordinates move.
      await page.evaluate(() => {
        const debug = (window as unknown as {
          __greenwaveDebug?: {
            navigation: {
              updatePosition: (point: { lat: number; lon: number }, heading: number, speed: number) => void;
            };
          };
        }).__greenwaveDebug;
        debug?.navigation.updatePosition({ lat: 45.5233, lon: -122.6763 }, 90, 12);
      });
      await expect(page.getByTestId('nav-speed-limit')).toContainText('56', { timeout: 10_000 });
      await expect.poll(async () => (await snapshot(page)).nav.speedLimitSource).toBe('osm');

      const voiceBefore = (await snapshot(page)).nav.voiceEnabled;
      if ((await snapshot(page)).nav.voiceSupported) {
        await page.getByTestId('nav-voice-rail').click();
        await expect.poll(async () => (await snapshot(page)).nav.voiceEnabled).toBe(!voiceBefore);
        await page.getByTestId('nav-voice-rail').click();
      }

      await page.getByTestId('nav-camera').click();
      await expect(page.getByTestId('drive-camera-sheet')).toBeVisible();
      await page.getByTestId('drive-camera-close').click();
      await expect(page.getByTestId('drive-camera-sheet')).toHaveCount(0);

      await page.getByTestId('drive-end').click();
      await page.getByTestId('drive-end').click();
      await expect(page.getByTestId('drive-setup')).toBeVisible({ timeout: 15_000 });
      await expect.poll(async () => (await snapshot(page)).nav.parkedAt, { timeout: 15_000 }).not.toBeNull();
      await expect(page.getByTestId('drive-parked')).toContainText('SAVED');
      expect(errors).toEqual([]);
    });

    test('starts a real GPS Drive session, shares a hazard, and returns to the demo', async ({ page }) => {
      const errors = await boot(page, uniqueRoom());
      await go(page, 'drive');
      await expect(page.getByTestId('drive-setup')).toBeVisible();
      await page.getByTestId('drive-consent').check();
      await page.getByTestId('drive-internet-mesh').uncheck();
      await page.getByTestId('drive-start').click();
      await expect(page.getByTestId('drive-hud')).toBeVisible({ timeout: 25_000 });
      await expect.poll(async () => (await snapshot(page)).drive.active, { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => (await snapshot(page)).drive.lat, { timeout: 20_000 }).not.toBeNull();
      const active = await snapshot(page);
      expect(active.simRunning).toBe(false);
      expect(active.drive.geohash).not.toBe('');
      expect(active.drive.gpsPermission).toBe('granted');
      await expect(page.getByTestId('drive-speed')).toContainText('KM/H');

      await page.getByTestId('drive-report-pothole').click();
      await expect.poll(async () => (await snapshot(page)).drive.hazardsReported, { timeout: 10_000 }).toBeGreaterThan(0);
      const shared = await snapshot(page);
      expect(shared.hazards.some((hazard) => hazard.type === 'pothole')).toBe(true);

      await page.getByTestId('drive-end').click();
      await page.getByTestId('drive-end').click();
      await expect(page.getByTestId('drive-setup')).toBeVisible({ timeout: 15_000 });
      await expect.poll(async () => (await snapshot(page)).simRunning, { timeout: 15_000 }).toBe(true);
      expect(errors).toEqual([]);
    });
  });

  test('renders the 9:16 evidence clip locally', async ({ page }) => {
    test.setTimeout(90_000);
    await boot(page, uniqueRoom());
    await go(page, 'convoy');
    await page.getByTestId('vault-capture').click();
    await expect(page.getByTestId('incident-row').first()).toBeVisible();

    const downloadPromise = page.waitForEvent('download', { timeout: 35_000 });
    await page.getByTestId('export-vertical').first().click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('saved-my-car.webm');
    const path = await download.path();
    expect(path).not.toBeNull();
    const info = await stat(path as string);
    expect(info.size).toBeGreaterThan(1_000);
  });
});
