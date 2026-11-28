import type { Container } from 'pixi.js';
import type { ProjectilePose } from './projectile-manager';
import type { WeaponArt } from './weapon-art';

export class ProjectileView {
  private readonly nodes = new Map<string, Container>();
  followTarget?: Container;

  constructor(private readonly layer: Container, private readonly art: WeaponArt) {}

  render(poses: Iterable<ProjectilePose>) {
    const visible = new Set<string>();
    this.followTarget = undefined;
    for (const pose of poses) {
      let node = this.nodes.get(pose.id);
      if (!node) {
        const visual = this.art.instantiate(pose.art);
        node = visual.node;
        node.pivot.set(pose.pivot.x, pose.pivot.y);
        node.scale.set(pose.width / visual.width);
        this.nodes.set(pose.id, node);
        this.layer.addChild(node);
      }
      node.position.set(pose.x, pose.y);
      node.rotation = pose.angle;
      visible.add(pose.id);
      this.followTarget = node;
    }
    for (const [id, node] of this.nodes) {
      if (visible.has(id)) continue;
      node.destroy({ children: true });
      this.nodes.delete(id);
    }
  }

  dispose() { this.render([]); }
}
