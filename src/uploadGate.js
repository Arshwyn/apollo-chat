// Bounds how many uploads are read and processed at once, overall and per user. The rest wait in arrival
// order with their bodies unread, so memory use does not grow with the number of requests, and a user with
// many waiting uploads does not hold up anyone else.
export function createUploadGate({ total = 3, perUser = 2 } = {}) {
  let active = 0;
  const running = new Map();
  const waiting = [];

  function pump() {
    for (let i = 0; i < waiting.length && active < total;) {
      const { user, start } = waiting[i];
      if ((running.get(user) ?? 0) >= perUser) i++;
      else {
        waiting.splice(i, 1);
        start();
      }
    }
  }

  function release(user) {
    active--;
    const left = running.get(user) - 1;
    if (left) running.set(user, left);
    else running.delete(user);
    pump();
  }

  // Resolves to a release function (safe to call twice) once the user may proceed, or to null when `signal`
  // aborts first.
  return function acquire(user, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(null);
      const entry = {
        user,
        start() {
          signal?.removeEventListener('abort', leave);
          active++;
          running.set(user, (running.get(user) ?? 0) + 1);
          let held = true;
          resolve(() => {
            if (!held) return;
            held = false;
            release(user);
          });
        },
      };
      function leave() {
        waiting.splice(waiting.indexOf(entry), 1);
        resolve(null);
      }
      signal?.addEventListener('abort', leave, { once: true });
      waiting.push(entry);
      pump();
    });
  };
}
