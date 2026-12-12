import type { PendingMove } from './input-history';

const sampleLimit = 512;
const transitionLimit = 256;
const updateMs = 200;
const diagnosticsWindowMs = 5000;

type Transition = 'start' | 'stop' | 'jump';
type TaggedInput = { seq: number; sentAt: number; kind: Transition };

const expectedFallbacks = new Set(['Turn / phase', 'Battle ended', 'Pause', 'Hidden', 'Disposed', 'Terrain changed', 'Fall']);

class RecentMaximum {
  private readonly time: Float64Array;
  private readonly value: Float64Array;
  private sample = 0;
  private samples = 0;

  constructor(private readonly capacity = sampleLimit) {
    this.time = new Float64Array(capacity);
    this.value = new Float64Array(capacity);
  }

  record(now: number, value: number) {
    this.time[this.sample] = now;
    this.value[this.sample] = value;
    this.sample = (this.sample + 1) % this.capacity;
    this.samples = Math.min(this.samples + 1, this.capacity);
  }

  max(now: number) {
    let peak = 0;
    for (let i = 0; i < this.samples; i++) {
      if (now - this.time[i] <= diagnosticsWindowMs) peak = Math.max(peak, this.value[i]);
    }
    return peak;
  }
}

export class PredictionDiagnostics {
  private readonly corrections = new RecentMaximum();
  private readonly frames = new RecentMaximum(2048);
  private readonly replayDemand = new RecentMaximum();
  private readonly snapshotGaps = new RecentMaximum();
  private readonly maximum = { start: 0, stop: 0, jump: 0 };
  private readonly transitions: TaggedInput[] = [];
  private previousFrame?: number;
  private previousSnapshot?: number;
  private session?: string;
  private turn?: number;
  private direction = 0;
  private lastX = 0;
  private lastY = 0;
  private replay = 0;
  private expected = 0;
  private emergency = 0;
  private backlog = 0;
  private replayLimit = 0;
  private recoveries = 0;
  private smoothed = 0;
  private hardSnaps = 0;
  private reason = '—';
  private updatedAt = -Infinity;

  constructor(private readonly output: HTMLOutputElement) {
    output.hidden = false;
  }

  private context(session: string, turn: number) {
    if (session === this.session && turn === this.turn) return;
    this.session = session;
    this.turn = turn;
    this.direction = 0;
    this.transitions.length = 0;
  }

  recordInput(session: string, move: PendingMove) {
    this.context(session, move.turn);
    if (!this.direction && move.direction) this.tag(move, 'start');
    if (this.direction && !move.direction) this.tag(move, 'stop');
    if (move.jump) this.tag(move, 'jump');
    this.direction = move.direction;
  }

  private tag(move: PendingMove, kind: Transition) {
    if (this.transitions.length === transitionLimit) this.transitions.shift();
    this.transitions.push({ seq: move.inputSeq, sentAt: move.sentAt, kind });
  }

  recordCorrection(now: number, comparedAt: number, dx: number, dy: number, session: string, turn: number, ack: number) {
    this.context(session, turn);
    this.lastX = dx;
    this.lastY = dy;
    const distance = Math.hypot(dx, dy);
    this.corrections.record(now, distance);
    let acknowledged = 0;
    for (const { seq, sentAt, kind } of this.transitions) {
      if (sentAt > comparedAt) break;
      this.maximum[kind] = Math.max(this.maximum[kind], distance);
      if (seq <= ack) acknowledged++;
    }
    if (acknowledged) this.transitions.splice(0, acknowledged);
  }

  recordReplay(steps: number) { this.replay = steps; }

  recordReplayDemand(now: number, steps: number) { this.replayDemand.record(now, steps); }

  recordFrame(now: number) {
    if (this.previousFrame !== undefined && now > this.previousFrame) this.frames.record(now, now - this.previousFrame);
    this.previousFrame = now;
  }

  breakFrameTiming() { this.previousFrame = undefined; }

  recordSnapshot(now: number) {
    if (this.previousSnapshot !== undefined) this.snapshotGaps.record(now, now - this.previousSnapshot);
    this.previousSnapshot = now;
  }

  recovered() { this.recoveries++; }

  recordSmoothed() { this.smoothed++; }

  recordHardSnap() { this.hardSnaps++; }

  fallback(reason: string) {
    if (expectedFallbacks.has(reason)) this.expected++;
    else this.emergency++;
    if (reason === 'Frame backlog') this.backlog++;
    if (reason === 'Replay limit') this.replayLimit++;
    this.reason = reason;
    this.replay = 0;
    this.direction = 0;
    this.transitions.length = 0;
  }

  render(now: number, active: boolean, rtt: number, pending: number, ack: number, offset: number) {
    if (now - this.updatedAt < updateMs) return;
    this.updatedAt = now;
    const age = this.previousSnapshot === undefined ? '—' : Math.max(0, now - this.previousSnapshot).toFixed(0) + ' ms';
    this.output.textContent = [
      `Prediction ${active ? 'ON' : 'OFF'} · RTT ${rtt ? Math.round(rtt) + ' ms' : '—'} · Pending ${pending}`,
      `Replay ${this.replay} · Replay max ${this.replayDemand.max(now)} · ACK ${ack}`,
      `Frame max ${this.frames.max(now).toFixed(0)} ms · Snapshot age ${age}`,
      `Snapshot gap max ${this.snapshotGaps.max(now).toFixed(0)} ms (5 s)`,
      `Correction X ${this.lastX.toFixed(2)} · Y ${this.lastY.toFixed(2)} · Max ${this.corrections.max(now).toFixed(2)} (5 s)`,
      `Smooth ${offset > 0 ? 'ON' : 'OFF'} · Offset ${offset.toFixed(2)} · Smoothed ${this.smoothed} · Hard snaps ${this.hardSnaps}`,
      `Max Start ${this.maximum.start.toFixed(2)} · Stop ${this.maximum.stop.toFixed(2)} · Jump ${this.maximum.jump.toFixed(2)}`,
      `Fallbacks ${this.expected + this.emergency} · Normal ${this.expected} · Emergency ${this.emergency}`,
      `Backlog ${this.backlog} · Replay limit ${this.replayLimit} · Recoveries ${this.recoveries}`,
      `Fallback reason: ${this.reason}`,
    ].join('\n');
  }

  dispose() {
    this.output.hidden = true;
    this.output.textContent = '';
  }
}
