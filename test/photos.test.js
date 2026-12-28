import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sharp from 'sharp';
import { startApp } from './api-helpers.js';
import crypto from 'node:crypto';
import os from 'node:os';
import { photoRoutes, claimPhotos, stagePhoto, MAX_MESSAGE_PHOTO_BYTES } from '../src/photos.js';

const jpeg = (w = 64) =>
  sharp({ create: { width: w, height: 32, channels: 3, background: '#777' } })
    .jpeg()
    .toBuffer();
const withPhotos = () => startApp({ build: ({ config }) => ({ routes: photoRoutes({ config }) }) });
const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }) : []);

test('upload stages a sanitised photo under the caller only', async () => {
  const t = await withPhotos();
  try {
    const r = await t.call('alice', 'POST', '/api/photos', await jpeg(), { 'content-type': 'image/jpeg' });
    assert.equal(r.status, 200);
    assert.match(r.json.photoId, /^[0-9a-f]{32}$/);
    const a = path.join(t.dataDir, 'users', 'alice', 'tmp');
    const staged = files(a).filter((f) => f.endsWith('.jpg'));
    assert.equal(staged.length, 1);
    assert.ok(staged[0].startsWith(`stg-${r.json.photoId}`));
    assert.equal(files(path.join(t.dataDir, 'users', 'bob')).length, 0);
    assert.equal((await t.call(null, 'POST', '/api/photos', await jpeg())).status, 401);
  } finally {
    await t.close();
  }
});

test('type is checked by bytes, not by declared type or name; oversize is 413', async () => {
  const t = await withPhotos();
  try {
    const txt = await t.call(
      'alice',
      'POST',
      '/api/photos?name=x.jpg',
      Buffer.from('plain text pretending'),
      {
        'content-type': 'image/jpeg',
      },
    );
    assert.equal(txt.status, 415);
    const big = await t.call('alice', 'POST', '/api/photos', Buffer.alloc(10 * 1024 * 1024 + 1, 1), {
      'content-type': 'image/jpeg',
    });
    assert.equal(big.status, 413);
    assert.equal(files(path.join(t.dataDir, 'users', 'alice', 'tmp')).length, 0);
  } finally {
    await t.close();
  }
});

test('at most 8 unsent photos are staged per user', async () => {
  const t = await withPhotos();
  try {
    for (let i = 0; i < 8; i++)
      assert.equal((await t.call('alice', 'POST', '/api/photos', await jpeg(10 + i))).status, 200);
    const ninth = await t.call('alice', 'POST', '/api/photos', await jpeg());
    assert.equal(ninth.status, 429);
    assert.match(ninth.json.error, /too many unsent photos/);
    assert.equal((await t.call('bob', 'POST', '/api/photos', await jpeg())).status, 200);
  } finally {
    await t.close();
  }
});

