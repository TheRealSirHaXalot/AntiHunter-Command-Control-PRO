// What AHCC does when the port, the database or a browser goes away.
// Sources:
// a STOP and a closed port clear the waiting commands | apps/backend/src/serial/serial.service.ts:1243
// an unhandled rejection shuts the server down | apps/backend/src/main.ts:69
// a browser that the server disconnects does not reconnect by itself | https://socket.io/docs/v4/client-socket-instance/#disconnect
import { UnauthorizedException } from '@nestjs/common';
import assert from 'node:assert/strict';

import { AsyncQueue } from './async-queue';
import { SerialIngestService } from './serial-ingest.service';
import { SerialService } from './serial.service';
import { TriangulationSessionService } from '../triangulation/triangulation-session.service';
import { CommandCenterGateway } from '../ws/command-center.gateway';

const MAC = ['02', '00', '00', '00', '00', '01'].join(':');
let failed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}: ${(err as Error).message}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settled = <T>(p: Promise<T>) =>
  Promise.race([
    p.then(
      () => 'done',
      (e: Error) => e.message,
    ),
    sleep(200).then(() => 'still waiting'),
  ]);

type Client = { closed: number; disconnected: boolean; kicked: number; events: string[] };
function connect(enforce: () => Promise<void>, verify: () => Promise<unknown>, dropDuring = false) {
  const state: Client = { closed: 0, disconnected: false, kicked: 0, events: [] };
  const subscribed = { n: 0 };
  const gateway = Object.create(CommandCenterGateway.prototype) as Record<string, unknown>;
  Object.assign(gateway, {
    logger: { warn: () => undefined },
    clientDiffSubscriptions: new Map(),
    replayBuffer: [],
    eventSeq: 7,
    bootId: 'boot',
    httpAdapterHost: { httpAdapter: { getInstance: () => ({ get: () => () => false }) } },
    firewallService: { enforce },
    authService: { verifyToken: verify },
    nodesService: {
      getSnapshot: () => [],
      getDiffStream: () => ({
        subscribe: () => {
          subscribed.n++;
          return { unsubscribe: () => undefined };
        },
      }),
    },
    geofencesService: {
      list: async () => {
        if (dropDuring) state.disconnected = true;
        return [];
      },
    },
    dronesService: { getSnapshot: () => [] },
  });
  let init: Record<string, unknown> | undefined;
  const client = {
    id: 'c1',
    data: {},
    nsp: { name: '/ws' },
    request: {
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      connection: { remoteAddress: '127.0.0.1' },
    },
    handshake: { headers: {}, auth: { token: 't' } },
    conn: { close: () => state.closed++ },
    get disconnected() {
      return state.disconnected;
    },
    get connected() {
      return !state.disconnected;
    },
    disconnect: () => state.kicked++,
    emit: (name: string, payload: Record<string, unknown>) => {
      state.events.push(name);
      if (name === 'init') init = payload;
    },
  };
  const run = (gateway as unknown as CommandCenterGateway).handleConnection(client as never);
  return { run, state, subscribed, init: () => init };
}
const user = async () => ({ sub: 'u', role: 'ADMIN', legalAccepted: true });
const down = async () => {
  throw new Error('database is down');
};

