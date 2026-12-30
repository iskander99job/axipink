import { Howl, Howler } from 'howler';
import config from '../assets/audio/audio.config.json';
import type { PresentationCue } from '../shared/game/battle/presentation-cue';

type Sound = keyof typeof config;
type SoundSettings = { volume: number; loop: boolean; maxVoices?: number };

const assets = import.meta.glob<string>('../assets/audio/*.ogg', {
  eager: true, query: '?url', import: 'default',
});
const soundNames = Object.keys(config) as Sound[];

export class AudioManager {
  private readonly sounds = new Map<Sound, Howl>();
  private readonly flights = new Map<string, number>();
  private readonly voices = new Map<Sound, number[]>();
  private readonly waveUrls: string[] = [];
  private readonly loading = new AbortController();
  private unlocked = false;
  private visible = !document.hidden;
  private chargeId?: number;
  private chargeComplete = false;

  unlock() {
    if (!this.unlocked) {
      this.unlocked = true;
      const sources = new Map<Sound, string>();
      for (const name of soundNames) {
        const src = assets[`../assets/audio/${name}.ogg`];
        if (src) sources.set(name, src);
      }
      if (Howler.codecs('ogg')) {
        for (const [name, src] of sources) this.load(name, src, 'ogg');
      } else {
        Howler.volume(); // Initialize the context while the user gesture is still active.
        void this.loadFallback(sources).catch(error => {
          if (!this.loading.signal.aborted) console.error(error);
        });
      }
    }
    const context = Howler.ctx;
    if (context && context.state !== 'running' && context.state !== 'closed') {
      void context.resume().catch(() => {});
    }
  }

  private load(name: Sound, src: string, format: string) {
    const { volume, loop } = config[name];
    this.sounds.set(name, new Howl({ src: [src], format: [format], preload: true, volume, loop }));
  }

  private async loadFallback(sources: ReadonlyMap<Sound, string>) {
    const { decodeVorbis } = await import('./audio-vorbis-fallback');
    const { signal } = this.loading;
    if (signal.aborted) return;
    for await (const { name, wave } of decodeVorbis(sources, signal)) {
      if (signal.aborted) break;
      const url = URL.createObjectURL(wave);
      this.waveUrls.push(url);
      this.load(name, url, 'wav');
    }
  }

  private play(name: Sound, gain = 1) {
    const sound = this.sounds.get(name);
    if (!this.visible || sound?.state() !== 'loaded') return;
    const { volume, maxVoices }: SoundSettings = config[name];
    const active = this.voices.get(name) ?? [];
    const playing = active.filter(id => sound.playing(id));
    // Keep the new attack audible even if several events arrived in one frame.
    if (maxVoices !== undefined && playing.length >= maxVoices) sound.stop(playing.shift());
    const id = sound.play();
    sound.volume(volume * gain, id);
    if (maxVoices !== undefined) this.voices.set(name, [...playing, id]);
    return id;
  }

  private fadeOut(name: Sound, id: number) {
    const sound = this.sounds.get(name);
    if (!sound) return;
    const gain = sound.volume(id);
    if (typeof gain === 'number' && sound.playing(id)) {
      sound.once('fade', () => sound.stop(id), id);
      sound.fade(gain, 0, 15, id);
    } else {
      sound.stop(id);
    }
  }

  syncCharge(progress: number, seconds: number) {
    if (!this.visible || !seconds || progress >= 1) {
      if (this.chargeId !== undefined) this.fadeOut('charge', this.chargeId);
      this.chargeId = undefined;
      if (this.visible && seconds && !this.chargeComplete && progress >= 1) this.play('charge-max');
      this.chargeComplete = progress >= 1;
      return;
    }
    this.chargeComplete = false;
    if (this.chargeId !== undefined) return;
    const sound = this.sounds.get('charge');
    if (!sound) return;
    // Match the envelope to the weapon's charge time, including on reconnect.
    if (sound.state() !== 'loaded') return;
    const duration = sound.duration();
    if (!duration) return;
    const id = sound.play();
    sound.rate(duration / seconds, id);
    if (progress > 0) sound.seek(progress * duration, id);
    this.chargeId = id;
  }

  syncFlights(ids: Iterable<string>) {
    if (!this.visible) return;
    const sound = this.sounds.get('rocket-flight');
    if (sound?.state() !== 'loaded') return;
    const active = new Set(ids);
    for (const [id, voice] of this.flights) {
      if (active.has(id)) continue;
      this.fadeOut('rocket-flight', voice);
      this.flights.delete(id);
    }
    for (const id of active) {
      if (!this.flights.has(id)) {
        const voice = this.play('rocket-flight');
        if (voice !== undefined) this.flights.set(id, voice);
      }
    }
  }

  receive(cue: PresentationCue) {
    switch (cue.type) {
      case 'explosion':
        if (!cue.hitscan && !cue.underwater) this.play('explosion');
        break;
      case 'grenade-bounce':
        this.play(cue.type, cue.gain);
        break;
      case 'water-splash':
        this.play(cue.type, cue.projectile ? 0.48 : 1);
        break;
      default:
        if (Object.hasOwn(config, cue.type)) this.play(cue.type as Sound);
    }
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (!visible) this.clear();
  }

  clear() {
    for (const sound of this.sounds.values()) sound.stop();
    this.flights.clear();
    this.voices.clear();
    this.chargeId = undefined;
  }

  dispose() {
    this.loading.abort();
    this.clear();
    for (const sound of this.sounds.values()) sound.unload();
    this.sounds.clear();
    for (const url of this.waveUrls) URL.revokeObjectURL(url);
    this.waveUrls.length = 0;
  }
}
