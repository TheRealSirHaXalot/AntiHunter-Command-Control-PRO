import assert from 'node:assert/strict';

import {
  isEspressifUsb,
  isNodeMeshLine,
  isOldNodeFleetEcho,
  nodeFleetSendAllowed,
  parseFleetSendReply,
  parseNodeRoster,
  planNodeSend,
  relayLineLength,
} from './node-link';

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

check('Espressif USB vendor id is recognized in every listing form', () => {
  assert.equal(isEspressifUsb('303a'), true);
  assert.equal(isEspressifUsb('303A'), true);
  assert.equal(isEspressifUsb('0x303a'), true);
  assert.equal(isEspressifUsb('10c4'), false);
  assert.equal(isEspressifUsb(undefined), false);
});

check('old node firmware echoes FLEET as a USB command', () => {
  assert.equal(isOldNodeFleetEcho('[USB CMD] FLEET'), true);
  assert.equal(isOldNodeFleetEcho('[USB CMD] FLEET\r'), true);
  assert.equal(isOldNodeFleetEcho('[USB CMD] STATUS'), false);
  assert.equal(isOldNodeFleetEcho('{"node":"AH01","peers":[]}'), false);
});

check('roster line names the node and its peers', () => {
  const line =
    '{"node":"AH01","peers":[{"id":"AH01","self":true,"age_ms":0},{"id":"AH02","age_ms":900,"alive":true}],"radios":[{"id":"RAD1"}]}';
  assert.deepEqual(parseNodeRoster(line), { node: 'AH01', peers: ['AH02'] });
  assert.equal(parseNodeRoster('{"node":"bad id","peers":[]}'), null);
  assert.equal(parseNodeRoster('{"node":"AH01",'), null);
  assert.equal(parseNodeRoster('AH01: STATUS: Mode:WiFi'), null);
});

check('FLEET_SEND replies', () => {
  assert.deepEqual(parseFleetSendReply('FLEET_SEND:200 Sent to AH02'), {
    code: 200,
    message: 'Sent to AH02',
  });
  assert.deepEqual(parseFleetSendReply('FLEET_SEND:400 Command not allowed'), {
    code: 400,
    message: 'Command not allowed',
  });
  assert.equal(parseFleetSendReply('[MESH TX] AH01: FLEET_SEND:200'), null);
});

check('only mesh lines pass in node mode', () => {
  assert.ok(isNodeMeshLine('[MESH RX] AH02: STATUS: Mode:WiFi'));
  assert.ok(isNodeMeshLine('[MESH TX] AH01: STATUS: Mode:WiFi'));
  assert.ok(!isNodeMeshLine('[FLEET] Sent: AH01: FLEET_CMD:AH01-1a2b:1:@AH02 STOP'));
  assert.ok(!isNodeMeshLine('[MESH] Processing message'));
  assert.ok(isNodeMeshLine('BE8214AC9D87 W -20 C6 N:Antihunter'));
  assert.ok(isNodeMeshLine('5E22DAF01BB2 W -85 C6'));
  assert.ok(!isNodeMeshLine('[HEAP] int=162564 largest=65524'));
});

check('FLEET_SEND list matches the firmware', () => {
  assert.ok(nodeFleetSendAllowed('STATUS'));
  assert.ok(nodeFleetSendAllowed('DEVICE_SCAN_START:2:300'));
  assert.ok(!nodeFleetSendAllowed('STATUS:1'));
  assert.ok(!nodeFleetSendAllowed('VIBSCAN_SET:1:pcap:60'));
});

check('command for the plugged-in node goes to it directly', () => {
  assert.deepEqual(planNodeSend('AH01', '@AH01 VIBSCAN_SET:1:pcap:60'), {
    kind: 'local',
    lines: ['@AH01 VIBSCAN_SET:1:pcap:60'],
  });
});

check('command for another node goes out with FLEET_SEND', () => {
  assert.deepEqual(planNodeSend('AH01', '@AH02 STATUS'), {
    kind: 'fleet',
    lines: [],
    fleetSend: 'FLEET_SEND:AH02 STATUS',
  });
  assert.deepEqual(planNodeSend('AH01', '@NODE_AH02 STOP'), {
    kind: 'fleet',
    lines: [],
    fleetSend: 'FLEET_SEND:AH02 STOP',
  });
});

check('@ALL runs on the plugged-in node and goes to the rest', () => {
  assert.deepEqual(planNodeSend('AH01', '@ALL DEVICE_SCAN_START:2:300'), {
    kind: 'fleet',
    lines: ['@ALL DEVICE_SCAN_START:2:300'],
    fleetSend: 'FLEET_SEND:ALL DEVICE_SCAN_START:2:300',
  });
});

check('command the node cannot pass on is refused with the reason', () => {
  assert.throws(
    () => planNodeSend('AH01', '@AH02 VIBSCAN_SET:1:pcap:60'),
    /cannot go from node AH01's USB/,
  );
  assert.throws(() => planNodeSend('AH01', '@ALL CONFIG_RSSI:-80'), /CONFIG_RSSI/);
});

check('relay length counts the relay wrapper', () => {
  assert.equal(
    relayLineLength('AH01', 'AH02', 'STOP'),
    'XXXXX: FLEET_CMD:AH01-xxxx:3:@AH02 STOP'.length,
  );
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log('ALL_PASS');
