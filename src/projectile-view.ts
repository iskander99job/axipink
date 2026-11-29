import { Container, Graphics, Text } from 'pixi.js';
import type { EmitCue } from './presentation-cue';
import type { ProjectilePose } from './projectile-manager';
import type { WeaponArt } from './weapon-art';

const trailInterval = 0.038;

interface ProjectileNode {
  node: Container;
  trailIn: number;
  timer?: Text;
  spark?: Graphics;
}

export class ProjectileView {
  private readonly nodes = new Map<string, ProjectileNode>();
  followTarget?: Container;

  constructor(private readonly layer: Container, private readonly throwableLayer: Container,
    private readonly art: WeaponArt, private readonly emit: EmitCue) {}

  render(poses: Iterable<ProjectilePose>, delta: number) {
    const visible = new Set<string>();
    this.followTarget = undefined;
    for (const pose of poses) {
      let entry = this.nodes.get(pose.id);
      if (!entry) {
        const visual = this.art.instantiate(pose.art);
        const model = visual.node;
        model.pivot.set(pose.pivot.x, pose.pivot.y);
        const scale = pose.width / visual.width;
        model.scale.set(scale);
        entry = { node: model, trailIn: 0 };
        if (pose.fuse !== undefined) {
          const node = new Container({ eventMode: 'none' });
          const spark = new Graphics().poly([0, -3, 0.7, -0.8, 2.5, 0, 0.7, 0.7, 0, 2, -0.6, 0.7, -2, 0, -0.6, -0.7])
            .fill(0xffa83d).circle(0, 0, 0.8).fill(0xfff0b2);
          spark.position.set((15 - pose.pivot.x) * scale, (3 - pose.pivot.y) * scale);
          const timer = new Text({ style: {
            fontFamily: 'system-ui', fontSize: 12, fontWeight: 'bold', fill: 0xfff4ca,
            stroke: { color: 0x321b28, width: 2.5 },
          } });
          timer.anchor.set(0.5, 1);
          timer.y = -pose.width;
          node.addChild(model, spark, timer);
          entry = { node, trailIn: 0, timer, spark };
        }
        const { node } = entry;
        this.nodes.set(pose.id, entry);
        const layer = pose.throwable ? this.throwableLayer : this.layer;
        layer.addChild(node);
      }
      const { node } = entry;
      node.position.set(pose.x, pose.y);
      node.rotation = pose.angle;
      if (pose.fuse !== undefined && entry.timer && entry.spark) {
        const seconds = String(Math.ceil(pose.fuse));
        if (entry.timer.text !== seconds) entry.timer.text = seconds;
        const flicker = (1 + Math.sin(pose.fuse * 75)) / 2;
        entry.spark.scale.set(0.75 + 0.45 * flicker);
        entry.spark.alpha = 0.68 + 0.32 * flicker;
        entry.spark.rotation = pose.fuse * 9;
      }
      visible.add(pose.id);
      this.followTarget = node;
      if (pose.art === 'rocket') {
        entry.trailIn -= Math.min(delta, trailInterval);
        if (entry.trailIn <= 0) {
          entry.trailIn += trailInterval;
          // The rocket art faces +X and its pivot is centered.
          const tailOffset = pose.width * 0.6;
          this.emit({ type: 'rocket-trail',
            x: node.x - Math.cos(node.rotation) * tailOffset,
            y: node.y - Math.sin(node.rotation) * tailOffset });
        }
      }
    }
    for (const [id, { node }] of this.nodes) {
      if (visible.has(id)) continue;
      node.destroy({ children: true });
      this.nodes.delete(id);
    }
  }

  dispose() { this.render([], 0); }
}
