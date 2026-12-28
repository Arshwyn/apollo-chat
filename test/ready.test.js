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

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
let copies = 0;

// Loads a fresh copy of app.js whose chat list request answers with `status` (`fail` holds how many more
// requests to a path are answered 500). Returns what was posted to the parent, the notes shown in the
// message list and a way to press the new chat button.
async function boot(t, status, fail = {}) {
  const posted = [];
  const elements = new Map();
  const clicks = {};
  const byId = (id) => {
    if (!elements.has(id)) {
      const node = stub();
      node.addEventListener = (type, fn) => type === 'click' && (clicks[id] = fn);
      elements.set(id, node);
    }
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
    fetch: async (url, options) => {
      const failing = Object.keys(fail).find((path) => url.startsWith(path) && fail[path] > 0);
      if (failing) {
        fail[failing] -= 1;
        return reply({}, 500);
      }
      if (options?.method === 'POST') return reply(conversation);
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
  await import(`../public/js/app.js?copy=${++copies}`);
  await settle();
  return {
    posted,
    notes: byId('messages')
      .children.map((n) => n.textContent)
      .filter(Boolean),
    async newChat() {
      await clicks['new-btn']();
      await settle();
    },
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

for (const [what, path] of [
  ['the chat list', '/api/conversations'],
  ['the sign-in details', '/api/me'],
]) {
  test(`apollo-ready is posted once by a later load when ${what} failed at first`, async (t) => {
    const app = await boot(t, 200, { [path]: 1 });
    assert.deepEqual(app.posted, []);
    await app.newChat();
    await app.newChat();
    assert.equal(app.posted.filter((type) => type === 'apollo-ready').length, 1);
  });
}
