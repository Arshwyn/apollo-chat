// Runs the real page script against a stub DOM and a stub server, and records what reaches the hosting page.
import test from 'node:test';
import assert from 'node:assert/strict';

// Any property, call or iteration on the stub yields another stub.
function stub() {
  const own = { textContent: '', children: [] };
  const node = new Proxy(function () {}, {
    get(_, key) {
      if (key === 'then') return undefined;
      if (key === Symbol.iterator) return [][Symbol.iterator].bind([]);
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'append') return (...nodes) => own.children.push(...nodes);
      if (!(key in own)) own[key] = stub();
      return own[key];
    },
    set(_, key, value) {
      own[key] = value;
      return true;
    },
    apply: () => stub(),
  });
  return node;
}

// Loads a fresh copy of app.js whose chat list request answers with `status`; returns what was posted
// to the parent and the notes shown in the message list.
async function boot(t, status) {
  const posted = [];
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, stub());
    return elements.get(id);
  };
  const win = stub();
  win.parent = { postMessage: (message) => posted.push(message.type) };
  const reply = (body, code = 200) => new Response(JSON.stringify(body), { status: code });
  const conversation = { id: 'c1', title: 'Chat' };
  const globals = {
    window: win,
    document: Object.assign(stub(), { getElementById: byId, createElement: stub, createElementNS: stub }),
    navigator: { onLine: true },
    fetch: async (url) => {
      if (url.startsWith('/api/me')) return reply({ limits: {}, embedParent: 'https://hub.example.com' });
      if (url.startsWith('/api/conversations/c1')) return reply({ conversation, messages: [] });
      return reply({ conversations: [conversation] }, status);
    },
  };
  const before = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, value] of Object.entries(globals))
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [k, descriptor] of before)
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else delete globalThis[k];
  });
  await import(`../public/js/app.js?status=${status}`);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  return {
    posted,
    notes: byId('messages')
      .children.map((n) => n.textContent)
      .filter(Boolean),
  };
}

test('apollo-ready is posted once the chats have loaded', async (t) => {
  const { posted, notes } = await boot(t, 200);
  assert.equal(posted.filter((type) => type === 'apollo-ready').length, 1);
  assert.deepEqual(notes, []);
});

test('apollo-ready is not posted when the chats cannot be loaded', async (t) => {
  const { posted, notes } = await boot(t, 500);
  assert.deepEqual(posted, []);
  assert.deepEqual(notes, ['Could not load your chats.']);
});
