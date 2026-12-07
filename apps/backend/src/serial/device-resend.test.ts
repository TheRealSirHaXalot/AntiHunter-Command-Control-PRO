import assert from 'node:assert/strict';

import { DeviceResendTracker, RESEND_LATE_DONE_MS, type ResendAsk } from './device-resend';
import { buildCommandPayload } from '../commands/command-builder';

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.message : error}`);
  }
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function sender(node: string, devices: number, rand: () => number) {
  const rows: string[] = [];
  for (let i = 0; i < devices; i++) {
    let row = '';
    for (let j = 0; j < 11; j++) row += B64[Math.floor(rand() * 64)];
    rows.push(i % 3 === 0 ? `${row}~Name${i}` : row);
  }
  const frames: string[] = [];
  let seq = 0;
  let cur = '';
  for (const row of rows) {
    const head = `${node}: DV${seq + 1}`;
    if (cur && head.length + cur.length + row.length + 1 > 150) {
      frames.push(`${node}: DV${++seq}${cur}`);
      cur = '';
    }
    cur += `|${row}`;
  }
  if (cur) frames.push(`${node}: DV${++seq}${cur}`);
  const done = `${node}: SCAN_DONE: W=${devices} B=0 U=${devices} H=0 TX=${devices} DUP=0 F=${frames.length}`;
  return { frames, done, devices };
}

test('all-node scan: acks start tracks, late SCAN_DONE is asked for, then closes', () => {
  const t = new DeviceResendTracker();
  t.commanded('ALL', 'DEVICE_SCAN_START:2:60', 0);
  assert.equal(t.heard('AH29: DEVICE_SCAN_ACK:STARTED', 100), 'started');
  assert.equal(t.heard('Rad: AH70: DEVICE_SCAN_ACK:STARTED', 100), 'started');
  assert.equal(t.heard('AH29: LIST_SCAN_DONE: Hits=0', 100), 'none');
  assert.equal(t.nextAsk(60000 + RESEND_LATE_DONE_MS - 1).result, 'none');
  const a = t.nextAsk(60100 + RESEND_LATE_DONE_MS);
  assert.equal(a.result, 'send');
  assert.equal(a.cmd, 'DEVICE_RESEND:1:');
  assert.equal(
    t.heard('AH29: SCAN_DONE: W=0 B=0 U=0 TX=0 DUP=0 F=0', 70000 + RESEND_LATE_DONE_MS),
    'done',
  );
  const r1 = t.nextAsk(70001 + RESEND_LATE_DONE_MS).result;
  const r2 = t.nextAsk(70002 + RESEND_LATE_DONE_MS).result;
  assert.ok(r1 === 'complete' || r1 === 'send');
  assert.notEqual(r2, 'none');
});

test('a scan this Command Center did not start is never asked about', () => {
  const t = new DeviceResendTracker();
  assert.equal(t.heard('AH29: DEVICE_SCAN_ACK:STARTED', 100), 'started');
  assert.equal(t.heard('AH29: SCAN_DONE: W=0 B=0 U=1 TX=1 DUP=0 F=2', 200), 'done');
  assert.equal(t.nextAsk(1000000).result, 'none');
});

test('missing frames are listed, relayed frames count, STOP closes the track', () => {
  const t = new DeviceResendTracker();
  t.commanded('AH68', 'DEVICE_SCAN_START:2:180', 1000);
  t.heard('AH68: DEVICE_SCAN_ACK:STARTED', 1100);
  t.heard('AH68: DV1|qrvM3e7/SAY~MyNetwork|ESIzRFVm1QA', 2000);
  t.heard('c5ah: AH68: DV3|AQIDBAUGuwA', 3000);
  t.heard('AH70: AH68: DV5|AQIDBAUHuwA', 4000);
  t.heard('AH68: SCAN_DONE: W=4 B=0 U=4 H=0 TX=4 DUP=0 F=5', 5000);
  assert.equal(t.nextAsk(5000).result, 'none');
  const a = t.nextAsk(8000);
  assert.equal(a.result, 'send');
  assert.equal(a.node, 'AH68');
  assert.equal(a.cmd, 'DEVICE_RESEND:1:2,4');
  assert.equal(a.missing, 2);
  t.heard('AH68: DV2|AQIDBAUIuwA', 9000);
  t.heard('AH68: DV4|AQIDBAUJuwA', 9500);
  const c = t.nextAsk(10000);
  assert.equal(c.result, 'complete');
  assert.equal(c.frames, 5);

  const u = new DeviceResendTracker();
  u.commanded('AH68', 'DEVICE_SCAN_START:2:180', 1000);
  u.heard('AH68: DEVICE_SCAN_ACK:STARTED', 1100);
  u.commanded('AH68', 'STOP', 2000);
  u.heard('AH68: SCAN_DONE: W=4 B=0 U=4 H=0 TX=4 DUP=0 F=5', 5000);
  assert.equal(u.nextAsk(1000000).result, 'none');
});

test('recovery over 300 lossy runs (0/8/16% loss each way, SCAN_DONE lost in 1 of 11)', () => {
  const seeds = 300;
  let complete = 0;
  let maxAsks = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const rand = rng(seed);
    const loss = (seed % 3) * 0.08;
    const s = sender('AH68', 50 + (seed % 400), rand);
    const t = new DeviceResendTracker();
    const got = new Set<number>();
    let now = 1000;
    t.commanded('AH68', 'DEVICE_SCAN_START:2:180', now);
    const air = (line: string) => {
      if (rand() < loss) return;
      t.heard(line, now);
      const m = /: DV(\d+)\|/.exec(line);
      if (m) got.add(Number(m[1]));
    };
    air('AH68: DEVICE_SCAN_ACK:STARTED');
    for (const f of s.frames) {
      now += 2200;
      air(f);
    }
    now = 1000 + 180000;
    const doneLost = seed % 11 === 0;
    if (!doneLost) air(s.done);
    let asks = 0;
    let a: ResendAsk = { result: 'none', node: '', cmd: '', frames: 0, missing: 0, rows: 0 };
    for (let step = 0; step < 4000 && a.result !== 'complete' && a.result !== 'gave-up'; step++) {
      now += 1000;
      a = t.nextAsk(now);
      if (a.result !== 'send') continue;
      asks++;
      assert.match(a.cmd, /^DEVICE_RESEND:\d+:[\d,]*$/);
      const built = buildCommandPayload({
        target: `@${a.node}`,
        name: 'DEVICE_RESEND',
        params: a.cmd.split(':').slice(1).filter(Boolean),
      });
      assert.equal(built.line, `@${a.node} ${a.cmd}`);
      if (rand() < loss) continue;
      const list = a.cmd.split(':')[2];
      if (!list) {
        air(s.done);
        continue;
      }
      for (const n of list.split(',').map(Number)) {
        if (n >= 1 && n <= s.frames.length) {
          now += 2200;
          air(s.frames[n - 1]);
        }
      }
    }
    maxAsks = Math.max(maxAsks, asks);
    if (a.result === 'complete') {
      complete++;
      assert.equal(got.size, s.frames.length);
    }
    if (loss === 0) {
      assert.equal(a.result, 'complete');
      assert.equal(asks, doneLost ? 1 : 0);
    }
  }
  console.log(`    recovery: complete=${complete}/${seeds} max_asks=${maxAsks}`);
  assert.ok(complete >= (seeds * 99) / 100);
});

test('builder sends DEVICE_RESEND to one node, with the trailing colon the node needs', () => {
  assert.equal(
    buildCommandPayload({ target: '@AH29', name: 'DEVICE_RESEND', params: ['12'] }).line,
    '@AH29 DEVICE_RESEND:12:',
  );
  assert.equal(
    buildCommandPayload({ target: '@AH29', name: 'DEVICE_RESEND', params: ['12', '4,9'] }).line,
    '@AH29 DEVICE_RESEND:12:4,9',
  );
  assert.throws(() =>
    buildCommandPayload({ target: '@ALL', name: 'DEVICE_RESEND', params: ['12'] }),
  );
  assert.throws(() =>
    buildCommandPayload({ target: '@AH29', name: 'DEVICE_RESEND', params: ['12', '4;9'] }),
  );
});

console.log(`  ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
