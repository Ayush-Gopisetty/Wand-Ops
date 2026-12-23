export const SPELL_LABELS = {
  fire: '🔥 Fire',
  ice: '❄️ Ice',
  lightning: '⚡ Lightning',
  air: '💨 Air',
  earth: '🪨 Earth',
  freeze: '❄️ Frost Nova', // the ultimate's effect, e.g. on the death screen
};

const HEAVY_HIT = 30; // damage from which a hit's number gets the heavy look

/**
 * Minimal HUD manager.
 * All DOM queries happen once at construction - no per-frame querySelector calls.
 */
export class UIManager {
  constructor() {
    this._bar = document.getElementById('health-bar');
    this._healthText = document.getElementById('health-text');
    this._pickupFlash = document.getElementById('pickup-flash');
    this._playerCnt = document.getElementById('player-count');
    this._kdaTracker = document.getElementById('kda-tracker');
    this._overlay = document.getElementById('overlay');
    this._killFeed = document.getElementById('kill-feed');
    this._damageNumbers = document.getElementById('damage-numbers');
    this._spellIndicator = document.getElementById('spell-indicator');
    this._effectStatus = document.getElementById('effect-status');
    this._scoreboard = document.getElementById('scoreboard');
    this._scoreBody = document.getElementById('scoreboard-body');
    this._minimap = document.getElementById('minimap');
    this._minimapCtx = this._minimap?.getContext('2d') || null;
    this._streak = document.getElementById('streak-callout');
    this._death = document.getElementById('death-screen');
    this._deathSeconds = this._death?.querySelector('.death-seconds');
    this._killCamMarker = document.getElementById('killcam-marker');
    this._hitMarker = document.getElementById('hit-marker');
    this._killConfirm = document.getElementById('kill-confirm');
    this._teamScore = document.getElementById('team-score');
    this._roundBanner = document.getElementById('round-banner');
    this._ult = document.getElementById('ult-meter');
    this._ultFlash = document.getElementById('ult-flash');
    this._ultBanner = document.getElementById('ult-banner');
    this._ultFill = this._ult?.querySelector('.ult-fill');
    this._ultName = this._ult?.querySelector('.ult-name');
  }

  /** Ultimate meter: `charge` 0..1 and the name of the ultimate the current spell unlocks. */
  setUlt(charge, name) {
    if (!this._ult) return;
    const ready = charge >= 1;
    this._ultFill.style.width = `${Math.round(charge * 100)}%`;
    this._ult.classList.toggle('is-ready', ready);
    const label = ready ? `${name} ready` : name;
    this._ultLabel = label;
    if (this._ultName.textContent !== label) this._ultName.textContent = label;
  }

  /** One soft wash of colour over the screen; `alpha` is how strong it starts. */
  flashUltimate(color, alpha) {
    if (!this._ultFlash || alpha < 0.02) return;
    this._ultFlash.getAnimations().forEach((a) => a.cancel());
    this._ultFlash.style.background = `#${color.toString(16).padStart(6, '0')}`;
    this._ultFlash.animate([{ opacity: alpha }, { opacity: 0 }], { duration: 380, easing: 'ease-out' });
  }

  /** The ultimate's name in its element's colours, as you cast it. */
  showUltimateBanner(icon, name, spell) {
    if (!this._ultBanner) return;
    this._ultBanner.dataset.spell = spell;
    this._ultBanner.textContent = `${icon} ${name}`;
    this._ultBanner.classList.remove('is-showing');
    void this._ultBanner.offsetWidth;
    this._ultBanner.classList.add('is-showing');
  }

  /** Briefly swaps the meter label for a message (e.g. no target in sight). */
  flashUltMessage(text) {
    if (!this._ultName) return;
    this._ultName.textContent = text;
    this._ult.classList.add('is-warning');
    clearTimeout(this._ultMsgTimer);
    this._ultMsgTimer = setTimeout(() => {
      this._ult.classList.remove('is-warning');
      this._ultName.textContent = this._ultLabel ?? '';
    }, 900);
  }

