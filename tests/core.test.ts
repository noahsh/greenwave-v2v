/**
 * Core math/security tests. These run in Node with the WebCrypto global and cover
 * the invariants that E2E cannot see directly: packet layout, CRC, signature and
 * freshness ordering, quorum windows, IMU vertical shocks, GLOSA limits and OBD parsing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  crc32,
  decodePayload,
  encodePayload,
  makePacket,
  signPacket,
  verifyFrame,
  PAYLOAD_BYTES,
  FRAME_BYTES,
} from '../src/core/packetCodec';
import {
  IdentityManager,
  announcementPayload,
  bytesToBase64,
  verifyAnnouncement,
} from '../src/core/cryptoIdentity';
import { encodeGeohash, geohashBbox, geohashNeighbors, geohashToBits30, bits30ToGeohash } from '../src/core/geohash';
import { KinematicTrustEngine } from '../src/core/kinematicTrust';
import { MotionPipeline } from '../src/core/kalmanMotion';
import { GlosaEngine } from '../src/core/glosaEngine';
import {
  assertReadOnlyCommand,
  parseDtcResponse,
  parsePidResponse,
} from '../src/hardware/obdBluetooth';
import type { V2VPacket } from '../src/core/types';

const near = (a: number, b: number, epsilon = 1e-9): void => {
  assert.ok(Math.abs(a - b) <= epsilon, `${a} != ${b}`);
};

const basePacket = (partial: Partial<V2VPacket> = {}): V2VPacket =>
  makePacket({
    type: 'heartbeat',
    timestampMs: Date.now(),
    lat: 45.5231,
    lon: -122.6765,
    speedMps: 24.8,
    headingDeg: 34,
    accelZMg: 1000,
    confidencePct: 95,
    ...partial,
  });

test('packet codec: CRC vector, 64-byte payload, 128-byte signed frame and round-trip', async () => {
  const crcInput = new TextEncoder().encode('123456789');
  assert.equal(crc32(crcInput), 0xcbf43926);

  const manager = new IdentityManager({ powBits: 13 });
  await manager.init();
  const { frame } = await signPacket(basePacket({ type: 'brake', severity: 90 }), manager);
  assert.equal(frame.length, FRAME_BYTES);
  assert.equal(frame.length - PAYLOAD_BYTES, 64);
  const decoded = decodePayload(frame.subarray(0, PAYLOAD_BYTES));
  assert.equal(decoded.ok, true);
  assert.equal(decoded.packet?.type, 'brake');
  assert.equal(decoded.packet?.severity, 90);
  near(decoded.packet?.lat ?? 0, 45.5231, 1e-7);
  assert.equal(decoded.packet?.accelZMg, 1000);

  const payload = encodePayload(basePacket());
  assert.equal(payload.byteLength, 64);
  assert.equal(decodePayload(payload).packet?.signerId, 0);
  manager.dispose();
});

test('verifyFrame: signature is checked before freshness; forged frames cannot blame a signer', async () => {
  const manager = new IdentityManager({ powBits: 13 });
  await manager.init();
  const announcement = await manager.signedAnnouncement('test-car');
  const resolve = (id: number) => (id === announcement.signerId ? announcement : undefined);

  const future = await signPacket(basePacket({ timestampMs: Date.now() + 5_000 }), manager);
  const futureResult = await verifyFrame(future.frame, resolve, Date.now());
  assert.equal(futureResult.ok, false);
  assert.equal(futureResult.stale, true);
  assert.equal(futureResult.signatureValid, true);
  assert.match(futureResult.reason, /future/);

  const stale = await signPacket(basePacket({ timestampMs: Date.now() - 9_000 }), manager);
  const staleResult = await verifyFrame(stale.frame, resolve, Date.now());
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.signatureValid, true);
  assert.match(staleResult.reason, /stale/);

  const tampered = new Uint8Array(stale.frame);
  tampered[FRAME_BYTES - 1] ^= 0xff;
  const tamperedResult = await verifyFrame(tampered, resolve, Date.now());
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.signatureValid, false);

  // Unauthenticated failure must never quarantine the claimed signer.
  const trust = new KinematicTrustEngine();
  trust.noteCryptoFailure(announcement.signerId, 'ECDSA verification failed');
  assert.equal(trust.getStats().invalidFrames, 1);
  assert.equal(trust.getStats().quarantined, 0);
  const verdict = trust.ingest(
    basePacket({
      signerId: announcement.signerId,
      keyEpoch: manager.current?.keyEpoch ?? 0,
      powNonce: manager.current?.powNonce ?? 1,
      timestampMs: Date.now(),
      seq: 1,
    }),
  );
  assert.equal(verdict.accepted, true);
  manager.dispose();
});

test('announcement: PoW floor, proof-of-possession and future-epoch downgrade rejection', async () => {
  const weak = new IdentityManager({ powBits: 1 });
  await weak.init();
  const weakAnnouncement = await weak.signedAnnouncement('sybil');
  assert.equal(await verifyAnnouncement(weakAnnouncement), false);
  weak.dispose();

  const strong = new IdentityManager({ powBits: 13 });
  await strong.init();
  const announcement = await strong.signedAnnouncement('honest');
  assert.equal(await verifyAnnouncement(announcement), true);

  const unsigned = { ...announcement, signature: '' };
  assert.equal(await verifyAnnouncement(unsigned), false);

  const fakeEpoch = Math.floor(Date.now() / 600_000) + 1;
  const forgedBase = {
    ...announcement,
    keyEpoch: fakeEpoch,
    signature: '',
  };
  const forgedSig = await strong.sign(announcementPayload(forgedBase));
  const future = { ...forgedBase, signature: bytesToBase64(forgedSig) };
  // Even a proof signed by the real key holder cannot claim a future epoch.
  assert.equal(await verifyAnnouncement(future), false);
  strong.dispose();
});

test('kinematic trust: non-monotonic timestamp, teleport and first-contact brake are rejected', () => {
  const trust = new KinematicTrustEngine();
  const t = Date.now() - 100;
  const a = basePacket({
    signerId: 111,
    timestampMs: t,
    seq: 1,
    lat: 45.5,
    lon: -122.6,
    speedMps: 20,
  });
  assert.equal(trust.ingest(a, t + 10).accepted, true);

  const backwards = basePacket({
    signerId: 111,
    timestampMs: t - 1,
    seq: 2,
    lat: 45.5001,
    lon: -122.6001,
    speedMps: 20,
  });
  const backVerdict = trust.ingest(backwards, t + 20);
  assert.equal(backVerdict.accepted, false);
  assert.match(backVerdict.reason, /non-monotonic/);

  const teleport = basePacket({
    signerId: 111,
    timestampMs: t + 100,
    seq: 3,
    lat: 46.5,
    lon: -121.0,
    speedMps: 20,
  });
  const teleportVerdict = trust.ingest(teleport, t + 110);
  assert.equal(teleportVerdict.accepted, false);
  assert.equal(teleportVerdict.spoofSuspected, true);
  assert.equal(trust.getStats().quarantined, 1);

  const fresh = new KinematicTrustEngine();
  const firstBrake = fresh.ingest(
    basePacket({ signerId: 222, timestampMs: t, seq: 1, type: 'brake', severity: 100 }),
    t + 5,
  );
  assert.equal(firstBrake.confirmed, false);
  // A second brake must not corroborate itself using the first brake's state.
  const secondBrake = fresh.ingest(
    basePacket({
      signerId: 222,
      timestampMs: t + 200,
      seq: 2,
      type: 'brake',
      severity: 100,
      lat: 45.5231 + 0.00004,
    }),
    t + 205,
  );
  assert.equal(secondBrake.confirmed, false);
  const firstHeartbeat = fresh.ingest(
    basePacket({
      signerId: 222,
      timestampMs: t + 400,
      seq: 3,
      type: 'heartbeat',
      lat: 45.5231 + 0.00008,
    }),
    t + 405,
  );
  assert.equal(firstHeartbeat.accepted, true);
  const earlyBrake = fresh.ingest(
    basePacket({
      signerId: 222,
      timestampMs: t + 500,
      seq: 4,
      type: 'brake',
      severity: 100,
      lat: 45.5231 + 0.0001,
    }),
    t + 505,
  );
  assert.equal(earlyBrake.confirmed, false, 'one non-brake state is not enough');
  const secondHeartbeat = fresh.ingest(
    basePacket({
      signerId: 222,
      timestampMs: t + 600,
      seq: 5,
      type: 'heartbeat',
      lat: 45.5231 + 0.00012,
    }),
    t + 605,
  );
  assert.equal(secondHeartbeat.accepted, true);
  const thirdBrake = fresh.ingest(
    basePacket({
      signerId: 222,
      timestampMs: t + 800,
      seq: 6,
      type: 'brake',
      severity: 100,
      lat: 45.5231 + 0.00016,
    }),
    t + 805,
  );
  assert.equal(thirdBrake.confirmed, true);
});

test('static hazard quorum: 4 s window, two signers, and vertical pothole packets are not cupholder-rejected', () => {
  const trust = new KinematicTrustEngine();
  const t = Date.now() - 100;
  for (const signerId of [301, 302, 303]) {
    trust.ingest(
      basePacket({
        signerId,
        timestampMs: t,
        seq: 1,
        lat: 45.5,
        lon: -122.6,
        speedMps: 25,
      }),
      t + 10,
    );
  }
  const potholeLat = 45.5008;
  const potholeLon = -122.5992;
  const first = trust.ingest(
    basePacket({
      signerId: 301,
      timestampMs: t + 200,
      seq: 2,
      type: 'pothole',
      lat: potholeLat,
      lon: potholeLon,
      accelZMg: 2500,
      brakePct: 0,
      severity: 70,
    }),
    t + 205,
  );
  assert.equal(first.accepted, true);
  assert.equal(first.confirmed, false);
  assert.equal(first.quorum, 1);

  // Quarantined contributors are removed from an open cluster before counting.
  trust.quarantine(301, 'test quarantine');
  const afterQuarantine = trust.ingest(
    basePacket({
      signerId: 302,
      timestampMs: t + 1_000,
      seq: 2,
      type: 'pothole',
      lat: potholeLat,
      lon: potholeLon,
      severity: 70,
    }),
    t + 1_005,
  );
  assert.equal(afterQuarantine.confirmed, false);
  assert.equal(afterQuarantine.quorum, 1);
  const third = trust.ingest(
    basePacket({
      signerId: 303,
      timestampMs: t + 1_200,
      seq: 2,
      type: 'pothole',
      lat: potholeLat,
      lon: potholeLon,
      severity: 70,
    }),
    t + 1_205,
  );
  assert.equal(third.confirmed, true);
  assert.equal(third.quorum, 2);

  // First report ages out of the 4 s window; a new cluster must not combine with it.
  const late = trust.ingest(
    basePacket({
      signerId: 302,
      timestampMs: t + 5_500,
      seq: 3,
      type: 'pothole',
      lat: potholeLat,
      lon: potholeLon,
      severity: 70,
    }),
    t + 5_505,
  );
  assert.equal(late.confirmed, false);
  assert.equal(late.quorum, 1);
});

test('static hazard quorum: rolling 4s window and trackless signers', () => {
  const trust = new KinematicTrustEngine();
  const t = Date.now() - 100;
  for (const signerId of [401, 402, 403]) {
    trust.ingest(
      basePacket({ signerId, timestampMs: t, seq: 1, lat: 45.6, lon: -122.7, speedMps: 25 }),
      t + 10,
    );
  }
  const hazard = { type: 'hydroplane' as const, lat: 45.6005, lon: -122.6995, severity: 60, brakePct: 0 };
  const a = trust.ingest(
    basePacket({ signerId: 401, seq: 2, timestampMs: t + 200, ...hazard }),
    t + 205,
  );
  assert.equal(a.quorum, 1);
  // B is 3.7 s after A but only 3.7 s from cluster start, still inside A's window.
  const b = trust.ingest(
    basePacket({ signerId: 402, seq: 2, timestampMs: t + 3_900, ...hazard }),
    t + 3_905,
  );
  assert.equal(b.quorum, 2);
  assert.equal(b.confirmed, true);
  // C at 7.3 s is beyond A's 4 s window but within 4 s of B: rolling window confirms.
  const c = trust.ingest(
    basePacket({ signerId: 403, seq: 2, timestampMs: t + 7_300, ...hazard }),
    t + 7_305,
  );
  assert.equal(c.quorum, 2);
  assert.equal(c.confirmed, true);

  // Two brand-new signers can confirm a static hazard without prior heartbeats.
  const fresh = new KinematicTrustEngine();
  const pothole = { type: 'pothole' as const, lat: 45.7, lon: -122.8, brakePct: 0, accelZMg: 2200 };
  const one = fresh.ingest(
    basePacket({ signerId: 501, seq: 1, timestampMs: t + 100, ...pothole, confidencePct: 80 }),
    t + 105,
  );
  const two = fresh.ingest(
    basePacket({ signerId: 502, seq: 1, timestampMs: t + 300, ...pothole, confidencePct: 80 }),
    t + 305,
  );
  assert.equal(one.quorum, 1);
  assert.equal(two.quorum, 2);
  assert.equal(two.confirmed, true);
});

test('geohash: neighbors share a border, 3x3 is unique, and 30-bit packing round-trips', () => {
  const hash = encodeGeohash(45.5231, -122.6765, 6);
  const box = geohashBbox(hash);
  const neighbors = geohashNeighbors(hash);
  const north = geohashBbox(neighbors.n);
  const east = geohashBbox(neighbors.e);
  near(north.latMin, box.latMax, 1e-9);
  near(east.lonMin, box.lonMax, 1e-9);
  assert.notEqual(neighbors.n, hash);
  assert.notEqual(neighbors.e, hash);
  const three = new Set([hash, ...Object.values(neighbors)]);
  assert.equal(three.size, 9);
  assert.equal(bits30ToGeohash(geohashToBits30(hash)), hash);
});

test('motion pipeline: a real vertical phone-drop shock is classified, not cancelled', () => {
  const pipeline = new MotionPipeline();
  const t0 = Date.now();
  for (let i = 0; i < 60; i++) {
    pipeline.push({
      t: t0 + i * 16.67,
      ax: 0,
      ay: 0,
      az: 9.80665,
      headingDeg: 34,
      speedMps: 0,
      lat: 45.5231,
      lon: -122.6765,
      brakePct: 0,
    });
  }
  let estimate = pipeline.last;
  assert.ok(estimate.gForce < 0.1, `rest gForce ${estimate.gForce}`);
  for (let i = 0; i < 20; i++) {
    estimate = pipeline.push({
      t: t0 + 1_000 + i * 16.67,
      ax: 0.4,
      ay: 0.2,
      az: 9.80665 + 26,
      headingDeg: 34,
      speedMps: 0,
      lat: 45.5231,
      lon: -122.6765,
      brakePct: 0,
    });
  }
  assert.ok(estimate.gForce > 1.6, `shock gForce ${estimate.gForce}`);
  assert.ok(Math.abs(estimate.verticalG) > 1.6, `vertical G ${estimate.verticalG}`);
  assert.equal(estimate.falseAlarmRejected, true);
  assert.ok(estimate.cupholderScore >= 0.62);

  const accelerating = new MotionPipeline();
  for (let i = 0; i < 60; i++) {
    accelerating.push({
      t: t0 + i * 16.67,
      ax: 0,
      ay: 0,
      az: 9.80665,
      headingDeg: 34,
      speedMps: 20,
      lat: 45.5231,
      lon: -122.6765,
      brakePct: 0,
    });
  }
  let accelEstimate = accelerating.last;
  for (let i = 0; i < 40; i++) {
    accelEstimate = accelerating.push({
      t: t0 + 1_000 + i * 16.67,
      ax: 2,
      ay: 0,
      az: 9.80665,
      headingDeg: 34,
      speedMps: 20,
      lat: 45.5231,
      lon: -122.6765,
      brakePct: 0,
    });
  }
  assert.ok(
    accelEstimate.longitudinalG > 0.15 && accelEstimate.longitudinalG < 0.25,
    `normal longitudinal G ${accelEstimate.longitudinalG}`,
  );
});

test('GLOSA: legal limit is never exceeded, amber is not green, and staleness uses reference now', () => {
  const t = Date.now();
  const lowLimit = new GlosaEngine();
  lowLimit.observe('LOW', 'green', t, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 20_000,
    declaredConfidence: 0.9,
  });
  const advice = lowLimit.advise({
    lightId: 'LOW',
    distanceM: 500,
    speedMps: 20,
    now: t,
    speedLimitMps: 20 / 3.6,
  });
  assert.ok(advice.targetSpeedMps <= 20 / 3.6 + 1e-9, `target ${advice.targetSpeedMps}`);
  assert.equal(advice.locked, false);

  const amber = new GlosaEngine();
  amber.observe('AMB', 'green', t, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 10_000,
    declaredConfidence: 0.9,
  });
  amber.observe('AMB', 'amber', t + 500, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 2_500,
    declaredConfidence: 0.9,
  });
  const projected = amber.project('AMB', t + 1_000, t + 1_000);
  assert.equal(projected.phase, 'amber');
  const afterAmber = amber.project('AMB', t + 4_000, t + 4_000);
  assert.notEqual(afterAmber.phase, 'green', 'post-amber overhang must not be green');

  const redThenAmber = new GlosaEngine();
  redThenAmber.observe('RA', 'red', t, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 20_000,
    declaredConfidence: 0.9,
  });
  redThenAmber.observe('RA', 'amber', t + 1_000, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 2_500,
    declaredConfidence: 0.9,
  });
  assert.equal(redThenAmber.project('RA', t + 2_000, t + 2_000).phase, 'amber');
  assert.notEqual(redThenAmber.project('RA', t + 5_000, t + 5_000).phase, 'green');

  const corridor = new GlosaEngine();
  corridor.observe('FAR', 'green', t, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 20_000,
    declaredConfidence: 0.9,
  });
  const farProjection = corridor.project('FAR', t + 120_000, t);
  assert.ok(farProjection.confidence > 0, 'future arrival should still use a fresh model');

  const slew = new GlosaEngine();
  slew.observe('SLEW', 'green', t, {
    greenMs: 30_000,
    redMs: 30_000,
    phaseRemainingMs: 25_000,
    declaredConfidence: 0.9,
  });
  const first = slew.advise({
    lightId: 'SLEW',
    distanceM: 900,
    speedMps: 20,
    now: t,
    speedLimitMps: 25,
  });
  const secondAdvice = slew.advise({
    lightId: 'SLEW',
    distanceM: 25,
    speedMps: 20,
    now: t + 1_000,
    speedLimitMps: 25,
  });
  assert.ok(
    Math.abs(secondAdvice.targetSpeedMps - first.targetSpeedMps) <= 0.61,
    `slew step ${first.targetSpeedMps} -> ${secondAdvice.targetSpeedMps}`,
  );
});

test('OBD: read-only firewall, ISO-TP payload extraction and multi-frame DTC parsing', () => {
  for (const command of ['04', '2F', '3101', '01 0C', 'ATZ 04', '10', '3E']) {
    assert.throws(() => assertReadOnlyCommand(command), /Blocked/, command);
  }
  for (const command of ['ATZ', 'ATE0', 'ATL0', 'ATS0', 'ATS1', 'ATH1', 'ATSP0', 'ATDPN', 'ATPIDS', 'ATRV', '010C', '03', '0902']) {
    assert.doesNotThrow(() => assertReadOnlyCommand(command), command);
  }

  assert.deepEqual(parsePidResponse('7E8 04 41 0C 1A F8\r>', '0C'), [0x1a, 0xf8]);
  assert.deepEqual(parsePidResponse('41 0D 34\r>', '0D'), [0x34]);
  assert.deepEqual(parseDtcResponse('7E8 06 43 01 33 00 00 00 00\r>'), ['P0133']);
  assert.deepEqual(
    parseDtcResponse('7E8 10 09 43 01 33 01 71\r7E8 21 02 00 03 00\r>'),
    ['P0133', 'P0171', 'P0200', 'P0300'],
  );
  // No bogus P07E8/P0xxx codes from headers or ISO-TP sequence bytes.
  assert.ok(!parseDtcResponse('7E8 06 43 01 33 00 00 00 00\r>').includes('P07E8'));
});
