// Lines the node firmware sends that AHCC did not understand, and replies it did not match to a command.
// Sources:
// the node names the merged and the kept identity | node firmware common/src/randomization.cpp:1449
// BASELINE_TRILAT takes on or off and 10 to 3600 seconds | node firmware common/src/network_mesh.cpp:1620
// the baseline triangulation replies and the anomaly line | node firmware docs/mesh-commands.md:86
// CONFIG_GPS takes a position, off or nothing | node firmware docs/mesh-commands.md:66
// what a wired node passes on | node firmware common/src/network.cpp:219
// the replies to stop, heartbeat, battery saver, vibration and probe commands | node firmware docs/mesh-commands.md:35
import assert from 'node:assert/strict';

import { planNodeSend } from './node-link';
import { MeshtasticRewriteParser } from './protocols/meshtastic-rewrite.parser';
import { stripRelayPrefix } from './relay-prefix';
import type { SerialAlertEvent, SerialCommandAck, SerialParseResult } from './serial.types';
import { finalStatus, resolveAck } from '../commands/ack-map';
import { buildCommandPayload } from '../commands/command-builder';

const MAC = ['02', '00', '00', '00', '00', '01'].join(':');
let failed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}: ${(err as Error).message}`);
  }
}

const parse = (line: string): SerialParseResult[] => new MeshtasticRewriteParser().parseLine(line);
const alertOf = (line: string) =>
  parse(line).find((r) => r.kind === 'alert') as SerialAlertEvent | undefined;
const resultOf = (line: string) =>
  parse(line)
    .map((r) => (r.kind === 'command-result' ? r.command : undefined))
    .find(Boolean);

check('a merged identity names the old and the kept tag', () => {
  const alert = alertOf('AH01: IDENTITY_MERGED:T-000B INTO:T-0002');
  assert.equal(alert?.category, 'randomization');
  assert.deepEqual(alert?.data, { event: 'merged', tag: 'T-000B', into: 'T-0002' });
  assert.match(alert?.message ?? '', /T-000B.*same device.*T-0002/);
});

check('a relayed merge loses the relay prefix', () => {
  assert.equal(
    stripRelayPrefix('c5ah: AH01: IDENTITY_MERGED:T-000B INTO:T-0002'),
    'AH01: IDENTITY_MERGED:T-000B INTO:T-0002',
  );
});

check('a node that starts triangulating a new device', () => {
  const alert = alertOf(`AH01: ANOMALY-TRILAT: ${MAC} 60s`);
  assert.equal(alert?.category, 'anomaly');
  assert.deepEqual(alert?.data, { kind: 'TRILAT', mac: MAC, seconds: 60 });
});

check('status replies finish their command', () => {
  assert.equal(resultOf('AH01: BASELINE_TRILAT_STATUS: ON 60s'), 'BASELINE_TRILAT_STATUS');
  assert.equal(
    resultOf(
      'AH01: BASELINE_STATUS: Scanning:NO Established:NO Devices:0 Anomalies:0 Phase1:ACTIVE',
    ),
    'BASELINE_STATUS',
  );
  assert.equal(resultOf('AH01: VIBRATION_STATUS: Last vibration: 5'), 'VIBRATION_STATUS');
  assert.equal(resultOf('AH01: TRIANGULATE_RESULTS:NO_DATA'), 'TRIANGULATE_RESULTS');
  assert.equal(resultOf('AH01: TRIANGULATE_RESULTS_END'), 'TRIANGULATE_RESULTS');
});

check('BASELINE_TRILAT is sent the way the node reads it', () => {
  const line = (params: string[]) =>
    buildCommandPayload({ target: '@AH01', name: 'BASELINE_TRILAT', params }).line;
  assert.equal(line(['on', '90']), '@AH01 BASELINE_TRILAT:ON:90');
  assert.equal(line(['ON']), '@AH01 BASELINE_TRILAT:ON');
  assert.equal(line(['off']), '@AH01 BASELINE_TRILAT:OFF');
  for (const bad of [[], ['maybe'], ['on', '9'], ['on', '3601'], ['off', '60'], ['on', '1e2']]) {
    assert.throws(() => line(bad), `${bad}`);
  }
  assert.equal(
    buildCommandPayload({ target: '@AH01', name: 'BASELINE_TRILAT_STATUS', params: [] }).line,
    '@AH01 BASELINE_TRILAT_STATUS',
  );
});

check('CONFIG_GPS sets, clears and reads the fixed position', () => {
  const line = (params: string[]) =>
    buildCommandPayload({ target: '@AH01', name: 'CONFIG_GPS', params }).line;
  assert.equal(line(['12.34,-56.78']), '@AH01 CONFIG_GPS:12.34,-56.78');
  assert.equal(line(['12.34 -56.78']), '@AH01 CONFIG_GPS:12.34,-56.78');
  assert.equal(line(['off']), '@AH01 CONFIG_GPS:OFF');
  assert.equal(line([]), '@AH01 CONFIG_GPS');
  for (const bad of ['91,0', '0,181', '12', 'x,y', '1,2,3']) {
    assert.throws(() => line([bad]), bad);
  }
});

check('a wired node passes these commands to other nodes', () => {
  for (const command of ['BASELINE_TRILAT:ON:90', 'BASELINE_TRILAT_STATUS', 'CONFIG_GPS']) {
    assert.deepEqual(planNodeSend('AH01', `@AH02 ${command}`), {
      kind: 'fleet',
      lines: [],
      fleetSend: `FLEET_SEND:AH02 ${command}`,
    });
  }
});

const replies: Array<[string, string, 'OK' | 'ERROR' | undefined]> = [
  ['AH01: STOP_ACK:OK', 'STOP', 'OK'],
  ['AH01: HB_ACK:ENABLED', 'HB_ON', 'OK'],
  ['AH01: HB_ACK:DISABLED', 'HB_OFF', 'OK'],
  ['AH01: HB_ACK:INTERVAL 10min', 'HB_INTERVAL', 'OK'],
  ['AH01: BATTERY_SAVER_ACK:STARTED Interval:5min', 'BATTERY_SAVER_START', 'OK'],
  ['AH01: BATTERY_SAVER_ACK:STOPPED', 'BATTERY_SAVER_STOP', 'OK'],
  ['AH01: VIBRATION_ON_ACK:OK', 'VIBRATION_ON', 'OK'],
  ['AH01: VIBRATION_OFF_ACK:OK', 'VIBRATION_OFF', 'OK'],
  ['AH01: PROBE_ACK:STARTED', 'PROBE_START', undefined],
  ['AH01: PROBE_ACK:STOPPED', 'PROBE_STOP', 'OK'],
  ['AH01: PROBE_ACK:BUSY', 'PROBE_START', 'ERROR'],
  ['AH01: AUTOERASE_ACK:DISABLED', 'AUTOERASE_DISABLE', 'OK'],
  ['AH01: AUTOERASE_ACK:ENABLED', 'AUTOERASE_ENABLE', 'OK'],
  ['AH01: BASELINE_TRILAT_ACK:ON:90', 'BASELINE_TRILAT', 'OK'],
  ['AH01: BASELINE_TRILAT_ACK:INVALID', 'BASELINE_TRILAT', 'ERROR'],
  ['AH01: CONFIG_ACK:GPS:CLEARED', 'CONFIG_GPS', 'OK'],
  ['AH01: CONFIG_ACK:GPS:INVALID', 'CONFIG_GPS', 'ERROR'],
  ['AH01: SCAN_ACK:STARTED', 'SCAN_START', undefined],
  ['AH01: SCAN_ACK:BUSY', 'SCAN_START', 'ERROR'],
  ['AH01: SCAN_DONE: W=1 B=2 U=3 H=0 TX=3 DUP=0', 'DEVICE_SCAN_START', 'OK'],
  ['AH01: LIST_SCAN_DONE: Hits=0 Unique=0 Targets=0 TX=0 PEND=0', 'SCAN_START', 'OK'],
  ['AH01: DRONE_DONE: Detected=0 Unique=0 TX=0', 'DRONE_START', 'OK'],
  ['AH01: DEAUTH_DONE: Total=0 Deauth=0 Disassoc=0 TX=0', 'DEAUTH_START', 'OK'],
];
for (const [line, command, status] of replies) {
  check(`${line.slice(6)} answers ${command}`, () => {
    const ack = parse(line).find((r) => r.kind === 'command-ack') as SerialCommandAck;
    const names = resolveAck(ack.ackType, ack.status);
    assert.ok(names?.includes(command), `credited to ${names}`);
    assert.equal(finalStatus(ack.ackType, ack.status, '@AH01'), status);
  });
}

check('one busy node does not fail a command to all nodes', () => {
  assert.equal(finalStatus('SCAN_ACK', 'BUSY', '@ALL'), undefined);
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log('ALL_PASS');
