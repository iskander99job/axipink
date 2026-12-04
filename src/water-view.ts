import { Container, Graphics, GraphicsContext } from 'pixi.js';
import { createColorMesh } from './map-mesh';

const bubbleCount = 22;
const surfaceColor = [0x12, 0xb8, 0xc7, 0x87];
const deepColor = [0, 0x6d, 0x9d, 0xff];

export function createWaterView(width: number, height: number, waterY: number) {
  const layer = new Container({ label: 'water', eventMode: 'none' });
  layer.y = waterY;

  const depth = height - waterY;
  const gradientDepth = height * 0.175;
  const fadeEnd = Math.min(depth, gradientDepth);
  const endColor = surfaceColor.map((channel, index) =>
    Math.round(channel + (deepColor[index] - channel) * fadeEnd / gradientDepth));
  const rows = fadeEnd < depth ? [0, fadeEnd, depth] : [0, fadeEnd];
  const gradient = createColorMesh(
    new Float32Array(rows.flatMap((y) => [0, y, width, y])),
    new Uint8Array(rows.flatMap((_, index) => {
      const color = index === 0 ? surfaceColor : endColor;
      return [...color, ...color];
    })),
    new Uint16Array(rows.length === 3 ? [0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4] : [0, 1, 2, 1, 3, 2]),
  );
  layer.addChild(gradient.mesh);

  const surface = new Graphics();
  surface.rect(0, 0, width, Math.min(2, depth)).fill({ color: 0xc0fff5, alpha: 0xd9 / 255 });
  layer.addChild(surface);

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const bubbleLayer = new Container({ eventMode: 'none' });
  layer.addChild(bubbleLayer);
  const bubbleArt = new GraphicsContext()
    .circle(0, 0, 0.45).stroke({ width: 0.1, color: 0xc0fff5, alpha: 0.65 })
    .circle(-0.15, -0.18, 0.13).fill({ color: 0xe6fffd, alpha: 0.55 });
  const bubbles = Array.from({ length: bubbleCount }, (_, index) => {
    const node = bubbleLayer.addChild(new Graphics(bubbleArt));
    const size = Math.min(depth / 3, 5 + Math.random() * 9);
    return {
      node, size,
      x: (index + 0.5 + (Math.random() - 0.5) * 0.8) * width / bubbleCount,
      depth: Math.min(depth - size / 2, height * (0.12 + Math.random() * 0.36)),
      drift: (Math.random() - 0.5) * Math.min(24, width / bubbleCount),
      duration: 6 + Math.random() * 8,
      phase: Math.random(),
    };
  });

  function update(delta: number) {
    bubbleLayer.visible = !reducedMotion.matches;
    if (!bubbleLayer.visible) return;
    for (const bubble of bubbles) {
      const phase = bubble.phase = (bubble.phase + delta / bubble.duration) % 1;
      const scale = bubble.size * (0.65 + 0.45 * phase);
      const top = Math.min(bubble.depth, scale / 2 + 2);
      bubble.node.position.set(bubble.x + bubble.drift * phase, bubble.depth + (top - bubble.depth) * phase);
      bubble.node.scale.set(scale);
      bubble.node.alpha = 0.8 * Math.min(1, phase / 0.18, (1 - phase) / 0.28);
    }
  }

  update(0);
  return { layer, update, dispose() {
    gradient.dispose();
    bubbleArt.destroy();
  } };
}
