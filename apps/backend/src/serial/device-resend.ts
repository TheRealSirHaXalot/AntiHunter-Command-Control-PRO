export const RESEND_MAX_TRACKS = 8;
export const RESEND_MAX_SEQ = 1024;
export const RESEND_MAX_ASKS = 6;
export const RESEND_MAX_ASK_TOTAL = 40;
export const RESEND_DONE_SETTLE_MS = 3000;
export const RESEND_ASK_BASE_MS = 20000;
export const RESEND_ASK_PER_FRAME_MS = 6000;
export const RESEND_LATE_DONE_MS = 45000;
export const RESEND_ASK_LIST_LEN = 90;
export const RESEND_ASK_MAX_FRAMES = 32;
const ALL_WINDOW_MS = 600000;

export type ResendControl = 'none' | 'started' | 'done';
export type ResendAskResult = 'none' | 'send' | 'complete' | 'gave-up';

export interface ResendAsk {
  result: ResendAskResult;
  node: string;
  cmd: string;
  frames: number;
  missing: number;
  rows: number;
}

interface Track {
  node: string;
  commanded: boolean;
  acked: boolean;
  done: boolean;
  closed: boolean;
  frames: number;
  asks: number;
  idle: number;
  lastMissing: number;
  rows: number;
  startMs: number;
  endMs: number;
  askAtMs: number;
  have: Set<number>;
}

type Segment = 'none' | 'dv' | 'ack' | 'done' | 'other';

const ID_RE = /^[A-Z0-9]{2,5}$/;
const ROW_RE = /^[A-Za-z0-9+/]{11}(?:~.*)?$/;

function isId(token: string): boolean {
  return ID_RE.test(token);
}

function senderBefore(line: string, at: number): string | null {
  if (at < 4 || line[at - 1] !== ' ' || line[at - 2] !== ':') return null;
  const end = at - 2;
  let start = end;
  while (start > 0 && line[start - 1] !== ' ') start--;
  const id = line.slice(start, end);
  return isId(id) ? id : null;
}

function locate(line: string): { seg: Segment; node: string; body: string } {
  const none = { seg: 'none' as Segment, node: '', body: '' };
  let p = 0;
  for (let i = 0; i < 3; i++) {
    const sep = line.indexOf(': ', p);
    if (sep < 0) return none;
    const len = sep - p;
    const rest = sep + 2;
    const node = senderBefore(line, rest);
    if (!node || node.length !== len) {
      if (i !== 0 || len === 0 || line.slice(p, sep).includes(' ')) return none;
      p = rest;
      continue;
    }
    const body = line.slice(rest);
    if (/^DV\d/.test(body)) return { seg: 'dv', node, body };
    if (body.startsWith('DEVICE_SCAN_ACK:STARTED')) return { seg: 'ack', node, body };
    if (body.startsWith('SCAN_DONE: ')) return { seg: 'done', node, body };
    const next = body.indexOf(': ');
    if (next < 0 || !isId(body.slice(0, next))) return { seg: 'other', node, body };
    p = rest;
  }
  return none;
}

