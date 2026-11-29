/**
 * Node-only dashcam tests. The real camera path needs getUserMedia/MediaRecorder
 * browser APIs, so these cover the dependency-injected MIME/retention helpers,
 * error mapping and the fail-closed behaviour of the class without a DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMERA_MAX_CHUNKS,
  CameraDashcam,
  bufferedSecondsBetween,
  cameraClipExtension,
  chooseCameraMime,
  describeCameraError,
  normalizeCameraOptions,
  retainRecentChunks,
} from '../src/hardware/cameraDashcam';

test('chooseCameraMime prefers VP9, then VP8/WebM, with MP4 as a real fallback', () => {
  assert.equal(chooseCameraMime({ isTypeSupported: () => true }), 'video/webm;codecs=vp9');

  const vp8Only = chooseCameraMime({
    isTypeSupported: (mime) => mime === 'video/webm;codecs=vp8' || mime === 'video/webm',
  });
  assert.equal(vp8Only, 'video/webm;codecs=vp8');

  const webmOnly = chooseCameraMime({ isTypeSupported: (mime) => mime === 'video/webm' });
  assert.equal(webmOnly, 'video/webm');

  const mp4Only = chooseCameraMime({
    isTypeSupported: (mime) => mime === 'video/mp4',
  });
  assert.equal(mp4Only, 'video/mp4');

  assert.equal(chooseCameraMime(undefined), '');
  assert.equal(chooseCameraMime(null), '');
  assert.equal(chooseCameraMime({ isTypeSupported: () => false }), '');
});

test('chooseCameraMime survives capability probes that throw', () => {
  const chosen = chooseCameraMime({
    isTypeSupported: (mime) => {
      if (mime.includes('vp9') || mime.includes('vp8')) throw new Error('probe failed');
      return mime === 'video/webm';
    },
  });
  assert.equal(chosen, 'video/webm');
});

test('retainRecentChunks enforces the 64-chunk cap and the 60 s window', () => {
  const chunks = Array.from({ length: 90 }, (_, index) => ({ at: (index + 1) * 1000 }));
  const kept = retainRecentChunks(chunks, 90_000);
  // 90 chunks → cap keeps 27..90 s, then the window drops 27..29 s.
  // A 60 s span of 1 s samples is 61 chunks (inclusive endpoints).
  assert.equal(kept.length, 61);
  assert.equal(kept[0].at, 30_000);
  assert.equal(kept[kept.length - 1].at, 90_000);
  assert.ok(kept.length <= CAMERA_MAX_CHUNKS);
});

test('retainRecentChunks keeps a four-chunk floor and never mutates input', () => {
  const stale = Array.from({ length: 8 }, (_, index) => ({ at: index * 1000 }));
  const snapshot = stale.map((chunk) => chunk.at);
  const kept = retainRecentChunks(stale, 500_000);
  assert.deepEqual(
    kept.map((chunk) => chunk.at),
    [4000, 5000, 6000, 7000],
  );
  assert.deepEqual(
    stale.map((chunk) => chunk.at),
    snapshot,
  );
  assert.deepEqual(retainRecentChunks([], 1000), []);
});

test('bufferedSecondsBetween rounds, caps at 60 and rejects invalid spans', () => {
  assert.equal(bufferedSecondsBetween(null, 1000), 0);
  assert.equal(bufferedSecondsBetween(1000, null), 0);
  assert.equal(bufferedSecondsBetween(5000, 4000), 0);
  assert.equal(bufferedSecondsBetween(1000, 30_600), 30);
  assert.equal(bufferedSecondsBetween(1000, 61_000), 60);
  assert.equal(bufferedSecondsBetween(1000, 301_000), 60);
  assert.equal(bufferedSecondsBetween(1000, 1000), 0);
});

test('normalizeCameraOptions defaults to 1280x720@30 environment and clamps ranges', () => {
  assert.deepEqual(normalizeCameraOptions(), {
    facingMode: 'environment',
    width: 1280,
    height: 720,
    fps: 30,
  });
  assert.deepEqual(
    normalizeCameraOptions({ facingMode: 'user', width: 9000, height: 10, fps: 0 }),
    { facingMode: 'user', width: 3840, height: 120, fps: 1 },
  );
  assert.deepEqual(normalizeCameraOptions({ width: NaN, height: Infinity, fps: -5 }), {
    facingMode: 'environment',
    width: 1280,
    height: 720,
    fps: 1,
  });
  assert.equal(normalizeCameraOptions({ fps: 29.6 }).fps, 30);
});

test('cameraClipExtension matches the recorder container', () => {
  assert.equal(cameraClipExtension('video/webm;codecs=vp9'), 'webm');
  assert.equal(cameraClipExtension('video/mp4;codecs=avc1.42E01E'), 'mp4');
  assert.equal(cameraClipExtension(''), 'webm');
});

test('describeCameraError maps permission, device, busy and secure-context failures', () => {
  assert.match(describeCameraError({ name: 'NotAllowedError' }), /permission denied/i);
  assert.match(describeCameraError({ name: 'NotFoundError' }), /no camera/i);
  assert.match(describeCameraError({ name: 'NotReadableError' }), /busy/i);
  assert.match(describeCameraError({ name: 'OverconstrainedError' }), /does not support/i);
  assert.match(describeCameraError({ name: 'SecurityError' }), /HTTPS/i);
  assert.equal(describeCameraError(new Error('adapter exploded')), 'adapter exploded');
  assert.equal(describeCameraError(null), 'Camera could not start.');
});

test('CameraDashcam fails closed in Node without touching browser APIs', async () => {
  const dashcam = new CameraDashcam();
  assert.equal(dashcam.isSupported(), false);
  assert.deepEqual(dashcam.state, {
    active: false,
    supported: false,
    facingMode: 'environment',
    error: null,
    bufferedSeconds: 0,
    mimeType: '',
    width: 0,
    height: 0,
  });
  assert.equal(dashcam.previewStream, null);
  assert.equal(dashcam.snapshot(), null);
  assert.equal(dashcam.takeIncidentClip(), null);
  assert.equal(dashcam.evidenceCount, 0);

  const started = await dashcam.start();
  assert.equal(started, false);
  assert.match(dashcam.state.error ?? '', /not supported/i);
  assert.equal(dashcam.state.active, false);

  dashcam.stop();
  dashcam.clearEvidence();
  assert.equal(dashcam.evidenceCount, 0);
});
