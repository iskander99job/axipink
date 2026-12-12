import type { PendingMove } from './input-history';

const sampleLimit = 512;
const transitionLimit = 256;
const updateMs = 200;
const correctionWindowMs = 5000;

type Transition = 'start' | 'stop' | 'jump';
type TaggedInput = { seq: number; sentAt: number; kind: Transition };

export class PredictionDiagnostics {
  private readonly time = new Float64Array(sampleLimit);
  private readonly magnitude = new Float64Array(sampleLimit);
  private readonly maximum = { start: 0, stop: 0, jump: 0 };
  private readonly transitions: TaggedInput[] = [];
  private sample = 0;
  private samples = 0;
  private session?: string;
  private turn?: number;
  private direction = 0;
  private lastX = 0;
  private lastY = 0;
  private replay = 0;
  private fallbacks = 0;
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
    this.time[this.sample] = now;
    this.magnitude[this.sample] = distance;
    this.sample = (this.sample + 1) % sampleLimit;
    this.samples = Math.min(this.samples + 1, sampleLimit);
    let acknowledged = 0;
    for (const { seq, sentAt, kind } of this.transitions) {
      if (sentAt > comparedAt) break;
      this.maximum[kind] = Math.max(this.maximum[kind], distance);
      if (seq <= ack) acknowledged++;
    }
    if (acknowledged) this.transitions.splice(0, acknowledged);
  }

  recordReplay(steps: number) { this.replay = steps; }

  fallback(reason: string) {
    this.fallbacks++;
    this.reason = reason;
    this.replay = 0;
    this.direction = 0;
    this.transitions.length = 0;
  }

  render(now: number, active: boolean, rtt: number, pending: number, ack: number) {
    if (now - this.updatedAt < updateMs) return;
    this.updatedAt = now;
    let peak = 0;
    for (let i = 0; i < this.samples; i++) {
      if (now - this.time[i] <= correctionWindowMs) peak = Math.max(peak, this.magnitude[i]);
    }
    this.output.textContent = [
      `Prediction ${active ? 'ON' : 'OFF'} · RTT ${rtt ? Math.round(rtt) + ' ms' : '—'} · Pending ${pending}`,
      `Replay ${this.replay} · ACK ${ack} · Fallbacks ${this.fallbacks}`,
      `Correction X ${this.lastX.toFixed(2)} · Y ${this.lastY.toFixed(2)} · Max ${peak.toFixed(2)} (5 s)`,
      `Max Start ${this.maximum.start.toFixed(2)} · Stop ${this.maximum.stop.toFixed(2)} · Jump ${this.maximum.jump.toFixed(2)}`,
      `Fallback reason: ${this.reason}`,
    ].join('\n');
  }

  dispose() {
    this.output.hidden = true;
    this.output.textContent = '';
  }
}
