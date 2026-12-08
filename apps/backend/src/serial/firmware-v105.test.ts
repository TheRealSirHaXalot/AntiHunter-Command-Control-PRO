import assert from 'node:assert/strict';

import { MeshtasticRewriteParser } from './protocols/meshtastic-rewrite.parser';
import type {
  SerialAlertEvent,
  SerialCommandAck,
  SerialCommandResult,
  SerialDeviceSeen,
  SerialNodeTelemetry,
  SerialParseResult,
} from './serial.types';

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

function only<K extends SerialParseResult['kind']>(
  results: SerialParseResult[],
  kind: K,
): Extract<SerialParseResult, { kind: K }> {
  const found = results.filter((r) => r.kind === kind);
  assert.equal(found.length, 1, `expected one ${kind}, got ${results.map((r) => r.kind)}`);
  return found[0] as Extract<SerialParseResult, { kind: K }>;
}

test('STATUS with Rst, Camp and GPS keeps the node position', () => {
  const parser = new MeshtasticRewriteParser();
  const results = parser.parseLine(
    'AH01: STATUS: Mode:WiFi+BLE Scan:IDLE Hits:0 Temp:41.5C Up:00:12:03 Rst:POWERON Camp:site-a GPS:12.345334,-54.321611 HDOP=0.8',
  );
  const telemetry = only(results, 'node-telemetry') as SerialNodeTelemetry;
  assert.equal(telemetry.nodeId, 'AH01');
  assert.equal(telemetry.lat, 12.345334);
  assert.equal(telemetry.lon, -54.321611);
  assert.equal(telemetry.temperatureC, 41.5);
  const result = only(results, 'command-result') as SerialCommandResult;
  assert.equal(result.command, 'STATUS');
  assert.match(result.payload, /Rst:POWERON Camp:site-a/);
});

test('STATUS with Rst and GPS but no Camp', () => {
  const parser = new MeshtasticRewriteParser();
  const telemetry = only(
    parser.parseLine(
      'AH01: STATUS: Mode:WiFi Scan:ACTIVE Hits:3 Temp:41.5C Up:00:12:03 Rst:TASK_WDT GPS:12.5,-54.5 HDOP=99.9',
    ),
    'node-telemetry',
  ) as SerialNodeTelemetry;
  assert.equal(telemetry.lat, 12.5);
  assert.equal(telemetry.lon, -54.5);
});

test('STATUS with Rst only has no position, old format with GPS still parses', () => {
  const parser = new MeshtasticRewriteParser();
  const noGps = only(
    parser.parseLine('AH01: STATUS: Mode:BLE Scan:IDLE Hits:0 Temp:25.0C Up:00:05:00 Rst:SW'),
    'node-telemetry',
  ) as SerialNodeTelemetry;
  assert.equal(noGps.lat, undefined);
  const old = only(
    parser.parseLine(
      'AH01: STATUS: Mode:WiFi Scan:IDLE Hits:0 Temp:25.0C Up:00:05:00 GPS:12.5,-54.5 HDOP=1.0',
    ),
    'node-telemetry',
  ) as SerialNodeTelemetry;
  assert.equal(old.lat, 12.5);
});

test('SUMMARY becomes a command result', () => {
  const parser = new MeshtasticRewriteParser();
  const result = only(
    parser.parseLine(
      'AH01: SUMMARY: Mode:WiFi+BLE Scan:IDLE Dev:120 Tgt:4 Hits:7 Inc:2 Camp:site-a Up:00:12:03',
    ),
    'command-result',
  ) as SerialCommandResult;
  assert.equal(result.command, 'SUMMARY');
  assert.equal(result.nodeId, 'AH01');
  const minimal = only(
    parser.parseLine('AH01: SUMMARY: Mode:BLE Scan:IDLE Dev:0 Tgt:0 Hits:0 Up:00:00:05'),
    'command-result',
  ) as SerialCommandResult;
  assert.equal(minimal.command, 'SUMMARY');
});

test('DEVICE continuation rows arriving as separate lines inherit the sender', () => {
  const parser = new MeshtasticRewriteParser();
  parser.parseLine('AH01: DEVICE:AA:BB:CC:DD:EE:FF W -72 C6');
  const cont = only(
    parser.parseLine('112233445566 B -85 N:Speaker'),
    'device-seen',
  ) as SerialDeviceSeen;
  assert.equal(cont.nodeId, 'AH01');
  assert.equal(cont.mac, '11:22:33:44:55:66');
  assert.equal(cont.type, 'BLE');
  assert.equal(cont.name, 'Speaker');
});

test('a bare continuation row without a preceding DEVICE row is not parsed as a device', () => {
  const parser = new MeshtasticRewriteParser();
  const results = parser.parseLine('112233445566 B -85 N:Speaker');
  assert.equal(results.filter((r) => r.kind === 'device-seen').length, 0);
  parser.parseLine('AH01: DEVICE:AA:BB:CC:DD:EE:FF W -72');
  parser.reset();
  assert.equal(
    parser.parseLine('112233445566 B -85').filter((r) => r.kind === 'device-seen').length,
    0,
  );
});

