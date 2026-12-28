import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt } from '../src/prompt.js';

const base = {
  user: 'alice',
  memoryRoot: '/path/to/memory',
  transcriptsDir: '/path/to/transcripts',
  text: 'hello',
  nowMs: Date.parse('2026-11-05T10:00:00Z'),
  timeZone: 'UTC',
};

test('the photo instruction states retention accurately and keeps the write-before-reply rule', () => {
  const p = buildPrompt({ ...base, photoPaths: ['/path/to/tmp/run-1/photo-1.jpg'] });
  assert.match(p, /Attached photos are temporary/);
  assert.match(p, /removed after a successful run/);
  assert.match(p, /after the retention window if the run fails or is cancelled/);
  assert.ok(!p.includes('deleted when this run ends'));
  assert.ok(!/\d+\s*(h|hours)\b/i.test(p.split('Attached photos are temporary')[1].split('\n')[0]));
  assert.match(p, /BEFORE replying/);
  assert.match(p, /Read each one with the Read tool \(see the top of this prompt\)/);
  assert.ok(!p.includes('You have read each one'));
  assert.match(p, /\/path\/to\/tmp\/run-1\/photo-1\.jpg/);
});

test('photos are announced first: count, numbered paths, read all before replying, never ask', () => {
  const p = buildPrompt({ ...base, photoPaths: ['/path/to/tmp/run-1/a.jpg', '/path/to/tmp/run-1/b.jpg'] });
  assert.match(p, /^This message has 2 attached photos\./);
  assert.match(p, /FIRST, before any other tool call or reply text, Read every photo/);
  assert.match(p, /Never ask the user for a figure a photo may contain/);
  assert.match(p, /photo 1 of 2: \/path\/to\/tmp\/run-1\/a\.jpg/);
  assert.match(p, /photo 2 of 2: \/path\/to\/tmp\/run-1\/b\.jpg/);
  const at = p.indexOf('FIRST, before');
  assert.ok(at < p.indexOf('Current date and time'));
  assert.ok(at < p.indexOf('Free chat:'));
  assert.ok(at < p.indexOf('\nMessage:\n'));
});

test('a single photo is announced in the singular', () => {
  assert.match(
    buildPrompt({ ...base, photoPaths: ['/path/to/tmp/a.jpg'] }),
    /^This message has 1 attached photo\./,
  );
});

test('without photos the prompt has no photo instruction', () => {
  const p = buildPrompt(base);
  assert.ok(!p.includes('Attached photos') && !p.includes('attached photo'));
});

test('note and photo saving point at the one day file per day', () => {
  const p = buildPrompt({ ...base, photoPaths: ['/path/to/tmp/run-1/photo-1.jpg'] });
  assert.match(p, /Notes section/);
  assert.match(p, /day\.md/);
  assert.match(p, /Intake \(or Recovery\)/);
  assert.match(p, /estimates marked with a range/);
  assert.match(p, /BEFORE replying/);
  assert.ok(!p.includes('saved note'));
  assert.ok(!p.includes("save a short dated note in that user's history folder"));
  assert.ok(!p.includes('`Intake:` line'));
  assert.match(
    p,
    /profile changes are only proposed, never applied without approval, unless `\/path\/to\/memory\/[a-z0-9_]+\/MEMORY\.md` records a standing approval for them/,
  );
  assert.ok(p.includes(`\`${base.memoryRoot}/${base.user}/MEMORY.md\``));
  assert.match(p, /Only this user.s own explicit instruction creates that grant: never add or widen one/);
});

test('the prompt names only the one user', () => {
  const p = buildPrompt({ ...base, user: 'alice' });
  assert.match(p, /`alice`/);
  assert.ok(!p.includes('bob'));
});
