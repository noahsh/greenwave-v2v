/**
 * OSM speed-limit lookup tests: tag parsing, nearest-way selection, and the
 * memoised lookup path using an injected fake Overpass transport.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPEED_LIMIT_RADIUS_M,
  OVERPASS_ENDPOINT,
  SPEED_LIMIT_CACHE_TTL_MS,
  clearSpeedLimitCache,
  lookupSpeedLimit,
  parseMaxspeed,
  pickNearestWay,
} from '../src/nav/speedLimit';
import type { OverpassWay, SpeedLimitLookupOptions } from '../src/nav/speedLimit';
import { encodeGeohash, geohashBbox, haversineM } from '../src/core/geohash';
import type { NavPoint } from '../src/nav/types';

const POINT: NavPoint = { lat: 45.5231, lon: -122.6765 };

const way = (
  id: number,
  lat: number,
  lon: number,
  tags: Record<string, string>,
): OverpassWay => ({ id, center: { lat, lon }, tags });

const jsonResponse = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const fetchReturning = (payload: unknown): typeof fetch => async () => jsonResponse(payload);

test('parseMaxspeed converts units and resolves conservative implicit limits', () => {
  assert.equal(parseMaxspeed('50'), 50);
  assert.equal(parseMaxspeed(' 30 km/h '), 30);
  assert.equal(parseMaxspeed('30mph'), 48.3);
  assert.equal(parseMaxspeed('50 mph'), 80.5);
  assert.equal(parseMaxspeed('10 knots'), 18.5);
  assert.equal(parseMaxspeed('walk'), 5);
  assert.equal(parseMaxspeed('DE:urban'), 50);
  assert.equal(parseMaxspeed('fr:urban'), 50);
  assert.equal(parseMaxspeed('NL:urban'), 50);
  assert.equal(parseMaxspeed('RO:urban'), 50);
  assert.equal(parseMaxspeed('DE:zone30'), 30);

  assert.equal(parseMaxspeed('none'), null);
  assert.equal(parseMaxspeed('signals'), null);
  assert.equal(parseMaxspeed('variable'), null);
  assert.equal(parseMaxspeed('garbage'), null);
  assert.equal(parseMaxspeed(''), null);
  assert.equal(parseMaxspeed(undefined), null);
  assert.equal(parseMaxspeed('0'), null);
  assert.equal(parseMaxspeed('999'), null);
});

test('pickNearestWay selects the closest centre inside the radius', () => {
  const near = way(11, POINT.lat + 0.0002, POINT.lon, {
    highway: 'residential',
    maxspeed: '30',
  });
  const far = way(22, POINT.lat + 0.0009, POINT.lon, {
    highway: 'primary',
    maxspeed: '50',
  });

  const match = pickNearestWay([far, near], POINT, 100);
  assert.ok(match);
  assert.equal(match.way.id, 11);
  assert.ok(Math.abs(match.distanceM - haversineM(POINT, near.center)) < 1e-9);

  assert.equal(pickNearestWay([far], POINT, 20), null);
  assert.equal(pickNearestWay([far], POINT, DEFAULT_SPEED_LIMIT_RADIUS_M), null);
  assert.equal(pickNearestWay([], POINT), null);
});

test('lookupSpeedLimit queries Overpass, picks the nearest way and reports metadata', async () => {
  clearSpeedLimitCache();
  const near = way(101, POINT.lat + 0.0001, POINT.lon, {
    highway: 'residential',
    maxspeed: '25 mph',
    name: 'NE Alder St',
  });
  const far = way(202, POINT.lat + 0.0006, POINT.lon, {
    highway: 'primary',
    maxspeed: '50',
    name: 'E Burnside St',
  });
  let calls = 0;
  let requestUrl = '';
  let requestInit: RequestInit | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    calls += 1;
    requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requestInit = init;
    return jsonResponse({
      elements: [
        { type: 'way', id: near.id, center: near.center, tags: near.tags },
        { type: 'way', id: far.id, center: far.center, tags: far.tags },
        { type: 'node', id: 303, lat: POINT.lat, lon: POINT.lon, tags: {} },
      ],
    });
  };

  const result = await lookupSpeedLimit(POINT, { fetchImpl: fakeFetch });

  assert.equal(calls, 1);
  assert.equal(requestUrl, OVERPASS_ENDPOINT);
  assert.equal(requestInit?.method, 'POST');
  assert.equal(requestInit?.mode, 'cors');
  const body = new URLSearchParams(String(requestInit?.body));
  const query = body.get('data') ?? '';
  assert.match(query, /way\["highway"\]\["maxspeed"\]\(around:80,45\.5231000,-122\.6765000\)/);
  assert.match(query, /maxspeed:forward/);
  assert.match(query, /maxspeed:backward/);
  assert.match(query, /out tags center/);

  assert.equal(result.source, 'osm');
  assert.equal(result.limitKmh, 40.2);
  assert.equal(result.raw, '25 mph');
  assert.equal(result.wayId, 101);
  assert.equal(result.roadName, 'NE Alder St');
  assert.ok((result.distanceM ?? 0) > 0 && (result.distanceM ?? 0) < 80);
  assert.equal(result.error, undefined);
});

test('lookupSpeedLimit caches per geohash-7 cell for ten minutes and refreshes after TTL', async () => {
  clearSpeedLimitCache();
  const start = 10 * SPEED_LIMIT_CACHE_TTL_MS;
  let now = start;
  let limitTag = '30';
  let calls = 0;

  const fakeFetch: typeof fetch = async () => {
    calls += 1;
    return jsonResponse({
      elements: [
        {
          type: 'way',
          id: 7,
          center: { lat: POINT.lat, lon: POINT.lon },
          tags: { highway: 'primary', maxspeed: limitTag },
        },
      ],
    });
  };
  const options: SpeedLimitLookupOptions = { fetchImpl: fakeFetch, now: () => now };

  const first = await lookupSpeedLimit(POINT, options);
  assert.equal(first.source, 'osm');
  assert.equal(first.limitKmh, 30);
  assert.equal(calls, 1);

  limitTag = '50';
  now = start + 5 * 60_000;
  const cell = encodeGeohash(POINT.lat, POINT.lon, 7);
  const box = geohashBbox(cell);
  const nearby = { lat: (POINT.lat + box.latMax) / 2, lon: POINT.lon };
  assert.equal(encodeGeohash(nearby.lat, nearby.lon, 7), cell);
  const second = await lookupSpeedLimit(nearby, options);
  assert.equal(second.source, 'cached');
  assert.equal(second.limitKmh, 30);
  assert.equal(calls, 1);

  now = start + SPEED_LIMIT_CACHE_TTL_MS;
  const third = await lookupSpeedLimit(POINT, options);
  assert.equal(third.source, 'osm');
  assert.equal(third.limitKmh, 50);
  assert.equal(calls, 2);

  clearSpeedLimitCache();
  const fourth = await lookupSpeedLimit(POINT, options);
  assert.equal(fourth.source, 'osm');
  assert.equal(fourth.limitKmh, 50);
  assert.equal(calls, 3);
});

test('lookupSpeedLimit returns unavailable instead of throwing on transport, HTTP and payload failures', async () => {
  clearSpeedLimitCache();
  const offline: typeof fetch = async () => {
    throw new TypeError('network down');
  };
  const offlineResult = await lookupSpeedLimit(POINT, { fetchImpl: offline });
  assert.equal(offlineResult.source, 'unavailable');
  assert.equal(offlineResult.limitKmh, null);
  assert.match(offlineResult.error ?? '', /network down/);

  const limited: typeof fetch = async () => jsonResponse({}, 429);
  const httpResult = await lookupSpeedLimit(POINT, { fetchImpl: limited });
  assert.equal(httpResult.source, 'unavailable');
  assert.match(httpResult.error ?? '', /429/);

  const malformed: typeof fetch = async () => new Response('<html>oops</html>', { status: 200 });
  const malformedResult = await lookupSpeedLimit(POINT, { fetchImpl: malformed });
  assert.equal(malformedResult.source, 'unavailable');
  assert.match(malformedResult.error ?? '', /invalid Overpass JSON/);

  const empty = fetchReturning({ elements: [] });
  const emptyResult = await lookupSpeedLimit(POINT, { fetchImpl: empty });
  assert.equal(emptyResult.source, 'unavailable');
  assert.match(emptyResult.error ?? '', /within 80 m/);
});

test('lookupSpeedLimit uses directional maxspeed and preserves unparseable tags', async () => {
  clearSpeedLimitCache();
  const directional = fetchReturning({
    elements: [
      {
        type: 'way',
        id: 55,
        center: POINT,
        tags: { highway: 'primary', 'maxspeed:forward': '30' },
      },
    ],
  });
  const result = await lookupSpeedLimit(POINT, { fetchImpl: directional });
  assert.equal(result.source, 'osm');
  assert.equal(result.limitKmh, 30);
  assert.equal(result.raw, '30');
  assert.equal(result.wayId, 55);

  clearSpeedLimitCache();
  const signals = fetchReturning({
    elements: [
      {
        type: 'way',
        id: 56,
        center: POINT,
        tags: { highway: 'primary', maxspeed: 'signals' },
      },
    ],
  });
  const unknown = await lookupSpeedLimit(POINT, { fetchImpl: signals });
  assert.equal(unknown.source, 'osm');
  assert.equal(unknown.limitKmh, null);
  assert.equal(unknown.raw, 'signals');
  assert.equal(unknown.wayId, 56);
});

test('lookupSpeedLimit honours an already-aborted signal without calling the network', async () => {
  clearSpeedLimitCache();
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls += 1;
    return jsonResponse({ elements: [] });
  };
  const controller = new AbortController();
  controller.abort();

  const result = await lookupSpeedLimit(POINT, {
    fetchImpl: fakeFetch,
    signal: controller.signal,
  });

  assert.equal(calls, 0);
  assert.equal(result.source, 'unavailable');
  assert.equal(result.error, 'aborted');
});