  /** Quick screen tint when you use a potion; `color` is a CSS colour. */
  flashPickup(color) {
    if (!this._pickupFlash) return;
    this._pickupFlash.style.setProperty('--flash', color);
    this._pickupFlash.classList.remove('is-showing');
    void this._pickupFlash.offsetWidth;
    this._pickupFlash.classList.add('is-showing');
  }

  setHealth(hp) {
    const pct = Math.max(0, Math.min(100, hp));
    this._bar.style.width = pct + '%';
    this._healthText.textContent = Math.ceil(hp) + ' HP';

    if (pct > 60) this._bar.style.backgroundColor = '#2ecc71';
    else if (pct > 30) this._bar.style.backgroundColor = '#f39c12';
    else this._bar.style.backgroundColor = '#e74c3c';
  }

  setPlayerCount(n) {
    this._playerCnt.textContent = 'Players: ' + n;
  }

  setKDA(kills = 0, deaths = 0, assists = 0) {
    this._kdaTracker.textContent = `K/D/A: ${kills} / ${deaths} / ${assists}`;
  }

  showOverlay(visible) {
    this._overlay.style.display = visible ? 'flex' : 'none';
    document.body.classList.toggle('lobby-open', visible);
  }

  setSpell(spell) {
    const label = SPELL_LABELS[spell] || spell;
    this._spellIndicator.textContent = label;
    this._spellIndicator.dataset.spell = spell;
  }

  setEffect(effect) {
    const labels = {
      burn: '🔥 Burning!',
      slow: '❄️ Slowed!',
      silence: '⚡ Silenced!',
      ground: '🪨 Grounded!',
      freeze: '🧊 Frozen!',
    };
    this._effectStatus.textContent = effect ? labels[effect] : '';
    this._effectStatus.dataset.effect = effect || '';
  }

  showScoreboard() {
    this._scoreboard.style.display = 'flex';
  }

  hideScoreboard() {
    this._scoreboard.style.display = 'none';
  }

