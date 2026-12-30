import { Container } from 'pixi.js';

export class OrientationRoot extends Container {
  private readonly cameraOffset = new Container({ eventMode: 'none' });

  constructor() {
    super({ label: 'OrientationRoot', isRenderGroup: true, eventMode: 'none' });
    this.addChild(this.cameraOffset);
  }

  mount(background: Container, world: Container) {
    this.addChildAt(background, 0);
    this.cameraOffset.addChild(world);
  }

  orient(angle: 0 | 90, width: number) {
    this.rotation = angle === 90 ? Math.PI / 2 : 0;
    this.position.set(angle === 90 ? width : 0, 0);
    this.updateLocalTransform();
  }

  shake(offset: { x: number; y: number }) {
    this.cameraOffset.position.set(offset.x, offset.y);
  }
}
