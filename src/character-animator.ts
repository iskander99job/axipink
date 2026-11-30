import { diagnostics } from './performance-diagnostics';
import { bearScale, nativeDirection, pivots } from './character-renderer';
import type { CharacterRenderer, PartPose, Pose } from './character-renderer';
import { characterConfig } from './character-config';
import walk from './assets/bear/walk.config.json';
import idle from './assets/bear/idle.config.json';
import jump from './assets/bear/jump.config.json';
import backflip from './assets/bear/backflip.config.json';
import arms from './assets/bear/arms.config.json';

type State = 'IDLE' | 'WALK' | 'JUMP' | 'BACKFLIP' | 'FALL' | 'LAND';
type Foot = 'foot_far' | 'foot_near';
const feet = ['foot_far', 'foot_near'] as const;
const hands = ['arm_far', 'arm_near'] as const;
const parts = ['body', ...feet, ...hands] as const;
const tau = 2 * Math.PI;
// A planted foot travels from +amplitude to -amplitude during stance.
const walkCycleDistance = 2 * characterConfig.walkStepAmplitude / walk.stanceRatio;
const walkAmplitude = characterConfig.walkStepAmplitude / bearScale;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
function smooth(value: number) {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
}
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const neutral = (): PartPose => ({ x: 0, y: 0, angle: 0, sx: 1, sy: 1 });
const pose = (): Pose => ({
  body: neutral(), foot_far: neutral(), foot_near: neutral(), arm_far: neutral(), arm_near: neutral(),
});

function soleCorrection(name: Foot, angle: number) {
  const p = pivots[name];
  const sin = Math.sin(angle * Math.PI / 180), cos = Math.cos(angle * Math.PI / 180);
  let flat = -Infinity, rotated = -Infinity;
  for (const point of walk.solePoints[name]) {
    flat = Math.max(flat, point.y);
    rotated = Math.max(rotated, p.y + (point.x - p.x) * sin + (point.y - p.y) * cos);
  }
  return rotated - flat;
}

function walkFoot(part: PartPose, name: Foot, phase: number, legsOff: boolean) {
  const amplitude = walkAmplitude;
  const stance = walk.stanceRatio;
  if (phase < stance) {
    part.x = nativeDirection * (amplitude - 2 * amplitude * phase / stance);
    return;
  }
  // Cubic Hermite return maintains the linear stance velocity at both contacts.
  const t = (phase - stance) / (1 - stance);
  const tangent = -2 * amplitude * (1 - stance) / stance;
  part.x = nativeDirection * (-amplitude + 2 * amplitude * smooth(t) + tangent * (2*t*t*t - 3*t*t + t));
  if (legsOff) return;
  const lift = Math.sin(Math.PI * t) ** 2;
  part.angle = -nativeDirection * walk.footRotationDeg * lift * Math.sin(tau * t);
  part.y = -walk.liftHeight * lift - soleCorrection(name, part.angle);
}

export interface AnimationFrame {
  grounded: boolean;
  facing: number;
  walking: boolean;
  walkDistance: number;
  rising: boolean;
  flipProgress?: number;
  flipDirection: number;
}

export class CharacterAnimator {
  private current = pose();
  private from = pose();
  private target = pose();
  private roll = 0;
  private landRoll = 0;
  private landEnd = 0;
  private flipLanding = false;
  private wasGrounded = false;
  private walkPhase = walk.stanceRatio / 2;
  private idlePhase: number;
  private elapsed = 0;
  private state: State = 'IDLE';

  constructor(private readonly renderer: CharacterRenderer, index: number) {
    this.idlePhase = (index * 0.21) % 1;
  }

