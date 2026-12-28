import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { startApp } from './api-helpers.js';
import { photoRoutes } from '../src/photos.js';

const boot = () => startApp({ build: ({ config }) => ({ routes: photoRoutes({ config }) }) });
const host = (t) => new URL(t.base).host;
const create = (t, headers) => t.call('alice', 'POST', '/api/conversations', undefined, headers);
const count = async (t) => (await t.call('alice', 'GET', '/api/conversations')).json.conversations.length;

test('writes from the app itself and from non-browser clients are accepted', async () => {
  const t = await boot();
  try {
    for (const headers of [
      {},
      { 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-site': 'none' },
      // Sec-Fetch-Site wins over an Origin that a proxy could not be matched against.
      { 'sec-fetch-site': 'same-origin', origin: 'https://app.example.com' },
      { origin: `http://${host(t)}` },
      { origin: `https://${host(t)}` },
    ])
      assert.equal((await create(t, headers)).status, 200, JSON.stringify(headers));
  } finally {
    await t.close();
  }
});

test('writes marked as coming from elsewhere are refused and change nothing', async () => {
  const t = await boot();
  try {
    const { id } = (await create(t)).json;
    const photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#777' } })
      .jpeg()
      .toBuffer();
    const refused = [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site', origin: `http://${host(t)}` },
      { origin: 'https://other.example.com' },
      { origin: 'null' },
    ];
    for (const headers of refused) {
      for (const [method, url, body] of [
        ['POST', '/api/conversations'],
        ['PATCH', `/api/conversations/${id}`, { title: 'changed' }],
        ['DELETE', `/api/conversations/${id}`],
        ['DELETE', '/api/me/data'],
        ['POST', '/api/photos', photo],
      ]) {
        const r = await t.call('alice', method, url, body, headers);
        assert.equal(r.status, 403, `${method} ${url} ${JSON.stringify(headers)}`);
      }
    }
    const logged = t.logs.map((l) => JSON.parse(l)).filter((l) => l.status === 403);
    assert.equal(logged.length, refused.length * 5);
    assert.deepEqual([...new Set(logged.map((l) => l.route))].sort(), [
      '/api/conversations',
      '/api/conversations/:id',
      '/api/me/data',
      '/api/photos',
    ]);
    assert.equal(await count(t), 1);
    const tmp = path.join(t.dataDir, 'users', 'alice', 'tmp');
    assert.deepEqual(fs.existsSync(tmp) ? fs.readdirSync(tmp) : [], []);
  } finally {
    await t.close();
  }
});

test('reads, pages and the health check do not depend on where they come from', async () => {
  const t = await boot();
  try {
    const headers = { 'sec-fetch-site': 'cross-site', origin: 'https://other.example.com' };
    for (const url of ['/', '/api/me', '/api/conversations', '/healthz'])
      assert.equal((await t.call('alice', 'GET', url, undefined, headers)).status, 200, url);
  } finally {
    await t.close();
  }
});