  /** `teamOf(id)` (team deathmatch) groups the rows by team and colours them. */
  updateScoreboard(scores, localActorId, getPlayerLabel = null, teamOf = null) {
    const team = (id) => teamOf?.(id) ?? 2;
    const rows = [...scores.entries()].sort((a, b) => team(a[0]) - team(b[0]) || b[1].kills - a[1].kills);

    this._scoreBody.innerHTML = '';
    rows.forEach(([id, s], i) => {
      const tr = document.createElement('tr');
      const isLocal = id === localActorId;
      if (isLocal) tr.classList.add('local-row');
      if (teamOf && team(id) < 2) tr.classList.add(`team-row-${team(id)}`);
      const label = getPlayerLabel ? getPlayerLabel(id, isLocal) : (isLocal ? '⚔ You' : 'Wizard ' + id);
      for (const value of [i + 1, label, s.kills, s.deaths]) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.appendChild(td);
      }
      this._scoreBody.appendChild(tr);
    });
  }

  /** Team deathmatch score bar: `{ scores: [blue, red], mine, goal, note? }`, or null to hide it. */
  setTeamScore(info) {
    if (!this._teamScore) return;
    this._teamScore.hidden = !info;
    if (!info) return;
    this._teamScore.querySelectorAll('.ts-team').forEach((el, t) => {
      el.querySelector('.ts-value').textContent = info.scores[t];
      el.classList.toggle('is-mine', info.mine === t);
    });
    this._teamScore.querySelector('.ts-goal').textContent = info.note ? `First to ${info.goal} · ${info.note}` : `First to ${info.goal}`;
  }

  /** End-of-round banner; `team` is 0 or 1 for the colour. Pass null to hide it. */
  showRoundBanner(title, sub = '', team = null) {
    if (!this._roundBanner) return;
    this._roundBanner.hidden = title === null;
    if (title === null) return;
    this._roundBanner.dataset.team = team ?? '';
    this._roundBanner.querySelector('.round-title').textContent = title;
    this._roundBanner.querySelector('.round-sub').textContent = sub;
  }

  addKillEntry(msg, variant = '') {
    const el = document.createElement('div');
    el.className = variant ? `kill-entry kill-entry-${variant}` : 'kill-entry';
    el.textContent = msg;
    this._killFeed.prepend(el);
    setTimeout(() => el.remove(), 3200);
  }

  /** Big centre-screen banner for multi-kills and streaks; restarts its animation if one is already showing. */
  showStreakCallout(title, sub = '') {
    if (!this._streak) return;
    this._streak.querySelector('.streak-title').textContent = title;
    this._streak.querySelector('.streak-sub').textContent = sub;
    this._streak.classList.remove('is-showing');
    void this._streak.offsetWidth;
    this._streak.classList.add('is-showing');
  }

  /** `info`: { killer, verb, spell, killerHp, streakEnded } — any of them may be missing. */
  showDeathScreen(info) {
    if (!this._death) return;
    const set = (cls, text) => {
      const el = this._death.querySelector(cls);
      el.textContent = text || '';
      el.hidden = !text;
    };
    set('.death-killer', info.killer ? `${info.verb || 'by'} ${info.killer}` : 'You burned out');
    set('.death-spell', info.spell ? `with ${SPELL_LABELS[info.spell] || info.spell}` : '');
    set('.death-hp', info.killerHp > 0 ? `They had ${Math.ceil(info.killerHp)} HP left` : '');
    set('.death-streak', info.streakEnded >= 2 ? `Your ${info.streakEnded}-kill streak ended` : '');
    this._death.hidden = false;
  }

  /** `ndc`: the killer's head in normalised device coords (-1..1), or null to hide the marker. */
  setKillCamMarker(ndc) {
    const el = this._killCamMarker;
    if (!el) return;
    if (!ndc) {
      el.hidden = true;
      return;
    }
    el.style.left = `${(ndc.x + 1) * 50}%`;
    el.style.top = `${(1 - ndc.y) * 50}%`;
    el.hidden = false;
  }

  /** Call every frame with the seconds left; hides the screen once it reaches zero. */
  updateDeathScreen(secondsLeft) {
    if (!this._death || this._death.hidden) return;
    if (secondsLeft <= 0) {
      this._death.hidden = true;
      return;
    }
    this._deathSeconds.textContent = String(Math.ceil(secondsLeft));
  }

  /** Flashes the ✕ around the crosshair; a kill makes it red and bigger. */
  showHitMarker(kill = false) {
    if (!this._hitMarker) return;
    this._hitMarker.classList.remove('is-hit', 'is-kill');
    void this._hitMarker.offsetWidth; // restart the animation on back-to-back hits
    this._hitMarker.classList.add(kill ? 'is-kill' : 'is-hit');
  }

  /** "💀 Eliminated <name>" under the crosshair. */
  showKillConfirm(name) {
    if (!this._killConfirm) return;
    this._killConfirm.querySelector('.kc-name').textContent = name;
    this._killConfirm.classList.remove('is-showing');
    void this._killConfirm.offsetWidth;
    this._killConfirm.classList.add('is-showing');
  }

  /** Bigger hits get bigger numbers, and the heaviest (earth, ultimates) their own look. */
  addDamageNumber(amount, variant = 'dealt') {
    const el = document.createElement('div');
    const spreadX = (Math.random() - 0.5) * 80;
    const spreadY = Math.random() * 36;
    const size = Math.max(1.1, Math.min(2.5, 0.8 + amount * 0.035)); // rem: 12 -> 1.2, 20 -> 1.5, 36 -> 2.1
    el.className = `damage-number damage-${variant}${amount >= HEAVY_HIT ? ' is-heavy' : ''}`;
    el.style.fontSize = `${size}rem`;
    el.textContent = Math.round(amount);
    el.style.left = `calc(50% + ${spreadX}px)`;
    // Lift bigger numbers so they grow away from the crosshair instead of over it
    el.style.top = `calc(42% + ${spreadY - (size - 1.1) * 22}px)`;
    this._damageNumbers.appendChild(el);

    setTimeout(() => el.remove(), 820);
  }

  /** Draws the castle once, from its real colliders, as the minimap's backdrop. Higher ground is lighter. */
  setMinimapLayout(colliders) {
    if (!this._minimap) return;
    const { width, height } = this._minimap;
    const layer = document.createElement('canvas');
    layer.width = width;
    layer.height = height;
    const ctx = layer.getContext('2d');
    const pad = 12;
    const scale = (width - pad * 2) / (colliders.arenaSize * 2);
    const at = (v) => width / 2 + v * scale;
    const rect = (r) => ctx.fillRect(at(r.xMin), at(r.zMin), (r.xMax - r.xMin) * scale, (r.zMax - r.zMin) * scale);
    const stone = (h) => `hsl(215, 14%, ${Math.round(38 + Math.min(1, h / 6) * 34)}%)`;

    ctx.fillStyle = '#2c4a33';
    ctx.fillRect(pad, pad, width - pad * 2, height - pad * 2);
    ctx.fillStyle = '#39414d';
    rect({ xMin: -18, xMax: 18, zMin: -18, zMax: 18 }); // the paved courtyard
    for (const r of colliders.ramps) {
      if (r.ladder) continue;
      const low = r.axis === 'x' ? [at(r.axisStart), 0, at(r.axisEnd), 0] : [0, at(r.axisStart), 0, at(r.axisEnd)];
      const slope = ctx.createLinearGradient(...low);
      slope.addColorStop(0, stone(0));
      slope.addColorStop(1, stone(r.yEnd));
      ctx.fillStyle = slope;
      rect(r);
    }
    for (const box of [...colliders.boxes].sort((a, b) => a.maxY - b.maxY)) {
      ctx.fillStyle = stone(box.maxY);
      rect(box);
    }
    for (const tree of colliders.trees) {
      ctx.fillStyle = tree.maxY === undefined ? '#4f8a52' : stone(tree.maxY);
      ctx.beginPath();
      ctx.arc(at(tree.x), at(tree.z), Math.max(1.4, tree.radius * scale), 0, Math.PI * 2);
      ctx.fill();
    }
    this._minimapLayout = layer;
  }

  /** `marker` ({ x, z, radius, color }) draws the control point ring. */
  renderMinimap(players, arenaSize, localRotation = 0, marker = null, pickups = null) {
    if (!this._minimapCtx || !this._minimap) return;

    const ctx = this._minimapCtx;
    const { width, height } = this._minimap;
    const pad = 12;
    const mapSize = width - pad * 2;
    const centerX = width / 2;
    const centerY = height / 2;
    const scale = mapSize / (arenaSize * 2);

    ctx.clearRect(0, 0, width, height);

    const bg = ctx.createLinearGradient(0, 0, 0, height);
    bg.addColorStop(0, 'rgba(144, 206, 255, 0.16)');
    bg.addColorStop(1, 'rgba(14, 24, 36, 0.95)');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    if (this._minimapLayout) ctx.drawImage(this._minimapLayout, 0, 0);

    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 2;
    ctx.strokeRect(pad, pad, mapSize, mapSize);

    if (marker) {
      ctx.strokeStyle = marker.color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(centerX + marker.x * scale, centerY + marker.z * scale, marker.radius * scale, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Potions: small diamonds in the potion's colour
    for (const pickup of pickups || []) {
      const px = centerX + pickup.x * scale;
      const py = centerY + pickup.z * scale;
      ctx.fillStyle = pickup.color;
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px, py - 5);
      ctx.lineTo(px + 4, py);
      ctx.lineTo(px, py + 5);
      ctx.lineTo(px - 4, py);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    for (const player of players) {
      const px = centerX + player.x * scale;
      const py = centerY + player.z * scale;
      if (player.isLocal) {
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(-localRotation);
        ctx.fillStyle = '#fff4c2';
        ctx.beginPath();
        ctx.moveTo(0, -7);
        ctx.lineTo(5.5, 6);
        ctx.lineTo(-5.5, 6);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      } else {
        ctx.fillStyle = player.color || '#ff8f6b';
        ctx.beginPath();
        ctx.arc(px, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.65)'; // keeps dots readable over the castle
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
  }
}