  update(delta: number, input: AnimationFrame) {
    const landing = this.flipLanding ? backflip : jump;
    const next: State = !input.grounded
      ? input.flipProgress !== undefined ? 'BACKFLIP' : input.rising ? 'JUMP' : 'FALL'
      : !this.wasGrounded || (this.state === 'LAND' && this.elapsed < landing.landingDurationMs)
        ? 'LAND' : input.walking ? 'WALK' : 'IDLE';

    if (next !== this.state) {
      if (next === 'LAND') {
        this.flipLanding = this.state === 'BACKFLIP';
        this.landRoll = this.roll;
        this.landEnd = Math.round(this.roll / tau) * tau;
      }
      for (const key of parts) Object.assign(this.from[key], this.current[key]);
      if (next === 'WALK') this.walkPhase = walk.stanceRatio / 2;
      this.elapsed = 0;
      this.state = next;
    }
    this.wasGrounded = input.grounded;
    this.elapsed += delta * 1000;
    for (const key of parts) {
      const part = this.target[key];
      part.x = part.y = part.angle = 0;
      part.sx = part.sy = 1;
    }
    const legsOff = diagnostics?.legsOff ?? false;
    this.sample(delta, input, legsOff);
    const blend = smooth(this.elapsed / (this.state === 'LAND' ? 48
      : this.state === 'JUMP' || this.state === 'BACKFLIP' ? jump.airborneBlendMs
      : idle.transitionDurationMs));
    for (const key of parts) {
      const a = this.from[key], b = this.target[key], dest = this.current[key];
      const walkingFoot = this.state === 'WALK' && (key === 'foot_near' || key === 'foot_far');
      if (walkingFoot && legsOff) {
        dest.x = dest.y = dest.angle = 0;
        dest.sx = dest.sy = 1;
        continue;
      }
      dest.x = walkingFoot ? b.x : mix(a.x, b.x, blend);
      dest.y = mix(a.y, b.y, blend);
      dest.angle = mix(a.angle, b.angle, blend);
      dest.sx = mix(a.sx, b.sx, blend); dest.sy = mix(a.sy, b.sy, blend);
    }
    this.renderer.apply(this.current, input.facing, this.roll, delta * 1000);
  }