test('a user at the cap is refused before the image is decoded', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cap-'));
  try {
    const stage = (buffer) => stagePhoto({ dataDir, user: 'alice', buffer, maxPhotos: 1 });
    await stage(await jpeg());
    // Undecodable bytes would be 415 if they reached the image code.
    await assert.rejects(stage(Buffer.from('not an image')), { status: 429 });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('uploads in progress count against the cap, per user, and a failed one gives its place back', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cap-'));
  try {
    const stage = (user, buffer) => stagePhoto({ dataDir, user, buffer, maxPhotos: 2 });
    await assert.rejects(stage('alice', Buffer.from('not an image')), { status: 415 });
    const photo = await jpeg();
    const burst = [1, 2, 3, 4].map(() => stage('alice', photo));
    // Refusals happen before decoding, so bytes that cannot be decoded are refused the same way.
    burst.push(stage('alice', Buffer.from('not an image')));
    const other = stage('bob', photo);
    const results = await Promise.allSettled(burst);
    await other;
    assert.deepEqual(
      results.map((r) => r.reason?.status ?? 'stored'),
      ['stored', 'stored', 429, 429, 429],
    );
    assert.equal(fs.readdirSync(path.join(dataDir, 'users', 'alice', 'tmp')).length, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('claiming moves photos into the run dir and rejects foreign, bad or too many ids', async () => {
  const t = await withPhotos();
  try {
    const ids = [];
    for (let i = 0; i < 9; i++)
      ids.push((await t.call('alice', 'POST', '/api/photos', await jpeg(10 + i))).json.photoId);
    const bob = (await t.call('bob', 'POST', '/api/photos', await jpeg())).json.photoId;
    const claim = (user, photoIds, runId = 'run-12345678', maxPhotos) =>
      claimPhotos({ dataDir: t.dataDir, user, runId, photoIds, maxPhotos });
    assert.throws(() => claim('alice', ids), /at most 8 photos per message/);
    assert.throws(
      () => claim('alice', [bob]),
      (e) => e.status === 400,
    );
    assert.throws(
      () => claim('alice', ['../../etc/passwd']),
      (e) => e.status === 400,
    );
    assert.throws(
      () => claim('alice', [ids[0], ids[0]]),
      (e) => e.status === 400,
    );
    assert.throws(() => claim('alice', ids.slice(0, 1), '../escape'), /invalid run id/);
    assert.throws(() => claim('alice', ids.slice(0, 3), 'run-00000009', 2), /at most 2 photos per message/);
    const paths = claim('alice', ids.slice(0, 2));
    assert.equal(paths.length, 2);
    for (const p of paths) {
      assert.ok(p.startsWith(path.join(t.dataDir, 'users', 'alice', 'tmp', 'run-12345678') + path.sep));
      assert.ok(fs.existsSync(p));
    }
    assert.throws(
      () => claim('alice', ids.slice(0, 1), 'run-87654321'),
      (e) => e.status === 400,
      'already claimed',
    );
    assert.equal(fs.existsSync(path.join(t.dataDir, 'users', 'bob', 'tmp', 'run-12345678')), false);
  } finally {
    await t.close();
  }
});

test('an unsent photo can be removed by its owner only', async () => {
  const t = await withPhotos();
  try {
    const id = (await t.call('alice', 'POST', '/api/photos', await jpeg())).json.photoId;
    assert.equal((await t.call('bob', 'DELETE', `/api/photos/${id}`)).status, 400);
    assert.equal((await t.call('alice', 'DELETE', `/api/photos/${id}`)).status, 200);
    assert.equal((await t.call('alice', 'DELETE', `/api/photos/${id}`)).status, 400);
    assert.equal(files(path.join(t.dataDir, 'users', 'alice', 'tmp')).length, 0);
  } finally {
    await t.close();
  }
});

test('removing a photo leaves other users and other photos alone, and odd ids are rejected', async () => {
  const t = await withPhotos();
  try {
    const a1 = (await t.call('alice', 'POST', '/api/photos', await jpeg())).json.photoId;
    const a2 = (await t.call('alice', 'POST', '/api/photos', await jpeg(80))).json.photoId;
    const b1 = (await t.call('bob', 'POST', '/api/photos', await jpeg())).json.photoId;
    const aliceTmp = path.join(t.dataDir, 'users', 'alice', 'tmp');
    assert.equal((await t.call('bob', 'DELETE', `/api/photos/${a1}`)).status, 400);
    assert.equal(files(aliceTmp).filter((f) => f.endsWith('.jpg')).length, 2, 'owner files untouched');
    for (const bad of ['..%2f', '%2e%2e%2f', 'a'.repeat(31), 'A'.repeat(32), `${a1}%2f..`, `..%2f${b1}`]) {
      assert.equal((await t.call('alice', 'DELETE', `/api/photos/${bad}`)).status, 400, bad);
    }
    assert.equal((await t.call('alice', 'DELETE', `/api/photos/${a1}`)).status, 200);
    assert.deepEqual(
      files(aliceTmp).filter((f) => f.endsWith('.jpg')),
      [`stg-${a2}/${a2}.jpg`],
    );
    assert.equal(
      files(path.join(t.dataDir, 'users', 'bob', 'tmp')).filter((f) => f.endsWith('.jpg')).length,
      1,
    );
  } finally {
    await t.close();
  }
});

test('a staged directory that is a symlink out of the user tree is never followed', async () => {
  const t = await withPhotos();
  try {
    const outside = path.join(t.dataDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.jpg'), 'x');
    const id = 'd'.repeat(32);
    const tmp = path.join(t.dataDir, 'users', 'alice', 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    fs.symlinkSync(outside, path.join(tmp, `stg-${id}`));
    assert.equal((await t.call('alice', 'DELETE', `/api/photos/${id}`)).status, 400);
    assert.equal(fs.existsSync(path.join(outside, 'keep.jpg')), true, 'the target is untouched');
    assert.throws(() =>
      claimPhotos({ dataDir: t.dataDir, user: 'alice', runId: 'run-symlink01', photoIds: [id] }),
    );
    assert.equal(fs.existsSync(path.join(outside, 'keep.jpg')), true, 'claiming does not move it either');
  } finally {
    await t.close();
  }
});

test('the configured limit drives the staging cap and the claim check', async () => {
  const t = await startApp({
    configExtra: { maxPhotosPerMessage: 2 },
    build: ({ config }) => ({ routes: photoRoutes({ config }) }),
  });
  try {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const r = await t.call('alice', 'POST', '/api/photos', await jpeg(10 + i));
      assert.equal(r.status, 200);
      ids.push(r.json.photoId);
    }
    assert.equal((await t.call('alice', 'POST', '/api/photos', await jpeg())).status, 429);
    assert.throws(
      () =>
        claimPhotos({
          dataDir: t.dataDir,
          user: 'alice',
          runId: 'run-limit001',
          photoIds: [...ids, ids[0]],
          maxPhotos: t.config.maxPhotosPerMessage,
        }),
      /at most 2 photos per message/,
    );
  } finally {
    await t.close();
  }
});

test('8 photos at the largest sanitised size fit under the combined cap, and more than the cap is 413', async () => {
  const t = await withPhotos();
  try {
    const big = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#000' } })
      .composite([
        { input: crypto.randomBytes(2000 * 1500 * 3), raw: { width: 2000, height: 1500, channels: 3 } },
      ])
      .jpeg({ quality: 95 })
      .toBuffer();
    const ids = [];
    for (let i = 0; i < 8; i++) {
      const r = await t.call('alice', 'POST', '/api/photos', big);
      assert.equal(r.status, 200);
      ids.push(r.json.photoId);
    }
    const sizes = files(path.join(t.dataDir, 'users', 'alice', 'tmp'))
      .filter((f) => f.endsWith('.jpg'))
      .map((f) => fs.statSync(path.join(t.dataDir, 'users', 'alice', 'tmp', f)).size);
    assert.equal(sizes.length, 8);
    assert.ok(sizes.reduce((a, b) => a + b, 0) <= MAX_MESSAGE_PHOTO_BYTES, 'eight noisy 2000 px photos fit');
    assert.equal(
      claimPhotos({ dataDir: t.dataDir, user: 'alice', runId: 'run-eight001', photoIds: ids }).length,
      8,
    );
  } finally {
    await t.close();
  }
});

test('combined size over the cap is 413', async () => {
  const t = await withPhotos();
  try {
    const id = (await t.call('alice', 'POST', '/api/photos', await jpeg())).json.photoId;
    const dir = path.join(t.dataDir, 'users', 'alice', 'tmp', `stg-${id}`);
    fs.truncateSync(path.join(dir, `${id}.jpg`), MAX_MESSAGE_PHOTO_BYTES + 1);
    assert.throws(
      () => claimPhotos({ dataDir: t.dataDir, user: 'alice', runId: 'run-cap00001', photoIds: [id] }),
      (e) => e.status === 413,
    );
  } finally {
    await t.close();
  }
});

test('a HEIC upload stages one sanitised JPEG and writes no HEIC bytes anywhere', async () => {
  const t = await withPhotos();
  try {
    const heic = fs.readFileSync(new URL('./fixtures/heic-rotated.heic', import.meta.url));
    const tmpBefore = new Set(fs.readdirSync(os.tmpdir()));
    const r = await t.call('alice', 'POST', '/api/photos', heic, { 'content-type': 'image/heic' });
    assert.equal(r.status, 200);
    assert.match(r.json.photoId, /^[0-9a-f]{32}$/);
    const root = path.join(t.dataDir, 'users');
    const all = files(root).filter((f) => fs.statSync(path.join(root, f)).isFile());
    assert.equal(all.length, 1, 'only one file exists under the data tree');
    assert.ok(all[0].endsWith('.jpg'));
    const staged = fs.readFileSync(path.join(root, all[0]));
    assert.equal(staged.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(staged.includes(Buffer.from('ftypheic')), false);
    const meta = await sharp(staged).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.xmp, undefined);
    // The temp folder is shared with other processes, so look only at new entries that could hold HEIC data.
    const fresh = fs.readdirSync(os.tmpdir()).filter((n) => {
      if (tmpBefore.has(n)) return false;
      const f = path.join(os.tmpdir(), n);
      try {
        return /hei[cf]/i.test(n) || (fs.statSync(f).isFile() && fs.readFileSync(f).includes('ftyp'));
      } catch {
        return false;
      }
    });
    assert.deepEqual(fresh, [], 'no HEIC data in the OS temp folder');
    const corrupt = await t.call('alice', 'POST', '/api/photos', heic.subarray(0, 250));
    assert.equal(corrupt.status, 415);
    assert.equal(files(root).filter((f) => fs.statSync(path.join(root, f)).isFile()).length, 1);
  } finally {
    await t.close();
  }
});

// Sends the headers and the first bytes of an upload and holds the rest back.
function partialUpload(t, user, body, held = 1) {
  const req = http.request(`${t.base}/api/photos`, {
    method: 'POST',
    headers: { 'x-test-user': user, 'content-type': 'image/jpeg', 'content-length': body.length },
  });
  const response = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
  });
  response.catch(() => {});
  req.write(body.subarray(0, body.length - held));
  return { response, finish: () => req.end(body.subarray(body.length - held)), abort: () => req.destroy() };
}
const pause = () => new Promise((r) => setTimeout(r, 100));
const withRoutes = (options) =>
  startApp({ build: ({ config }) => ({ routes: photoRoutes({ config, ...options }) }) });

test('an upload over the cap is refused while its body is still incomplete', async () => {
  const t = await startApp({
    configExtra: { maxPhotosPerMessage: 1 },
    build: ({ config }) => ({ routes: photoRoutes({ config }) }),
  });
  try {
    const photo = await jpeg();
    const first = partialUpload(t, 'alice', photo);
    await pause();
    // The first upload holds the only place although none of it is stored yet.
    const second = partialUpload(t, 'alice', photo);
    assert.equal((await second.response).status, 429);
    second.abort();
    first.finish();
    assert.equal((await first.response).status, 200);
  } finally {
    await t.close();
  }
});

test('an abandoned upload gives its place back', async () => {
  const t = await startApp({
    configExtra: { maxPhotosPerMessage: 1 },
    build: ({ config }) => ({ routes: photoRoutes({ config }) }),
  });
  try {
    const gone = partialUpload(t, 'alice', await jpeg());
    await pause();
    gone.abort();
    await pause();
    assert.equal((await t.call('alice', 'POST', '/api/photos', await jpeg())).status, 200);
  } finally {
    await t.close();
  }
});

test('further uploads wait their turn, and another user is not stuck behind them', async () => {
  const t = await withPhotos();
  try {
    const photo = await jpeg();
    const alice = [1, 2, 3].map(() => partialUpload(t, 'alice', photo));
    await pause();
    // Two of alice's are being read and the third waits, so bob gets the last slot.
    assert.equal((await t.call('bob', 'POST', '/api/photos', photo)).status, 200);
    let third = null;
    alice[2].finish();
    alice[2].response.then((r) => (third = r));
    await pause();
    assert.equal(third, null, 'the third upload is not processed while two are running');
    alice[0].finish();
    alice[1].finish();
    for (const u of alice) assert.equal((await u.response).status, 200);
  } finally {
    await t.close();
  }
});

test('a full message of photos sent at once all uploads', async () => {
  const t = await startApp({
    configExtra: { maxPhotosPerMessage: 16 },
    build: ({ config }) => ({ routes: photoRoutes({ config }) }),
  });
  try {
    const heic = fs.readFileSync(new URL('./fixtures/heic-plain.heic', import.meta.url));
    const bodies = [heic, heic, heic];
    while (bodies.length < 16) bodies.push(await jpeg(10 + bodies.length));
    const results = await Promise.all(bodies.map((b) => t.call('alice', 'POST', '/api/photos', b)));
    assert.deepEqual(
      results.map((r) => r.status),
      bodies.map(() => 200),
    );
  } finally {
    await t.close();
  }
});

test('a stalled body is dropped after the timeout and frees its slot and place', async () => {
  const t = await startApp({
    configExtra: { maxPhotosPerMessage: 2 },
    build: ({ config }) => ({ routes: photoRoutes({ config, bodyTimeoutMs: 200 }) }),
  });
  try {
    const photo = await jpeg();
    const stalled = [partialUpload(t, 'alice', photo), partialUpload(t, 'alice', photo)];
    for (const u of stalled) assert.equal((await u.response).status, 408);
    for (const u of stalled) u.abort();
    assert.equal((await t.call('alice', 'POST', '/api/photos', photo)).status, 200);
  } finally {
    await t.close();
  }
});

test('each user has an upload rate limit that slides with the clock', async () => {
  let clock = 0;
  const t = await withRoutes({ now: () => clock });
  try {
    const upload = (user) => t.call(user, 'POST', '/api/photos', Buffer.from('not an image'));
    // Refused by the image check, but each was accepted and read, so each counts.
    for (let i = 0; i < 60; i++) assert.equal((await upload('alice')).status, 415);
    const over = partialUpload(t, 'alice', await jpeg());
    const refused = await over.response;
    assert.equal(refused.status, 429);
    assert.match(refused.json.error, /too many photo uploads/);
    over.abort();
    assert.equal((await upload('bob')).status, 415);
    clock += 10 * 60 * 1000;
    assert.equal((await upload('alice')).status, 415);
  } finally {
    await t.close();
  }
});
