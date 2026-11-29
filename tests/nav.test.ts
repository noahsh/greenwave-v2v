/**
 * Navigation core tests: OSRM parsing, offline fallback routing, route projection, announcement
 * buckets and the offline direct-coordinate geocoder. Photon is never contacted live.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fallbackRoute,
  formatDuration,
  formatNavDistance,
  maneuverInstruction,
  parseOsrmRoute,
  projectOnRoute,
  routeVoiceInstruction,
  shouldAnnounce,
} from '../src/nav/routeEngine';
import { searchPlaces } from '../src/nav/geocoder';
import { haversineM } from '../src/core/geohash';
import type { NavPoint, NavRoute, RouteStep } from '../src/nav/types';

const ORIGIN: NavPoint = { lat: 37.7749, lon: -122.42 };
const DESTINATION: NavPoint = { lat: 37.78, lon: -122.4 };

const near = (actual: number, expected: number, epsilon: number, label: string): void => {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${label}: ${actual} is not within ${epsilon} of ${expected}`,
  );
};

const OSRM_FIXTURE = {
  code: 'Ok',
  routes: [
    {
      distance: 2330,
      duration: 240,
      geometry: {
        type: 'LineString',
        coordinates: [
          [-122.42, 37.7749],
          [-122.415, 37.7749],
          [-122.41, 37.7749],
          [-122.41, 37.77745],
          [-122.41, 37.78],
          [-122.405, 37.78],
          [-122.4, 37.78],
        ],
      },
      legs: [
        {
          distance: 2330,
          duration: 240,
          steps: [
            {
              distance: 880,
              duration: 90,
              name: 'Mission Street',
              maneuver: { type: 'depart', modifier: 'east', location: [-122.42, 37.7749] },
            },
            {
              distance: 570,
              duration: 70,
              name: 'Embarcadero',
              maneuver: { type: 'turn', modifier: 'left', location: [-122.41, 37.7749] },
            },
            {
              distance: 880,
              duration: 80,
              name: 'Market Street',
              maneuver: { type: 'turn', modifier: 'right', location: [-122.41, 37.78] },
            },
            {
              distance: 0,
              duration: 0,
              name: 'Ferry Building',
              maneuver: { type: 'arrive', location: [-122.4, 37.78] },
            },
          ],
        },
      ],
    },
  ],
  waypoints: [],
};

const buildRoute = (): NavRoute => parseOsrmRoute(OSRM_FIXTURE, ORIGIN, DESTINATION);

test('parseOsrmRoute: geometry, cumulative step starts, instructions and summary', () => {
  const route = buildRoute();
  assert.equal(route.source, 'osrm');
  assert.equal(route.distanceM, 2330);
  assert.equal(route.durationS, 240);
  assert.equal(route.geometry.length, 7);
  assert.deepEqual(route.origin, ORIGIN);
  assert.deepEqual(route.destination, DESTINATION);
  assert.equal(route.steps.length, 4);

  assert.deepEqual(
    route.steps.map((step) => step.startDistanceM),
    [0, 880, 1450, 2330],
  );
  assert.deepEqual(
    route.steps.map((step) => step.distanceM),
    [880, 570, 880, 0],
  );
  assert.deepEqual(
    route.steps.map((step) => step.maneuver.type),
    ['depart', 'turn', 'turn', 'arrive'],
  );
  assert.deepEqual(
    route.steps.map((step) => step.maneuver.modifier),
    ['east', 'left', 'right', undefined],
  );
  assert.equal(route.steps[0].instruction, 'Head east on Mission Street');
  assert.equal(route.steps[1].instruction, 'Turn left onto Embarcadero');
  assert.equal(route.steps[2].instruction, 'Turn right onto Market Street');
  assert.equal(route.steps[3].arrival, true);
  assert.match(route.steps[3].instruction, /arrived/i);
  assert.deepEqual(route.steps[3].location, DESTINATION);
  assert.equal(route.summary, '2.3 km · 4 min');
  assert.equal(new Set(route.steps.map((step) => step.id)).size, 4);
});

test('projectOnRoute: start, mid-route, turn, off-route and destination snapping', () => {
  const route = buildRoute();

  const start = projectOnRoute(ORIGIN, route);
  near(start.alongM, 0, 0.5, 'start along');
  near(start.offRouteM, 0, 0.5, 'start off-route');
  near(start.remainingM, 2330, 1, 'start remaining');
  near(start.distanceToNextM, 880, 1, 'start distance to turn');
  assert.equal(start.nextStep?.instruction, 'Turn left onto Embarcadero');
  assert.equal(start.arrived, false);
  assert.ok(start.progress >= 0 && start.progress < 0.01);
  assert.ok(start.etaAt >= Date.now());

  const mid = projectOnRoute({ lat: 37.7749, lon: -122.415 }, route);
  near(mid.alongM, 440, 6, 'mid along');
  near(mid.offRouteM, 0, 0.5, 'mid off-route');
  assert.ok(mid.distanceToNextM > 425 && mid.distanceToNextM < 455, `mid next ${mid.distanceToNextM}`);
  assert.equal(mid.nextStep?.maneuver.modifier, 'left');

  const midNorth = projectOnRoute({ lat: 37.77745, lon: -122.41 }, route);
  near(midNorth.offRouteM, 0, 1, 'north leg off-route');
  assert.ok(midNorth.alongM > 1140 && midNorth.alongM < 1190, `north along ${midNorth.alongM}`);
  assert.ok(
    midNorth.distanceToNextM > 265 && midNorth.distanceToNextM < 300,
    `north next ${midNorth.distanceToNextM}`,
  );
  assert.equal(midNorth.nextStep?.instruction, 'Turn right onto Market Street');

  const atTurn = projectOnRoute({ lat: 37.7749, lon: -122.41 }, route);
  near(atTurn.offRouteM, 0, 0.5, 'turn off-route');
  assert.ok(atTurn.distanceToNextM < 5, `turn next ${atTurn.distanceToNextM}`);
  assert.equal(atTurn.nextStep?.instruction, 'Turn left onto Embarcadero');

  const approachingTurn = projectOnRoute({ lat: 37.77499, lon: -122.4102 }, route);
  assert.ok(approachingTurn.offRouteM > 8 && approachingTurn.offRouteM < 13, `approach off ${approachingTurn.offRouteM}`);
  assert.ok(approachingTurn.distanceToNextM > 10 && approachingTurn.distanceToNextM < 30, `approach next ${approachingTurn.distanceToNextM}`);
  assert.equal(approachingTurn.nextStep?.instruction, 'Turn left onto Embarcadero');

  const offRoute = projectOnRoute({ lat: 37.7758, lon: -122.415 }, route);
  assert.ok(offRoute.offRouteM > 95 && offRoute.offRouteM < 105, `off-route ${offRoute.offRouteM}`);
  near(offRoute.alongM, 440, 8, 'off-route along');
  assert.ok(offRoute.distanceToNextM > 425 && offRoute.distanceToNextM < 460);
  assert.equal(offRoute.arrived, false);

  const destination = projectOnRoute(DESTINATION, route);
  near(destination.alongM, 2324, 6, 'destination along');
  near(destination.offRouteM, 0, 1, 'destination off-route');
  near(destination.remainingM, 0, 0.5, 'destination remaining');
  near(destination.progress, 1, 1e-9, 'destination progress');
  assert.equal(destination.arrived, true);
  assert.equal(destination.nextStep?.arrival, true);
  assert.equal(destination.distanceToNextM, 0);

  const pastDestination = projectOnRoute({ lat: 37.78, lon: -122.399 }, route);
  assert.equal(pastDestination.arrived, true);
  near(pastDestination.remainingM, 0, 0.5, 'past remaining');
  near(pastDestination.progress, 1, 1e-9, 'past progress');
});

test('fallbackRoute: geodesic geometry, inflated distance, cruise duration and projection', () => {
  const origin: NavPoint = { lat: 45.5231, lon: -122.6765 };
  const destination: NavPoint = { lat: 45.5331, lon: -122.6665 };
  const straight = haversineM(origin, destination);
  const route = fallbackRoute(origin, destination);

  assert.equal(route.source, 'fallback');
  assert.equal(route.geometry.length, 2);
  assert.deepEqual(route.geometry[0], [origin.lon, origin.lat]);
  assert.deepEqual(route.geometry[1], [destination.lon, destination.lat]);
  near(route.distanceM, straight * 1.25, 0.5, 'fallback distance');
  near(route.durationS, route.distanceM / (50 / 3.6), 1e-6, 'fallback duration');
  assert.equal(route.steps.length, 2);
  assert.equal(route.steps[0].maneuver.type, 'depart');
  assert.equal(route.steps[0].instruction, 'Start navigation');
  assert.equal(route.steps[1].arrival, true);
  assert.equal(route.steps[1].startDistanceM, route.distanceM);
  assert.equal(route.summary, `${formatNavDistance(route.distanceM)} · ${formatDuration(route.durationS)}`);

  const midpoint: NavPoint = {
    lat: (origin.lat + destination.lat) / 2,
    lon: (origin.lon + destination.lon) / 2,
  };
  const progress = projectOnRoute(midpoint, route);
  near(progress.alongM, straight / 2, 2, 'fallback mid along');
  near(progress.offRouteM, 0, 1, 'fallback mid off-route');
  near(progress.progress, 0.5, 0.003, 'fallback mid progress');
  near(progress.distanceToNextM, route.distanceM / 2, 2, 'fallback mid next');
  assert.equal(progress.nextStep?.arrival, true);
  assert.equal(progress.arrived, false);
});

test('fallbackRoute: zero-length and projection edge cases degrade without throwing', () => {
  const origin: NavPoint = { lat: 45.5231, lon: -122.6765 };
  const same = fallbackRoute(origin, origin);
  assert.equal(same.distanceM, 0);
  assert.equal(same.durationS, 0);
  const sameProgress = projectOnRoute(origin, same);
  assert.equal(sameProgress.arrived, true);
  assert.equal(sameProgress.remainingM, 0);
  assert.equal(sameProgress.remainingS, 0);
  assert.equal(sameProgress.progress, 1);
  assert.equal(sameProgress.offRouteM, 0);

  const base = fallbackRoute(origin, { lat: 45.5331, lon: -122.6665 });
  const empty: NavRoute = { ...base, geometry: [], distanceM: 1000, durationS: 100 };
  const emptyProgress = projectOnRoute(origin, empty);
  assert.equal(emptyProgress.alongM, 0);
  assert.equal(emptyProgress.remainingM, 1000);
  assert.equal(emptyProgress.remainingS, 100);
  assert.equal(emptyProgress.offRouteM, 0);
  assert.equal(emptyProgress.arrived, false);

  const onePoint: NavRoute = { ...base, geometry: [[origin.lon, origin.lat]], distanceM: 500, durationS: 60 };
  const onePointProgress = projectOnRoute(origin, onePoint);
  assert.equal(onePointProgress.alongM, 0);
  assert.equal(onePointProgress.remainingM, 500);
  assert.equal(onePointProgress.offRouteM, 0);
  assert.equal(onePointProgress.arrived, false);

  assert.throws(() => projectOnRoute({ lat: Number.NaN, lon: 0 }, base), /finite NavPoint/);
});

test('parseOsrmRoute: missing legs are synthesized and malformed payloads throw', () => {
  const noLegs = parseOsrmRoute(
    {
      routes: [
        {
          distance: 1500,
          duration: 120,
          geometry: {
            coordinates: [
              [-122.42, 37.7749],
              [-122.405, 37.7749],
              [-122.4, 37.78],
            ],
          },
        },
      ],
    },
    ORIGIN,
    DESTINATION,
  );
  assert.equal(noLegs.source, 'osrm');
  assert.equal(noLegs.steps.length, 2);
  assert.equal(noLegs.steps[0].maneuver.type, 'depart');
  assert.equal(noLegs.steps[0].distanceM, 1500);
  assert.equal(noLegs.steps[1].arrival, true);
  assert.equal(noLegs.steps[1].startDistanceM, 1500);
  assert.deepEqual(noLegs.steps[1].location, DESTINATION);
  assert.equal(noLegs.summary, '1.5 km · 2 min');

  const noTotals = parseOsrmRoute(
    {
      routes: [
        {
          geometry: {
            coordinates: [
              [-122.42, 37.7749],
              [-122.411, 37.7749],
            ],
          },
        },
      ],
    },
    ORIGIN,
    { lat: 37.7749, lon: -122.411 },
  );
  assert.ok(noTotals.distanceM > 700 && noTotals.distanceM < 900, `derived ${noTotals.distanceM}`);
  assert.ok(noTotals.durationS > 50 && noTotals.durationS < 70, `derived ${noTotals.durationS}`);
  assert.ok(!noTotals.summary.includes('NaN'));

  assert.throws(() => parseOsrmRoute(null, ORIGIN, DESTINATION), /OSRM/);
  assert.throws(() => parseOsrmRoute({}, ORIGIN, DESTINATION), /routes/);
  assert.throws(() => parseOsrmRoute({ routes: [] }, ORIGIN, DESTINATION), /routes/);
  assert.throws(
    () => parseOsrmRoute({ routes: [{ geometry: { coordinates: [] } }] }, ORIGIN, DESTINATION),
    /geometry/,
  );
  assert.throws(
    () =>
      parseOsrmRoute(
        { routes: [{ geometry: { coordinates: [[-122.42, 37.7749]] } }] },
        ORIGIN,
        DESTINATION,
      ),
    /geometry/,
  );
});

test('formatters and maneuver instructions cover the OSRM maneuver vocabulary', () => {
  assert.equal(formatNavDistance(850), '850 m');
  assert.equal(formatNavDistance(12400), '12.4 km');
  assert.equal(formatNavDistance(1000), '1.0 km');
  assert.equal(formatNavDistance(150000), '150 km');
  assert.equal(formatNavDistance(0), '0 m');
  assert.equal(formatNavDistance(Number.NaN), '0 m');

  assert.equal(formatDuration(45), '45 s');
  assert.equal(formatDuration(1080), '18 min');
  assert.equal(formatDuration(5400), '1 h 30 min');
  assert.equal(formatDuration(3600), '1 h 00 min');
  assert.equal(formatDuration(0), '0 min');

  assert.equal(maneuverInstruction('turn', 'left', 'Main St'), 'Turn left onto Main St');
  assert.equal(maneuverInstruction('turn', 'slight right', 'Oak Ave'), 'Turn slight right onto Oak Ave');
  assert.equal(maneuverInstruction('turn', 'sharp left'), 'Turn sharp left');
  assert.equal(maneuverInstruction('uturn', undefined, 'Market St'), 'Make a U-turn onto Market St');
  assert.equal(maneuverInstruction('depart', 'north', 'I-5'), 'Head north on I-5');
  assert.equal(maneuverInstruction('depart'), 'Start navigation');
  assert.equal(maneuverInstruction('merge', 'left', 'I-80'), 'Merge left onto I-80');
  assert.equal(maneuverInstruction('off ramp', 'right', 'US-101'), 'Take the exit on the right onto US-101');
  assert.equal(maneuverInstruction('on ramp', 'right', 'US-101'), 'Take the ramp on the right onto US-101');
  assert.equal(maneuverInstruction('fork', 'slight left', 'I-5'), 'Keep left at the fork toward I-5');
  assert.equal(maneuverInstruction('continue', 'straight', 'Mission St'), 'Continue straight on Mission St');
  assert.equal(
    maneuverInstruction('end of road', 'right', 'Market St'),
    'At the end of the road, turn right onto Market St',
  );
  assert.equal(
    maneuverInstruction('roundabout', undefined, 'Main St'),
    'Enter the roundabout and continue onto Main St',
  );
  assert.equal(maneuverInstruction('arrive'), 'You have arrived at your destination');
  assert.equal(maneuverInstruction('something unknown', undefined, 'Elm St'), 'Continue on Elm St');
});

test('routeVoiceInstruction expands abbreviations and handles arrival', () => {
  const turn: RouteStep = {
    id: 'turn',
    instruction: 'Turn left onto Main St',
    name: 'Main St',
    distanceM: 120,
    durationS: 12,
    maneuver: { type: 'turn', modifier: 'left' },
    location: ORIGIN,
    startDistanceM: 0,
    arrival: false,
  };
  assert.equal(routeVoiceInstruction(turn), 'Turn left onto Main Street');

  const arrival: RouteStep = {
    ...turn,
    id: 'arrival',
    instruction: 'Turn left onto Main St',
    maneuver: { type: 'arrive' },
    arrival: true,
  };
  assert.equal(routeVoiceInstruction(arrival), 'You have arrived at your destination');

  const emptyInstruction: RouteStep = {
    ...turn,
    id: 'empty',
    instruction: '',
    name: 'Oak Ave',
    maneuver: { type: 'turn', modifier: 'right' },
  };
  assert.equal(routeVoiceInstruction(emptyInstruction), 'Turn right onto Oak Avenue');
});

test('shouldAnnounce fires once per step and 600/200/50 m band', () => {
  const route = buildRoute();
  const turn = route.steps[1];
  const announced = new Set<string>();

  assert.deepEqual(shouldAnnounce(turn, 1000, announced, 'navigating'), {
    announce: false,
    distanceBucket: 0,
  });
  assert.equal(announced.size, 0);

  assert.deepEqual(shouldAnnounce(turn, 590, announced, 'navigating'), {
    announce: true,
    distanceBucket: 600,
  });
  assert.deepEqual(shouldAnnounce(turn, 580, announced, 'navigating'), {
    announce: false,
    distanceBucket: 600,
  });
  assert.deepEqual(shouldAnnounce(turn, 210, announced, 'navigating'), {
    announce: false,
    distanceBucket: 600,
  });
  assert.deepEqual(shouldAnnounce(turn, 190, announced, 'navigating'), {
    announce: true,
    distanceBucket: 200,
  });
  assert.deepEqual(shouldAnnounce(turn, 200, announced, 'navigating'), {
    announce: false,
    distanceBucket: 200,
  });
  assert.deepEqual(shouldAnnounce(turn, 45, announced, 'navigating'), {
    announce: true,
    distanceBucket: 50,
  });
  assert.deepEqual(shouldAnnounce(turn, 40, announced, 'navigating'), {
    announce: false,
    distanceBucket: 50,
  });
  assert.deepEqual([...announced], [
    `${turn.id}:600`,
    `${turn.id}:200`,
    `${turn.id}:50`,
  ]);

  const nextTurn = route.steps[2];
  assert.deepEqual(shouldAnnounce(nextTurn, 45, announced, 'navigating'), {
    announce: true,
    distanceBucket: 50,
  });
  assert.deepEqual(shouldAnnounce(route.steps[0], 10, announced, 'navigating'), {
    announce: false,
    distanceBucket: 0,
  });
  assert.deepEqual(shouldAnnounce(nextTurn, 10, announced, 'preview'), {
    announce: false,
    distanceBucket: 0,
  });
  assert.deepEqual(shouldAnnounce(nextTurn, Number.NaN, announced, 'navigating'), {
    announce: false,
    distanceBucket: 0,
  });
  assert.deepEqual(shouldAnnounce(null, 10, announced, 'navigating'), {
    announce: false,
    distanceBucket: 0,
  });
});

const withFetch = async <T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> => {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
};

const failingFetch = (() => {
  throw new TypeError('network disabled in this test');
}) as typeof fetch;

test('geocoder: direct coordinates resolve offline as a pinned location', async () => {
  let calls = 0;
  const countingFetch = (async () => {
    calls++;
    throw new TypeError('network disabled in this test');
  }) as typeof fetch;

  await withFetch(countingFetch, async () => {
    const nearPoint: NavPoint = { lat: 37.78, lon: -122.42 };
    const results = await searchPlaces('  37.7749, -122.4194  ', nearPoint);
    assert.equal(results.length, 1);
    const pin = results[0];
    assert.equal(pin.name, 'Pinned location');
    assert.match(pin.label, /^Pinned location/);
    assert.equal(pin.kind, 'pin');
    assert.equal(pin.lat, 37.7749);
    assert.equal(pin.lon, -122.4194);
    assert.equal(
      pin.distanceM,
      Math.round(haversineM(nearPoint, { lat: 37.7749, lon: -122.4194 })),
    );

    const noNear = await searchPlaces('37.7749 -122.4194');
    assert.equal(noNear.length, 1);
    assert.equal(noNear[0].label, 'Pinned location');
    assert.equal(noNear[0].distanceM, undefined);

    const empty = await searchPlaces('   ');
    assert.deepEqual(empty, []);
  });
  assert.equal(calls, 0);

  await withFetch(failingFetch, async () => {
    await assert.rejects(searchPlaces('91, 0'), /latitude/);
    await assert.rejects(searchPlaces('10, 200'), /longitude/);
  });
});

test('geocoder: HTTP and network failures reject instead of returning an empty success', async () => {
  const httpFailure = (async () => ({
    ok: false,
    status: 503,
    statusText: 'Service Unavailable',
  })) as unknown as typeof fetch;

  await withFetch(httpFailure, async () => {
    await assert.rejects(searchPlaces('coffee'), /Photon geocoder HTTP 503 Service Unavailable/);
  });

  const networkFailure = (async () => {
    throw new TypeError('network down');
  }) as typeof fetch;

  await withFetch(networkFailure, async () => {
    await assert.rejects(searchPlaces('coffee'), /Photon geocoder request failed: network down/);
  });

  const badPayload = (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ unexpected: true }),
  })) as unknown as typeof fetch;

  await withFetch(badPayload, async () => {
    await assert.rejects(searchPlaces('coffee'), /unexpected payload/);
  });
});

test('geocoder: Photon payload labels, OSM ids, distance bias and de-duplication', async () => {
  const payload = {
    features: [
      {
        geometry: { type: 'Point', coordinates: [-122.4194, 37.7749] },
        properties: {
          osm_id: 123,
          osm_type: 'N',
          name: 'Ferry Building',
          street: 'The Embarcadero',
          housenumber: '1',
          city: 'San Francisco',
          state: 'California',
          country: 'United States',
          osm_value: 'attraction',
        },
      },
      {
        geometry: { type: 'Point', coordinates: [-122.4194, 37.7749] },
        properties: {
          osm_id: 123,
          osm_type: 'N',
          name: 'Ferry Building',
          city: 'San Francisco',
          state: 'California',
          country: 'United States',
        },
      },
      {
        geometry: { type: 'Point', coordinates: [-122.4, 37.78] },
        properties: {
          osm_id: 456,
          osm_type: 'W',
          street: 'Market Street',
          housenumber: '100',
          city: 'San Francisco',
          state: 'California',
          country: 'United States',
          osm_value: 'house',
        },
      },
    ],
  };

  let requested = '';
  const stub = (async (input: RequestInfo | URL) => {
    requested = String(input);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => payload,
    } as unknown as Response;
  }) as typeof fetch;

  const nearPoint: NavPoint = { lat: 37.79, lon: -122.39 };
  const results = await withFetch(stub, () => searchPlaces('ferry building', nearPoint));

  const url = new URL(requested);
  assert.equal(`${url.origin}${url.pathname}`, 'https://photon.komoot.io/api/');
  assert.equal(url.searchParams.get('q'), 'ferry building');
  assert.equal(url.searchParams.get('limit'), '6');
  assert.equal(url.searchParams.get('lang'), 'en');
  assert.equal(url.searchParams.get('lat'), '37.790000');
  assert.equal(url.searchParams.get('lon'), '-122.390000');

  assert.equal(results.length, 2);
  assert.equal(results[0].id, 'osm:node:123');
  assert.equal(results[0].kind, 'attraction');
  assert.equal(results[0].name, 'Ferry Building');
  assert.match(results[0].label, /^Ferry Building/);
  assert.match(results[0].label, /1 The Embarcadero/);
  assert.match(results[0].label, /San Francisco/);
  assert.match(results[0].label, /United States/);
  assert.ok((results[0].distanceM ?? 0) > 0);

  assert.equal(results[1].id, 'osm:way:456');
  assert.equal(results[1].kind, 'house');
  assert.match(results[1].label, /^100 Market Street/);
  assert.match(results[1].label, /San Francisco/);
  assert.ok((results[1].distanceM ?? 0) > 0);
});
