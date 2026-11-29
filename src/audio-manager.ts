import { Howl, Howler } from 'howler';
import type { PresentationCue } from './presentation-cue';

const soundNames = ['rocket-shot', 'rocket-flight', 'grenade-throw', 'grenade-bounce',
  'explosion', 'jump', 'land', 'damage', 'death', 'turn-start', 'victory', 'defeat'] as const;
type Sound = typeof soundNames[number];

const assets = import.meta.glob<string>('./assets/audio/*.{ogg,mp3,wav,m4a}', {
  eager: true, query: '?url', import: 'default',
});

export class AudioManager {
  private readonly sounds = new Map<Sound, Howl>();
  private readonly flights = new Map<string, number>();
  private volume = 0.65;
  private enabled = true;
  private unlocked = false;
  private visible = true;

  unlock() {
    if (!this.unlocked) {
      this.unlocked = true;
      for (const name of soundNames) this.getSound(name);
    }
    if (Howler.ctx?.state === 'suspended') void Howler.ctx.resume().catch(() => {});
  }

  private getSound(name: Sound) {
    if (!this.unlocked) return;
    const existing = this.sounds.get(name);
    if (existing) return existing;
    const sources = ['ogg', 'mp3', 'wav', 'm4a'].flatMap((ext) => {
      const path = assets[`./assets/audio/${name}.${ext}`];
      return path ? [path] : [];
    });
    if (!sources.length) return;
    const sound = new Howl({ src: sources, preload: true, volume: this.volume,
      mute: !this.enabled || !this.visible, loop: name === 'rocket-flight', pool: 4 });
    this.sounds.set(name, sound);
    if (Howler.ctx?.state === 'suspended') void Howler.ctx.resume().catch(() => {});
    return sound;
  }

  receive(cue: PresentationCue) {
    switch (cue.type) {
      case 'hitscan-volley':
      case 'teleport':
      case 'terrain-tool-dust':
      case 'rocket-trail':
      case 'footstep':
        return;
      case 'rocket-start': {
        const sound = this.getSound('rocket-flight');
        if (sound && !this.flights.has(cue.id)) this.flights.set(cue.id, sound.play());
        return;
      }
      case 'rocket-stop': {
        const id = this.flights.get(cue.id);
        if (id !== undefined) this.sounds.get('rocket-flight')?.stop(id);
        this.flights.delete(cue.id);
        return;
      }
      default:
        if (this.enabled) this.getSound(cue.type)?.play();
    }
  }

  setVolume(value: number) {
    this.volume = Math.max(0, Math.min(1, value));
    for (const sound of this.sounds.values()) sound.volume(this.volume);
  }

  setEnabled(value: boolean) {
    this.enabled = value;
    this.syncMute();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.syncMute();
  }

  private syncMute() {
    for (const sound of this.sounds.values()) sound.mute(!this.enabled || !this.visible);
  }

  clear() {
    for (const sound of this.sounds.values()) sound.stop();
    this.flights.clear();
  }

  dispose() {
    this.clear();
    for (const sound of this.sounds.values()) sound.unload();
    this.sounds.clear();
  }
}
