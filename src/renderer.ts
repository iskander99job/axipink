import { Container, Sprite, Texture, WebGLRenderer } from 'pixi.js';
import backgroundUrl from './assets/house-of-cards/background.svg?url';
import terrainUrl from './assets/house-of-cards/terrain.svg?url';

async function decodeSvg(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

export async function createRenderer(viewport: HTMLElement) {
  const [background, terrain] = await Promise.all([
    decodeSvg(backgroundUrl),
    decodeSvg(terrainUrl),
  ]);
  // The source layers share a 1400 × 700 viewBox. Compose once for this milestone.
  const artwork = document.createElement('canvas');
  const mapWidth = artwork.width = background.naturalWidth;
  const mapHeight = artwork.height = background.naturalHeight;
  const context = artwork.getContext('2d');
  if (!context) throw new Error('Canvas 2D unavailable');
  context.drawImage(background, 0, 0, mapWidth, mapHeight);
  context.drawImage(terrain, 0, 0, mapWidth, mapHeight);

  const renderer = new WebGLRenderer();
  await renderer.init({
    background: '#101b2b',
    autoDensity: true,
    resolution: 1,
    antialias: false,
    eventMode: 'none',
  });

  const world = new Container();
  world.addChild(new Sprite(Texture.from(artwork)));
  const stage = new Container();
  stage.addChild(world);
  viewport.append(renderer.canvas);

  return { renderer, stage, world, mapWidth, mapHeight };
}
