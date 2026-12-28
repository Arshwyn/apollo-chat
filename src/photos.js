import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { ensureUserDirs, userPaths } from './store.js';
import { sanitizeImage, ImageError, MAX_IMAGE_BYTES } from './images.js';
import { RUN_ID } from './files.js';
import { DEFAULT_MAX_PHOTOS } from './config.js';

export const MAX_MESSAGE_PHOTO_BYTES = 25 * 1024 * 1024;
const PHOTO_ID = /^[0-9a-f]{32}$/;
// Uploads still being processed, per user tmp folder. Each one holds a place under the unsent-photo cap.
const processing = new Map();

export async function readBuffer(req, limit) {
  const chunks = [];
  let size = 0;
  try {
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new HttpError(413, 'image too large');
      chunks.push(c);
    }
  } catch (e) {
    // A client that goes away mid-upload is not a server error.
    if (e instanceof HttpError || !req.aborted) throw e;
    throw new HttpError(400, 'upload interrupted');
  }
  return Buffer.concat(chunks);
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

export function photoRoutes({ config }) {
  return [
    [
      'POST',
      '/api/photos',
      async ({ req, user }) => {
        // The place under the cap is taken before any of the body is read.
        const place = reservePhoto({
          dataDir: config.dataDir,
          user,
          maxPhotos: config.maxPhotosPerMessage,
        });
        try {
          return { photoId: await place.store(await readBuffer(req, MAX_IMAGE_BYTES)) };
        } finally {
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