test('DRONE_LOST', () => {
  const parser = new MeshtasticRewriteParser();
  const alert = only(
    parser.parseLine('AH01: DRONE_LOST: AA:BB:CC:DD:EE:FF ID:DJI-Mini3 AGE:45'),
    'alert',
  ) as SerialAlertEvent;
  assert.equal(alert.data?.event, 'drone-lost');
  assert.equal(alert.data?.ageSeconds, 45);
  assert.equal(alert.data?.droneId, 'DJI-Mini3');
  const noId = only(
    parser.parseLine('AH01: DRONE_LOST: AA:BB:CC:DD:EE:FF AGE:9'),
    'alert',
  ) as SerialAlertEvent;
  assert.equal(noId.data?.ageSeconds, 9);
});

test('ERASE_TOKEN with hex token and Expires', () => {
  const parser = new MeshtasticRewriteParser();
  const results = parser.parseLine('AH01: ERASE_TOKEN:AH_0A1B2C3D_4E5F6A7B_0000012C Expires:300s');
  const alert = only(results, 'alert') as SerialAlertEvent;
  assert.equal(alert.data?.token, 'AH_0A1B2C3D_4E5F6A7B_0000012C');
  assert.equal(alert.data?.expiresSeconds, 300);
  const ack = only(results, 'command-ack') as SerialCommandAck;
  assert.equal(ack.ackType, 'ERASE_TOKEN');
  assert.equal(ack.status, 'OK');
});

test('ERASE_TOKEN rate limited', () => {
  const parser = new MeshtasticRewriteParser();
  const results = parser.parseLine('AH01: ERASE_TOKEN:RATE_LIMITED');
  const alert = only(results, 'alert') as SerialAlertEvent;
  assert.equal(alert.data?.rateLimited, true);
  assert.equal(alert.data?.token, undefined);
  assert.equal((only(results, 'command-ack') as SerialCommandAck).status, 'RATE_LIMITED');
});

test('ERASE_ACK statuses are surfaced as command acks', () => {
  const parser = new MeshtasticRewriteParser();
  for (const status of ['COMPLETE', 'FAILED', 'BUSY', 'DENIED', 'SET_KEY_FIRST']) {
    const ack = only(
      parser.parseLine(`AH01: ERASE_ACK:${status}`),
      'command-ack',
    ) as SerialCommandAck;
    assert.equal(ack.ackType, 'ERASE_ACK', status);
    assert.equal(ack.status, status);
  }
  const cancel = only(
    parser.parseLine('AH01: ERASE_ACK:CANCELED'),
    'command-ack',
  ) as SerialCommandAck;
  assert.equal(cancel.ackType, 'ERASE_CANCEL_ACK');
  assert.equal(cancel.status, 'CANCELED');
});

test('old ERASE_TOKEN format still parses', () => {
  const parser = new MeshtasticRewriteParser();
  const alert = only(
    parser.parseLine('AH01: ERASE_TOKEN:tok123 Time:30s'),
    'alert',
  ) as SerialAlertEvent;
  assert.equal(alert.data?.token, 'tok123');
  assert.equal(alert.data?.time, 30);
});

test('FLEET_AP and FLEET_RADIO are coordination alerts', () => {
  const parser = new MeshtasticRewriteParser();
  for (const line of [
    'AH01: FLEET_AP:AA:BB:CC:DD:EE:FF',
    'AH01: FLEET_RADIO:AH07:ah07',
    'AH01: CSI_PEER:AA:BB:CC:DD:EE:FF',
  ]) {
    const alert = only(parser.parseLine(line), 'alert') as SerialAlertEvent;
    assert.equal(alert.category, 'mesh-coordination', line);
    assert.equal(alert.level, 'INFO');
  }
});

test('CONFIG_ACK with a setting name maps to that setting ack', () => {
  const parser = new MeshtasticRewriteParser();
  const cases: Array<[string, string, string]> = [
    ['AH01: CONFIG_ACK:BLE_LONGRANGE:1', 'BLE_LONGRANGE_ACK', 'OK'],
    ['AH01: CONFIG_ACK:BLE_CLASSIFY:0', 'BLE_CLASSIFY_ACK', 'OK'],
    ['AH01: CONFIG_ACK:SESSION_DEDUP:1', 'SESSION_DEDUP_ACK', 'OK'],
    ['AH01: CONFIG_ACK:DEDUP_TTL:300', 'DEDUP_TTL_ACK', 'OK'],
    ['AH01: CONFIG_ACK:DEDUP_TTL:INVALID', 'DEDUP_TTL_ACK', 'ERROR'],
    ['AH01: CONFIG_ACK:NODE_ID:OK', 'NODE_ID_ACK', 'OK'],
    ['AH01: CONFIG_ACK:NODE_ID:INVALID_LENGTH', 'NODE_ID_ACK', 'ERROR'],
    ['AH01: CONFIG_ACK:RSSI:INVALID_RANGE', 'RSSI_ACK', 'ERROR'],
    ['AH01: CONFIG_ACK:CHANNELS:1..11', 'CHANNELS_ACK', 'OK'],
    ['AH01: CONFIG_ACK:TARGETS:FAILED', 'TARGETS_ACK', 'ERROR'],
    ['AH01: CONFIG_ACK:ERASE_PSK:DENIED', 'ERASE_PSK_ACK', 'ERROR'],
    ['AH01: CONFIG_ACK:BAND:2', 'BAND_ACK', 'OK'],
    ['AH01: CONFIG_ACK:OK', 'CONFIG_ACK', 'OK'],
  ];
  for (const [line, ackType, status] of cases) {
    const parsed = only(parser.parseLine(line), 'command-ack') as SerialCommandAck;
    assert.equal(parsed.ackType, ackType, line);
    assert.equal(parsed.status, status, line);
    assert.equal(parsed.nodeId, 'AH01', line);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
