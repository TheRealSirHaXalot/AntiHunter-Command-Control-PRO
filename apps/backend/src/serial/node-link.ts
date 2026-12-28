import { DEVICE_ROW_REGEX } from './protocols/meshtastic-rewrite.parser';

export const NODE_FLEET_SEND_COMMANDS = [
  'SCHED_ADD:',
  'SCHED_LIST',
  'SCHED_DEL:',
  'DEVICE_SCAN_START:',
  'SCAN_START:',
  'STOP',
  'STATUS',
  'CAMPAIGN_START:',
  'CAMPAIGN_STOP',
  'CAMPAIGN_STATUS',
  'BLE_CLASSIFY:',
  'CALIBRATE:',
  'CALIBRATE_RESET',
  'CONFIG_GPS:',
  'CONFIG_GPS',
  'BASELINE_TRILAT:',
  'BASELINE_TRILAT',
  'BASELINE_TRILAT_STATUS',
] as const;

export const MESH_MESSAGE_BYTES = 230;

export const ESPRESSIF_USB_VENDOR_ID = '303a';

export function isEspressifUsb(vendorId?: string): boolean {
  return (vendorId ?? '').toLowerCase().replace(/^0x/, '') === ESPRESSIF_USB_VENDOR_ID;
}

export function isOldNodeFleetEcho(line: string): boolean {
  return line.trim() === '[USB CMD] FLEET';
}

export interface NodeRoster {
  node: string;
  peers: string[];
}

export interface FleetSendReply {
  code: number;
  message: string;
}

export type NodeSendPlan =
  | { kind: 'local'; lines: string[] }
  | { kind: 'fleet'; lines: string[]; fleetSend: string };

const NODE_ID = /^[A-Z0-9]{2,5}$/;

export function parseNodeRoster(line: string): NodeRoster | null {
  if (!line.startsWith('{"node":')) return null;
  try {
    const data = JSON.parse(line) as { node?: unknown; peers?: Array<{ id?: unknown }> };
    if (typeof data.node !== 'string' || !NODE_ID.test(data.node)) return null;
    const peers = Array.isArray(data.peers)
      ? data.peers
          .map((p) => (typeof p?.id === 'string' ? p.id : ''))
          .filter((id) => id && id !== data.node)
      : [];
    return { node: data.node, peers };
  } catch {
    return null;
  }
}

export function parseFleetSendReply(line: string): FleetSendReply | null {
  const m = /^FLEET_SEND:(\d{3})\s*(.*)$/.exec(line.trim());
  return m ? { code: Number(m[1]), message: m[2] } : null;
}

export function isNodeMeshLine(line: string): boolean {
  return /^\[MESH (RX|TX)\]\s/.test(line) || DEVICE_ROW_REGEX.test(line);
}

export function nodeFleetSendAllowed(command: string): boolean {
  return NODE_FLEET_SEND_COMMANDS.some((p) =>
    p.endsWith(':') ? command.startsWith(p) : command === p,
  );
}

export function relayLineLength(origin: string, nodeId: string, command: string): number {
  return `XXXXX: FLEET_CMD:${origin}-xxxx:3:@${nodeId} ${command}`.length;
}

export function planNodeSend(attached: string, line: string): NodeSendPlan {
  const m = /^@(\S+)\s+(\S.*)$/.exec(line.trim());
  if (!m) throw new Error(`Bad command line: ${line}`);
  const target = m[1].toUpperCase().replace(/^NODE_/, '');
  const command = m[2].trim();
  if (target === attached) return { kind: 'local', lines: [`@${attached} ${command}`] };
  if (target !== 'ALL' && !NODE_ID.test(target)) throw new Error(`Bad node ID ${target}`);
  if (!nodeFleetSendAllowed(command)) {
    const verb = command.split(':')[0];
    throw new Error(
      `${verb} cannot go from node ${attached}'s USB to other nodes. From a node's USB only ${NODE_FLEET_SEND_COMMANDS.map((c) => c.replace(/:$/, '')).join(', ')} reach other nodes; send ${verb} to @${attached}, or connect a Meshtastic radio to the Command Center.`,
    );
  }
  const fleetSend = `FLEET_SEND:${target} ${command}`;
  const lines = target === 'ALL' ? [`@ALL ${command}`] : [];
  return { kind: 'fleet', lines, fleetSend };
}
