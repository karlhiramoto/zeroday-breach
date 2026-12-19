/**
 * Procedural Web Audio API Cyberpunk SFX Synthesizer for ZERO DAY BREACH.
 *
 * Zero external audio assets — all SFX synthesized procedurally:
 * - Laser / plasma fire
 * - EMP Overload bass drop + electric crackle
 * - Zero-Day Turret Hijack glitch arpeggio chime
 * - Net Lens Meatspace <-> Cyberspace resonant sweep hum
 * - Node capture synth chord
 * - Blackwall Meltdown industrial klaxon
 * - Daemon impact / Honeypot snare buzz
 *
 * Handles mobile/browser autoplay restrictions safely via lazy user-gesture unlock.
 */

import type { AbilityType, SimEvent } from '@zdb/sim';

export class AudioSynth {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private volume = 0.35;
  private lastLaserTime = 0;
  private lastImpactTime = 0;

  /** Unlock/resume AudioContext safely inside a user gesture handler. */
  public unlock(): void {
    if (typeof window === 'undefined') return;
    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtor) return;
      try {
        this.ctx = new AudioCtor();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.muted ? 0 : this.volume;
        this.masterGain.connect(this.ctx.destination);
        this.noiseBuffer = this.createNoiseBuffer(this.ctx);
      } catch {
        this.ctx = null;
        return;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Ignore autoplay rejection until next user gesture
      });
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.volume,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx && !this.muted) {
      this.masterGain.gain.setTargetAtTime(
        this.volume,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  private getReadyContext(): { ctx: AudioContext; out: GainNode } | null {
    if (this.muted || !this.ctx || !this.masterGain) return null;
    if (this.ctx.state !== 'running') return null;
    return { ctx: this.ctx, out: this.masterGain };
  }

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * 0.6);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  /** Crisp cyberpunk laser/plasma shot. */
  public playLaser(heavy: boolean): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;
    if (now - this.lastLaserTime < 0.045) return; // Throttle dense firefights
    this.lastLaserTime = now;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = heavy ? 'sawtooth' : 'triangle';

    const startFreq = heavy ? 520 : 980;
    const endFreq = heavy ? 110 : 240;
    const duration = heavy ? 0.14 : 0.085;

    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);

    gain.gain.setValueAtTime(heavy ? 0.18 : 0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + duration + 0.01);
  }

  /** Deep EMP Overload bass drop + electric crackle burst. */
  public playEmpOverload(): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;

    // Sub-bass drop
    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(165, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.55);
    subGain.gain.setValueAtTime(0.55, now);
    subGain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);
    sub.connect(subGain);
    subGain.connect(out);
    sub.start(now);
    sub.stop(now + 0.62);

    // Filtered noise electric crackle
    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(2200, now);
      filter.frequency.exponentialRampToValueAtTime(420, now + 0.35);
      filter.Q.value = 3.2;

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.28, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

      noise.connect(filter);
      filter.connect(nGain);
      nGain.connect(out);
      noise.start(now);
      noise.stop(now + 0.4);
    }
  }

  /** Glitchy cyber-arpeggio chime when hijacking a Defense Turret or Gate. */
  public playTurretHijack(): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;

    const notes = [330, 493.88, 659.25, 987.77, 880];
    for (let i = 0; i < notes.length; i++) {
      const t = now + i * 0.048;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = i % 2 === 0 ? 'square' : 'sawtooth';
      osc.frequency.setValueAtTime(notes[i], t);
      gain.gain.setValueAtTime(0.14, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.09);
    }
  }

  /** Resonant synth sweep when toggling Meatspace <-> Cyberspace Net Lens. */
  public playNetLensToggle(enteringCyberspace: boolean): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(enteringCyberspace ? 140 : 420, now);
    osc.frequency.exponentialRampToValueAtTime(
      enteringCyberspace ? 420 : 140,
      now + 0.32
    );

    filter.type = 'bandpass';
    filter.Q.value = 5.0;
    filter.frequency.setValueAtTime(enteringCyberspace ? 300 : 1800, now);
    filter.frequency.exponentialRampToValueAtTime(
      enteringCyberspace ? 1900 : 280,
      now + 0.32
    );

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.24, now + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + 0.37);
  }

  /** Synth triad chord when a Server Monolith / Node is captured. */
  public playNodeCaptured(friendly: boolean): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;

    const freqs = friendly ? [261.63, 329.63, 392.0, 523.25] : [220.0, 261.63, 311.13];
    for (let i = 0; i < freqs.length; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      const t = now + i * 0.035;
      osc.frequency.setValueAtTime(freqs[i], t);
      gain.gain.setValueAtTime(0.12, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.45);
    }
  }

  /** Ominous industrial warning klaxon for Blackwall Meltdown at 06:00. */
  public playMeltdownKlaxon(): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;

    for (let pulse = 0; pulse < 2; pulse++) {
      const start = now + pulse * 0.45;
      const oscA = ctx.createOscillator();
      const oscB = ctx.createOscillator();
      const gain = ctx.createGain();

      oscA.type = 'sawtooth';
      oscB.type = 'sawtooth';
      oscA.frequency.setValueAtTime(220, start);
      oscA.frequency.linearRampToValueAtTime(155, start + 0.34);
      oscB.frequency.setValueAtTime(227, start);
      oscB.frequency.linearRampToValueAtTime(160, start + 0.34);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.22, start + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.38);

      oscA.connect(gain);
      oscB.connect(gain);
      gain.connect(out);
      oscA.start(start);
      oscB.start(start);
      oscA.stop(start + 0.4);
      oscB.stop(start + 0.4);
    }
  }

  /** Digital blip on Daemon impact or Honeypot snare buzz. */
  public playDaemonImpact(trapped: boolean): void {
    const ready = this.getReadyContext();
    if (!ready) return;
    const { ctx, out } = ready;
    const now = ctx.currentTime;
    if (now - this.lastImpactTime < 0.07) return;
    this.lastImpactTime = now;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = trapped ? 'sawtooth' : 'sine';
    osc.frequency.setValueAtTime(trapped ? 150 : 740, now);
    osc.frequency.exponentialRampToValueAtTime(trapped ? 90 : 1120, now + 0.11);
    gain.gain.setValueAtTime(0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    osc.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + 0.13);
  }

  public playAbility(ability: AbilityType): void {
    switch (ability) {
      case 'EMP_OVERLOAD':
        this.playEmpOverload();
        break;
      case 'ZERO_DAY_HIJACK':
        this.playTurretHijack();
        break;
      case 'PACKET_SNIFFER':
        this.playNetLensToggle(true);
        break;
      case 'AIR_GAP_ISOLATE':
        this.playNodeCaptured(true);
        break;
    }
  }

  /** Dispatch a batch of SimEvents from a simulation tick with automatic throttling. */
  public handleEvents(events: readonly SimEvent[], localTeamId = 0): void {
    if (!this.getReadyContext()) return;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      switch (ev.type) {
        case 'LASER_SHOT':
          this.playLaser(ev.heavy);
          break;
        case 'ABILITY_CAST':
          this.playAbility(ev.ability);
          break;
        case 'TURRET_HIJACKED':
          this.playTurretHijack();
          break;
        case 'NODE_CAPTURED':
          this.playNodeCaptured(ev.newTeamId === localTeamId);
          break;
        case 'DAEMON_IMPACT':
          this.playDaemonImpact(ev.trapped);
          break;
        case 'MELTDOWN_START':
          this.playMeltdownKlaxon();
          break;
        default:
          break;
      }
    }
  }

  public dispose(): void {
    if (this.ctx) {
      void this.ctx.close().catch(() => {
        // Ignore close errors
      });
      this.ctx = null;
      this.masterGain = null;
      this.noiseBuffer = null;
    }
  }
}