function scanSecs(cmd: string): number {
  if (cmd.includes('FOREVER')) return 0;
  const a = cmd.indexOf(':');
  const b = a >= 0 ? cmd.indexOf(':', a + 1) : -1;
  if (b < 0) return 0;
  const n = parseInt(cmd.slice(b + 1), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export class DeviceResendTracker {
  private tracks: Track[] = [];
  private allSecs = 0;
  private allUntilMs = 0;

  constructor(private askNo = 0) {}

  reset(): void {
    this.tracks = [];
    this.allSecs = 0;
    this.allUntilMs = 0;
  }

  commanded(target: string, cmd: string, now: number): void {
    if (cmd === 'STOP') {
      const all = target === 'ALL';
      if (all) this.allUntilMs = 0;
      for (const k of this.tracks) if (all || k.node === target) k.closed = true;
      return;
    }
    if (!cmd.startsWith('DEVICE_SCAN_START:')) return;
    const secs = scanSecs(cmd);
    if (target === 'ALL') {
      this.allSecs = secs;
      this.allUntilMs = now + ALL_WINDOW_MS;
      return;
    }
    if (!isId(target)) return;
    const k = this.findTrack(target, true)!;
    this.resetTrack(k, 0);
    k.commanded = true;
    k.endMs = secs ? now + secs * 1000 : 0;
  }

  heard(line: string, now: number): ResendControl {
    if (!line || line[0] === '[') return 'none';
    const { seg, node, body } = locate(line);
    if (seg === 'ack') {
      let k = this.findTrack(node, false);
      if (k && k.commanded && !k.acked && !k.closed) {
        k.acked = true;
        if (!k.startMs) k.startMs = now;
        return 'started';
      }
      if (!k) k = this.findTrack(node, true)!;
      this.resetTrack(k, now);
      const all = this.allActive(now);
      k.commanded = all;
      k.acked = true;
      k.endMs = all && this.allSecs ? now + this.allSecs * 1000 : 0;
      return 'started';
    }
    if (seg === 'done') {
      const k = this.trackFor(node, now);
      if (!k.startMs) k.startMs = now;
      const f = / F=(\d+)/.exec(body);
      k.frames = f ? Math.min(parseInt(f[1], 10), RESEND_MAX_SEQ - 1) : 0;
      if (!k.done) k.askAtMs = now + RESEND_DONE_SETTLE_MS;
      k.done = true;
      return 'done';
    }
    if (seg === 'dv') {
      const m = /^DV(\d+)\|(.*)$/s.exec(body);
      if (!m) return 'none';
      const seq = parseInt(m[1], 10);
      let rows = 0;
      for (const token of m[2].split('|')) {
        if (!ROW_RE.test(token.replace(/[\r\n]+$/, ''))) continue;
        const k = this.findTrack(node, false);
        if (k) k.rows++;
        rows++;
      }
      if (rows) this.markSeq(node, seq < RESEND_MAX_SEQ ? seq : 0, now);
    }
    return 'none';
  }

  nextAsk(now: number): ResendAsk {
    for (const k of this.tracks) {
      if (!k.commanded || k.closed || (!k.startMs && !k.endMs)) continue;
      const out: ResendAsk = {
        result: 'none',
        node: k.node,
        cmd: '',
        frames: k.frames,
        missing: 0,
        rows: k.rows,
      };
      if (k.done) {
        let missing = 0;
        for (let s = 1; s <= k.frames; s++) if (!k.have.has(s)) missing++;
        out.missing = missing;
        if (!missing) {
          k.closed = true;
          return { ...out, result: 'complete' };
        }
        if (now - k.askAtMs < 0) continue;
        k.idle = k.asks && missing >= k.lastMissing ? k.idle + 1 : 0;
        k.lastMissing = missing;
        if (k.idle >= RESEND_MAX_ASKS || k.asks >= RESEND_MAX_ASK_TOTAL) {
          k.closed = true;
          return { ...out, result: 'gave-up' };
        }
        let cmd = `DEVICE_RESEND:${this.nextAskNo()}:`;
        let listed = 0;
        for (let s = 1; s <= k.frames && listed < RESEND_ASK_MAX_FRAMES; s++) {
          if (k.have.has(s)) continue;
          const num = `${listed ? ',' : ''}${s}`;
          if (cmd.length + num.length > RESEND_ASK_LIST_LEN + 18) break;
          cmd += num;
          listed++;
        }
        if (k.asks < 255) k.asks++;
        k.askAtMs = now + RESEND_ASK_BASE_MS + RESEND_ASK_PER_FRAME_MS * listed;
        return { ...out, result: 'send', cmd };
      }
      if (!k.endMs || now - (k.endMs + RESEND_LATE_DONE_MS) < 0 || now - k.askAtMs < 0) continue;
      if (k.asks >= RESEND_MAX_ASKS) {
        k.closed = true;
        return { ...out, result: 'gave-up' };
      }
      const cmd = `DEVICE_RESEND:${this.nextAskNo()}:`;
      k.asks++;
      k.askAtMs = now + RESEND_ASK_BASE_MS;
      return { ...out, result: 'send', cmd };
    }
    return { result: 'none', node: '', cmd: '', frames: 0, missing: 0, rows: 0 };
  }

  private nextAskNo(): number {
    this.askNo = (this.askNo % 9999) + 1;
    return this.askNo;
  }

  private allActive(now: number): boolean {
    return this.allUntilMs !== 0 && this.allUntilMs - now > 0;
  }

  private findTrack(node: string, create: boolean): Track | undefined {
    const found = this.tracks.find((k) => k.node === node);
    if (found || !create) return found;
    const k: Track = {
      node,
      commanded: false,
      acked: false,
      done: false,
      closed: false,
      frames: 0,
      asks: 0,
      idle: 0,
      lastMissing: 0,
      rows: 0,
      startMs: 0,
      endMs: 0,
      askAtMs: 0,
      have: new Set(),
    };
    if (this.tracks.length < RESEND_MAX_TRACKS) {
      this.tracks.push(k);
    } else {
      let oldest = 0;
      for (let i = 1; i < this.tracks.length; i++) {
        if (this.tracks[i].startMs - this.tracks[oldest].startMs < 0) oldest = i;
      }
      this.tracks[oldest] = k;
    }
    return k;
  }

  private resetTrack(k: Track, now: number): void {
    k.acked = false;
    k.done = false;
    k.closed = false;
    k.frames = 0;
    k.asks = 0;
    k.idle = 0;
    k.lastMissing = 0;
    k.rows = 0;
    k.startMs = now;
    k.askAtMs = 0;
    k.have.clear();
  }

  private trackFor(node: string, now: number): Track {
    const found = this.findTrack(node, false);
    if (found) return found;
    const k = this.findTrack(node, true)!;
    this.resetTrack(k, now);
    k.commanded = this.allActive(now);
    k.endMs = k.commanded && this.allSecs ? now + this.allSecs * 1000 : 0;
    return k;
  }

  private markSeq(node: string, seq: number, now: number): void {
    if (seq === 0 || seq >= RESEND_MAX_SEQ) return;
    const k = this.trackFor(node, now);
    if (!k.startMs) k.startMs = now;
    k.have.add(seq);
  }
}
