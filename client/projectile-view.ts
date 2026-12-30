import type { Container } from 'pixi.js';
import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { ProjectilePose } from '../shared/game/weapons/projectile-manager';
import type { WeaponArt } from './weapon-art';

const trailInterval = 0.038;
const rocketNozzleX = 9; // Shared by the three rocket SVGs, at the pivot height.
const releaseDuration = 0.08;
type ReleasePose = Pick<ProjectilePose, 'art' | 'x' | 'y' | 'angle' | 'flipX'>;

interface ProjectileNode {
  node: Container;
  trailIn: number;
  release?: { x: number; y: number; angle: number; elapsed: number };
}

export class ProjectileView {
  private readonly nodes = new Map<string, ProjectileNode>();
  private readonly visible = new Set<string>();
  private followTarget?: Container;
  private followDuringRetreat = false;

  cameraTarget(retreating: boolean) {
    return !retreating || this.followDuringRetreat ? this.followTarget : undefined;
  }

  constructor(private readonly layer: Container, private readonly art: WeaponArt, private readonly emit: EmitCue) {}

  render(poses: Iterable<ProjectilePose>, delta: number, released?: ReleasePose) {
    const visible = this.visible;
    this.followTarget = undefined;
    for (const pose of poses) {
      let entry = this.nodes.get(pose.id);
      if (!entry) {
        const visual = this.art.instantiate(pose.art);
        const node = visual.node;
        node.pivot.set(pose.pivot.x, pose.pivot.y);
        const scale = pose.width / visual.width;
        const handoff = released?.art === pose.art ? released : undefined;
        node.scale.set((handoff?.flipX ?? pose.flipX) ? -scale : scale, scale);
        entry = { node, trailIn: 0 };
        if (handoff) {
          const angle = handoff.angle - pose.angle;
          entry.release = { x: handoff.x - pose.x, y: handoff.y - pose.y,
            angle: Math.atan2(Math.sin(angle), Math.cos(angle)), elapsed: 0 };
        }
        this.nodes.set(pose.id, entry);
        this.layer.addChild(node);
      }
      const { node, release } = entry;
      // The first flight frame uses the last visible hand pose. Blend only the drawing offset.
      const offset = release ? (1 - release.elapsed / releaseDuration) ** 2 : 0;
      node.position.set(pose.x + (release?.x ?? 0) * offset, pose.y + (release?.y ?? 0) * offset);
      node.rotation = pose.angle + (release?.angle ?? 0) * offset;
      if (release) {
        release.elapsed += delta;
        if (release.elapsed >= releaseDuration) entry.release = undefined;
      }
      const tint = pose.flashRed ? 0xff2222 : 0xffffff;
      if (node.tint !== tint) node.tint = tint;
      visible.add(pose.id);
      this.followTarget = node;
      const rocketTrail = pose.rocketTrail ?? pose.art === 'rocket';
      this.followDuringRetreat = !rocketTrail;
      if (rocketTrail) {
        entry.trailIn -= Math.min(delta, trailInterval);
        if (entry.trailIn <= 0) {
          entry.trailIn += trailInterval;
          const tailOffset = (rocketNozzleX - pose.pivot.x) * node.scale.x;
          this.emit({ type: 'rocket-trail',
            x: node.x + Math.cos(node.rotation) * tailOffset,
            y: node.y + Math.sin(node.rotation) * tailOffset });
        }
      }
    }
    for (const [id, { node }] of this.nodes) {
      if (visible.has(id)) continue;
      node.destroy({ children: true });
      this.nodes.delete(id);
    }
    visible.clear();
  }

  clear() {
    if (!this.nodes.size) return;
    for (const { node } of this.nodes.values()) node.destroy({ children: true });
    this.nodes.clear();
    this.followTarget = undefined;
  }

  dispose() { this.clear(); }
}
