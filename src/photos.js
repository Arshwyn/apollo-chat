import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { ensureUserDirs, userPaths } from './store.js';
import { sanitizeImage, ImageError, MAX_IMAGE_BYTES } from './images.js';
import { RUN_ID } from './files.js';
import { DEFAULT_MAX_PHOTOS } from './config.js';
import { createUploadGate } from './uploadGate.js';

export const MAX_MESSAGE_PHOTO_BYTES = 25 * 1024 * 1024;
// How long a granted upload may take to send its body; a stalled one must not keep its slot.
export const UPLOAD_BODY_TIMEOUT_MS = 60_000;
export const UPLOADS_PER_WINDOW = 60;
export const UPLOAD_WINDOW_MS = 10 * 60 * 1000;
const PHOTO_ID = /^[0-9a-f]{32}$/;
// Uploads still being processed, per user tmp folder. Each one holds a place under the unsent-photo cap.
const processing = new Map();

// The whole body, up to `limit` bytes. On a refusal the rest of the body is discarded unread, so the client
// still gets the answer.
export function readBuffer(req, limit, timeoutMs = UPLOAD_BODY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    // A client that goes away mid-upload is not a server error.
    const interrupted = () => new HttpError(400, 'upload interrupted');
    if (req.aborted || (req.destroyed && !req.complete)) return reject(interrupted());
    const chunks = [];
    let size = 0;
    const finish = (error) => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose);
      if (!error) return resolve(Buffer.concat(chunks));
      req.resume();
      reject(error);
    };
    const onData = (c) => {
      size += c.length;
      if (size > limit) finish(new HttpError(413, 'image too large'));
      else chunks.push(c);
    };
    const onEnd = () => finish();
    const onError = () => finish(interrupted());
    const onClose = () => !req.complete && finish(interrupted());
    const timer = setTimeout(() => finish(new HttpError(408, 'upload timed out')), timeoutMs);
    req.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose);
  });
}

// Sliding window of accepted uploads per user. `check` throws 429 when the window is full; `record` counts one.
function createUploadRate(now) {
  const byUser = new Map();
  const recent = (user) => (byUser.get(user) ?? []).filter((t) => t > now() - UPLOAD_WINDOW_MS);
  return {
    check(user) {
      if (recent(user).length >= UPLOADS_PER_WINDOW)
        throw new HttpError(429, 'too many photo uploads, try again in a few minutes');
    },
    record(user) {
      byUser.set(user, [...recent(user), now()]);
    },
  };
}

