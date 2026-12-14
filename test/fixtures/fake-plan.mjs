#!/usr/bin/env node
// Stand-in for py/plan.py in route tests: logs each call (FAKE_PLAN_LOG), answers a tiny plan for the timeline's rev.
// FAKE_PLAN_FAIL=<file>: while it exists exit 1 with the JSON error plan.py prints.
import fs from 'node:fs';
import path from 'node:path';

const i = process.argv.indexOf('--root');
const root = process.argv[i + 1];
if (process.env.FAKE_PLAN_LOG) fs.appendFileSync(process.env.FAKE_PLAN_LOG, `plan ${root}\n`);
if (process.env.FAKE_PLAN_FAIL && fs.existsSync(process.env.FAKE_PLAN_FAIL)) {
  console.log(JSON.stringify({ ok: false, error: 'E_FAILED', message: 'plan broke' }));
  process.exit(1);
}
if (process.env.FAKE_PLAN_OKFALSE && fs.existsSync(process.env.FAKE_PLAN_OKFALSE)) {
  console.log(JSON.stringify({ ok: false, error: 'E_FAILED', message: 'plan said no' })); // exit 0, as a plan answering {ok:false}
  process.exit(0);
}
await new Promise((r) => setTimeout(r, Number(process.env.FAKE_PLAN_DELAY_MS ?? 50)));
const tl = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'));
let rev = tl.rev;
const skew = process.env.FAKE_PLAN_SKEW; // a file: while it exists the next answer is for rev + 1 (a write landed meanwhile), then it is removed
if (skew && fs.existsSync(skew)) {
  fs.rmSync(skew);
  rev += 1;
}
console.log(JSON.stringify({ rev, fps: tl.fps, size: tl.size, duration_f: 0, video: [], audio: [], captions: [], texts: [], warnings: [] }));
