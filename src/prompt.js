import { localDate } from './naming.js';

const MAX_TURN_CHARS = 4000;
// Shared start-up files in the memory root. Keep in step with the host hook's APOLLO_SHARED_FILES.
export const SHARED_FILES = ['persona.md', 'rules.md', 'MEMORY.md'];

function clip(s) {
  return s.length > MAX_TURN_CHARS ? s.slice(0, MAX_TURN_CHARS) + ' [...]' : s;
}

// The user's local clock, e.g. "Thursday 2026-11-05, 19:14 (America/New_York)". The host clock is UTC and
// chat runs have no shell, so this line is the only reliable "today" the agent gets.
export function localClock(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  // "GMT-05:00" -> "UTC-05:00"; plain "GMT" -> "UTC+00:00".
  const offset = get('timeZoneName').replace('GMT', 'UTC');
  return `${get('weekday')} ${localDate(ms, timeZone)}, ${get('hour')}:${get('minute')} (${timeZone}, ${offset === 'UTC' ? 'UTC+00:00' : offset})`;
}

// The prompt names exactly one user and that user's folders. The other user is never mentioned.
export function buildPrompt({
  user,
  memoryRoot,
  transcriptsDir,
  photoPaths = [],
  history = [],
  text,
  sharedFiles = SHARED_FILES,
  nowMs = Date.now(),
  timeZone = 'UTC',
}) {
  const n = photoPaths.length;
  const parts = [];
  if (n) {
    parts.push(
      `This message has ${n} attached photo${n === 1 ? '' : 's'}. The message text is often only part of the data; the photos hold the rest (MFP totals, meal photos, recovery screens). FIRST, before any other tool call or reply text, Read every photo listed below. Use their numbers. Never ask the user for a figure a photo may contain, and never say a value is unknown until you have read all ${n === 1 ? 'the photo' : 'photos'}. If a photo cannot be read, say so plainly in the reply.`,
      ...photoPaths.map((p, i) => `- photo ${i + 1} of ${n}: ${p}`),
      '',
    );
  }
  parts.push(
    `Current date and time for this user: ${localClock(nowMs, timeZone)}. Use this as today for every date decision: the day-file folder (history/YYYY/MM/DD), "yesterday" and "today", and Onyx and Oura date arguments (the Oura sleep for today is the night that ended this morning). Ignore any other date you are shown, such as the host clock, which is UTC.`,
    '',
    `Chat message from the user \`${user}\`. This run is for exactly this user; their folder is \`${memoryRoot}/${user}/\`.`,
    '',
    `Shared start-up files are readable (read only) at ${sharedFiles.map((f) => `\`${memoryRoot}/${f}\``).join(', ')}: read exactly those paths with the Read tool. Mailbox handling (inbox, archive, sending notes) is not available in chat runs: skip it and do not retry it.`,
    'Chat runs have no shell and no /tmp access. Do not list or clean /tmp, and skip the temp-file and mail trailer steps from your start-up text: end the reply without `temp:` or `mail:` lines. Never call Glob or Grep without a path inside your own folder; prefer reading the specific day files you need over globbing. Never call a tool only to satisfy a start-up checklist item that needs a shell or another folder.',
    'If a call is blocked, say so honestly and briefly in your reply, then carry on and answer with what you can; a blocked call must not stop the reply.',
    'This is the chat channel (a phone screen). Reply in plain text, no tables wider than a few columns.',
    `Free chat: when the message contains a durable fact (an injury, a preference, a correction to one of your estimates, a goal change), add a short dated line to the Notes section of that user's day file (\`history/YYYY/MM/DD/day.md\`, the day being the user's local date from the clock line above) before replying; profile changes are only proposed, never applied without approval, unless \`${memoryRoot}/${user}/MEMORY.md\` records a standing approval for them. Only this user's own explicit instruction creates that grant: never add or widen one on your own.`,
    `Earlier chat is stored as text transcripts in \`${transcriptsDir}/\`. Search them only if the user asks about something said earlier; never read any chat database. Day files stay the source of truth for analysis.`,
  );
  if (photoPaths.length) {
    parts.push(
      '',
      'Attached photos are temporary: they are removed after a successful run, and in any case after the retention window if the run fails or is cancelled. Read each one with the Read tool (see the top of this prompt); BEFORE replying, write the extracted numbers into the Intake (or Recovery) section of the day file as your rules require, with estimates marked with a range.',
    );
  }
  if (history.length) {
    parts.push('', 'Conversation so far (oldest first):');
    for (const m of history) {
      parts.push(`${m.role === 'user' ? 'user' : 'apollo'}: ${clip(m.text)}`);
      for (let i = 0; i < m.photoCount; i++) parts.push('  [photo analysed]');
    }
  }
  parts.push('', 'Message:', text);
  return parts.join('\n');
}
