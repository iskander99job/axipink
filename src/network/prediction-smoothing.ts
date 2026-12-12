import { predictionSmoothingConfig as config } from './prediction-smoothing-config';

export class PredictionSmoothing {
  x = 0;
  y = 0;
  private startX = 0;
  private startY = 0;
  private startedAt = 0;
  private duration = 0;

  get active() { return this.duration > 0; }

  advance(now: number) {
    if (!this.active) return;
    const elapsed = Math.max(0, now - this.startedAt);
    if (elapsed >= this.duration) {
      this.reset();
      return;
    }
    const remaining = (1 - elapsed / this.duration) ** 3;
    this.x = this.startX * remaining;
    this.y = this.startY * remaining;
  }

  compensate(now: number, x: number, y: number): 'ignored' | 'smoothed' | 'snap' {
    const distance = Math.hypot(x, y);
    if (distance <= config.ignoreDistance) return 'ignored';

    const nextX = this.x + x;
    const nextY = this.y + y;
    const total = Math.hypot(nextX, nextY);
    if (distance > config.snapDistance || total > config.snapDistance) {
      this.reset();
      return 'snap';
    }
    if (total === 0) {
      this.reset();
      return 'ignored';
    }

    this.startX = this.x = nextX;
    this.startY = this.y = nextY;
    this.startedAt = now;
    this.duration = distance <= config.smallDistance ? config.smallDurationMs :
      distance <= config.mediumDistance ? config.mediumDurationMs : config.largeDurationMs;
    return 'smoothed';
  }

  reset() {
    this.x = this.y = this.duration = 0;
  }
}
