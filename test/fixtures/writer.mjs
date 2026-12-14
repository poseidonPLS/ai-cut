// Test helper (Robustness, 7 Dec 2026): a separate writer process. node writer.mjs <root> <count> <actor>
// Commits <count> comments through the lockfile, retrying a busy lock (E_LOCK is retryable). Prints one JSON line:
// {done, retries, refused: [{code, message}]}. With AI_CUT_TEST_CRASH_AT set, the store kills this process at that point.
import { commit } from '../../lib/store.mjs';

const [root, countText, actor = 'writer'] = process.argv.slice(2);
const count = Number(countText);
let done = 0;
let retries = 0;
const refused = [];
for (let i = 0; i < count; i++) {
  for (;;) {
    try {
      commit(root, { op: 'comment', actor, args: { slot: 'a1-1', text: `${actor} ${i}` } }, { lockWaitMs: 200 });
      done++;
      break;
    } catch (e) {
      if (e.code === 'E_LOCK' && e.retryable) {
        retries++;
        continue;
      }
      refused.push({ code: e.code, message: e.message });
      break;
    }
  }
}
process.stdout.write(`${JSON.stringify({ done, retries, refused })}\n`);
