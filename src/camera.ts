import type { Container } from 'pixi.js';

export interface Point {
  x: number;
  y: number;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const openingMargin = 0.15;
const openingZoomLimit = 1.5;
const manualSideOverscroll = 0.1;
const manualTopOverscroll = 0.2;
const manualBottomOverscroll = 0.1;

export class Camera {
  private x = 0;
  private y = 0;
  private width = 1;
  private height = 1;
  private scale = 1;
  private minZoom = 1;

  constructor(
    private readonly world: Container,
    private readonly mapWidth: number,
    private readonly mapHeight: number,
  ) {}

  get zoom() { return this.scale; }
  get maxZoom() { return Math.max(this.minZoom * 6, 2); }

  resize(width: number, height: number, initial: boolean) {
    const center = this.toWorld({ x: this.width / 2, y: this.height / 2 });
    this.width = width;
    this.height = height;
    this.minZoom = Math.min(width / this.mapWidth, height / this.mapHeight);
    this.focus(
      initial ? { x: this.mapWidth / 2, y: this.mapHeight / 2 } : center,
      initial ? this.minZoom : this.scale,
    );
  }

  gesture(from: Point, to: Point, factor = 1) {
    const anchor = this.toWorld(from);
    this.scale = clamp(this.scale * factor, this.minZoom, this.maxZoom);
    this.x = to.x - anchor.x * this.scale;
    this.y = to.y - anchor.y * this.scale;
    this.apply(true);
  }

  focus(center: Point, zoom: number) {
    this.scale = clamp(zoom, this.minZoom, this.maxZoom);
    this.x = this.width / 2 - center.x * this.scale;
    this.y = this.height / 2 - center.y * this.scale;
    this.apply();
  }

  frameFighters(first?: Container, second?: Container) {
    if (!first?.visible || !second?.visible) return false;
    // Both fighter views are translated within untransformed layers of the map.
    const a = first.getLocalBounds();
    const b = second.getLocalBounds();
    if (!a.isValid || !b.isValid) return false;
    const left = Math.min(first.x + a.minX, second.x + b.minX);
    const right = Math.max(first.x + a.maxX, second.x + b.maxX);
    const top = Math.min(first.y + a.minY, second.y + b.minY);
    const bottom = Math.max(first.y + a.maxY, second.y + b.maxY);
    const available = 1 - 2 * openingMargin;
    this.focus({ x: (left + right) / 2, y: (top + bottom) / 2 }, Math.min(
      this.minZoom * openingZoomLimit,
      this.width * available / (right - left),
      this.height * available / (bottom - top),
    ));
    return true;
  }

  follow(target: Point, deltaSeconds: number) {
    const center = this.toWorld({ x: this.width / 2, y: this.height / 2 });
    const weight = 1 - Math.exp(-6 * Math.min(deltaSeconds, 0.1));
    this.focus({
      x: center.x + (target.x - center.x) * weight,
      y: center.y + (target.y - center.y) * weight,
    }, this.scale);
  }

  stress(progress: number) {
    const phase = progress * 2 * Math.PI;
    const zoom = this.minZoom + (this.maxZoom - this.minZoom) *
      (0.5 - 0.5 * Math.cos(phase * 7));
    this.focus({
      x: this.mapWidth * (0.5 + 0.39 * Math.sin(phase * 11)),
      y: this.mapHeight * (0.5 + 0.39 * Math.sin(phase * 13)),
    }, zoom);
  }

  private toWorld(point: Point): Point {
    return { x: (point.x - this.x) / this.scale, y: (point.y - this.y) / this.scale };
  }

  private apply(manual = false) {
    const freeX = this.width - this.mapWidth * this.scale;
    const freeY = this.height - this.mapHeight * this.scale;
    // On either axis, use the centered position when the map fits inside the viewport.
    const left = Math.max(0, freeX / 2);
    const right = Math.min(freeX, left);
    const top = Math.max(0, freeY / 2);
    const bottom = Math.min(freeY, top);
    const extraSide = manual ? this.width * manualSideOverscroll : 0;
    const extraTop = manual ? this.height * manualTopOverscroll : 0;
    const extraBottom = manual ? this.height * manualBottomOverscroll : 0;
    this.x = clamp(this.x, right - extraSide, left + extraSide);
    this.y = clamp(this.y, bottom - extraBottom, top + extraTop);
    this.world.position.set(this.x, this.y);
    this.world.scale.set(this.scale);
  }
}