async function main(): Promise<void> {
  await check('a cleared queue tells every waiting command', async () => {
    const q = new AsyncQueue();
    let release = () => {};
    const first = q.add(() => new Promise<void>((r) => (release = r)));
    const second = q.add(async () => undefined);
    q.clear(new Error('Canceled by STOP'));
    assert.equal(await settled(second), 'Canceled by STOP');
    release();
    assert.equal(await settled(first), 'done');
    assert.equal(await settled(q.add(async () => undefined)), 'done');
  });

  await check('an old timer does not end a new triangulation', async () => {
    const s = new TriangulationSessionService();
    s.startSession(MAC, 0.1, 'site', 'a');
    s.stopSession(MAC, 'site');
    s.startSession(MAC, 0.4, 'site', 'b');
    await sleep(200);
    assert.equal(s.getActiveSession(MAC, 'site')?.commandId, 'b');
    s.stopSession(MAC, 'site');
  });

  await check('a browser that connects while the database is down can try again', async () => {
    const { run, state } = connect(down, user);
    assert.equal(await settled(run), 'done');
    assert.equal(state.closed, 1);
    assert.equal(state.kicked, 0);
  });

  await check('a database error during sign-in does not count as a bad token', async () => {
    const { run, state } = connect(async () => undefined, down);
    await run;
    assert.equal(state.closed, 1);
    assert.equal(state.kicked, 0);
  });

  await check('a refused token is still refused', async () => {
    const { run, state } = connect(
      async () => undefined,
      async () => {
        throw new UnauthorizedException('Account disabled');
      },
    );
    await run;
    assert.deepEqual([state.kicked, state.closed, state.events], [1, 0, ['error']]);
  });

  await check('a browser that left during sign-in is not subscribed', async () => {
    const { run, subscribed } = connect(async () => undefined, user, true);
    await run;
    assert.equal(subscribed.n, 0);
  });

  await check('a browser learns where the live events are', async () => {
    const { run, init, subscribed } = connect(async () => undefined, user);
    await run;
    assert.equal(init()?.seq, 7);
    assert.equal(subscribed.n, 1);
  });

  await check('Disconnect cancels a planned reconnect', async () => {
    const config = { get: (_key: string, fallback?: unknown) => fallback };
    let opened = 0;
    const s = new SerialService(
      config as never,
      {
        getConfig: async () => {
          opened++;
          return { enabled: false };
        },
      } as never,
    );
    const inner = s as unknown as {
      scheduleReconnect(reason: string): void;
      reconnectTimer?: unknown;
    };
    inner.scheduleReconnect('port closed');
    assert.ok(inner.reconnectTimer);
    await s.disconnect();
    assert.equal(inner.reconnectTimer, undefined);
    inner.scheduleReconnect('a late failure');
    await sleep(900);
    assert.equal(opened, 0);
  });

  await check('two quick answers to one kind of command both count', () => {
    const ingest = Object.create(SerialIngestService.prototype) as {
      duplicateKeys: Map<string, number>;
      shouldFilterDuplicate(event: unknown, site: string): boolean;
    };
    ingest.duplicateKeys = new Map();
    const dropped = (raw: string) =>
      ingest.shouldFilterDuplicate(
        {
          kind: 'command-ack',
          nodeId: 'AH01',
          ackType: 'BASELINE_TRILAT_ACK',
          status: 'OK',
          raw,
        },
        'site',
      );
    assert.equal(dropped('AH01: BASELINE_TRILAT_ACK:ON:60'), false);
    assert.equal(dropped('AH01: BASELINE_TRILAT_ACK:OFF'), false);
    assert.equal(dropped('c5ah: AH01: BASELINE_TRILAT_ACK:OFF'), true);
  });

  await check('a detection reaches the screen while the database is down', async () => {
    const shown: string[] = [];
    const quiet = async () => undefined;
    const ingest = Object.create(SerialIngestService.prototype) as Record<string, unknown>;
    Object.assign(ingest, {
      logger: { error: () => undefined, warn: () => undefined },
      notSaved: (error: Error) => assert.equal(error.message, 'database is down'),
      shouldFilterDuplicate: () => false,
      serialService: { getSiteId: () => 'site' },
      nodesService: { getSnapshotById: () => undefined, upsert: down },
      trackingService: { ingestDetection: () => undefined },
      inventoryService: { recordDetection: down },
      alertRulesEngine: { evaluateTargetDetection: down },
      gateway: { emitEvent: (e: { type: string }) => shown.push(e.type) },
      takService: { streamTargetDetection: quiet, streamNodeTelemetry: quiet },
      webhookDispatcher: { dispatchTargetDetection: quiet, dispatchNodeTelemetry: quiet },
    });
    const handle = (event: unknown) =>
      (ingest as unknown as { handleEvent(e: unknown): Promise<void> }).handleEvent(event);
    await handle({ kind: 'target-detected', nodeId: 'AH01', mac: MAC, raw: '' });
    await handle({ kind: 'node-telemetry', nodeId: 'AH01', raw: '' });
    assert.deepEqual(shown, ['event.target', 'node.telemetry']);
  });

  if (failed) {
    console.log(`${failed} failed`);
    process.exit(1);
  }
  console.log('ALL_PASS');
  process.exit(0);
}

void main();