  private sample(delta: number, input: AnimationFrame, legsOff: boolean) {
    const { body } = this.target;
    this.roll = 0;
    if (this.state === 'IDLE') {
      this.idlePhase = (this.idlePhase + delta * 1000 / idle.cycleDurationMs) % 1;
      const wave = tau * this.idlePhase;
      const breath = (0.5 - 0.5 * Math.cos(wave)) * idle.intensity;
      body.y = -idle.bodyBob * breath;
      body.sx = 1 - idle.widthChange * breath;
      body.sy = 1 + idle.heightChange * breath;
      for (const hand of hands) this.target[hand].angle =
        Math.sin(wave) * idle.intensity * arms.idleSwayDeg * arms.intensity * (hand === 'arm_near' ? 1 : -0.7);
    } else if (this.state === 'WALK') {
      this.walkPhase = (this.walkPhase + input.walkDistance / walkCycleDistance) % 1;
      walkFoot(this.target.foot_near, 'foot_near', this.walkPhase, legsOff);
      walkFoot(this.target.foot_far, 'foot_far', (this.walkPhase + walk.phaseOffset) % 1, legsOff);
      const wave = Math.cos(tau * 2 * (this.walkPhase - walk.stanceRatio / 2));
      body.y = -walk.bodyBob * (0.5 + 0.5 * wave);
      body.angle = nativeDirection * walk.bodyTiltDeg * (0.62 + 0.38 * Math.sin(tau * this.walkPhase));
      body.sy = 1 + walk.squashStretch * wave;
      body.sx = 1 / body.sy;
      for (const hand of hands) {
        const swing = Math.max(-1, Math.min(1, this.target[hand === 'arm_near' ? 'foot_near' : 'foot_far'].x / walkAmplitude));
        this.target[hand].angle = swing * arms.walkSwingDeg * arms.intensity;
        this.target[hand].x = -swing * arms.walkShift * arms.intensity;
      }
    } else if (this.state === 'BACKFLIP') {
      const t = input.flipProgress ?? 0;
      const middle = (backflip.rotationStart + backflip.rotationEnd) / 2;
      const half = (backflip.rotationEnd - backflip.rotationStart) / (2 * backflip.rotationSpeed);
      const start = Math.max(0, middle - half), end = Math.min(1, middle + half);
      const u = clamp((t - start) / (end - start));
      const rotation = u*u*u*(10 + u*(-15 + 6*u));
      this.roll = input.flipDirection * backflip.rotationAngleDeg * Math.PI / 180 * rotation;
      const tuck = smooth(t / backflip.tuckEnd) *
        (1 - smooth((t - backflip.untuckStart) / (1 - backflip.untuckStart))) * backflip.tuckIntensity;
      const stretch = (1 - smooth(t / backflip.tuckEnd)) *
        Math.sin(Math.PI / 2 * smooth(t * characterConfig.backflipDuration * 1000 / backflip.takeoffDurationMs));
      body.sx = 1 + backflip.tuckWiden * tuck - backflip.takeoffNarrow * stretch;
      body.sy = 1 - backflip.tuckSquash * tuck + backflip.takeoffStretch * stretch;
      for (const foot of feet) {
        const f = this.target[foot];
        f.angle = (foot === 'foot_far' ? -1 : 1) * backflip.tuckRotationDeg * tuck;
        f.y = -backflip.tuckLift * tuck - soleCorrection(foot, f.angle);
      }
      for (const hand of hands) {
        const sign = hand === 'arm_near' ? -1 : 1;
        this.target[hand].angle = nativeDirection * (sign * arms.backflipTuckDeg * tuck - arms.jumpTakeoffDeg * 0.65 * stretch) * arms.intensity;
        this.target[hand].x = -nativeDirection * sign * arms.backflipInward * tuck * arms.intensity;
        this.target[hand].y = -(arms.backflipLift * tuck + arms.jumpLift * stretch) * arms.intensity;
      }
    } else if (this.state === 'LAND') {
      const config = this.flipLanding ? backflip : jump;
      const t = clamp(this.elapsed / config.landingDurationMs);
      const impact = (t < 0.38 ? smooth(t / 0.38) : 1 - smooth((t - 0.38) / 0.62)) * config.landingIntensity;
      body.y = config.landingDrop * impact;
      body.sx = 1 + config.landingWiden * impact;
      body.sy = 1 - config.landingSquash * impact;
      this.roll = mix(this.landRoll, this.landEnd, smooth(t));
    } else {
      const falling = this.state === 'FALL';
      const takeoff = falling ? 0 : 1 - smooth(this.elapsed / jump.takeoffDurationMs);
      const retain = falling ? 0.7 * (1 - 0.4 * smooth(this.elapsed / jump.recoveryDurationMs)) : 1;
      body.angle = nativeDirection * jump.bodyTiltDeg * (falling ? 0.45 : 1 - 0.35 * takeoff) * retain;
      body.sx = 1 - mix(0.012, jump.takeoffNarrow, takeoff) * retain;
      body.sy = 1 + mix(falling ? 0.025 : 0.015, jump.takeoffStretch, takeoff) * retain;
      for (const foot of feet) {
        const f = this.target[foot];
        const tuck = jump.footTuckIntensity * retain * (1 - 0.58 * takeoff) * (foot === 'foot_near' ? 1 : 0.82);
        f.angle = -nativeDirection * jump.airborneFootRotationDeg * tuck;
        f.y = -jump.airborneFootLift * tuck - soleCorrection(foot, f.angle);
      }
      for (const hand of hands) {
        this.target[hand].angle = -nativeDirection * mix(arms.jumpAirDeg, arms.jumpTakeoffDeg, takeoff) *
          retain * (falling ? 0.6 : 1) * (hand === 'arm_far' ? 0.75 : 1) * arms.intensity;
        this.target[hand].y = -arms.jumpLift * retain * (falling ? 0.5 : 1 - 0.3 * takeoff) * arms.intensity;
      }
    }
  }

  get animation() { return this.state; }
}
