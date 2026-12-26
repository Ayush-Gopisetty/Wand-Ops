// Synthesized sound effects (Web Audio API): no asset files to load or license.
// Browsers only allow audio after a user gesture, so the context starts on the first click or key.

import { MusicPlayer } from './music.js';

const LOW_HEALTH = 30;

export class SoundManager {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.volume = 0.7;
    this.muted = false;
    this._noise = null;
    this._dest = null; // where notes go while at() is placing a sound; the master otherwise
    this._nextBeat = 0;
    this.music = new MusicPlayer();

    const unlock = () => {
      this._ensureContext();
      if (this.ctx?.state === 'suspended') this.ctx.resume();
    };
    window.addEventListener('pointerdown', unlock, { capture: true });
    window.addEventListener('keydown', unlock, { capture: true });
  }

  _ensureContext() {
    if (this.ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain();
    // Holds back only the loudest moments, so a big fight doesn't crackle. Browsers turn a compressor's
    // output up a little (about 1.7 dB here), so the gain after it turns that back down.
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.12;
    const trim = this.ctx.createGain();
    trim.gain.value = 0.82;
    this.master.connect(limiter).connect(trim).connect(this.ctx.destination);
    this.output = trim;
    this._applyGain();
    this.music.start(this.ctx, this.master);

    // One second of white noise, reused for every noisy sound
    const buffer = this.ctx.createBuffer(1, this.ctx.sampleRate, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    this._noise = buffer;
  }

  _applyGain() {
    if (!this.master) return;
    // Scheduled setValueAtTime calls lag a step behind when changed rapidly (slider drags); set it directly
    this.master.gain.cancelScheduledValues(0);
    this.master.gain.value = this.muted ? 0 : this.volume;
  }

  setVolume(volume, muted) {
    this.volume = Math.min(1, Math.max(0, volume));
    this.muted = Boolean(muted);
    this._applyGain();
  }

  get _ready() {
    return this.ctx && this.ctx.state === 'running' && !this.muted && this.volume > 0;
  }

  /**
   * Plays whatever `play` triggers as if it came from somewhere in the world. `pan` runs from -1 (left)
   * to 1 (right), `level` turns it down with distance, and `muffle` (0..1) dulls sounds behind you or far off.
   */
  at({ level = 1, pan = 0, muffle = 0 }, play) {
    if (!this._ready || !(level > 0.01)) return;
    const gain = this.ctx.createGain();
    gain.gain.value = level;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 18000 * Math.pow(0.12, Math.min(1, muffle));
    let end = gain.connect(filter);
    if (this.ctx.createStereoPanner) { // missing on older Safari, where sounds just stay centred
      const panner = this.ctx.createStereoPanner();
      panner.pan.value = Math.min(1, Math.max(-1, pan));
      end = end.connect(panner);
    }
    end.connect(this.master);
    this._dest = gain;
    try {
      play();
    } finally {
      this._dest = null;
    }
  }

  // A single oscillator note with a fast attack and exponential decay, optionally gliding in pitch
  _tone(type, freq, start, duration, peak, endFreq = freq) {
    const t = this.ctx.currentTime + start;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(peak, t + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(gain).connect(this._dest ?? this.master);
    osc.start(t);
    osc.stop(t + duration + 0.02);
  }

  // A filtered burst of noise (thuds, ticks, buzzes), optionally sweeping the filter
  _noiseBurst(filterType, frequency, start, duration, peak, endFrequency = frequency) {
    const t = this.ctx.currentTime + start;
    const src = this.ctx.createBufferSource();
    src.buffer = this._noise;
    src.loop = true; // the buffer is a second long; some sounds run past that
    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(frequency, t);
    if (endFrequency !== frequency) filter.frequency.exponentialRampToValueAtTime(endFrequency, t + duration);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(peak, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    src.connect(filter).connect(gain).connect(this._dest ?? this.master);
    src.start(t, Math.random() * 0.5);
    src.stop(t + duration + 0.02);
  }

  // ── Lobby ──────────────────────────────────────────────────────────────────
  uiClick() {
    if (!this._ready) return;
    this._tone('triangle', 1100, 0, 0.05, 0.12, 750);
  }

  purchase() {
    if (!this._ready) return;
    this._tone('square', 988, 0, 0.09, 0.08);
    this._tone('square', 1319, 0.08, 0.22, 0.08);
  }

  cantAfford() {
    if (!this._ready) return;
    this._tone('sawtooth', 160, 0, 0.18, 0.08, 120);
  }

  questReward() {
    if (!this._ready) return;
    [523, 659, 784, 1047].forEach((freq, i) => this._tone('triangle', freq, i * 0.07, i === 3 ? 0.35 : 0.12, 0.14));
  }

  // ── Casting and moving ─────────────────────────────────────────────────────
  /** A spell leaving a wand, yours or (through at()) someone else's. */
  cast(spell = 'fire') {
    if (!this._ready) return;
    const v = 0.94 + Math.random() * 0.12; // no two casts quite alike, or rapid fire sounds like a machine
    switch (spell) {
      case 'ice': // a glassy flick
        this._tone('sine', 1250 * v, 0, 0.16, 0.13, 2300 * v);
        this._tone('triangle', 420 * v, 0, 0.1, 0.13, 210 * v);
        this._noiseBurst('highpass', 5000, 0, 0.09, 0.09);
        break;
      case 'lightning': // a snap
        this._tone('sawtooth', 1500 * v, 0, 0.09, 0.09, 170 * v);
        this._tone('sine', 210 * v, 0, 0.08, 0.2, 80 * v);
        this._noiseBurst('highpass', 3500, 0, 0.06, 0.14);
        break;
      case 'air': // a rush of wind
        this._noiseBurst('bandpass', 500 * v, 0, 0.24, 0.42, 2200 * v);
        this._tone('sine', 260 * v, 0, 0.12, 0.13, 120 * v);
        break;
      case 'earth': // a heavy thump with grit in it
        this._tone('sine', 150 * v, 0, 0.3, 0.42, 42 * v);
        this._noiseBurst('lowpass', 900 * v, 0, 0.2, 0.32, 180 * v);
        break;
      default: // fire: a whoosh with a punch behind it
        this._tone('sine', 230 * v, 0, 0.16, 0.26, 70 * v);
        this._noiseBurst('bandpass', 1500 * v, 0, 0.26, 0.34, 380 * v);
    }
  }

  footstep(level = 1) {
    if (!this._ready) return;
    const v = 0.85 + Math.random() * 0.3;
    this._noiseBurst('lowpass', 620 * v, 0, 0.08, 1.1 * level, 240 * v);
    this._tone('sine', 105 * v, 0, 0.07, 0.3 * level, 60 * v);
  }

  jump() {
    if (!this._ready) return;
    this._noiseBurst('bandpass', 500, 0, 0.15, 0.32, 1100);
    this._tone('sine', 150, 0, 0.1, 0.1, 240);
  }

  /** `weight` (0..1) is how hard you came down. */
  land(weight = 0.5) {
    if (!this._ready) return;
    this._noiseBurst('lowpass', 520, 0, 0.12, 0.14 + 0.22 * weight, 160);
    this._tone('sine', 110, 0, 0.12, 0.1 + 0.2 * weight, 48);
  }

  /** Back in the match after the death screen. */
  respawn() {
    if (!this._ready) return;
    [392, 587, 784].forEach((freq, i) => this._tone('sine', freq, i * 0.06, 0.32, 0.12));
    this._noiseBurst('bandpass', 700, 0, 0.35, 0.1, 3000);
  }

  // ── Hit confirmation ───────────────────────────────────────────────────────
  /** Short confirmation when your spell lands, flavoured by the spell so each wand sounds different. */
  hitConfirm(spell = 'fire') {
    if (!this._ready) return;
    switch (spell) {
      case 'ice': // crystal chime
        this._tone('sine', 2093, 0, 0.16, 0.12);
        this._tone('sine', 3136, 0.015, 0.12, 0.07);
        break;
      case 'lightning': // electric zap
        this._tone('sawtooth', 1900, 0, 0.07, 0.07, 320);
        this._noiseBurst('highpass', 6000, 0, 0.05, 0.1);
        break;
      case 'air': // soft whoosh puff
        this._noiseBurst('bandpass', 1400, 0, 0.12, 0.22);
        this._tone('sine', 900, 0, 0.08, 0.06, 1400);
        break;
      case 'earth': // stony clack
        this._tone('square', 240, 0, 0.07, 0.1, 130);
        this._noiseBurst('lowpass', 900, 0, 0.06, 0.25);
        break;
      default: // fire: crackly pop
        this._tone('triangle', 650, 0, 0.06, 0.12, 1250);
        this._noiseBurst('bandpass', 2600, 0, 0.05, 0.18);
    }
  }

  kill() {
    if (!this._ready) return;
    // A low punch under the chime gives the kill some weight
    this._tone('sine', 150, 0, 0.24, 0.42, 48);
    this._tone('triangle', 220, 0, 0.2, 0.16, 110);
    this._tone('sine', 880, 0.02, 0.16, 0.26);
    this._tone('sine', 1320, 0.11, 0.34, 0.26);
  }

  /** Fanfare for multi-kills and streaks: a rising arpeggio that climbs higher with `level` (1–4). */
  streak(level = 1) {
    if (!this._ready) return;
    const notes = [523, 659, 784, 1047, 1319, 1568].slice(0, 2 + Math.min(4, Math.max(1, level)));
    notes.forEach((freq, i) => {
      const last = i === notes.length - 1;
      this._tone('square', freq, i * 0.065, last ? 0.42 : 0.1, 0.07);
      this._tone('triangle', freq * 2, i * 0.065, last ? 0.36 : 0.08, 0.05);
    });
    this._noiseBurst('highpass', 7000, notes.length * 0.065 - 0.065, 0.3, 0.05);
  }

  /** Shimmering chime when the ultimate meter fills. */
  ultReady() {
    if (!this._ready) return;
    [784, 988, 1175, 1568].forEach((freq, i) => this._tone('sine', freq, i * 0.05, 0.5, 0.09));
    this._noiseBurst('highpass', 8000, 0.15, 0.4, 0.04);
  }

  /** Each ultimate's own sound; `level` (0..1) turns down ones going off far away. */
  ultimate(kind, level = 1) {
    if (!this._ready) return;
    const tone = (type, freq, start, duration, peak, end) => this._tone(type, freq, start, duration, peak * level, end);
    const noise = (filter, freq, start, duration, peak, end) => this._noiseBurst(filter, freq, start, duration, peak * level, end);
    // A sub-bass drop under the big ones, so they're felt as much as heard
    const boom = (peak) => {
      tone('sine', 120, 0, 1.1, peak, 30);
      tone('triangle', 75, 0, 0.8, peak * 0.5, 28);
    };
    switch (kind) {
      case 'meteorFall': // a whistle dropping towards you over a swelling roar
        tone('sine', 1500, 0, 1, 0.16, 240);
        tone('sawtooth', 420, 0, 1, 0.06, 90);
        noise('lowpass', 350, 0.35, 0.65, 0.4, 1500);
        break;
      case 'meteorHit':
        boom(0.6);
        noise('lowpass', 2200, 0, 0.9, 0.55, 200);
        noise('highpass', 4000, 0, 0.14, 0.16);
        noise('lowpass', 500, 0.25, 1.3, 0.22, 120); // rumbling away
        break;
      case 'ice': // a glassy crack, then the spikes running outwards
        tone('sine', 110, 0, 0.5, 0.4, 45);
        noise('highpass', 5200, 0, 0.18, 0.22);
        [2637, 3136, 2349, 3520, 2794, 4186].forEach((f, i) => tone('sine', f, i * 0.04, 0.4, 0.06, f * 0.97));
        noise('bandpass', 3800, 0.05, 0.5, 0.16, 1400);
        break;
      case 'lightning': // a crack right on top of you, thunder after
        noise('highpass', 3000, 0, 0.16, 0.4);
        tone('sawtooth', 2400, 0, 0.14, 0.1, 90);
        boom(0.45);
        noise('lowpass', 900, 0.08, 1.5, 0.4, 110);
        break;
      case 'air': // a gust that sweeps up and dies down
        tone('sine', 90, 0, 0.6, 0.35, 45);
        noise('bandpass', 450, 0, 0.7, 0.55, 2400);
        noise('bandpass', 2000, 0.45, 1, 0.3, 400);
        break;
      case 'earth': // stone grinding up, one thud per slab
        boom(0.4);
        [0, 0.07, 0.14].forEach((at) => noise('lowpass', 650, at, 0.22, 0.4, 180));
        noise('bandpass', 1100, 0, 0.35, 0.2, 400);
        break;
      default: // 'crumble': the wall going back down
        noise('lowpass', 600, 0, 0.6, 0.3, 150);
        tone('sine', 80, 0, 0.4, 0.2, 40);
    }
  }

  /** Low descending tone when you go down. */
  death() {
    if (!this._ready) return;
    this._tone('triangle', 392, 0, 0.3, 0.16, 196);
    this._tone('sine', 196, 0.18, 0.55, 0.2, 98);
  }

  // ── Potions ────────────────────────────────────────────────────────────────
  pickup(type = 'health') {
    if (!this._ready) return;
    {
      // Warm two-note rise
      this._tone('sine', 523, 0, 0.22, 0.3, 560);
      this._tone('sine', 784, 0.1, 0.34, 0.3, 800);
    }
  }

  // ── Taking damage ──────────────────────────────────────────────────────────
  hurt(damage = 15) {
    if (!this._ready) return;
    const weight = Math.min(1, Math.max(0.4, damage / 20));
    this._tone('sine', 150, 0, 0.18, 0.45 * weight, 55);
    this._noiseBurst('lowpass', 500, 0, 0.12, 0.35 * weight);
  }

  /** Call every frame; plays a heartbeat that speeds up as health drops below the low-health line. */
  updateHeartbeat(health, active) {
    if (!this._ready || !active || health <= 0 || health > LOW_HEALTH) {
      this._nextBeat = 0;
      return;
    }
    const now = this.ctx.currentTime;
    if (now < this._nextBeat) return;
    const urgency = 1 - health / LOW_HEALTH;
    this._tone('sine', 62, 0, 0.12, 0.5);
    this._tone('sine', 55, 0.17, 0.14, 0.38);
    this._nextBeat = now + 1.0 - urgency * 0.4;
  }
}
