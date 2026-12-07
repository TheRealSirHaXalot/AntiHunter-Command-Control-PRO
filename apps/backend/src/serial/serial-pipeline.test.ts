/**
 * End-to-end serial pipeline test.
 * Tests every firmware message type through sanitizeLine → parser.parseLine
 * to verify nothing gets silently dropped.
 *
 * Run: npx tsx apps/backend/src/serial/serial-pipeline.test.ts
 */

import { MeshtasticRewriteParser } from './protocols/meshtastic-rewrite.parser';
import { stripRelayPrefix } from './relay-prefix';
import type { SerialAlertEvent, SerialParseResult } from './serial.types';

// ── sanitizeLine (exact copy from serial.service.ts) ──

function stripAnsi(value: string): string {
  let result = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] === '\u001b' && value[i + 1] === '[') {
      i += 2;
      while (i < value.length && !/[A-Za-z]/.test(value[i])) {
        i += 1;
      }
      i += 1;
    } else {
      result += value[i];
      i += 1;
    }
  }
  return result;
}

function sanitizeLine(value: string): string {
  let cleaned = stripAnsi(value);
  // eslint-disable-next-line no-control-regex
  cleaned = cleaned.replace(/[\uFEFF\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  cleaned = cleaned.replace(/\/?undefinedf\b/gi, '');
  cleaned = cleaned.trim();
  if (!cleaned) return '';

  const msgIdx = cleaned.lastIndexOf('msg=');
  if (msgIdx >= 0) {
    cleaned = cleaned.slice(msgIdx + 4).trim();
  }

  if (/^\s*(DEBUG|INFO|WARN|ERROR)\s*\|/i.test(cleaned)) {
    return '';
  }

  const bracketMatch = /^\[([A-Z][A-Z0-9_ -]*)\]\s+(.+)$/i.exec(cleaned);
  if (bracketMatch) {
    cleaned = bracketMatch[2].trim();
  }

  const chanMatch = /^\s*(\d)\s*:\s*(.+)$/.exec(cleaned);
  if (chanMatch && chanMatch[1].length === 1 && Number(chanMatch[1]) <= 7) {
    cleaned = chanMatch[2].trim();
  }

  cleaned = stripRelayPrefix(cleaned);

  cleaned = cleaned.replace(/^0m\s*/i, '');

  return cleaned;
}

// ── Test cases ──

interface TestCase {
  name: string;
  input: string;
  expectKinds: string[];
  expectCategory?: string;
  expectNodeId?: string;
  expectData?: Record<string, string | number>;
  expectFields?: { kind: SerialParseResult['kind']; fields: Record<string, unknown> };
  skipHop?: boolean;
  exact?: boolean;
}

const FIRMWARE_MESSAGES: TestCase[] = [
  // ─── STATUS ───
  {
    name: 'STATUS basic',
    input:
      'AH5: STATUS: Mode:WiFi+BLE Scan:IDLE Hits:0 Temp:59.0C Up:01:30:05 GPS:12.345334,-54.321611 HDOP=0.8',
    expectKinds: ['node-telemetry', 'command-result'],
  },
  {
    name: 'STATUS with targets',
    input:
      'AH5: STATUS: Mode:WiFi Scan:ACTIVE Hits:42 Targets:15 Temp:72.3C/162.1F Up:12:30:05 GPS:12.345,-54.321 HDOP=1.2',
    expectKinds: ['node-telemetry', 'command-result'],
  },
  {
    name: 'STATUS no GPS',
    input: 'AH5: STATUS: Mode:BLE Scan:IDLE Hits:0 Temp:25.0C Up:00:05:00',
    expectKinds: ['node-telemetry', 'command-result'],
  },

  // ─── TARGET ───
  {
    name: 'TARGET type first',
    input: 'AH5: Target: WiFi AA:BB:CC:DD:EE:FF RSSI:-72 Name:MyDevice GPS:12.345,-54.321',
    expectKinds: ['target-detected', 'alert'],
  },
  {
    name: 'TARGET mac first',
    input: 'AH5: Target: AA:BB:CC:DD:EE:FF RSSI:-65 Type:BLE Name:Speaker',
    expectKinds: ['target-detected', 'alert'],
  },
  {
    name: 'TARGET no extras',
    input: 'AH5: Target: WiFi 11:22:33:44:55:66 RSSI:-80',
    expectKinds: ['target-detected', 'alert'],
  },

  // ─── DEVICE ───
  {
    name: 'DEVICE WiFi',
    input: 'AH5: DEVICE:AA:BB:CC:DD:EE:FF W -72 C6 N:HomeRouter',
    expectKinds: ['device-seen'],
  },
  {
    name: 'DEVICE BLE',
    input: 'AH5: DEVICE:11:22:33:44:55:66 B -85',
    expectKinds: ['device-seen'],
  },
  {
    name: 'DEVICE compact frame, Wi-Fi with channel and name',
    input: 'AH5: DV3|qrvM3e7/SAY~HomeRouter',
    expectKinds: ['device-seen'],
    expectFields: {
      kind: 'device-seen',
      fields: {
        nodeId: 'AH5',
        mac: 'AA:BB:CC:DD:EE:FF',
        rssi: -72,
        type: 'WiFi',
        channel: 6,
        name: 'HomeRouter',
      },
    },
  },
  {
    name: 'DEVICE compact frame, BLE row',
    input: 'AH5: DV4|ESIzRFVm1QA',
    expectKinds: ['device-seen'],
    expectFields: {
      kind: 'device-seen',
      fields: { nodeId: 'AH5', mac: '11:22:33:44:55:66', rssi: -85, type: 'BLE' },
    },
  },
  {
    name: 'DEVICE batch continuation row inherits batch node',
    input: 'DEVICE:11:22:33:44:55:77 B -70 N:Pixel 8',
    expectKinds: ['device-seen'],
    expectFields: { kind: 'device-seen', fields: { nodeId: 'AH5', name: 'Pixel 8' } },
    skipHop: true,
  },

  // ─── FW main: V= / C= / campaign / sched / new replies ───
  {
    name: 'TARGET multi-word name keeps GPS, vendor and class',
    input:
      'AH5: Target: aa:bb:cc:dd:ee:01 RSSI:-61 Type:BLE Name:Jane Buds Pro GPS=12.345000,-54.321000 V=Samsung C=Samsung-Buds',
    expectKinds: ['target-detected', 'alert'],
    expectFields: {
      kind: 'target-detected',
      fields: {
        name: 'Jane Buds Pro',
        lat: 12.345,
        lon: -54.321,
        vendor: 'Samsung',
        bleClass: 'Samsung-Buds',
      },
    },
  },
  {
    name: 'TARGET class without name',
    input: 'AH5: Target: 4a:bb:cc:dd:ee:03 RSSI:-55 Type:BLE C=Nearby-Locked-WiFi',
    expectKinds: ['target-detected', 'alert'],
    expectFields: { kind: 'target-detected', fields: { bleClass: 'Nearby-Locked-WiFi' } },
  },
  {
    name: 'ANOMALY name and class split',
    input:
      'AH5: ANOMALY: BLE aa:bb:cc:dd:ee:04 RSSI:-60 New device (not in baseline) N:My Tile C=Tile',
    expectKinds: ['alert'],
    expectCategory: 'anomaly',
    expectData: { name: 'My Tile', bleClass: 'Tile', kind: 'NEW' },
  },
  {
    name: 'STATUS with Rst and Camp keeps GPS',
    input:
      'AH5: STATUS: Mode:WiFi+BLE Scan:ACTIVE Hits:12 Temp:41.2C Up:00:10:22 Rst:POWERON Camp:site-a GPS:12.345000,-54.321000 HDOP=1.2',
    expectKinds: ['node-telemetry', 'command-result'],
    expectFields: {
      kind: 'node-telemetry',
      fields: { lat: 12.345, lon: -54.321, campaign: 'site-a' },
    },
  },
  {
    name: 'STATUS with Rst and no campaign',
    input: 'AH5: STATUS: Mode:WiFi Scan:IDLE Hits:0 Temp:40.0C Up:00:00:22 Rst:SW',
    expectKinds: ['node-telemetry'],
    expectFields: { kind: 'node-telemetry', fields: { campaign: null } },
  },
  {
    name: 'CAMPAIGN_ACK start',
    input: 'AH5: CAMPAIGN_ACK:START:site-a',
    expectKinds: ['command-ack', 'alert'],
    expectCategory: 'campaign',
    expectData: { event: 'start', name: 'site-a' },
    expectFields: { kind: 'command-ack', fields: { ackType: 'CAMPAIGN_START_ACK', status: 'OK' } },
  },
  {
    name: 'CAMPAIGN_ACK invalid',
    input: 'AH5: CAMPAIGN_ACK:INVALID',
    expectKinds: ['command-ack'],
    expectFields: {
      kind: 'command-ack',
      fields: { ackType: 'CAMPAIGN_START_ACK', status: 'ERROR' },
    },
  },
  {
    name: 'CAMPAIGN_ACK stop',
    input: 'AH5: CAMPAIGN_ACK:STOP:site-a',
    expectKinds: ['command-ack', 'alert'],
    expectData: { event: 'stop', name: 'site-a' },
    expectFields: { kind: 'command-ack', fields: { ackType: 'CAMPAIGN_STOP_ACK' } },
  },
  {
    name: 'CAMPAIGN_STATUS',
    input: 'AH5: CAMPAIGN_STATUS:site-a',
    expectKinds: ['command-result', 'alert'],
    expectData: { event: 'status', name: 'site-a' },
  },
  {
    name: 'SCHED_ACK delete',
    input: 'AH5: SCHED_ACK:DELETED',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'SCHED_DEL_ACK', status: 'OK' } },
  },
  {
    name: 'SCHED_ACK add error',
    input: 'AH5: SCHED_ACK:ERR bad time',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'SCHED_ADD_ACK', status: 'ERROR' } },
  },
  {
    name: 'SCHED_LIST',
    input: 'AH5: SCHED_LIST:3',
    expectKinds: ['command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'SCHED_LIST' } },
  },
  {
    name: 'CONFIG_ACK keyed',
    input: 'AH5: CONFIG_ACK:BLE_CLASSIFY:1',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'BLE_CLASSIFY_ACK', status: 'OK' } },
  },
  {
    name: 'CONFIG_ACK BAND',
    input: 'AHC5: CONFIG_ACK:BAND:2',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'BAND_ACK', status: 'OK' } },
  },
  {
    name: 'DEVICE_DB_CLEAR_ACK',
    input: 'AH5: DEVICE_DB_CLEAR_ACK:OK',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'DEVICE_DB_CLEAR_ACK', status: 'OK' } },
  },
  {
    name: 'CALIBRATE_ACK started',
    input: 'AH5: CALIBRATE_ACK:STARTED',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'CALIBRATE_ACK', status: 'STARTED' } },
  },
  {
    name: 'CALIBRATE_ACK busy',
    input: 'AH5: CALIBRATE_ACK:BUSY',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'CALIBRATE_ACK', status: 'ERROR' } },
  },
  {
    name: 'CALIBRATE_ACK reset',
    input: 'AH5: CALIBRATE_ACK:RESET',
    expectKinds: ['command-ack'],
    expectFields: {
      kind: 'command-ack',
      fields: { ackType: 'CALIBRATE_RESET_ACK', status: 'OK' },
    },
  },
  {
    name: 'CALIBRATE_DONE result',
    input: 'AH5: CALIBRATE_DONE:WIFI=-41.2:BLE=NONE',
    expectKinds: ['command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'CALIBRATE' } },
  },
  {
    name: 'CALIBRATE_DONE failed',
    input: 'AH5: CALIBRATE_DONE:FAILED',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'CALIBRATE_ACK', status: 'ERROR' } },
  },
  {
    name: 'BASELINE_RESET_ACK busy',
    input: 'AH5: BASELINE_RESET_ACK:BUSY',
    expectKinds: ['command-ack'],
    expectFields: {
      kind: 'command-ack',
      fields: { ackType: 'BASELINE_RESET_ACK', status: 'ERROR' },
    },
  },
  {
    name: 'SUMMARY',
    input: 'AH5: SUMMARY: Mode:WiFi+BLE Scan:IDLE Dev:922 Tgt:0 Hits:0 Inc:0 Up:00:03:42',
    expectKinds: ['node-telemetry', 'command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'SUMMARY' } },
  },
  {
    name: 'SUMMARY with campaign and unsaved SD records',
    input:
      'AH5: SUMMARY: Mode:WiFi Scan:IDLE Dev:128 Tgt:2 Hits:37 Inc:0 Camp:Site1 NotSaved:5 Up:00:12:05',
    expectKinds: ['node-telemetry', 'command-result'],
    expectFields: { kind: 'node-telemetry', fields: { campaign: 'Site1' } },
  },
  {
    name: 'CONFIG_ACK failure',
    input: 'AH5: CONFIG_ACK:RSSI:INVALID_RANGE',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'RSSI_ACK', status: 'ERROR' } },
  },
  {
    name: 'BASELINE_ACK watching',
    input: 'AH5: BASELINE_ACK:WATCHING',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'BASELINE_WATCH_ACK' } },
  },
  {
    name: 'BASELINE_WATCH summary',
    input: 'AH5: BASELINE_WATCH: New=2 Gone=1 Moved=0 Both=5',
    expectKinds: ['alert'],
    expectCategory: 'baseline',
    expectData: { New: 2, Gone: 1 },
  },
  {
    name: 'DRONE without GPS',
    input: 'AH5: DRONE: 60:60:1f:aa:bb:cc ID:1581F5 R-70',
    expectKinds: ['alert'],
    expectCategory: 'drone',
    expectData: { event: 'drone-no-fix', droneId: '1581F5' },
  },
  {
    name: 'DRONE_LOST',
    input: 'AH5: DRONE_LOST: 60:60:1f:aa:bb:cc ID:1581F5 AGE:30',
    expectKinds: ['alert'],
    expectData: { event: 'drone-lost', ageSeconds: 30 },
  },
  {
    name: 'T_D hits first, no type',
    input: 'AH5: T_D: AA:BB:CC:DD:EE:FF Hits=5 RSSI:-60 GPS=39.9,-105.0 HDOP=1.0',
    expectKinds: ['alert'],
    expectCategory: 'triangulation',
    expectData: { hits: 5, rssi: -60 },
  },
  {
    name: 'RANDOMIZATION_DONE without PEND',
    input: 'AH5: RANDOMIZATION_DONE: Identities=3 Sessions=5 TX=2',
    expectKinds: ['alert'],
    expectData: { identities: 3 },
  },
  {
    name: 'PCAP_DONE',
    input: 'AH5: PCAP_DONE: F=100 B=2000 D=0 R=SIZECAP',
    expectKinds: ['alert'],
    expectCategory: 'pcap',
    expectData: { stage: 'done', F: 100, R: 'SIZECAP' },
  },
  {
    name: 'BATTERY_SAVER event',
    input: 'AH5: BATTERY_SAVER: ENABLED Interval:5min',
    expectKinds: ['alert'],
    expectData: { intervalMinutes: 5 },
  },
  {
    name: 'GPS LOCKED without coordinates',
    input: 'AH5: GPS: LOCKED Satellites:9 HDOP:0.90',
    expectKinds: ['alert'],
    expectCategory: 'gps',
    expectData: { sats: 9 },
  },
  {
    name: 'STATUS_BOOT',
    input: 'AH5: STATUS_BOOT: reset=SW prevUp=120s restored=yes sdMountFail=0 sdRetry=0',
    expectKinds: ['alert'],
    expectData: { reset: 'SW' },
  },
  {
    name: 'RADIO_DETECTED',
    input: 'AH5: RADIO_DETECTED:Meshtastic:AA:BB:CC:DD:EE:01:-55',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { radio: 'Meshtastic', mac: 'AA:BB:CC:DD:EE:01', rssi: -55 },
  },
  {
    name: 'RADIO_DETECTED with name',
    input: 'AH5: RADIO_DETECTED:MeshCore:AA:BB:CC:DD:EE:02:-61:MeshCore-Base 1',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { radio: 'MeshCore', mac: 'AA:BB:CC:DD:EE:02', rssi: -61, name: 'MeshCore-Base 1' },
  },
  {
    name: 'RADIO_KNOWN_ACK ok',
    input: 'AH5: RADIO_KNOWN_ACK:OK:3',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'RADIO_KNOWN_ACK', status: 'OK' } },
  },
  {
    name: 'RADIO_KNOWN_ACK full',
    input: 'AH5: RADIO_KNOWN_ACK:FAILED:FULL',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'RADIO_KNOWN_ACK', status: 'ERROR' } },
  },
  {
    name: 'SELF_RADIO_ACK set ok',
    input: 'AH5: SELF_RADIO_ACK:OK',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'SELF_RADIO_SET_ACK', status: 'OK' } },
  },
  {
    name: 'SELF_RADIO_ACK set invalid',
    input: 'AH5: SELF_RADIO_ACK:INVALID',
    expectKinds: ['command-ack'],
    expectFields: {
      kind: 'command-ack',
      fields: { ackType: 'SELF_RADIO_SET_ACK', status: 'ERROR' },
    },
  },
  {
    name: 'SELF_RADIO_ACK cleared',
    input: 'AH5: SELF_RADIO_ACK:CLEARED',
    expectKinds: ['command-ack'],
    expectFields: {
      kind: 'command-ack',
      fields: { ackType: 'SELF_RADIO_CLEAR_ACK', status: 'OK' },
    },
  },
  {
    name: 'SELF_RADIO_ACK get prefix',
    input: 'AH5: SELF_RADIO_ACK:Meshtastic',
    expectKinds: ['command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'SELF_RADIO_GET' } },
  },
  {
    name: 'SELF_RADIO_ACK get none',
    input: 'AH5: SELF_RADIO_ACK:NONE',
    expectKinds: ['command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'SELF_RADIO_GET' } },
  },
  {
    name: 'JAMMING_BASELINE silence',
    input: 'AH5: JAMMING_BASELINE:6:silence:42',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { detectionType: 'JAMMING_BASELINE', channel: 6, rule: 'silence', fps: 42 },
  },
  {
    name: 'CSA_SPOOF',
    input: 'AH5: CSA_SPOOF:AA:BB:CC:DD:EE:03:60:-50',
    expectKinds: ['alert'],
    expectData: { bssid: 'AA:BB:CC:DD:EE:03', value: 60, rssi: -50 },
  },
  {
    name: 'PROBE_HIT quoted SSID with spaces',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:04 Apple RSSI=-50 CH=6 SSID="My Home Net" GHOST',
    expectKinds: ['probe-hit'],
    expectFields: { kind: 'probe-hit', fields: { ssid: 'My Home Net', isGhost: true } },
  },
  {
    name: 'ATTACK long with reason and GPS',
    input:
      'AH5: ATTACK: DEAUTH [TARGETED] SRC:AA:BB:CC:DD:EE:05 DST:AA:BB:CC:DD:EE:06 RSSI:-50dBm CH:6 R:7 GPS:39.9,-105.0',
    expectKinds: ['alert'],
    expectData: { reasonCode: 7, lat: 39.9 },
  },
  {
    name: 'BATTERY_SAVER_STATUS enabled keeps temp and GPS',
    input:
      'AH5: BATTERY_SAVER_STATUS: Enabled:YES Interval:5min NextHB:30s Temp:40C GPS:39.9,-105.0',
    expectKinds: ['command-ack', 'alert'],
    expectData: { temperatureC: 40, lat: 39.9, intervalMinutes: 5 },
  },
  {
    name: 'AUTOERASE_STATUS setup active keeps timings',
    input:
      'AH5: AUTOERASE_STATUS: Enabled:YES SetupMode:ACTIVE Activates:30s TamperActive:NO Setup:60s Erase:30s Vibs:3 Window:20s Cooldown:300s',
    expectKinds: ['command-ack', 'alert'],
    expectData: { activatesIn: 30, setupDelay: 60, autoEraseCooldown: 300 },
  },
  {
    name: 'ERASE_TOKEN expires',
    input: 'AH5: ERASE_TOKEN:ABCD1234 Expires:300s',
    expectKinds: ['alert'],
    expectData: { token: 'ABCD1234', time: 300 },
  },
  {
    name: 'KARMA_ACK off',
    input: 'AH5: KARMA_ACK:OFF',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'KARMA_OFF_ACK' } },
  },
  {
    name: 'TRI_ACK busy',
    input: 'AH5: TRI_ACK:BUSY',
    expectKinds: ['command-ack'],
    expectFields: { kind: 'command-ack', fields: { ackType: 'TRI_ACK', status: 'ERROR' } },
  },
  {
    name: 'VIBSCAN_STATUS',
    input: 'AH5: VIBSCAN_STATUS: En:1 Mode:2 Dur:30s Cd:60s',
    expectKinds: ['command-result'],
    expectFields: { kind: 'command-result', fields: { command: 'VIBSCAN_STATUS' } },
  },

  // ─── TARGET_DATA / T_D ───
  {
    name: 'TARGET_DATA full',
    input:
      'AH5: TARGET_DATA: AA:BB:CC:DD:EE:FF RSSI:-55 Hits=12 Type:WiFi GPS=12.345,-54.321 HDOP=0.8 TS=1234567',
    expectKinds: ['alert'],
    expectCategory: 'triangulation',
  },
  {
    name: 'T_D short',
    input: 'AH5: T_D: AA:BB:CC:DD:EE:FF RSSI:-55 Hits=3 Type:BLE',
    expectKinds: ['alert'],
    expectCategory: 'triangulation',
  },

  // ─── DRONE ───
  {
    name: 'DRONE full',
    input:
      'AH5: DRONE: AA:BB:CC:DD:EE:FF ID:DJI-Mini3 R-75 GPS:12.345,-54.321 ALT:120.5 SPD:15.2 OP:12.340,-54.310',
    expectKinds: ['drone-telemetry'],
  },
  {
    name: 'DRONE minimal',
    input: 'AH5: DRONE: 11:22:33:44:55:66 ID:Unknown R-90 GPS:40.0,-105.0',
    expectKinds: ['drone-telemetry'],
  },

  // ─── PROBE_HIT ───
  {
    name: 'PROBE_HIT with SSID',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:FF Apple RSSI=-65 CH=6 SSID="HomeNetwork"',
    expectKinds: ['probe-hit'],
    expectNodeId: 'AH5',
  },
  {
    name: 'PROBE_HIT no SSID (wildcard)',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:FF Apple RSSI=-72 CH=1',
    expectKinds: ['probe-hit'],
  },
  {
    name: 'PROBE_HIT randomized MAC',
    input: 'AH5: PROBE_HIT 02:AB:CD:EF:12:34 Randomized RSSI=-80 CH=11',
    expectKinds: ['probe-hit'],
  },
  {
    name: 'PROBE_HIT GHOST flag',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:FF Samsung RSSI=-55 CH=6 GHOST',
    expectKinds: ['probe-hit'],
  },
  {
    name: 'PROBE_HIT DST flag',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:FF Unknown RSSI=-68 CH=1 DST',
    expectKinds: ['probe-hit'],
  },
  {
    name: 'PROBE_HIT with GPS',
    input: 'AH5: PROBE_HIT AA:BB:CC:DD:EE:FF Intel RSSI=-60 CH=6 SSID="CorpNet" GPS=12.345,-54.321',
    expectKinds: ['probe-hit'],
  },

  // ─── ANOMALY ───
  {
    name: 'ANOMALY-NEW',
    input: 'AH5: ANOMALY-NEW: WiFi AA:BB:CC:DD:EE:FF RSSI:-60 Name:NewDevice',
    expectKinds: ['alert'],
    expectCategory: 'anomaly',
  },
  {
    name: 'ANOMALY-RSSI',
    input: 'AH5: ANOMALY-RSSI: BLE 11:22:33:44:55:66 RSSI:-40 Old:-70 New:-40 Delta:30',
    expectKinds: ['alert'],
    expectCategory: 'anomaly',
  },
  {
    name: 'ANOMALY-RETURN',
    input: 'AH5: ANOMALY-RETURN: WiFi AA:BB:CC:DD:EE:FF RSSI:-55',
    expectKinds: ['alert'],
    expectCategory: 'anomaly',
  },

  // ─── ATTACK ───
  {
    name: 'ATTACK long',
    input:
      'AH5: ATTACK: DEAUTH [BROADCAST] SRC:AA:BB:CC:DD:EE:FF DST:11:22:33:44:55:66 RSSI:-50dBm CH:6',
    expectKinds: ['alert'],
    expectCategory: 'attack',
  },
  {
    name: 'ATTACK short',
    input: 'AH5: ATTACK: DISASSOC AA:BB:CC:DD:EE:FF->11:22:33:44:55:66 R-55 C11',
    expectKinds: ['alert'],
    expectCategory: 'attack',
  },

  // ─── IDENTITY / RANDOMIZATION ───
  {
    name: 'IDENTITY',
    input: 'AH5: IDENTITY:T-abc123 W MACs:5 Conf:0.95 Sess:3 Anchor:AA:BB:CC:DD:EE:FF',
    expectKinds: ['alert'],
    expectCategory: 'randomization',
  },
  {
    name: 'RANDOMIZATION_DONE',
    input: 'AH5: RANDOMIZATION_DONE: Identities=12 Sessions=8 TX=45 PEND=2',
    expectKinds: ['alert'],
    expectCategory: 'randomization',
  },

  // ─── VIBRATION ───
  {
    name: 'VIBRATION',
    input:
      'AH5: VIBRATION: Movement detected at 2026-10-01 14:02:11 GPS:10.500000,-20.250000 TAMPER_ERASE_IN:30s',
    expectKinds: ['alert'],
    expectCategory: 'vibration',
    expectData: { lat: 10.5, lon: -20.25, eraseIn: 30 },
  },
  {
    name: 'VIBRATION_STATUS',
    input: 'AH5: VIBRATION_STATUS: Armed sensitivity=HIGH threshold=500',
    expectKinds: ['alert'],
    expectCategory: 'vibration',
  },

  // ─── SETUP / TAMPER / ERASE ───
  {
    name: 'SETUP_MODE',
    input: 'AH5: SETUP_MODE: Entering setup',
    expectKinds: ['alert'],
    expectCategory: 'setup',
  },
  {
    name: 'SETUP_COMPLETE',
    input: 'AH5: SETUP_COMPLETE: Configuration saved',
    expectKinds: ['alert'],
    expectCategory: 'setup',
  },
  {
    name: 'TAMPER_DETECTED',
    input: 'AH5: TAMPER_DETECTED: Vibration threshold exceeded',
    expectKinds: ['alert'],
    expectCategory: 'tamper',
  },
  {
    name: 'TAMPER_CANCELLED',
    input: 'AH5: TAMPER_CANCELLED: Reset by operator',
    expectKinds: ['alert'],
    expectCategory: 'tamper',
  },
  {
    name: 'ERASE_EXECUTING',
    input: 'AH5: ERASE_EXECUTING:Wiping flash',
    expectKinds: ['alert'],
    expectCategory: 'erase',
  },
  {
    name: 'ERASE_ACK',
    input: 'AH5: ERASE_ACK:OK',
    expectKinds: ['alert'],
    expectCategory: 'erase',
  },
  {
    name: 'ERASE_COMPLETE',
    input: 'AH5: ERASE_COMPLETE',
    expectKinds: ['alert'],
    expectCategory: 'erase',
  },

  // ─── AUTOERASE ───
  {
    name: 'AUTOERASE_ACK enabled',
    input: 'AH5: AUTOERASE_ACK:ENABLED Setup:10s Erase:30s Vibs:3 Window:60s Cooldown:120s',
    expectKinds: ['command-ack', 'alert'],
  },
  {
    name: 'AUTOERASE_STATUS',
    input:
      'AH5: AUTOERASE_STATUS: Enabled:YES SetupMode:ARMED TamperActive:NO Setup:10s Erase:30s Vibs:3 Window:60s Cooldown:120s',
    expectKinds: ['command-ack', 'alert'],
  },

  // ─── BASELINE ───
  {
    name: 'BASELINE_STATUS',
    input:
      'AH5: BASELINE_STATUS: Scanning:YES Established:NO Devices:42 Anomalies:3 Phase1:LEARNING',
    expectKinds: ['alert'],
    expectCategory: 'baseline',
  },
  {
    name: 'BASELINE_ACK',
    input: 'AH5: BASELINE_ACK:STARTED',
    expectKinds: ['command-ack'],
  },

  // ─── BATTERY SAVER ───
  {
    name: 'BATTERY_SAVER_STATUS',
    input: 'AH5: BATTERY_SAVER_STATUS: Enabled:YES Temp:45.2C GPS:12.345,-54.321',
    expectKinds: ['command-ack', 'alert'],
  },

  // ─── GPS ───
  {
    name: 'GPS LOCKED',
    input: 'AH5: GPS: LOCKED Location=12.345334,-54.321611 Satellites=12 HDOP=0.8',
    expectKinds: ['node-telemetry', 'alert'],
  },
  {
    name: 'GPS LOCKED as the firmware sends it (no location)',
    input: 'AH68: GPS: LOCKED Satellites:9 HDOP:1.60',
    expectKinds: ['alert'],
  },
  {
    name: 'GPS LOST',
    input: 'AH5: GPS: LOST',
    expectKinds: ['alert'],
  },

  // ─── NODE_HB / HEARTBEAT ───
  {
    name: 'NODE_HB bracket',
    input: '[NODE_HB] AH5 Time:12:30:45 Temp:59.0C GPS:12.345,-54.321',
    expectKinds: ['node-telemetry', 'alert'],
    skipHop: true,
  },
  {
    name: 'NODE_HB inline',
    input: 'AH5: Time:12:30:45 Temp:59.0C/138.2F GPS:12.345,-54.321',
    expectKinds: ['node-telemetry', 'alert'],
  },
  {
    name: 'HEARTBEAT',
    input: 'AH5: HEARTBEAT: alive uptime=3600s',
    expectKinds: ['alert'],
  },
  {
    name: 'STARTUP',
    input: 'AH5: STARTUP: AntiHunter v2.1 booting',
    expectKinds: ['alert'],
  },

  // ─── COMMAND ACKs ───
  {
    name: 'SCAN_ACK',
    input: 'AH5: SCAN_ACK:STARTED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'DEVICE_SCAN_ACK',
    input: 'AH5: DEVICE_SCAN_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'DRONE_ACK',
    input: 'AH5: DRONE_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'DEAUTH_ACK',
    input: 'AH5: DEAUTH_ACK:STARTED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'CONFIG_ACK',
    input: 'AH5: CONFIG_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'STOP_ACK',
    input: 'AH5: STOP_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'REBOOT_ACK',
    input: 'AH5: REBOOT_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'HB_ACK',
    input: 'AH5: HB_ACK:ENABLED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'HB_ACK interval',
    input: 'AH5: HB_ACK:INTERVAL 5min',
    expectKinds: ['command-ack'],
  },
  {
    name: 'RANDOMIZATION_ACK',
    input: 'AH5: RANDOMIZATION_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'BATTERY_SAVER_START_ACK',
    input: 'AH5: BATTERY_SAVER_START_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'BATTERY_SAVER_STOP_ACK',
    input: 'AH5: BATTERY_SAVER_STOP_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PROBE_ACK STARTED',
    input: 'AH5: PROBE_ACK:STARTED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PROBE_ACK STOPPED',
    input: 'AH5: PROBE_ACK:STOPPED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PCAP_ACK STARTED',
    input: 'AH5: PCAP_ACK:STARTED',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PCAP_ACK BUSY',
    input: 'AH5: PCAP_ACK:BUSY',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PCAP_ACK NOSD',
    input: 'AH5: PCAP_ACK:NOSD',
    expectKinds: ['command-ack'],
  },
  {
    name: 'PCAP_STOP_ACK',
    input: 'AH5: PCAP_STOP_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'TRIANGULATE_STOP_ACK',
    input: 'AH5: TRIANGULATE_STOP_ACK',
    expectKinds: ['command-ack'],
  },

  // ─── TRIANGULATION ───
  {
    name: 'TRIANGULATE_ACK',
    input: 'AH5: TRIANGULATE_ACK:AA:BB:CC:DD:EE:FF',
    expectKinds: ['command-ack'],
  },
  {
    name: 'TRIANGULATE_RESULTS_START',
    input: 'AH5: TRIANGULATE_RESULTS_START',
    expectKinds: ['alert'],
  },
  {
    name: 'TRIANGULATE_RESULTS_END',
    input: 'AH5: TRIANGULATE_RESULTS_END',
    expectKinds: ['alert'],
  },
  {
    name: 'TRIANGULATE_RESULTS:NO_DATA',
    input: 'AH5: TRIANGULATE_RESULTS:NO_DATA',
    expectKinds: ['alert'],
  },
  {
    name: 'T_F final',
    input: 'AH5: T_F: MAC=AA:BB:CC:DD:EE:FF GPS=12.345,-54.321 CONF=85.5 UNC=15.2',
    expectKinds: ['alert'],
  },
  {
    name: 'T_C complete',
    input: 'AH5: T_C: MAC=AA:BB:CC:DD:EE:FF Nodes=3 https://maps.google.com/?q=12.345,-54.321',
    expectKinds: ['alert'],
  },

  // ─── TOKENS ───
  {
    name: 'WIPE_TOKEN',
    input: 'AH5: WIPE_TOKEN:abc123-def456',
    expectKinds: ['alert'],
  },
  {
    name: 'ERASE_TOKEN',
    input: 'AH5: ERASE_TOKEN:tok123 Time:30s',
    expectKinds: ['alert'],
  },

  // ─── TIME SYNC ───
  {
    name: 'RTC_SYNC',
    input: 'AH5: RTC_SYNC: GPS',
    expectKinds: ['alert'],
  },
  {
    name: 'TIME_SYNC_REQ',
    input: 'AH5: TIME_SYNC_REQ:1700000000:60:1:-5',
    expectKinds: ['alert'],
  },
  {
    name: 'TIME_SYNC_RESP',
    input: 'AH5: TIME_SYNC_RESP:1700000000:60:1:3',
    expectKinds: ['alert'],
  },

  // ─── *_DONE SUMMARIES ───
  {
    name: 'SCAN_DONE',
    input: 'AH5: SCAN_DONE: W=42 B=18 U=60 H=125 TX=60 PEND=0',
    expectKinds: ['command-ack'],
  },
  {
    name: 'DEAUTH_DONE',
    input: 'AH5: DEAUTH_DONE: Total=42 Deauth=30 Disassoc=12 TX=42 PEND=0',
    expectKinds: ['command-ack'],
  },
  {
    name: 'DRONE_DONE',
    input: 'AH5: DRONE_DONE: Detected=3 Unique=3 TX=3 PEND=0',
    expectKinds: ['command-ack'],
  },
  {
    name: 'BASELINE_DONE',
    input: 'AH5: BASELINE_DONE: Devices=39 Anomalies=0 WiFi=23 BLE=16 TX=19 PEND=20',
    expectKinds: ['alert', 'command-ack'],
    expectCategory: 'baseline-done',
  },
  {
    name: 'LIST_SCAN_DONE',
    input: 'AH5: LIST_SCAN_DONE: Hits=250 Unique=15 Targets=15 TX=15 PEND=0',
    expectKinds: ['command-ack'],
  },

  // ─── CODES ───
  {
    name: 'CODES with values',
    input: 'AH5: CODES:150910,999888',
    expectKinds: ['alert', 'command-ack'],
    expectCategory: 'gate-codes',
  },
  {
    name: 'CODES none',
    input: 'AH5: CODES:NONE',
    expectKinds: ['alert', 'command-ack'],
    expectCategory: 'gate-codes',
  },

  // ─── VIBRATION ACKs ───
  {
    name: 'VIBRATION_ON_ACK',
    input: 'AH5: VIBRATION_ON_ACK:OK',
    expectKinds: ['command-ack'],
  },
  {
    name: 'VIBRATION_OFF_ACK',
    input: 'AH5: VIBRATION_OFF_ACK:OK',
    expectKinds: ['command-ack'],
  },

  // ─── SENTINEL DETECTIONS ───
  {
    name: 'EVILTWIN',
    input: 'AH5: EVILTWIN:AA:BB:CC:DD:EE:FF:tsf_anomaly:-45',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { bssid: 'AA:BB:CC:DD:EE:FF', reason: 'tsf_anomaly', rssi: -45 },
  },
  {
    name: 'EVILTWIN with ssid',
    input: 'AH5: EVILTWIN:AA:BB:CC:DD:EE:FF:SSID_COLLISION:-86:DogeMiles',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: {
      bssid: 'AA:BB:CC:DD:EE:FF',
      reason: 'SSID_COLLISION',
      rssi: -86,
      ssid: 'DogeMiles',
    },
  },
  {
    name: 'EVILTWIN ssid containing colon',
    input: 'AH5: EVILTWIN:AA:BB:CC:DD:EE:FF:SSID_COLLISION:-86:net:work',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { rssi: -86, ssid: 'net:work' },
  },
  {
    name: 'OWE_ABUSE',
    input: 'AH5: OWE_ABUSE:AA:BB:CC:DD:EE:FF:MyNet:-50',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PMKID_FORGE',
    input: 'AH5: PMKID_FORGE:AA:BB:CC:DD:EE:FF:FAKE_M1:-58',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PMKID_HARVEST',
    input: 'AH5: PMKID_HARVEST:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:-60',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'EAPOL_BAIT',
    input: 'AH5: EAPOL_BAIT:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:3:-55:80',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'HSHK',
    input: 'AH5: HSHK:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:2:5:-55',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'KARMA_CAND',
    input: 'AH5: KARMA_CAND:AA:BB:CC:DD:EE:FF:4',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'KARMA_CONFIRMED',
    input: 'AH5: KARMA_CONFIRMED:AA:BB:CC:DD:EE:FF:-50',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PWNAGOTCHI',
    input: 'AH5: PWNAGOTCHI:AA:BB:CC:DD:EE:FF:-48',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PROBE_FLOOD',
    input: 'AH5: PROBE_FLOOD:MyNet:120:-40',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PROBE_FLOOD_BEHAVE',
    input: 'AH5: PROBE_FLOOD_BEHAVE:MyNet:src=7:-42',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'PROBE_FLOOD_AP',
    input: 'AH5: PROBE_FLOOD_AP:15:-38',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'SAE_DOS',
    input: 'AH5: SAE_DOS:AA:BB:CC:DD:EE:FF:12',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'DEAUTH_FLOOD',
    input: 'AH5: DEAUTH_FLOOD:AA:BB:CC:DD:EE:FF:42:-38',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'DEAUTH_FORGE',
    input: 'AH5: DEAUTH_FORGE:AA:BB:CC:DD:EE:FF:tool_x:-40',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'DEAUTH_AP_TARGETED',
    input: 'AH5: DEAUTH_AP_TARGETED:AA:BB:CC:DD:EE:FF:targeted:9',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'BEACON_FLOOD',
    input: 'AH5: BEACON_FLOOD:35',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'BEACON_FORGE',
    input: 'AH5: BEACON_FORGE:AA:BB:CC:DD:EE:FF:reason:-44',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'ASSOC_SLEEP',
    input: 'AH5: ASSOC_SLEEP:AA:BB:CC:DD:EE:FF:8:-46',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'AUTH_FLOOD',
    input: 'AH5: AUTH_FLOOD:AA:BB:CC:DD:EE:FF:30:-41',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'SSID_CONFUSION',
    input: 'AH5: SSID_CONFUSION:AA:BB:CC:DD:EE:FF:3',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'FRAG',
    input: 'AH5: FRAG:AA:BB:CC:DD:EE:FF:overlap',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'JAMMING',
    input: 'AH5: JAMMING:6:noise_rise:11',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
    expectData: { detectionType: 'JAMMING', channel: 6, rule: 'noise_rise', db: 11 },
  },
  {
    name: 'ATTACKER_HUNT',
    input: 'AH5: ATTACKER_HUNT:AA:BB:CC:DD:EE:FF:DEAUTH',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'RECON',
    input: 'AH5: RECON:T-abc123:87',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },

  // ─── SENTINEL / CONFIG ACKS ───
  {
    name: 'SENTINEL_ACK ON',
    input: 'AH5: SENTINEL_ACK:ON run=1',
    expectKinds: ['command-ack', 'alert'],
  },
  {
    name: 'SENTINEL_ACK OFF',
    input: 'AH5: SENTINEL_ACK:OFF',
    expectKinds: ['command-ack', 'alert'],
  },
  {
    name: 'SENTINEL_STATUS',
    input: 'AH5: SENTINEL_STATUS: en=1 run=0',
    expectKinds: ['command-result', 'alert'],
  },
  { name: 'SENTINEL_MODE_ACK', input: 'AH5: SENTINEL_MODE_ACK:scan', expectKinds: ['command-ack'] },
  { name: 'SENTINEL_BOOT_ACK', input: 'AH5: SENTINEL_BOOT_ACK:on', expectKinds: ['command-ack'] },
  { name: 'GROUP_ACK', input: 'AH5: GROUP_ACK:OK:dos:on', expectKinds: ['command-ack'] },
  { name: 'DETECT_CFG_ACK', input: 'AH5: DETECT_CFG_ACK:OK', expectKinds: ['command-ack'] },
  {
    name: 'DETECT_CFG_LEN',
    input: 'AH5: DETECT_CFG_LEN:128 (see serial)',
    expectKinds: ['command-result'],
  },
  {
    name: 'INCIDENTS_LEN',
    input: 'AH5: INCIDENTS_LEN:12 (see serial)',
    expectKinds: ['command-result'],
  },
  {
    name: 'INCIDENTS_CLEAR_ACK',
    input: 'AH5: INCIDENTS_CLEAR_ACK:OK',
    expectKinds: ['command-ack'],
  },
  { name: 'DEDUP_CLEAR_ACK', input: 'AH5: DEDUP_CLEAR_ACK:OK', expectKinds: ['command-ack'] },

  // ─── CSI ───
  {
    name: 'CSI_MOTION',
    input: 'AH5: CSI_MOTION: CH=6 N=2 S=0.45',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  {
    name: 'CSI_CLEAR',
    input: 'AH5: CSI_CLEAR: CH=6 D=42s',
    expectKinds: ['alert'],
    expectCategory: 'sentinel',
  },
  { name: 'CSI_ACK STARTED', input: 'AH5: CSI_ACK:STARTED', expectKinds: ['command-ack'] },
  { name: 'CSI_ACK BUSY', input: 'AH5: CSI_ACK:BUSY', expectKinds: ['command-ack'] },
  {
    name: 'CSI_CFG_ACK',
    input:
      'AH5: CSI_CFG_ACK:SENSITIVITY=0.077 MIN_MOTION=8s CLEAR_AFTER=8s SPOTS=1 CH=0 BROADCAST=ON REQUIRE_CE=OFF ALLOW_RANDOM=OFF',
    expectKinds: ['command-ack'],
  },
  { name: 'CSI_RECAL_ACK', input: 'AH5: CSI_RECAL_ACK:OK', expectKinds: ['command-ack'] },
  {
    name: 'CSI_EXCLUDE_ACK',
    input: 'AH5: CSI_EXCLUDE_ACK:AA:BB:CC:DD:EE:FF (matches the first five bytes)',
    expectKinds: ['command-ack'],
  },
  { name: 'CSI_STATUS_LEN', input: 'AH5: CSI_STATUS_LEN:512', expectKinds: ['command-result'] },
  { name: 'CSI_JSON_LEN', input: 'AH5: CSI_JSON_LEN:900', expectKinds: ['command-result'] },
  {
    name: 'FACTORY_RESET_ACK',
    input: 'AH5: FACTORY_RESET_ACK:FULL - rebooting',
    expectKinds: ['command-ack'],
  },

  // ─── MESH GUARD / COORDINATION / NODE EVENTS ───
  {
    name: 'MESH_CMD_INJECT',
    input: 'AH5: MESH_CMD_INJECT:BADNODE:@ALL TRIANGULATE',
    expectKinds: ['alert'],
    expectCategory: 'mesh-guard',
  },
  {
    name: 'MESH_FLOOD',
    input: 'AH5: MESH_FLOOD:250',
    expectKinds: ['alert'],
    expectCategory: 'mesh-guard',
  },
  {
    name: 'TOF_PING',
    input: 'AH5: TOF_PING:*:5:123456',
    expectKinds: ['alert'],
    expectCategory: 'mesh-coordination',
  },
  {
    name: 'CHAN_ASSIGN',
    input: 'AH5: CHAN_ASSIGN:AH6:1,6,11',
    expectKinds: ['alert'],
    expectCategory: 'mesh-coordination',
  },
  {
    name: 'DEVICE_DISAPPEARED',
    input: 'AH5: DEVICE_DISAPPEARED: AA:BB:CC:DD:EE:FF absent:300s',
    expectKinds: ['alert'],
    expectCategory: 'baseline',
  },
  {
    name: 'RID_RX',
    input: 'AH5: RID_RX:DRONE1:-70:37.1:-122.2:1',
    expectKinds: ['alert'],
    expectCategory: 'drone',
  },
  {
    name: 'RID_CLAIM',
    input: 'AH5: RID_CLAIM:DRONE1:37.1:-122.2:100.5',
    expectKinds: ['alert'],
    expectCategory: 'drone',
  },
  {
    name: 'FLEET_CMD relayed command',
    input: 'AH3: FLEET_CMD:AH1-1a2b:2:@AH7 STATUS',
    expectKinds: ['alert'],
    exact: true,
    expectCategory: 'mesh-coordination',
    expectNodeId: 'AH3',
    expectData: {
      coordinationType: 'FLEET_CMD',
      relayer: 'AH3',
      tag: 'AH1-1a2b',
      origin: 'AH1',
      hops: 2,
      target: 'AH7',
      command: 'STATUS',
    },
  },
  {
    name: 'FLEET_CMD empty origin',
    input: 'AH3: FLEET_CMD:-0f9e:1:@ALL SCAN_START:2:60',
    expectKinds: ['alert'],
    exact: true,
    expectCategory: 'mesh-coordination',
    expectNodeId: 'AH3',
    expectData: {
      coordinationType: 'FLEET_CMD',
      hops: 1,
      target: 'ALL',
      command: 'SCAN_START:2:60',
    },
  },
  {
    name: 'relayed STATUS',
    input: 'AH3: AH7: STATUS: Mode:WiFi Scan:IDLE Hits:0 Temp:25.0C Up:00:05:00',
    expectKinds: ['node-telemetry', 'command-result'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed STOP_ACK',
    input: 'AH3: AH7: STOP_ACK:OK',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed DEVICE_SCAN_ACK',
    input: 'AH3: AH7: DEVICE_SCAN_ACK:OK',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed SCAN_ACK',
    input: 'AH3: AH7: SCAN_ACK:STARTED',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed SCHED_ACK',
    input: 'AH3: AH7: SCHED_ACK:OK',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed SCHED_LIST',
    input: 'AH3: AH7: SCHED_LIST:2',
    expectKinds: ['command-result'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed CAMPAIGN_ACK',
    input: 'AH3: AH7: CAMPAIGN_ACK:START:site-a',
    expectKinds: ['command-ack', 'alert'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed CAMPAIGN_STATUS',
    input: 'AH3: AH7: CAMPAIGN_STATUS:site-a',
    expectKinds: ['command-result', 'alert'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed CONFIG_ACK BLE_CLASSIFY',
    input: 'AH3: AH7: CONFIG_ACK:BLE_CLASSIFY:1',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'relayed CALIBRATE_ACK',
    input: 'AH3: AH7: CALIBRATE_ACK:STARTED',
    expectKinds: ['command-ack'],
    exact: true,
    expectNodeId: 'AH7',
    skipHop: true,
  },
  {
    name: 'FLEET_WHAT query',
    input: '@AH7 FLEET_WHAT:AH7: STATUS',
    expectKinds: ['alert'],
    exact: true,
    expectCategory: 'mesh-coordination',
    expectData: { coordinationType: 'FLEET_WHAT', target: 'AH7', replyPrefix: 'AH7: STATUS' },
    skipHop: true,
  },
  {
    name: 'FLEET_WHAT query with sender',
    input: 'AH1: @AH7 FLEET_WHAT:AH7: STATUS',
    expectKinds: ['alert'],
    exact: true,
    expectCategory: 'mesh-coordination',
    expectNodeId: 'AH1',
    expectData: { coordinationType: 'FLEET_WHAT', sender: 'AH1', target: 'AH7' },
    skipHop: true,
  },
  {
    name: 'SCHED_ITEM',
    input: 'AH7: SCHED_ITEM:1:2026-11-20T10:00|3600|/scan|SCAN_START:2:60',
    expectKinds: ['alert'],
    exact: true,
    expectCategory: 'schedule',
    expectNodeId: 'AH7',
    expectData: {
      index: 1,
      nextStart: '2026-11-20T10:00',
      periodSeconds: 3600,
      path: '/scan',
      body: 'SCAN_START:2:60',
    },
  },
  {
    name: 'command with sender id',
    input: 'AH1: @AH7 SCAN_START:2:60',
    expectKinds: ['raw'],
    exact: true,
    skipHop: true,
  },
  {
    name: 'status command with sender id',
    input: 'AH1: @ALL STATUS',
    expectKinds: ['raw'],
    exact: true,
    skipHop: true,
  },
];

// ── Wrapper formats ──

function wrapMeshtastic27(msg: string): string {
  return `INFO  | ??:??:?? 491 [Router] Received text msg from=0x433c6268, id=0x69ab9b8c, msg=${msg}`;
}

function wrapMeshtastic26(msg: string): string {
  return `textmessage msg=${msg}`;
}

function wrapHop(msg: string, relayName = 'ah03'): string {
  return `${relayName}: ${msg}`;
}

function wrapChannel(msg: string, channel = 0): string {
  return `${channel}: ${msg}`;
}

// ── Runner ──

const parser = new MeshtasticRewriteParser();

let passed = 0;
let failed = 0;
const failures: string[] = [];

function runTest(label: string, rawInput: string, tc: TestCase): void {
  const sanitized = sanitizeLine(rawInput);
  if (!sanitized) {
    failed++;
    failures.push(
      `FAIL [${label}]: sanitizeLine returned empty\n  input: "${rawInput.slice(0, 100)}"`,
    );
    return;
  }

  const results = parser.parseLine(sanitized);
  if (results.length === 0) {
    failed++;
    failures.push(`FAIL [${label}]: parser returned []\n  sanitized: "${sanitized.slice(0, 100)}"`);
    return;
  }

  const resultKinds = results.map((r) => r.kind);
  const allFound = tc.expectKinds.every((k) =>
    resultKinds.includes(k as SerialParseResult['kind']),
  );
  if (!allFound) {
    failed++;
    failures.push(`FAIL [${label}]: expected [${tc.expectKinds}] got [${resultKinds}]`);
    return;
  }

  if (tc.exact && resultKinds.join() !== tc.expectKinds.join()) {
    failed++;
    failures.push(`FAIL [${label}]: expected exactly [${tc.expectKinds}] got [${resultKinds}]`);
    return;
  }

  if (tc.expectNodeId) {
    const wrongNode = results.find(
      (r) => 'nodeId' in r && r.nodeId !== undefined && r.nodeId !== tc.expectNodeId,
    );
    if (wrongNode) {
      failed++;
      failures.push(
        `FAIL [${label}]: nodeId "${(wrongNode as { nodeId?: string }).nodeId}" != "${tc.expectNodeId}"`,
      );
      return;
    }
  }

  if (tc.expectCategory) {
    const alertResult = results.find((r): r is SerialAlertEvent => r.kind === 'alert');
    if (alertResult && alertResult.category !== tc.expectCategory) {
      failed++;
      failures.push(
        `FAIL [${label}]: category "${alertResult.category}" != "${tc.expectCategory}"`,
      );
      return;
    }
  }

  if (tc.expectData) {
    const alertResult = results.find((r): r is SerialAlertEvent => r.kind === 'alert');
    const data = (alertResult?.data ?? {}) as Record<string, unknown>;
    for (const [key, want] of Object.entries(tc.expectData)) {
      if (data[key] !== want) {
        failed++;
        failures.push(
          `FAIL [${label}]: data.${key} = ${JSON.stringify(data[key])} != ${JSON.stringify(want)}`,
        );
        return;
      }
    }
  }

  if (tc.expectFields) {
    const target = results.find((r) => r.kind === tc.expectFields?.kind) as
      | Record<string, unknown>
      | undefined;
    for (const [key, want] of Object.entries(tc.expectFields.fields)) {
      if (target?.[key] !== want) {
        failed++;
        failures.push(
          `FAIL [${label}]: ${tc.expectFields.kind}.${key} = ${JSON.stringify(target?.[key])} != ${JSON.stringify(want)}`,
        );
        return;
      }
    }
  }

  passed++;
}

console.log('═══════════════════════════════════════════════════');
console.log('  Serial Pipeline End-to-End Test');
console.log('  sanitizeLine → parser.parseLine');
console.log('═══════════════════════════════════════════════════\n');

for (const tc of FIRMWARE_MESSAGES) {
  // RAW (direct protobuf TEXT_MESSAGE_APP path)
  runTest(`RAW: ${tc.name}`, tc.input, tc);

  // Skip bracket-format messages for wrapped tests
  if (tc.input.startsWith('[NODE_HB]')) continue;

  // Meshtastic 2.7 Router format
  runTest(`M27: ${tc.name}`, wrapMeshtastic27(tc.input), tc);

  // Meshtastic 2.6 textmessage format
  runTest(`M26: ${tc.name}`, wrapMeshtastic26(tc.input), tc);

  // Channel prefix
  runTest(`CHAN: ${tc.name}`, wrapChannel(tc.input), tc);

  // Hop prefix (relay node)
  if (!tc.skipHop) {
    runTest(`HOP: ${tc.name}`, wrapHop(tc.input), tc);
    runTest(`HOP+M27: ${tc.name}`, wrapMeshtastic27(wrapHop(tc.input)), tc);
  }
}

function expectDevices(label: string, lines: string[], want: Record<string, unknown>[]): void {
  const got: Record<string, unknown>[] = [];
  for (const line of lines) {
    for (const r of parser.parseLine(sanitizeLine(line))) {
      if (r.kind === 'device-seen') {
        const { mac, rssi, type, channel, name, nodeId } = r;
        got.push({ nodeId, mac, rssi, type, channel, name });
      }
    }
  }
  if (JSON.stringify(got) === JSON.stringify(want)) {
    passed++;
  } else {
    failed++;
    failures.push(`FAIL [${label}]: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  }
}

function dev(
  mac: string,
  rssi: number,
  type: string,
  channel?: number,
  name?: string,
): Record<string, unknown> {
  return { nodeId: 'AH5', mac, rssi, type, channel, name };
}

const OLD_PACKET = [
  'AH5: DEVICE:AA:BB:CC:DD:EE:01 W -80 C6 N:Home Net',
  'DEVICE:11:22:33:44:55:02 B -70',
  'DEVICE:11:22:33:44:55:03 W -65 N:Guest WiFi 5G',
  'DEVICE:11:22:33:44:55:04 W -60 C11',
];
const COMPACT_PACKET = [
  OLD_PACKET[0],
  '112233445502 B -70',
  '112233445503 W -65 N:Guest WiFi 5G',
  '112233445504 W -60 C11',
];
const PACKET_WANT = [
  dev('AA:BB:CC:DD:EE:01', -80, 'WiFi', 6, 'Home Net'),
  dev('11:22:33:44:55:02', -70, 'BLE'),
  dev('11:22:33:44:55:03', -65, 'WiFi', undefined, 'Guest WiFi 5G'),
  dev('11:22:33:44:55:04', -60, 'WiFi', 11),
];

parser.reset();
expectDevices('DEVICE old-format continuation rows', OLD_PACKET, PACKET_WANT);
parser.reset();
expectDevices('DEVICE compact continuation rows', COMPACT_PACKET, PACKET_WANT);
parser.reset();
expectDevices('DEVICE compact row without fresh first row is ignored', ['aabbccddeeff W -80'], []);
parser.reset();
expectDevices(
  'DEVICE compact lowercase hex normalizes to uppercase colon form',
  [OLD_PACKET[0], 'aabbccddee02 w -71'],
  [PACKET_WANT[0], dev('AA:BB:CC:DD:EE:02', -71, 'WiFi')],
);

parser.reset();
for (const [input, ackType, status] of [
  ['AH01: CONFIG_ACK:BLE_LONGRANGE:1', 'BLE_LONGRANGE_ACK', 'OK'],
  ['AH01: CONFIG_ACK:BLE_CLASSIFY:0', 'BLE_CLASSIFY_ACK', 'OK'],
  ['AH01: CONFIG_ACK:SESSION_DEDUP:1', 'SESSION_DEDUP_ACK', 'OK'],
  ['AH01: CONFIG_ACK:DEDUP_TTL:INVALID', 'DEDUP_TTL_ACK', 'ERROR'],
  ['AH01: CONFIG_ACK:NODE_ID:INVALID_LENGTH', 'NODE_ID_ACK', 'ERROR'],
  ['AH01: CONFIG_ACK:CHANNELS:1..11', 'CHANNELS_ACK', 'OK'],
  ['AH01: CONFIG_ACK:ERASE_PSK:DENIED', 'ERASE_PSK_ACK', 'ERROR'],
  ['AH01: CONFIG_ACK:OK', 'CONFIG_ACK', 'OK'],
]) {
  const ack = parser.parseLine(input).find((r) => r.kind === 'command-ack') as
    | { ackType?: string; status?: string }
    | undefined;
  if (ack?.ackType === ackType && ack?.status === status) {
    passed++;
  } else {
    failed++;
    failures.push(`FAIL [${input}]: got ${ack?.ackType}/${ack?.status}, want ${ackType}/${status}`);
  }
}

console.log(`\n  ${passed} passed, ${failed} failed\n`);

if (failures.length > 0) {
  console.log('FAILURES:\n');
  failures.forEach((f) => console.log(`  ${f}\n`));
  process.exit(1);
} else {
  console.log('ALL TESTS PASSED\n');
}