// Takes one place under the user's unsent-photo cap, or throws 429. There is no await, so neither a user at
// the cap nor a burst of concurrent uploads costs any reading or processing beyond the cap. The place is held
// until `release` (safe to call twice), which `store` also does once the photo is counted on disk.
function reservePhoto({ dataDir, user, maxPhotos }) {
  const p = ensureUserDirs(dataDir, user);
  const active = processing.get(p.tmp) ?? 0;
  const pending = fs.readdirSync(p.tmp).filter((n) => n.startsWith('stg-')).length;
  if (pending + active >= maxPhotos) throw new HttpError(429, 'too many unsent photos');
  processing.set(p.tmp, active + 1);
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    const left = processing.get(p.tmp) - 1;
    if (left) processing.set(p.tmp, left);
    else processing.delete(p.tmp);
  };
  const store = async (buffer) => {
    try {
      let clean;
      try {
        clean = await sanitizeImage(buffer);
      } catch (e) {
        if (e instanceof ImageError) throw new HttpError(e.status, e.message);
        throw e;
      }
      const id = crypto.randomBytes(16).toString('hex');
      const dir = path.join(p.tmp, `stg-${id}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, `${id}.${clean.ext}`), clean.buffer, { mode: 0o600 });
      return id;
    } finally {
      release();
    }
  };
  return { store, release };
}

// Stage one sanitised photo under users/<user>/tmp/stg-<id>/. Photos are transient: they exist only
// until the run that uses them succeeds (or the TTL sweep removes them).
export async function stagePhoto({ dataDir, user, buffer, maxPhotos = DEFAULT_MAX_PHOTOS }) {
  return reservePhoto({ dataDir, user, maxPhotos }).store(buffer);
}

// The staged directory of one of the caller's own photos. The id must be 32 lowercase hex characters, the
// directory must be a real directory (not a link) directly inside the caller's tmp folder, and its resolved
// path must still be there. Anything else is the same 400 as an unknown id.
function stagedFile(dataDir, user, id) {
  if (typeof id !== 'string' || !PHOTO_ID.test(id)) throw new HttpError(400, 'unknown photo');
  const tmp = userPaths(dataDir, user).tmp;
  const dir = path.join(tmp, `stg-${id}`);
  let st;
  try {
    st = fs.lstatSync(dir);
    if (!st.isDirectory() || path.dirname(fs.realpathSync(dir)) !== fs.realpathSync(tmp))
      throw new Error('not confined');
  } catch {
    throw new HttpError(400, 'unknown photo');
  }
  const name = fs.readdirSync(dir)[0];
  if (!name) throw new HttpError(400, 'unknown photo');
  return { dir, file: path.join(dir, name), name };
}

// Move staged photos into the run directory the gateway will accept paths from.
export function claimPhotos({ dataDir, user, runId, photoIds, maxPhotos = DEFAULT_MAX_PHOTOS }) {
  if (!RUN_ID.test(runId)) throw new Error('invalid run id');
  if (!Array.isArray(photoIds) || photoIds.length > maxPhotos) {
    throw new HttpError(400, `at most ${maxPhotos} ${maxPhotos === 1 ? 'photo' : 'photos'} per message`);
  }
  if (new Set(photoIds).size !== photoIds.length) throw new HttpError(400, 'duplicate photo');
  const staged = photoIds.map((id) => stagedFile(dataDir, user, id));
  const total = staged.reduce((n, s) => n + fs.statSync(s.file).size, 0);
  if (total > MAX_MESSAGE_PHOTO_BYTES) throw new HttpError(413, 'photos too large');
  const dest = path.join(userPaths(dataDir, user).tmp, runId);
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const paths = staged.map((s) => {
    const to = path.join(dest, s.name);
    fs.renameSync(s.file, to);
    fs.rmSync(s.dir, { recursive: true, force: true });
    return to;
  });
  return paths;
}

export function photoRoutes({ config, bodyTimeoutMs = UPLOAD_BODY_TIMEOUT_MS, now = Date.now }) {
  const acquire = createUploadGate();
  const rate = createUploadRate(now);
  return [
    [
      'POST',
      '/api/photos',
      async ({ req, res, user }) => {
        // The rate limit and the place under the cap are checked before any of the body is read.
        rate.check(user);
        const place = reservePhoto({
          dataDir: config.dataDir,
          user,
          maxPhotos: config.maxPhotosPerMessage,
        });
        rate.record(user);
        // Leaving the queue on close only works when the close is seen. A queued upload's socket is paused while
        // its body is unread, so a large one abandoned while waiting keeps its place under the cap until its turn
        // comes, and then gives it back. Accepted: the queue and the body timeout bound how long that takes.
        const gone = new AbortController();
        res.once('close', () => gone.abort());
        let done;
        try {
          done = await acquire(user, gone.signal);
          if (!done) throw new HttpError(400, 'upload interrupted');
          return { photoId: await place.store(await readBuffer(req, MAX_IMAGE_BYTES, bodyTimeoutMs)) };
        } finally {
          done?.();
          place.release();
        }
      },
    ],
    [
      'DELETE',
      '/api/photos/:id',
      ({ user, params }) => {
        // Drops an unsent photo the user removed before sending. An id that is unknown, belongs to another user
        // or is malformed is a 400 with nothing removed.
        const s = stagedFile(config.dataDir, user, params.id);
        fs.rmSync(s.dir, { recursive: true, force: true });
        return { ok: true };
      },
    ],
  ];
}
