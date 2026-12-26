import { inject } from '@vercel/analytics';
import * as THREE from 'three';
import { createScene } from './scene.js';
import {
  Player,
  remoteColor,
  createFirstPersonWand,
  applyFirstPersonWandSkin,
  FIRST_PERSON_LAYER,
  WAND_SCOPE_HEIGHT,
  createWizardModel,
  applySkinToModel,
  PLAYER_SKINS,
  DEFAULT_SKIN_ID,
  DEFAULT_UNLOCKED_SKIN_IDS,
  getSkinConfig,
} from './player.js';
import { Controls } from './controls.js';
import { FireballManager, SPELL_CONFIG, castCooldown, makeGlowTexture, spellGlow } from './fireball.js';
import { ULTIMATES, ULT_CHARGE, ULT_MAX_DAMAGE, UltimateFx } from './ultimates.js';
import { NetworkManager } from './network.js';
import { UIManager, SPELL_LABELS } from './ui.js';
import { attachTouchControls } from './touch-controls.js';
import { SimpleBotController, hasClearWalk } from './bot.js';
import { GAME_MODES, TEAMS, TDM_KILLS_TO_WIN, TDM_TEAM_SIZE, TDM_ROUND_BREAK_MS, smallerTeam, isTeamMode, modeGoal } from './teams.js';
import { PICKUP_TYPES, PICKUP_MIN, PICKUP_MAX, PICKUP_INTERVAL, PICKUP_RADIUS, pickSpot } from './pickups.js';
import { CONTROL_POINT, controlPointWaypoint, newControlPoint, stepControlPoint, controlPointStatus } from './control-point.js';
import { SoundManager } from './audio.js';
import { WIZARD_NEWS } from './news.js';
import { applySeasonalLogo } from './season.js';
import { version as APP_VERSION } from '../package.json';
import { GROUND_Y, getGroundY as groundYAt, isOverRamp, moveWithCollisions, pointInSolid } from './collision.js';
import { injectSpeedInsights } from '@vercel/speed-insights';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import { createFirebaseServices } from './lib/firebase.js';
import {
  EMPTY_LIFETIME_STATS,
  EMPTY_PLAYER_PROFILE,
  fetchPlayerData,
  incrementLifetimeStats,
  savePlayerProfile,
} from './lib/lifetime-stats.js';

inject();

const MOVE_SPEED = 9;
const SLOW_FACTOR = 0.3;
const MOUSE_SENS = 0.0022;
const PITCH_MIN = -1.4;
const PITCH_MAX = 1.4;
const DEFAULT_FOV = 72;
const ADS_FOV = 44;
// Lobby backdrop: the camera circles the arena behind the menu
const LOBBY_CAM_RADIUS = 36;
const LOBBY_CAM_HEIGHT = 17;
const LOBBY_CAM_SPEED = 0.06; // radians per second, about one lap every 100s
const LOBBY_CAM_FOV = 60;
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const SETTINGS_KEY = 'wand-ops-settings';
const DEFAULT_SETTINGS = { sensitivity: 1, fov: DEFAULT_FOV, showFps: true, volume: 0.7, musicVolume: 0.5, muted: false, lookSensitivity: 1, buttonScale: 1 };
const sound = new SoundManager();
const CHAT_MAX_LEN = 120;
const CHAT_HISTORY = 50;
const CHAT_COOLDOWN_MS = 800;
const HUD_CHAT_LINES = 8;
const HUD_CHAT_FADE_MS = 8000;
const NET_TICK = 1 / 13;
// Incoming hits can't claim more than the strongest spell does. A hit flagged as an ultimate may claim up
// to the strongest ultimate, but only from a player whose ultimate event arrived in the last few seconds
const MAX_SPELL_HIT_DAMAGE = Math.max(...Object.values(SPELL_CONFIG).map((s) => s.damage));
const MAX_PROJECTILE_SPEED = Math.max(...Object.values(SPELL_CONFIG).map((s) => s.speed));
const ULT_HIT_WINDOW_MS = 3000; // a meteor lands a second after its cast event
const NAME_SEND_DELAY_MS = 400;
const LIFETIME_FLUSH_DELAY_MS = 2000; // batch stat changes into one write
const LIFETIME_RETRY_MAX_MS = 60000;
const PROFILE_SAVE_DELAY_MS = 3000; // quest progress ticks on every hit; save it once things settle
const EYE_HEIGHT = 1.5;
const INPUT_BUFFER = 0.18; // seconds a click or jump pressed slightly too early is remembered for
const JUMP_VELOCITY = 8;
const GRAVITY = 22;
// Seconds a defeated human spends on the death screen before re-entering play
const RESPAWN_DELAY = 3;
// Kills this close together chain into a multi-kill
const MULTI_KILL_WINDOW_MS = 4000;
// Once a bot's meter is full it waits a moment before casting, so it doesn't fire the instant it fills
const BOT_ULT_WAIT_MIN = 1.5;
const BOT_ULT_WAIT_MAX = 4;
// Bots fire nonstop and rarely miss up close, so their meters fill slower than a player's
const BOT_ULT_RATE = 0.6;
const BOT_PICKUP_SEEK_RANGE = 24; // bots only go for potions this close
const BOT_PICKUP_CP_HEALTH = 50;   // on the control point, bots only leave it for a potion when this hurt
const BOT_PICKUP_THINK = 0.25;     // seconds between each bot's potion choices (path checks aren't free)
const MULTI_KILL_TITLES = ['', '', 'Double Kill', 'Triple Kill', 'Quad Kill'];
const STREAK_TITLES = { 3: 'Wizard Spree', 5: 'Arcane Rampage', 7: 'Unstoppable Sorcery', 10: 'Archmage' };
// Free-for-all uses up to two bots; team deathmatch can need a third (1 human vs 2 bots, plus a teammate)
const BOT_IDS = [9001, 9002, 9003];
const BOT_SPAWNS = [[0, 20], [0, -20], [20, 0]];
const MODE_KEY = 'wand-ops-mode';
const TEAM_SYNC_INTERVAL = 5; // seconds between the bot host's team/score refreshes
// Control and impact are descriptive bars; damage, speed and cooldown come from the real spell table
const WEAPON_STATS = {
  fire: {
    name: 'Fire Wand',
    control: 52,
    impact: 70,
  },
  ice: {
    name: 'Ice Wand',
    control: 90,
    impact: 46,
  },
  lightning: {
    name: 'Lightning Wand',
    control: 62,
    impact: 58,
  },
  air: {
    name: 'Air Wand',
    control: 78,
    impact: 92,
  },
  earth: {
    name: 'Earth Wand',
    control: 66,
    impact: 95,
  },
};
const GUEST_PROFILE_KEY = 'wand-ops-guest-profile';
const DAILY_QUEST_TEMPLATES = [
  { id: 'kills-3', metric: 'kills', label: 'Get 3 kills', target: 3, reward: 8 },
  { id: 'kills-6', metric: 'kills', label: 'Get 6 kills', target: 6, reward: 14 },
  { id: 'damage-400', metric: 'damage_dealt', label: 'Deal 400 damage', target: 400, reward: 7 },
  { id: 'damage-900', metric: 'damage_dealt', label: 'Deal 900 damage', target: 900, reward: 14 },
  { id: 'casts-12', metric: 'spells_cast', label: 'Cast 12 spells', target: 12, reward: 6 },
  { id: 'casts-25', metric: 'spells_cast', label: 'Cast 25 spells', target: 25, reward: 12 },
];

let scene, camera, renderer;
let localPlayer;
let firstPersonWand;
let previewScene, previewCamera, previewRenderer, previewModel;
const remotePlayers = new Map();
const bots = new Map(); // id -> { player, ai, name }; ai is set only on the bot host
let gameMode = loadGameMode(); // 'ffa' | 'tdm' | 'cp'; each mode is its own room
const teams = new Map(); // team deathmatch: id -> 0 (Blue) | 1 (Red), assigned by the bot host
let teamScores = [0, 0];
let teamSyncTimer = 0;
let roundOver = false; // a team has won; the next round starts after the banner
let roundTimer = null;
let controlPoint = newControlPoint(); // control point mode: the bot host steps it, everyone else mirrors it
let cpSendTimer = 0;
let cpVisual = null;
const BOT_GAMER_TAGS = [
  'xX_HexLord_Xx', 'NoScopeMerlin', 'FrostByte', 'Gandalf_Main', 'spellsl1nger',
  'ManaBurnt', 'xXArcaneXx', 'CritWizard99', 'pyro_kid07', 'LagWizard',
  'ImOnlyLvl3', 'quickscopeqt', 'Sir_Fizzle', 'DarkMageOP', 'sweatyM4ge',
  'cast_n_blast', 'EzSpellz', 'MrMagicMissile', 'TheRealWizzard', 'NotABot_42',
  'icykicks', 'Hexagon_Joe', 'CrispyCaster', 'zap_zap_zap', 'Owlbear_Andy',
  'SpellCheck404', 'oneshot_oliver', 'BigStaffEnergy', 'm0rgana', 'tilted_tom',
];

function pickBotGamerTag() {
  const taken = new Set([localPlayerName, ...playerNames.values()].map((n) => (n || '').toLowerCase()));
  const options = BOT_GAMER_TAGS.filter((tag) => !taken.has(tag.toLowerCase()));
  return options[Math.floor(Math.random() * options.length)] || 'Wizard';
}

const isBotId = (id) => BOT_IDS.includes(id);
let firebaseServices = null;

let controls, fireballs, network, ui, colliders;
let touchUi = null; // on-screen controls, only in touch mode
let settings = { ...DEFAULT_SETTINGS };
const scores = new Map();
const killStreaks = new Map(); // actorNr -> kills since their last death
let localMultiKills = 0;
let localLastKillAt = 0;
let lastHitOnMe = null; // { id, spell, at } so a burn-out can still name who lit you up
let ultFx = null;
let ultCharge = 0; // 0..1; a full meter unlocks the selected spell's ultimate (kept through deaths)
const lastUltAt = new Map(); // actorNr -> when their last ultimate event arrived
const playerNames = new Map();
const playerSkins = new Map();

let cameraYaw = 0;
let cameraPitch = 0;
let shootTimer = 0;
let castBuffer = 0; // counts down from INPUT_BUFFER after a click, so an early one casts when the wand is ready
let jumpBuffer = 0;
let netTimer = 0;
let localActorId = -1;
let aimBlend = 0;
let localPlayerName = 'Wizard';
let localSkinId = DEFAULT_SKIN_ID;
let isGuestMode = false;
let authSession = null;
let playerVelocityY = 0;
let isGrounded = true;
let selectedSpell = 'fire';
let coinCount = 0;
let lifetimeStats = { ...EMPTY_LIFETIME_STATS };
let pendingLifetimeDelta = { ...EMPTY_LIFETIME_STATS };
let lifetimeFlushPromise = null;
let lifetimeFlushTimer = null;
let lifetimeRetryDelay = 0; // grows after each failed write so an outage doesn't become a request storm
let profileSaveTimer = null;
let ownedSkinIds = new Set(DEFAULT_UNLOCKED_SKIN_IDS);
let dailyQuestState = createDailyQuestState();

const _moveDir = new THREE.Vector3();
const _yAxis = new THREE.Vector3(0, 1, 0);
const _forward = new THREE.Vector3();
const _lookAt = new THREE.Vector3();
const _killCamTarget = new THREE.Vector3();
// Head height on another wizard's model, measured from their position
const KILL_CAM_HEAD_Y = 0.9;
const KILL_CAM_FOV = 55;
// Set while the death screen holds the camera where you fell, turned toward whoever got you
let killCam = null; // { pos, look, targetId }

// A hit knocks the view briefly: mostly a roll, which leaves the crosshair on target, plus a slight nod.
// It only tilts the picture; cameraYaw/cameraPitch, and so where spells go, never move.
const KICK_ROLL = THREE.MathUtils.degToRad(3);
const KICK_NOD = THREE.MathUtils.degToRad(0.8);
const KICK_FULL_DAMAGE = 36; // the heaviest wand hit gives the full kick
const KICK_ATTACK = 45;      // 1/s; the view snaps over...
const KICK_RECOVER = 9;      // ...and eases back in about a third of a second
const viewKick = { roll: 0, nod: 0, targetRoll: 0, targetNod: 0 };

// Ultimates rattle the camera and tint the screen for anyone nearby, fading out over this distance
const ULT_FEEL_RANGE = 34;
const SHAKE_ANGLE = THREE.MathUtils.degToRad(2.2);
const SHAKE_FADE = 1.7;      // shake strength lost per second
let viewShake = 0;           // 0..1
let ultPunch = 0;            // 1 as you cast your own ultimate, easing to 0: widens the view, raises the wand
const ULT_PUNCH_FOV = 13;

// Each ordinary cast shoves the wand back and lights its tip; heavier spells kick harder
const CAST_KICK = { fire: 0.85, ice: 0.8, lightning: 0.6, air: 0.8, earth: 1.4 };
const CAST_KICK_RECOVER = 11; // 1/s; settled again before the fastest wand's next cast
let castKick = 0;             // the spell's kick as it leaves the wand, easing to 0
let wandFlash = null;         // glow at the wand's tip

// How far off you can hear things (metres), and how far a wizard walks between footsteps
const CAST_HEAR_RANGE = 48;
const STEP_HEAR_RANGE = 20;
const STRIDE = 2.5;
const LAND_SPEED_MIN = 5;     // softer landings than this (a stair, a kerb) make no thud
const LAND_SPEED_MAX = 16;
const _toSound = new THREE.Vector3();
const _hearAxis = new THREE.Vector3();
let walked = 0;               // since your own last footstep

const _knockbackVel = new THREE.Vector3();
const _stepDelta = new THREE.Vector3();
const _wandBasePos = new THREE.Vector3(0.3, -0.34, -0.64);
// Centers the scope on the view; at this distance the eyepiece lines up with the scope overlay circle
const _wandAimPos = new THREE.Vector3(0, -WAND_SCOPE_HEIGHT, -0.5);
const WAND_HIP_ROT = { x: 0.06, y: 0.08, z: -0.1 };

const clock = new THREE.Clock();
let scopeOverlayEl = null;
let crosshairEl = null;

function ensureScoreEntry(actorNr) {
  if (!scores.has(actorNr)) scores.set(actorNr, { kills: 0, deaths: 0, assists: 0 });
  return scores.get(actorNr);
}

function sanitizePlayerName(value) {
  const cleaned = (value || '').replace(/\s+/g, ' ').trim().slice(0, 18);
  return cleaned || 'Wizard';
}

function sanitizeSkinId(value) {
  return value && value in PLAYER_SKINS ? value : DEFAULT_SKIN_ID;
}

function getTodayQuestKey() {
  return new Date().toLocaleDateString('en-CA', {
    timeZone: 'America/Chicago',
  });
}

function createDailyQuestState(dateKey = getTodayQuestKey()) {
  const seedBase = dateKey.split('-').reduce((sum, part) => sum + Number(part || 0), 0);
  const quests = [];
  for (let offset = 0; offset < 3; offset++) {
    const template = DAILY_QUEST_TEMPLATES[(seedBase + offset * 2) % DAILY_QUEST_TEMPLATES.length];
    if (quests.some((quest) => quest.id === template.id)) continue;
    quests.push({
      ...template,
      progress: 0,
      completed: false,
      claimed: false,
    });
  }

  while (quests.length < 3) {
    const template = DAILY_QUEST_TEMPLATES[quests.length];
    quests.push({
      ...template,
      progress: 0,
      completed: false,
      claimed: false,
    });
  }

  return { dateKey, quests };
}

function normalizeDailyQuestState(rawState) {
  const todayKey = getTodayQuestKey();
  if (!rawState || rawState.dateKey !== todayKey || !Array.isArray(rawState.quests)) {
    return createDailyQuestState(todayKey);
  }

  return {
    dateKey: todayKey,
    quests: rawState.quests
      .map((quest) => {
        const template = DAILY_QUEST_TEMPLATES.find((candidate) => candidate.id === quest.id);
        if (!template) return null;
        const progress = Math.max(0, Number(quest.progress || 0));
        const completed = progress >= template.target || Boolean(quest.completed);
        return {
          ...template,
          progress: Math.min(template.target, progress),
          completed,
          claimed: completed && Boolean(quest.claimed),
        };
      })
      .filter(Boolean),
  };
}

function readGuestProfile() {
  try {
    const raw = JSON.parse(localStorage.getItem(GUEST_PROFILE_KEY) || '{}');
    const ownedSkins = Array.isArray(raw.owned_skins)
      ? raw.owned_skins.map(sanitizeSkinId)
      : [...DEFAULT_UNLOCKED_SKIN_IDS];
    const selectedSkinId = sanitizeSkinId(raw.selected_skin_id || localStorage.getItem('wand-ops-player-skin'));

    return {
      owned_skins: [...new Set([...DEFAULT_UNLOCKED_SKIN_IDS, ...ownedSkins])],
      selected_skin_id: selectedSkinId,
      daily_quests: normalizeDailyQuestState(raw.daily_quests),
    };
  } catch (error) {
    return {
      ...EMPTY_PLAYER_PROFILE,
      owned_skins: [...DEFAULT_UNLOCKED_SKIN_IDS],
      selected_skin_id: sanitizeSkinId(localStorage.getItem('wand-ops-player-skin')),
      daily_quests: createDailyQuestState(),
    };
  }
}

function writeGuestProfile() {
  localStorage.setItem(GUEST_PROFILE_KEY, JSON.stringify({
    owned_skins: [...ownedSkinIds],
    selected_skin_id: localSkinId,
    daily_quests: dailyQuestState,
  }));
}

function getPlayerLabel(actorNr, isLocal = false) {
  if (isLocal || actorNr === localActorId) return '⚔ You';
  return playerNames.get(actorNr) || `Wizard ${actorNr}`;
}

function updateLocalKDA() {
  const localScore = localActorId >= 0
    ? ensureScoreEntry(localActorId)
    : { kills: 0, deaths: 0, assists: 0 };
  ui.setKDA(localScore.kills, localScore.deaths, localScore.assists);
}

function refreshScoreboard() {
  ui.updateScoreboard(scores, localActorId, getPlayerLabel, isTeamMode(gameMode) ? (id) => teams.get(id) : null);
}

function loadGameMode() {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    return saved in GAME_MODES ? saved : 'ffa';
  } catch { return 'ffa'; }
}

// Whether `a` can hurt `b`: anyone else in free-for-all, the other team in team deathmatch
function isEnemy(a, b) {
  if (a === b) return false;
  if (!isTeamMode(gameMode)) return true;
  const ta = teams.get(a);
  const tb = teams.get(b);
  // Someone whose team hasn't arrived yet counts as an enemy rather than being untouchable
  return ta === undefined || tb === undefined || ta !== tb;
}

function updateTeamHud() {
  ui.setTeamScore(isTeamMode(gameMode) ? {
    scores: teamScores,
    mine: teams.get(localActorId),
    goal: modeGoal(gameMode),
    note: gameMode === 'cp' ? controlPointStatus(controlPoint, TEAMS.map((t) => t.name)) : '',
  } : null);
}

// Name tags and foot rings in team colours (nothing in free-for-all)
function applyTeamVisuals() {
  const colorOf = (id) => (isTeamMode(gameMode) && teams.has(id) ? TEAMS[teams.get(id)].color : null);
  remotePlayers.forEach((player, id) => player.setTeam(colorOf(id)));
  bots.forEach((bot, id) => bot.player.setTeam(colorOf(id)));
}

// Bot host: humans without a team join the smaller side, then bots top each team up to TDM_TEAM_SIZE
function fillTeamsWithBots() {
  const humans = [localActorId, ...remotePlayers.keys()].sort((a, b) => a - b);
  for (const id of humans) if (!teams.has(id)) teams.set(id, smallerTeam(teams, humans));
  const humanCount = [0, 0];
  humans.forEach((id) => humanCount[teams.get(id)]++);
  const want = humanCount.map((n) => Math.max(0, TDM_TEAM_SIZE - n));
  const kept = [0, 0];
  for (const id of [...bots.keys()]) {
    const team = teams.get(id);
    if (team !== undefined && kept[team] < want[team]) {
      kept[team]++;
    } else {
      removeBot(id);
      teams.delete(id);
    }
  }
  for (const team of [0, 1]) {
    for (; kept[team] < want[team]; kept[team]++) {
      const id = BOT_IDS.find((b) => !bots.has(b));
      if (id === undefined) break;
      teams.set(id, team);
      addBot(id, pickBotGamerTag(), true, null, pickBotSkin());
      const { player } = bots.get(id);
      player.respawn(pickSpawnPoint(player));
    }
  }
  for (const id of [...teams.keys()]) if (!humans.includes(id) && !bots.has(id)) teams.delete(id);
  applyTeamVisuals();
  refreshScoreboard();
  updateTeamHud();
}

function sendTeams() {
  if (isTeamMode(gameMode) && isBotHost()) network.sendTeams([...teams], teamScores);
}

// Team deathmatch: a kill scores for the killer's team, and the bot host calls the round at the target
function scoreTeamKill(killerId, victimId) {
  if (gameMode !== 'tdm' || roundOver) return;
  const team = teams.get(killerId);
  if (team === undefined || team === teams.get(victimId)) return;
  teamScores[team]++;
  updateTeamHud();
  if (teamScores[team] >= TDM_KILLS_TO_WIN && isBotHost()) {
    network.sendRoundEnd(team);
    startRoundBreak(team);
  }
}

function startRoundBreak(winner) {
  if (roundOver) return;
  roundOver = true;
  teamScores[winner] = Math.max(teamScores[winner], modeGoal(gameMode));
  updateTeamHud();
  const mine = teams.get(localActorId);
  const sub = mine === undefined ? 'Next round starting…' : mine === winner ? 'Victory! Next round starting…' : 'Defeat. Next round starting…';
  ui.showRoundBanner(`${TEAMS[winner].name} team wins!`, sub, winner);
  sound.streak(mine === winner ? 3 : 1);
  clearTimeout(roundTimer);
  roundTimer = setTimeout(resetRound, TDM_ROUND_BREAK_MS);
}

// Fresh round: scores back to zero and everyone starts again from a safe spot
function resetRound() {
  roundOver = false;
  teamScores = [0, 0];
  controlPoint = newControlPoint();
  scores.forEach((s) => { s.kills = 0; s.deaths = 0; s.assists = 0; });
  killStreaks.clear();
  ui.showRoundBanner(null);
  if (localActorId >= 0) {
    localPlayer.respawn(pickSpawnPoint(localPlayer));
    _knockbackVel.set(0, 0, 0);
    playerVelocityY = 0;
    ui.setHealth(localPlayer.health);
  }
  // Players and bots run by someone else get their position from there, but we judge our own hits on
  // our copy of their health: left low, the first hit of the round would count as a kill
  remotePlayers.forEach((player) => player.restore());
  bots.forEach((bot) => {
    if (bot.ai) bot.player.respawn(pickSpawnPoint(bot.player));
    else bot.player.restore();
  });
  refreshScoreboard();
  updateLocalKDA();
  updateTeamHud();
  sendTeams();
}

// ── Control point ────────────────────────────────────────────────────────────
// Ground ring and light beam over the courtyard, tinted by whoever is winning the point
function createControlPointVisual() {
  const group = new THREE.Group();
  const mat = (opacity) => new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
  });
  const r = CONTROL_POINT.radius;
  const ring = new THREE.Mesh(new THREE.RingGeometry(r - 0.4, r, 64), mat(0.85));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.1;
  const disc = new THREE.Mesh(new THREE.CircleGeometry(r - 0.4, 48), mat(0.12));
  disc.rotation.x = -Math.PI / 2;
  disc.position.y = 0.08;
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 16, 48, 1, true), mat(0.1));
  beam.position.y = 8;
  group.add(ring, disc, beam);
  group.position.set(CONTROL_POINT.x, 0, CONTROL_POINT.z);
  group.visible = false;
  scene.add(group);
  return { group, mats: [ring.material, disc.material, beam.material] };
}

const _cpColor = new THREE.Color();
const _cpTeamColors = TEAMS.map((t) => new THREE.Color(t.color));
const _cpMarker = { ...CONTROL_POINT, color: '#ffffff' };
let _cpMarkerControl = NaN;

function controlPointColor() {
  return _cpColor.set(0xffffff).lerp(_cpTeamColors[controlPoint.control < 0 ? 0 : 1], Math.abs(controlPoint.control));
}

function controlPointActive() {
  return gameMode === 'cp' && !roundOver && localActorId >= 0;
}

function updateControlPointVisual() {
  if (!cpVisual) cpVisual = createControlPointVisual();
  const on = controlPointActive();
  cpVisual.group.visible = on;
  if (!on) return;
  const color = controlPointColor();
  cpVisual.mats.forEach((m) => m.color.copy(color));
  // The beam flickers while both teams are standing in it
  cpVisual.group.scale.y = controlPoint.contested ? 0.9 + 0.1 * Math.sin(performance.now() / 120) : 1;
}

function getControlPointMarker() {
  if (!controlPointActive()) return null;
  if (controlPoint.control !== _cpMarkerControl) {
    _cpMarkerControl = controlPoint.control;
    _cpMarker.color = `#${controlPointColor().getHexString()}`;
  }
  return _cpMarker;
}

const onPoint = (player) => !player.isRespawning
  && Math.hypot(player.position.x - CONTROL_POINT.x, player.position.z - CONTROL_POINT.z) < CONTROL_POINT.radius;

// Bot host: count who is standing on the point, move the bar, score, and tell everyone four times a second
function stepControlPointHost(delta) {
  const inside = [0, 0];
  const count = (id, player) => {
    const team = teams.get(id);
    if (team !== undefined && onPoint(player)) inside[team]++;
  };
  // The host only counts while actually playing: paused in a menu, bots ignore them, so the point must too
  if (controls.isLocked) count(localActorId, localPlayer);
  remotePlayers.forEach((player, id) => count(id, player));
  bots.forEach((bot, id) => count(id, bot.player));
  stepControlPoint(controlPoint, delta, inside[0], inside[1]);
  const goal = modeGoal('cp');
  teamScores = controlPoint.points.map((v) => Math.min(goal, Math.floor(v)));

  cpSendTimer -= delta;
  if (cpSendTimer <= 0) {
    cpSendTimer = 0.25;
    network.sendControlPoint({
      c: +controlPoint.control.toFixed(3),
      p: controlPoint.points.map((v) => +v.toFixed(1)),
      x: controlPoint.contested ? 1 : 0,
    });
    updateTeamHud();
  }
  const winner = controlPoint.points.findIndex((v) => v >= goal);
  if (winner !== -1) {
    network.sendRoundEnd(winner);
    startRoundBreak(winner);
  }
}

function updateControlPoint(delta) {
  updateControlPointVisual();
  if (controlPointActive() && isBotHost()) stepControlPointHost(delta);
}

// ── Potion pickups ───────────────────────────────────────────────────────────
// The bot host spawns health potions at random open spots (on the ground or up on platforms and
// wall tops). Whoever walks onto one asks the host to claim it; the host picks the first claim and tells
// everyone, so two players grabbing the same potion can't both get it. Bots use them too.
const pickups = new Map(); // id -> { id, type, x, z, y, group }; y is the standing height
let pickupTimer = 0;
let pickupGeo = null;
let nextPickupId = 0;
let pickupMarkers = null; // minimap markers, rebuilt only when the potions change
const PICKUP_CSS = PICKUP_TYPES.map((t) => `#${t.color.toString(16).padStart(6, '0')}`);

function getPickupAssets() {
  if (pickupGeo) return pickupGeo;
  pickupGeo = {
    body: new THREE.SphereGeometry(0.3, 14, 10),
    neck: new THREE.CylinderGeometry(0.09, 0.12, 0.26, 10),
    cork: new THREE.CylinderGeometry(0.1, 0.09, 0.1, 10),
    disc: new THREE.CircleGeometry(1.1, 28),
    beam: new THREE.CylinderGeometry(0.45, 0.45, 4, 16, 1, true),
    burstRing: new THREE.RingGeometry(0.7, 1, 40),
    burstBeam: new THREE.CylinderGeometry(0.7, 0.7, 6, 20, 1, true),
    corkMat: new THREE.MeshStandardMaterial({ color: 0x8a5a2b, roughness: 0.9 }),
    glass: PICKUP_TYPES.map((t) => new THREE.MeshStandardMaterial({
      color: t.color, emissive: t.color, emissiveIntensity: 0.9, roughness: 0.15, transparent: true, opacity: 0.92,
    })),
    glow: PICKUP_TYPES.map((t) => new THREE.MeshBasicMaterial({
      color: t.color, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    })),
    beamMat: PICKUP_TYPES.map((t) => new THREE.MeshBasicMaterial({
      color: t.color, transparent: true, opacity: 0.22, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    })),
  };
  return pickupGeo;
}

function createPickupMesh(typeIndex) {
  const a = getPickupAssets();
  const group = new THREE.Group();
  const bottle = new THREE.Group();
  const body = new THREE.Mesh(a.body, a.glass[typeIndex]);
  const neck = new THREE.Mesh(a.neck, a.glass[typeIndex]);
  neck.position.y = 0.38;
  const cork = new THREE.Mesh(a.cork, a.corkMat);
  cork.position.y = 0.56;
  bottle.add(body, neck, cork);
  bottle.position.y = 1.0;
  const disc = new THREE.Mesh(a.disc, a.glow[typeIndex]);
  disc.rotation.x = -Math.PI / 2;
  disc.position.y = 0.06;
  const beam = new THREE.Mesh(a.beam, a.beamMat[typeIndex]);
  beam.position.y = 2;
  group.add(bottle, disc, beam);
  group.userData.bottle = bottle;
  return group;
}

function addPickup(id, typeIndex, x, z, y = GROUND_Y) {
  if (pickups.has(id) || !PICKUP_TYPES[typeIndex]) return;
  const group = createPickupMesh(typeIndex);
  group.position.set(x, y - GROUND_Y, z); // the visual floor sits GROUND_Y below standing height
  scene.add(group);
  pickups.set(id, { id, type: typeIndex, x, z, y, group });
  pickupMarkers = null;
  nextPickupId = Math.max(nextPickupId, id + 1); // if we become host later, never reuse an id we've seen
}

// A ring and a column of light that spread out and fade where a potion was used, for everyone to see
const pickupBursts = [];
const BURST_SECONDS = 0.7;

function spawnPickupBurst(pickup, color) {
  const a = getPickupAssets();
  const mat = () => new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const group = new THREE.Group();
  const ring = new THREE.Mesh(a.burstRing, mat());
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.12;
  const column = new THREE.Mesh(a.burstBeam, mat());
  column.position.y = 3;
  group.add(ring, column);
  group.position.set(pickup.x, pickup.y - GROUND_Y, pickup.z);
  scene.add(group);
  pickupBursts.push({ group, ring, column, t: 0 });
}

function updatePickupBursts(delta) {
  for (let i = pickupBursts.length - 1; i >= 0; i--) {
    const b = pickupBursts[i];
    b.t += delta;
    const k = Math.min(1, b.t / BURST_SECONDS);
    b.ring.scale.setScalar(1 + k * 3.5);
    b.ring.material.opacity = 0.9 * (1 - k);
    b.column.scale.set(1 + k * 0.6, 1 + k * 0.4, 1 + k * 0.6);
    b.column.material.opacity = 0.7 * (1 - k) * (1 - k);
    if (k >= 1) {
      scene.remove(b.group);
      b.ring.material.dispose();
      b.column.material.dispose();
      pickupBursts.splice(i, 1);
    }
  }
}

function removePickup(id) {
  const pickup = pickups.get(id);
  if (!pickup) return;
  scene.remove(pickup.group); // geometries and materials are shared, so nothing to dispose
  pickups.delete(id);
  pickupMarkers = null;
}

function clearPickups() {
  [...pickups.keys()].forEach(removePickup);
  updatePickupBursts(BURST_SECONDS); // finish any bursts still playing
  pendingClaims.clear();
  pickupTimer = 0;
}

function getPickupMarkers() {
  pickupMarkers ??= [...pickups.values()].map((p) => ({ x: p.x, z: p.z, color: PICKUP_CSS[p.type] }));
  return pickupMarkers;
}

function isValidPickup(id, type, x, z, y) {
  const limit = colliders.arenaSize;
  return Number.isInteger(id) && id >= 0 && PICKUP_TYPES[type] !== undefined
    && Number.isFinite(x) && Number.isFinite(z) && Math.abs(x) <= limit && Math.abs(z) <= limit
    && Number.isFinite(y) && y >= 0 && y <= 14;
}

function hostSpawnPickup() {
  const spot = pickSpot(colliders, [...pickups.values()]);
  if (!spot) return;
  const id = nextPickupId; // addPickup moves the counter on
  const type = 0; // health is the only potion
  addPickup(id, type, spot.x, spot.z, spot.y);
  network.sendPickup({ k: 's', i: id, t: type, x: spot.x, z: spot.z, y: spot.y });
}

// Late joiners get the whole list at once
function sendAllPickups() {
  network.sendPickup({ k: 'a', l: [...pickups.values()].map((p) => [p.id, p.type, p.x, p.z, p.y]) });
}

const pendingClaims = new Map(); // pickup id -> when we asked the host for it
const CLAIM_RETRY_MS = 1000;

// Bot host: hand the potion to `winner` (a player or bot id) and tell everyone. `heal` is how much
// health the winner can actually use, as worked out on their own screen.
function hostResolvePickup(id, winner, heal) {
  const pickup = pickups.get(id);
  if (!pickup) return; // someone else got there first
  const amount = Math.max(0, Math.min(PICKUP_TYPES[pickup.type].heal, Math.round(Number(heal) || 0)));
  network.sendPickup({ k: 't', i: id, w: winner, h: amount });
  resolvePickup(id, winner, amount);
}

// Every client: the potion is gone, and its winner gets the effect
function resolvePickup(id, winner, heal) {
  const pickup = pickups.get(id);
  if (!pickup) return;
  const def = PICKUP_TYPES[pickup.type];
  spawnPickupBurst(pickup, def.color);
  removePickup(id);
  pendingClaims.delete(id);
  const healed = def.heal ? Math.min(heal, def.heal) : 0;
  if (winner === localActorId) {
    const gained = Math.min(healed, 100 - localPlayer.health);
    localPlayer.health += gained;
    ui.setHealth(localPlayer.health);
    ui.addKillEntry(`+${Math.round(gained)} health`);
    sound.pickup(def.id);
    ui.flashPickup(PICKUP_CSS[pickup.type]);
    return;
  }
  // Someone else's potion: keep our copy of them in step, since kills are decided on the shooter's screen
  const other = isBotId(winner) ? bots.get(winner)?.player : remotePlayers.get(winner);
  if (!other) return;
  other.health = Math.min(100, other.health + healed);
}

// Walking onto a potion asks the host for it. A potion that would be wasted (full health) stays put.
function collectPickups() {
  if (!controls.isLocked || localPlayer.isRespawning || localActorId < 0) return;
  const now = performance.now();
  for (const pickup of pickups.values()) {
    if (Math.hypot(localPlayer.position.x - pickup.x, localPlayer.position.z - pickup.z) > PICKUP_RADIUS) continue;
    if (Math.abs(localPlayer.position.y - pickup.y) > 2) continue; // on a different floor
    if (now - (pendingClaims.get(pickup.id) ?? -Infinity) < CLAIM_RETRY_MS) continue;
    const def = PICKUP_TYPES[pickup.type];
    const heal = Math.min(def.heal, 100 - localPlayer.health);
    if (heal <= 0) continue;
    pendingClaims.set(pickup.id, now);
    if (isBotHost()) hostResolvePickup(pickup.id, localActorId, heal);
    else network.sendPickup({ k: 'c', i: pickup.id, h: Math.round(heal) });
  }
}

// Bot host: bots head for a ground-floor potion they could use and can walk straight to, and take any
// they walk over. Holding the control point comes first unless the bot is badly hurt.
let botPickupThink = 0;

function chooseBotPotion(player) {
  if (player.isRespawning) return null;
  const holdingPoint = gameMode === 'cp' && !roundOver;
  if (holdingPoint && player.health > BOT_PICKUP_CP_HEALTH) return null;
  const candidates = [];
  for (const pickup of pickups.values()) {
    const def = PICKUP_TYPES[pickup.type];
    // Worth it once the bot is missing at least half of what the potion restores; bots don't climb for them
    if (pickup.y !== GROUND_Y || 100 - player.health < def.heal / 2) continue;
    const d = Math.hypot(player.position.x - pickup.x, player.position.z - pickup.z);
    if (d < BOT_PICKUP_SEEK_RANGE) candidates.push([d, pickup]);
  }
  candidates.sort((a, b) => a[0] - b[0]);
  for (const [, pickup] of candidates) {
    if (hasClearWalk(player.position, pickup.x, pickup.z, colliders)) return pickup;
  }
  return null;
}

function updateBotPickups(delta) {
  botPickupThink -= delta;
  const think = botPickupThink <= 0;
  if (think) botPickupThink = BOT_PICKUP_THINK;
  bots.forEach((bot, id) => {
    if (!bot.ai) return;
    const { player } = bot;
    if (think || (bot.ai.seek && !pickups.has(bot.ai.seek.id))) bot.ai.seek = chooseBotPotion(player);
    if (player.isRespawning) return;
    for (const pickup of pickups.values()) {
      if (Math.hypot(player.position.x - pickup.x, player.position.z - pickup.z) > PICKUP_RADIUS) continue;
      if (Math.abs(player.position.y - pickup.y) > 2) continue;
      const def = PICKUP_TYPES[pickup.type];
      if (!def.heal || player.health >= 100) continue;
      hostResolvePickup(pickup.id, id, Math.min(def.heal, 100 - player.health));
      break;
    }
  });
}

function updatePickups(delta) {
  updatePickupBursts(delta);
  if (localActorId < 0) return;
  if (isBotHost()) {
    pickupTimer -= delta;
    if (pickups.size < PICKUP_MIN) {
      if (pickupTimer <= 0) {
        hostSpawnPickup();
        pickupTimer = pickups.size >= PICKUP_MIN ? PICKUP_INTERVAL : 0.5;
      }
    } else if (pickups.size < PICKUP_MAX && pickupTimer <= 0) {
      hostSpawnPickup();
      pickupTimer = PICKUP_INTERVAL;
    } else if (pickups.size >= PICKUP_MAX) {
      pickupTimer = PICKUP_INTERVAL; // a freed slot refills a full interval after the pickup
    }
  }
  const t = performance.now() / 1000;
  pickups.forEach((p) => {
    p.group.userData.bottle.position.y = 1.0 + Math.sin(t * 2 + p.id) * 0.12;
    p.group.userData.bottle.rotation.y = t * 1.5;
  });
  collectPickups();
  if (isBotHost()) updateBotPickups(delta);
}

// Leaving a room: drop everyone in it, the bots and all match state; onConnected starts over
function clearRoomState() {
  remotePlayers.forEach((player) => player.remove());
  remotePlayers.clear();
  bots.forEach((bot) => bot.player.remove());
  bots.clear();
  scores.clear();
  playerNames.clear();
  playerSkins.clear();
  killStreaks.clear();
  lastUltAt.clear();
  teams.clear();
  teamScores = [0, 0];
  controlPoint = newControlPoint();
  clearPickups();
  document.getElementById('hud-chat-log')?.replaceChildren(); // old lines never fade out on their own
  clearTimeout(roundTimer);
  roundOver = false;
  ui.showRoundBanner(null);
  fireballs.clear();
  ultFx.clear();
  colliders.boxes = colliders.boxes.filter((box) => !box.stoneWall);
  localActorId = -1;
  refreshScoreboard();
  updateTeamHud();
}

// The lobby's mode switch: each mode is a separate room, so changing it moves you between rooms
function setGameMode(mode) {
  if (!(mode in GAME_MODES) || mode === gameMode || controls.isLocked) return;
  gameMode = mode;
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* private mode: just don't remember it */ }
  clearRoomState();
  renderModeToggle();
  network.switchRoom(GAME_MODES[mode].room, GAME_MODES[mode].maxPlayers);
}

// One line under the mode buttons: the selected mode's rule, or whichever button is hovered or focused
function showModeRule(mode = gameMode) {
  const el = document.getElementById('lobby-mode-desc');
  if (el) el.textContent = GAME_MODES[mode]?.rule ?? '';
}

function renderModeToggle() {
  showModeRule();
  document.querySelectorAll('.lo-mode-btn').forEach((btn) => {
    const on = btn.dataset.mode === gameMode;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-checked', String(on));
  });
  const card = document.querySelector('.lo-play-mode');
  if (card) card.textContent = GAME_MODES[gameMode].card;
  document.body.classList.toggle('mode-tdm', isTeamMode(gameMode));
  const online = document.getElementById('lobby-online');
  if (online && localActorId < 0) online.textContent = 'Joining…';
}

// Bots fill the lobby to 3 combatants: 1 human -> 2 bots, 2 humans -> 1 bot, 3+ humans -> none
function getDesiredBotCount() {
  const humans = 1 + remotePlayers.size;
  return humans <= 2 ? 3 - humans : 0;
}

// The lowest-numbered human runs the bots; everyone else mirrors them from EV_BOT_STATE
function isBotHost() {
  if (localActorId < 0) return false;
  for (const actorNr of remotePlayers.keys()) {
    if (actorNr < localActorId) return false;
  }
  return true;
}

// Whether remote player `actorNr` is the one running the bots (nobody lower-numbered is here)
function runsBots(actorNr) {
  if (localActorId >= 0 && localActorId < actorNr) return false;
  for (const id of remotePlayers.keys()) if (id < actorNr) return false;
  return true;
}

// Scores are reported by the player themselves, or by the bot host for its bots
function mayReportFor(sender, actorNr) {
  return actorNr === sender || (isBotId(actorNr) && runsBots(sender));
}

function updateDisplayedPlayerCount() {
  const baseCount = network ? network.getPlayerCount() : 1;
  ui.setPlayerCount(baseCount + bots.size);
  const lobbyOnline = document.getElementById('lobby-online');
  if (lobbyOnline && localActorId >= 0) {
    lobbyOnline.textContent = `${baseCount + bots.size} online`;
  }
}

function readGuestCoins() {
  const value = Number(localStorage.getItem('wand-ops-guest-coins') || localStorage.getItem('wand-ops-coins') || 0);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function writeGuestCoins(value) {
  localStorage.setItem('wand-ops-guest-coins', String(value));
}

function ownsSkin(skinId) {
  return ownedSkinIds.has(sanitizeSkinId(skinId));
}

function getCurrentUserId(session = authSession) {
  return session?.user?.uid || null;
}

function updateCoinUi() {
  const coinEl = document.getElementById('coin-count');
  if (coinEl) coinEl.textContent = String(coinCount);
}

function updateSkinSaveNote() {
  const noteEl = document.getElementById('shop-signedin-note');
  if (noteEl) {
    noteEl.textContent = authSession?.user
      ? 'Purchases and equipped skins are saved to your account.'
      : 'Guest purchases stay on this browser. Sign in to save them to your account.';
  }
}

function renderSkinShop() {
  document.querySelectorAll('.lo-skin-btn').forEach((btn) => {
    const skinId = sanitizeSkinId(btn.dataset.skin);
    const skin = getSkinConfig(skinId);
    const priceEl = btn.querySelector('.lo-skin-price');
    const actionEl = btn.querySelector('.lo-skin-action');
    const unlocked = ownsSkin(skinId);
    const equipped = localSkinId === skinId;

    btn.classList.toggle('active', equipped);
    btn.classList.toggle('owned', unlocked);
    btn.classList.toggle('locked', !unlocked);
    btn.dataset.rarity = skin.rarity;
    if (priceEl) priceEl.textContent = skin.price > 0 ? `${skin.price} coins` : 'Free';
    if (actionEl) {
      actionEl.textContent = equipped ? 'Equipped' : unlocked ? 'Equip' : `Buy ${skin.price}`;
    }
  });

  updateSkinSaveNote();
}

function renderDailyQuests() {
  const listEl = document.getElementById('daily-quest-list');
  if (!listEl) return;


  listEl.innerHTML = dailyQuestState.quests.map((quest) => {
    const progress = Math.min(quest.target, quest.progress);
    const progressPct = Math.round((progress / quest.target) * 100);
    const buttonLabel = quest.claimed ? 'Claimed' : quest.completed ? `Claim ${quest.reward}` : `${progress}/${quest.target}`;
    const disabled = quest.claimed || !quest.completed ? 'disabled' : '';

    return `
      <div class="lo-quest-item">
        <div>
          <div class="lo-quest-title">${quest.label}</div>
          <div class="lo-quest-meta">Reward: ${quest.reward} coins</div>
          <div class="lo-quest-progress-track">
            <div class="lo-quest-progress-fill" style="width:${progressPct}%"></div>
          </div>
        </div>
        <button class="lo-quest-claim" type="button" data-quest-id="${quest.id}" ${disabled}>${buttonLabel}</button>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.lo-quest-claim').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      claimDailyQuest(button.dataset.questId);
    });
  });
}

function awardCoins(amount) {
  const earned = Math.max(0, Math.floor(amount));
  coinCount = Math.max(0, coinCount + earned);
  if (authSession?.user) queueLifetimeStats({ coins: earned });
  else writeGuestCoins(coinCount);
  updateCoinUi();
}

async function persistProfile() {
  // A full save covers any batched quest progress
  clearTimeout(profileSaveTimer);
  profileSaveTimer = null;
  const profile = {
    owned_skins: [...ownedSkinIds],
    selected_skin_id: localSkinId,
    daily_quests: dailyQuestState,
  };
  const userId = getCurrentUserId();

  if (firebaseServices?.db && userId && !isGuestMode) {
    try {
      await savePlayerProfile(firebaseServices.db, userId, profile);
    } catch (error) {
      console.warn('Failed to persist player profile:', error);
    }
    return;
  }

  writeGuestProfile();
}

function progressDailyQuests(metric, amount = 1) {
  let changed = false;
  dailyQuestState = normalizeDailyQuestState(dailyQuestState);

  dailyQuestState = {
    ...dailyQuestState,
    quests: dailyQuestState.quests.map((quest) => {
      if (quest.metric !== metric || quest.claimed) return quest;
      const nextProgress = Math.min(quest.target, quest.progress + amount);
      if (nextProgress === quest.progress) return quest;
      changed = true;
      return {
        ...quest,
        progress: nextProgress,
        completed: nextProgress >= quest.target,
      };
    }),
  };

  if (!changed) return;
  renderDailyQuests();
  // Not pushed back by later progress, so steady fighting still saves every few seconds
  if (!profileSaveTimer) profileSaveTimer = setTimeout(flushProfileSave, PROFILE_SAVE_DELAY_MS);
}

function flushProfileSave() {
  if (!profileSaveTimer) return;
  clearTimeout(profileSaveTimer);
  profileSaveTimer = null;
  return persistProfile();
}

function claimDailyQuest(questId) {
  let reward = 0;
  let changed = false;
  const nextState = normalizeDailyQuestState(dailyQuestState);

  dailyQuestState = {
    ...nextState,
    quests: nextState.quests.map((quest) => {
      if (quest.id !== questId || quest.claimed || !quest.completed) return quest;
      reward = quest.reward;
      changed = true;
      return { ...quest, claimed: true };
    }),
  };

  if (!changed) return;
  awardCoins(reward);
  sound.questReward();
  renderDailyQuests();
  persistProfile();
}

async function buySkin(skinId) {
  const cleanSkin = sanitizeSkinId(skinId);
  const skin = getSkinConfig(cleanSkin);
  if (ownsSkin(cleanSkin) || skin.price <= 0) {
    ownedSkinIds.add(cleanSkin);
    setLocalSkin(cleanSkin);
    renderSkinShop();
    await persistProfile();
    return;
  }
  if (coinCount < skin.price) {
    const noteEl = document.getElementById('shop-signedin-note');
    if (noteEl) {
      noteEl.textContent = `${skin.name} costs ${skin.price} coins. You have ${coinCount}. Earn coins from kills and quests.`;
      clearTimeout(buySkin.noteTimer);
      buySkin.noteTimer = setTimeout(updateSkinSaveNote, 3000);
    }
    sound.cantAfford();
    return;
  }

  coinCount -= skin.price;
  if (authSession?.user) {
    queueLifetimeStats({ coins: -skin.price });
    flushLifetimeStats();
  }
  else writeGuestCoins(coinCount);

  ownedSkinIds.add(cleanSkin);
  setLocalSkin(cleanSkin);
  updateCoinUi();
  sound.purchase();
  renderSkinShop();
  await persistProfile();
}

function updateLifetimeStatsUi() {
  const killsEl = document.getElementById('lifetime-kills');
  const deathsEl = document.getElementById('lifetime-deaths');
  const kdEl = document.getElementById('lifetime-kd');
  const damageEl = document.getElementById('lifetime-damage');
  const noteEl = document.getElementById('lifetime-stats-note');
  const kdRatio = lifetimeStats.deaths > 0
    ? (lifetimeStats.kills / lifetimeStats.deaths).toFixed(2)
    : lifetimeStats.kills.toFixed(2);

  if (killsEl) killsEl.textContent = String(lifetimeStats.kills);
  if (deathsEl) deathsEl.textContent = String(lifetimeStats.deaths);
  if (kdEl) kdEl.textContent = kdRatio;
  if (damageEl) damageEl.textContent = String(Math.round(lifetimeStats.damage_dealt));
  if (noteEl) {
    noteEl.textContent = authSession?.user
      ? 'Lifetime stats are saved to your account.'
      : 'Sign in with Google to save lifetime stats.';
  }
}

function mergeLifetimeStats(delta) {
  Object.keys(EMPTY_LIFETIME_STATS).forEach((key) => {
    lifetimeStats[key] += Number(delta[key] || 0);
  });
  updateLifetimeStatsUi();
}

function isZeroLifetimeDelta(delta) {
  return Object.keys(EMPTY_LIFETIME_STATS).every((key) => !delta[key]);
}

function scheduleLifetimeFlush(delay) {
  if (lifetimeFlushTimer) return;
  lifetimeFlushTimer = setTimeout(() => {
    lifetimeFlushTimer = null;
    flushLifetimeStats();
  }, delay);
}

async function flushLifetimeStats() {
  clearTimeout(lifetimeFlushTimer);
  lifetimeFlushTimer = null;
  if (lifetimeFlushPromise) return lifetimeFlushPromise;
  const userId = getCurrentUserId();
  if (!firebaseServices?.db || !userId) return;
  if (isZeroLifetimeDelta(pendingLifetimeDelta)) return;

  const delta = { ...pendingLifetimeDelta };
  pendingLifetimeDelta = { ...EMPTY_LIFETIME_STATS };

  // The local totals already include this delta (and anything queued meanwhile), so the write's
  // result isn't read back: replacing them with the stored row would undo a purchase made mid-write
  lifetimeFlushPromise = incrementLifetimeStats(firebaseServices.db, userId, delta)
    .then(() => {
      lifetimeRetryDelay = 0;
    })
    .catch((error) => {
      console.warn('Failed to persist lifetime stats:', error);
      Object.keys(EMPTY_LIFETIME_STATS).forEach((key) => {
        pendingLifetimeDelta[key] += Number(delta[key] || 0);
      });
      lifetimeRetryDelay = Math.min(LIFETIME_RETRY_MAX_MS, (lifetimeRetryDelay || LIFETIME_FLUSH_DELAY_MS) * 2);
    })
    .finally(() => {
      lifetimeFlushPromise = null;
      if (!isZeroLifetimeDelta(pendingLifetimeDelta)) scheduleLifetimeFlush(lifetimeRetryDelay || LIFETIME_FLUSH_DELAY_MS);
    });

  await lifetimeFlushPromise;
}

function queueLifetimeStats(delta) {
  if (isGuestMode || !authSession?.user) return;
  mergeLifetimeStats(delta);

  Object.keys(EMPTY_LIFETIME_STATS).forEach((key) => {
    pendingLifetimeDelta[key] += Number(delta[key] || 0);
  });
  scheduleLifetimeFlush(lifetimeRetryDelay || LIFETIME_FLUSH_DELAY_MS);
}

async function loadLifetimeStats(session) {
  authSession = session;
  if (!firebaseServices?.db || !session?.user) {
    lifetimeStats = { ...EMPTY_LIFETIME_STATS };
    pendingLifetimeDelta = { ...EMPTY_LIFETIME_STATS };
    coinCount = readGuestCoins();
    const guestProfile = readGuestProfile();
    ownedSkinIds = new Set(guestProfile.owned_skins);
    dailyQuestState = guestProfile.daily_quests;
    localSkinId = ownsSkin(guestProfile.selected_skin_id) ? guestProfile.selected_skin_id : DEFAULT_SKIN_ID;
    updateCoinUi();
    updateLifetimeStatsUi();
    renderDailyQuests();
    renderSkinShop();
    if (localPlayer && firstPersonWand) setLocalSkin(localSkinId);
    return;
  }

  try {
    const userId = getCurrentUserId(session);
    const { stats, profile } = await fetchPlayerData(firebaseServices.db, userId);
    lifetimeStats = stats;
    ownedSkinIds = new Set([...DEFAULT_UNLOCKED_SKIN_IDS, ...profile.owned_skins.map(sanitizeSkinId)]);
    dailyQuestState = normalizeDailyQuestState(profile.daily_quests);
    localSkinId = ownsSkin(profile.selected_skin_id) ? sanitizeSkinId(profile.selected_skin_id) : DEFAULT_SKIN_ID;
    coinCount = lifetimeStats.coins;
  } catch (error) {
    console.warn('Failed to load lifetime stats:', error);
    lifetimeStats = { ...EMPTY_LIFETIME_STATS };
    coinCount = 0;
    ownedSkinIds = new Set(DEFAULT_UNLOCKED_SKIN_IDS);
    dailyQuestState = createDailyQuestState();
    localSkinId = DEFAULT_SKIN_ID;
  }
  pendingLifetimeDelta = { ...EMPTY_LIFETIME_STATS };
  updateCoinUi();
  updateLifetimeStatsUi();
  renderDailyQuests();
  renderSkinShop();
  if (localPlayer && firstPersonWand) {
    setLocalSkin(localSkinId, false);
  }
}

function setAuthStatus(message = '', type = '') {
  const statusEl = document.getElementById('auth-status-text');
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.className = 'lo-auth-status';
  if (type) statusEl.classList.add(type);
}

function toggleAuthModal(visible) {
  const backdrop = document.getElementById('auth-modal-backdrop');
  if (!backdrop) return;
  backdrop.style.display = visible ? 'flex' : 'none';
  if (!visible) setAuthStatus('');
}

function renderWizardNews() {
  const list = document.getElementById('news-list');
  if (!list) return;
  list.replaceChildren(...WIZARD_NEWS.map(({ tag, title, body }) => {
    const item = document.createElement('li');
    item.className = 'lo-news-item';
    const tagEl = document.createElement('span');
    tagEl.className = tag === 'update' ? 'lo-news-tag update' : 'lo-news-tag';
    tagEl.textContent = tag === 'update' ? 'Update' : 'New';
    const titleEl = document.createElement('div');
    titleEl.className = 'lo-news-title';
    titleEl.textContent = title;
    const bodyEl = document.createElement('div');
    bodyEl.className = 'lo-news-desc';
    bodyEl.textContent = body;
    item.append(tagEl, titleEl, bodyEl);
    return item;
  }));
}

function closeAuthModal() {
  toggleAuthModal(false);
}

// ── Settings ─────────────────────────────────────────────────────────────────
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch { saved = {}; }
  return {
    sensitivity: clamp(Number(saved.sensitivity) || DEFAULT_SETTINGS.sensitivity, 0.2, 3),
    fov: clamp(Number(saved.fov) || DEFAULT_SETTINGS.fov, 60, 100),
    showFps: saved.showFps === undefined ? DEFAULT_SETTINGS.showFps : Boolean(saved.showFps),
    volume: Number.isFinite(Number(saved.volume)) && saved.volume !== null && saved.volume !== undefined
      ? clamp(Number(saved.volume), 0, 1)
      : DEFAULT_SETTINGS.volume,
    musicVolume: saved.musicVolume === undefined || saved.musicVolume === null || !Number.isFinite(Number(saved.musicVolume))
      ? DEFAULT_SETTINGS.musicVolume
      : clamp(Number(saved.musicVolume), 0, 1),
    muted: Boolean(saved.muted),
    // Touch only: drag-to-look speed and the size of the on-screen buttons
    lookSensitivity: clamp(Number(saved.lookSensitivity) || DEFAULT_SETTINGS.lookSensitivity, 0.2, 3),
    buttonScale: clamp(Number(saved.buttonScale) || DEFAULT_SETTINGS.buttonScale, 0.7, 1.3),
  };
}

function applySettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  const fpsEl = document.getElementById('fps-counter');
  if (fpsEl) fpsEl.style.display = settings.showFps ? '' : 'none';
  sound.setVolume(settings.volume, settings.muted);
  sound.music.setVolume(settings.musicVolume);
  const music = document.getElementById('setting-music');
  const musicOut = document.getElementById('setting-music-value');
  if (music) music.value = Math.round(settings.musicVolume * 100);
  if (musicOut) musicOut.textContent = `${Math.round(settings.musicVolume * 100)}%`;
  const vol = document.getElementById('setting-volume');
  const mute = document.getElementById('setting-mute');
  const volOut = document.getElementById('setting-volume-value');
  if (vol) vol.value = Math.round(settings.volume * 100);
  if (mute) mute.checked = settings.muted;
  if (volOut) volOut.textContent = settings.muted ? 'Muted' : `${Math.round(settings.volume * 100)}%`;
  const sens = document.getElementById('setting-sens');
  const fov = document.getElementById('setting-fov');
  const fps = document.getElementById('setting-fps');
  if (sens) sens.value = settings.sensitivity;
  if (fov) fov.value = settings.fov;
  if (fps) fps.checked = settings.showFps;
  const sensOut = document.getElementById('setting-sens-value');
  const fovOut = document.getElementById('setting-fov-value');
  if (sensOut) sensOut.textContent = `${settings.sensitivity.toFixed(1)}×`;
  if (fovOut) fovOut.textContent = `${settings.fov}°`;
  const look = document.getElementById('setting-look');
  const size = document.getElementById('setting-buttons');
  if (look) look.value = settings.lookSensitivity;
  if (size) size.value = settings.buttonScale;
  const lookOut = document.getElementById('setting-look-value');
  const sizeOut = document.getElementById('setting-buttons-value');
  if (lookOut) lookOut.textContent = `${settings.lookSensitivity.toFixed(1)}×`;
  if (sizeOut) sizeOut.textContent = `${Math.round(settings.buttonScale * 100)}%`;
  document.documentElement.style.setProperty('--tc-scale', settings.buttonScale);
}

// ── Lobby panels (help / settings / chat) ────────────────────────────────────
function closeModals() {
  document.querySelectorAll('.lo-modal-backdrop').forEach((m) => { m.hidden = true; });
}

function openModal(id) {
  closeModals();
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.hidden = false;
  modal.querySelector('[data-close-modal]')?.focus();
}

// ── Chat ─────────────────────────────────────────────────────────────────────
function sanitizeChat(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CHAT_MAX_LEN);
}

function addHudChatLine(name, text, mine) {
  const log = document.getElementById('hud-chat-log');
  if (!log) return;
  const line = document.createElement('div');
  line.className = mine ? 'hud-chat-line mine' : 'hud-chat-line';
  const nameEl = document.createElement('span');
  nameEl.className = 'hud-chat-name';
  nameEl.textContent = name;
  line.append(nameEl, document.createTextNode(text));
  log.appendChild(line);
  while (log.children.length > HUD_CHAT_LINES) log.firstElementChild.remove();
  setTimeout(() => line.classList.add('faded'), HUD_CHAT_FADE_MS);
}

function addChatMessage(actorNr, rawText) {
  const text = sanitizeChat(rawText);
  if (!text) return;
  const mine = actorNr === localActorId;
  const name = mine ? localPlayerName : getPlayerLabel(actorNr);
  addHudChatLine(name, text, mine);

  const log = document.getElementById('chat-log');
  if (!log) return;
  log.querySelector('.lo-chat-empty')?.remove();
  const row = document.createElement('div');
  row.className = mine ? 'lo-chat-msg mine' : 'lo-chat-msg';
  const nameEl = document.createElement('span');
  nameEl.className = 'lo-chat-name';
  nameEl.textContent = name;
  row.append(nameEl, document.createTextNode(text));
  log.appendChild(row);
  while (log.children.length > CHAT_HISTORY) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;

  if (mine) return;
  const chatOpen = !document.getElementById('chat-modal')?.hidden;
  if (!chatOpen) document.getElementById('chat-unread')?.removeAttribute('hidden');
}

// Shared by the lobby panel and the in-game box so the cooldown applies to both
let lastChatAt = 0;
function sendChatMessage(rawText) {
  const text = sanitizeChat(rawText);
  const now = performance.now();
  if (!text || now - lastChatAt < CHAT_COOLDOWN_MS) return false;
  lastChatAt = now;
  addChatMessage(localActorId, text);
  network.sendChat(text);
  return true;
}

function openHudChat() {
  const form = document.getElementById('hud-chat-form');
  if (!form || !form.hidden) return;
  form.hidden = false;
  controls.onTouchRelease?.(); // a thumb still on the joystick shouldn't keep you walking
  document.getElementById('hud-chat')?.classList.add('open');
  // Release held movement keys: their keyups will go to the input, not the game
  controls.clearInput();
  controls.typing = true;
  document.getElementById('hud-chat-input')?.focus();
}

function closeHudChat() {
  const form = document.getElementById('hud-chat-form');
  if (!form || form.hidden) return;
  form.hidden = true;
  document.getElementById('hud-chat')?.classList.remove('open');
  const input = document.getElementById('hud-chat-input');
  if (input) {
    input.value = '';
    input.blur();
  }
  controls.typing = false;
  controls.clearInput();
}

function updateChatNote() {
  const note = document.getElementById('chat-note');
  if (!note) return;
  note.textContent = network?.isOnline()
    ? 'Messages go to everyone in this match. Be kind.'
    : "You're playing offline, so only you can see these messages.";
}

function setupTopBar() {
  document.getElementById('nav-shop-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModals();
    const picker = document.querySelector('.lo-skin-picker');
    if (!picker) return;
    picker.scrollIntoView({ behavior: 'smooth', block: 'center' });
    picker.classList.remove('lo-flash');
    void picker.offsetWidth; // restart the animation on repeat clicks
    picker.classList.add('lo-flash');
  });

  document.getElementById('nav-help-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openModal('help-modal');
  });

  document.getElementById('nav-settings-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    applySettings();
    openModal('settings-modal');
  });

  document.getElementById('nav-chat-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    updateChatNote();
    openModal('chat-modal');
    document.getElementById('chat-unread')?.setAttribute('hidden', '');
    document.getElementById('chat-input')?.focus();
  });

  document.querySelectorAll('.lo-modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      e.stopPropagation();
      closeModals();
    });
    // Keep typing in panel fields away from the game's key handlers (Space, Tab, WASD)
    backdrop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModals();
      e.stopPropagation();
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !controls.isLocked) closeModals();
  });
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeModals();
    });
  });

  document.getElementById('setting-sens')?.addEventListener('input', (e) => {
    settings.sensitivity = clamp(Number(e.target.value), 0.2, 3);
    applySettings();
  });
  document.getElementById('setting-look')?.addEventListener('input', (e) => {
    settings.lookSensitivity = clamp(Number(e.target.value), 0.2, 3);
    applySettings();
  });
  document.getElementById('setting-buttons')?.addEventListener('input', (e) => {
    settings.buttonScale = clamp(Number(e.target.value), 0.7, 1.3);
    applySettings();
  });
  document.getElementById('setting-fov')?.addEventListener('input', (e) => {
    settings.fov = clamp(Number(e.target.value), 60, 100);
    applySettings();
  });
  document.getElementById('setting-fps')?.addEventListener('change', (e) => {
    settings.showFps = e.target.checked;
    applySettings();
  });
  document.getElementById('setting-volume')?.addEventListener('input', (e) => {
    settings.volume = clamp(Number(e.target.value) / 100, 0, 1);
    applySettings();
  });
  document.getElementById('setting-music')?.addEventListener('input', (e) => {
    settings.musicVolume = clamp(Number(e.target.value) / 100, 0, 1);
    applySettings();
  });
  // Play a sample on release so the new level can be heard
  document.getElementById('setting-volume')?.addEventListener('change', () => sound.uiClick());
  document.getElementById('setting-mute')?.addEventListener('change', (e) => {
    settings.muted = e.target.checked;
    applySettings();
  });

  // Soft click for every lobby button; capture phase so handlers that stop propagation still get one
  document.getElementById('overlay')?.addEventListener('click', (e) => {
    if (e.target.closest('button, .lo-play-card')) sound.uiClick();
  }, true);
  document.getElementById('settings-reset-btn')?.addEventListener('click', () => {
    settings = { ...DEFAULT_SETTINGS };
    applySettings();
  });

  document.getElementById('chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    if (input && sendChatMessage(input.value)) input.value = '';
  });

  // In-game chat: Enter opens the box, Enter sends, Esc cancels
  const hudInput = document.getElementById('hud-chat-input');
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !controls.isLocked || controls.typing) return;
    e.preventDefault();
    openHudChat();
  });
  // Phones have no Enter or Esc key: tap the prompt to open, tap anywhere else to cancel
  if (TOUCH_MODE) {
    if (hudInput) hudInput.placeholder = 'Say something…';
    // One column under the minimap, so kills are listed below the chat instead of on top of it
    const killFeed = document.getElementById('kill-feed');
    if (killFeed) document.getElementById('hud-chat')?.append(killFeed);

    const hint = document.getElementById('hud-chat-hint');
    const open = () => { if (controls.isLocked) openHudChat(); };
    // Stops the mousedown that would follow, which casts a spell
    hint?.addEventListener('pointerdown', (e) => e.preventDefault());
    // Browsers send no click for a tap made while another finger is down, e.g. on the joystick
    hint?.addEventListener('touchend', (e) => {
      e.preventDefault(); // no click after this one
      const { clientX, clientY } = [...e.changedTouches].find((t) => hint.contains(t.target));
      if (hint.contains(document.elementFromPoint(clientX, clientY))) open();
    });
    hint?.addEventListener('click', open); // mouse or trackpad

    document.addEventListener('pointerdown', (e) => {
      if (!controls.typing || e.target.closest?.('#hud-chat-form')) return;
      // This tap only cancels: it mustn't also press the game button it landed on
      e.preventDefault();
      e.stopPropagation();
      closeHudChat();
    }, { capture: true });
  }
  hudInput?.addEventListener('keydown', (e) => {
    // Keep typed keys away from the game's movement, jump and scoreboard handlers
    e.stopPropagation();
    if (e.key === 'Escape') closeHudChat();
  });
  hudInput?.addEventListener('keyup', (e) => e.stopPropagation());
  document.getElementById('hud-chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const empty = !sanitizeChat(hudInput?.value);
    if (empty || sendChatMessage(hudInput?.value)) closeHudChat();
  });

  const log = document.getElementById('chat-log');
  if (log && !log.children.length) {
    const empty = document.createElement('div');
    empty.className = 'lo-chat-empty';
    empty.textContent = 'No messages yet.';
    log.appendChild(empty);
  }

  applySettings();
}

function setGuestMode(enabled) {
  isGuestMode = enabled;
  localStorage.setItem('wand-ops-guest-mode', enabled ? 'true' : 'false');
  if (enabled) {
    pendingLifetimeDelta = { ...EMPTY_LIFETIME_STATS };
    lifetimeStats = { ...EMPTY_LIFETIME_STATS };
  }
  updateLifetimeStatsUi();
}

function updateAuthUi(session) {
  const signInBtn = document.getElementById('auth-signin-btn');
  const signOutBtn = document.getElementById('auth-signout-btn');
  const userBadge = document.getElementById('auth-user-badge');
  const email = session?.user?.email || '';
  const showGuest = !session && isGuestMode;

  if (signInBtn) signInBtn.hidden = Boolean(session);
  if (signOutBtn) signOutBtn.hidden = !session;
  if (userBadge) {
    userBadge.hidden = !session && !showGuest;
    userBadge.textContent = session ? (email || 'Signed In') : 'Guest';
  }
}

async function setupFirebaseAuth() {
  const signInBtn = document.getElementById('auth-signin-btn');
  const signOutBtn = document.getElementById('auth-signout-btn');
  const closeBtn = document.getElementById('auth-close-btn');
  const backdrop = document.getElementById('auth-modal-backdrop');
  const googleBtn = document.getElementById('auth-google-btn');
  const guestBtn = document.getElementById('auth-guest-btn');

  // Startup should always land on the main menu. Auth stays opt-in.
  toggleAuthModal(false);

  try {
    firebaseServices = createFirebaseServices();
  } catch (error) {
    firebaseServices = null;
    if (signInBtn) signInBtn.title = "Sign-in isn't available right now";
  }

  signInBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAuthModal(true);
  });

  signOutBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    await Promise.all([flushLifetimeStats(), flushProfileSave()]);
    if (!firebaseServices) return;
    try {
      await signOut(firebaseServices.auth);
    } catch (error) {
      setAuthStatus(error.message, 'error');
      toggleAuthModal(true);
    }
  });

  closeBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeAuthModal();
  });
  backdrop?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeAuthModal();
  });
  googleBtn?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!firebaseServices) {
      setAuthStatus("Sign-in isn't available right now. You can still play as a guest.", 'error');
      return;
    }

    googleBtn.disabled = true;
    setAuthStatus('Opening Google sign-in...');

    try {
      const result = await signInWithPopup(firebaseServices.auth, firebaseServices.googleProvider);
      const session = result?.user ? { user: result.user } : null;
      if (session) {
        setGuestMode(false);
        updateAuthUi(session);
        closeAuthModal();
        await loadLifetimeStats(session);
      } else {
        closeAuthModal();
      }
      setAuthStatus('');
    } catch (error) {
      setAuthStatus(error.message || 'Google sign-in failed.', 'error');
    } finally {
      googleBtn.disabled = false;
    }
  });

  guestBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setGuestMode(true);
    updateAuthUi(null);
    closeAuthModal();
  });

  if (!firebaseServices) {
    updateAuthUi(null);
    updateLifetimeStatsUi();
    return;
  }

  const initialUser = firebaseServices.auth.currentUser;
  const initialSession = initialUser ? { user: initialUser } : null;
  if (initialSession) setGuestMode(false);
  updateAuthUi(initialSession);
  await loadLifetimeStats(initialSession);

  onAuthStateChanged(firebaseServices.auth, async (user) => {
    const session = user ? { user } : null;
    googleBtn.disabled = false;
    if (session) setGuestMode(false);
    updateAuthUi(session);
    await loadLifetimeStats(session);
    if (session) closeAuthModal();
  });
}

function updateWeaponStats(spell) {
  const stats = WEAPON_STATS[spell] || WEAPON_STATS.fire;
  const nameEl = document.getElementById('weapon-stats-name');
  if (nameEl) nameEl.textContent = stats.name;

  // Damage (per hit) and projectile speed are the real numbers; control and impact are descriptive
  const real = SPELL_CONFIG[spell] || SPELL_CONFIG.fire;
  const entries = [
    ['stat-damage', Math.round((real.damage / MAX_SPELL_HIT_DAMAGE) * 100)],
    ['stat-speed', Math.round((real.speed / MAX_PROJECTILE_SPEED) * 100)],
    ['stat-control', stats.control],
    ['stat-impact', stats.impact],
  ];

  entries.forEach(([id, value]) => {
    const bar = document.getElementById(id);
    if (bar) bar.style.width = `${value}%`;
  });

  const castEl = document.getElementById('weapon-stats-cast');
  if (castEl) castEl.textContent = `${real.damage} damage · ${real.cooldown}s cooldown`;
}

function syncSkinPicker(skinId) {
  document.querySelectorAll('.lo-skin-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.skin === skinId);
  });
}

function applyHomepageSkinPreview(skinId) {
  const skin = getSkinConfig(skinId);
  const avatar = document.querySelector('.lo-avatar-oval');
  const statusDot = document.querySelector('.lo-status-dot');

  if (avatar) {
    avatar.style.borderColor = hexToRgba(skin.accent, 0.35);
    avatar.style.boxShadow = `0 0 28px ${hexToRgba(skin.glow, 0.18)}`;
  }
  if (statusDot) {
    statusDot.style.background = `#${skin.accent.toString(16).padStart(6, '0')}`;
    statusDot.style.boxShadow = `0 0 10px ${hexToRgba(skin.glow, 0.85)}`;
  }
  if (previewModel?.userData?.bodyMat) applySkinToModel(previewModel.userData, skinId);
}

function setLocalSkin(skinId, shouldBroadcast = true) {
  const cleanSkin = sanitizeSkinId(skinId);
  if (!ownsSkin(cleanSkin)) return;
  localSkinId = cleanSkin;
  localPlayer.setSkin(localSkinId);
  applyFirstPersonWandSkin(firstPersonWand, localSkinId);
  playerSkins.set(localActorId, localSkinId);
  localStorage.setItem('wand-ops-player-skin', localSkinId);
  applyHomepageSkinPreview(localSkinId);
  syncSkinPicker(localSkinId);
  updateSkinSaveNote();
  if (shouldBroadcast && localActorId >= 0) {
    network.sendPlayerSkin(localActorId, localSkinId);
  }
}

function pickBotSkin() {
  const skins = Object.keys(PLAYER_SKINS);
  return skins[Math.floor(Math.random() * skins.length)];
}

function addBot(id, name, simulate, position = null, skinId = DEFAULT_SKIN_ID) {
  const player = new Player(scene, simulate, getSkinConfig(skinId).body);
  player.id = id;
  player.setName(name);
  player.setSkin(skinId);
  if (position) {
    player.position.copy(position);
  } else {
    const [sx, sz] = BOT_SPAWNS[BOT_IDS.indexOf(id)];
    player.position.set(sx, GROUND_Y, sz);
  }
  player.targetPosition.copy(player.position);
  player.group.position.copy(player.position);
  bots.set(id, { player, ai: simulate ? new SimpleBotController(player, colliders) : null, name, ult: 0, ultWait: 0 });
  ensureScoreEntry(id);
  playerNames.set(id, name);
  playerSkins.set(id, player.skinId);
  refreshScoreboard();
  ui.addKillEntry(`${name} joined the arena.`);
  updateDisplayedPlayerCount();
}

function removeBot(id) {
  const bot = bots.get(id);
  if (!bot) return;
  bot.player.remove();
  bots.delete(id);
  scores.delete(id);
  playerNames.delete(id);
  playerSkins.delete(id);
  refreshScoreboard();
  ui.addKillEntry(`${bot.name} left the arena.`);
  updateDisplayedPlayerCount();
}

function refreshBots() {
  if (localActorId < 0) return;
  const host = isBotHost();
  // Host hand-off: the new host takes over simulating the bots it was mirroring
  for (const bot of bots.values()) {
    if (host && !bot.ai) {
      bot.player.isLocal = true;
      bot.ai = new SimpleBotController(bot.player, colliders);
    } else if (!host && bot.ai) {
      bot.player.isLocal = false;
      bot.player.targetPosition.copy(bot.player.position);
      bot.ai = null;
    }
  }
  if (!host) return;
  if (isTeamMode(gameMode)) {
    fillTeamsWithBots();
    sendTeams();
    return;
  }
  const desired = getDesiredBotCount();
  BOT_IDS.forEach((id, i) => {
    if (i < desired && !bots.has(id)) addBot(id, pickBotGamerTag(), true, null, pickBotSkin());
    else if (i >= desired && bots.has(id)) removeBot(id);
  });
}

function sendBotState() {
  network.sendBotState([...bots].map(([id, { player, name }]) => [
    id,
    +player.position.x.toFixed(2),
    +player.position.y.toFixed(2),
    +player.position.z.toFixed(2),
    +player.rotation.toFixed(3),
    name,
    player.skinId,
  ]));
}

// Bots leave the local player alone while they're in the menu
function getNearestHuman(position) {
  let nearest = controls.isLocked && !localPlayer.isRespawning ? localPlayer : null;
  let best = nearest ? localPlayer.position.distanceToSquared(position) : Infinity;
  for (const player of remotePlayers.values()) {
    if (player.isRespawning) continue;
    const d = player.position.distanceToSquared(position);
    if (d < best) { best = d; nearest = player; }
  }
  return nearest;
}

// A bot's target: the nearest human in free-for-all; the nearest enemy, bots included, in team deathmatch
function getBotTarget(botId, position) {
  if (!isTeamMode(gameMode)) return getNearestHuman(position);
  let nearest = null;
  let best = Infinity;
  const consider = (id, player) => {
    if (player.isRespawning || !isEnemy(botId, id)) return;
    const d = player.position.distanceToSquared(position);
    if (d < best) { best = d; nearest = player; }
  };
  if (controls.isLocked) consider(localActorId, localPlayer);
  remotePlayers.forEach((player, id) => consider(id, player));
  bots.forEach((bot, id) => consider(id, bot.player));
  return nearest;
}

// Random pick among the 3 spawn points farthest from everyone else (enemies only in team deathmatch),
// so respawns are safe but not predictable
function pickSpawnPoint(self) {
  const others = [localPlayer, ...remotePlayers.values(), ...[...bots.values()].map((b) => b.player)]
    .filter((p) => p && p !== self && (!isTeamMode(gameMode) || self?.id == null || isEnemy(self.id, p.id)));
  const ranked = colliders.spawnPoints
    .map((pt) => {
      let nearest = Infinity;
      for (const o of others) nearest = Math.min(nearest, Math.hypot(o.position.x - pt[0], o.position.z - pt[1]));
      return { pt, nearest };
    })
    .sort((a, b) => b.nearest - a.nearest);
  return ranked[Math.floor(Math.random() * Math.min(3, ranked.length))].pt;
}

function getCombatTarget(id) {
  return remotePlayers.get(id) || bots.get(id)?.player || null;
}

// Players waiting out a respawn are left out, so spells pass straight through them
function getCombatTargets() {
  const targets = new Map();
  remotePlayers.forEach((player, id) => { if (!player.isRespawning) targets.set(id, player); });
  if (!localPlayer.isRespawning) targets.set(localActorId, localPlayer);
  bots.forEach((bot, id) => targets.set(id, bot.player));
  return targets;
}

function getSimulatedOwners() {
  const owners = new Set([localActorId]);
  bots.forEach((bot, id) => { if (bot.ai) owners.add(id); });
  return owners;
}

// Robe colour, or team colour in team deathmatch
function minimapColor(id, player) {
  const color = isTeamMode(gameMode) && teams.has(id) ? TEAMS[teams.get(id)].color : getSkinConfig(player.skinId).body;
  return `#${color.toString(16).padStart(6, '0')}`;
}

function getMinimapPlayers() {
  const players = [];
  if (localPlayer) {
    players.push({
      x: localPlayer.position.x,
      z: localPlayer.position.z,
      isLocal: true,
    });
  }

  remotePlayers.forEach((player, id) => {
    if (player.isRespawning) return;
    players.push({ x: player.position.x, z: player.position.z, color: minimapColor(id, player) });
  });

  // Drawn exactly like human players so the minimap doesn't give bots away
  bots.forEach(({ player }, id) => {
    players.push({ x: player.position.x, z: player.position.z, color: minimapColor(id, player) });
  });

  return players;
}

// Tracks kill streaks and multi-kills for everyone, and announces the ones worth shouting about
function recordStreak(killerId, victimId) {
  const ended = killStreaks.get(victimId) || 0;
  killStreaks.set(victimId, 0);
  const streak = (killStreaks.get(killerId) || 0) + 1;
  killStreaks.set(killerId, streak);

  if (ended >= 3 && victimId !== localActorId) {
    const who = killerId === localActorId ? 'You' : getPlayerLabel(killerId);
    ui.addKillEntry(`${who} ended ${getPlayerLabel(victimId)}'s ${ended}-kill streak!`, 'streak');
  }

  if (killerId !== localActorId) {
    if (STREAK_TITLES[streak]) ui.addKillEntry(`${getPlayerLabel(killerId)} is on a ${STREAK_TITLES[streak]}!`, 'streak');
    return;
  }

  const now = performance.now();
  localMultiKills = now - localLastKillAt <= MULTI_KILL_WINDOW_MS ? localMultiKills + 1 : 1;
  localLastKillAt = now;
  const multiTitle = localMultiKills >= 2 ? MULTI_KILL_TITLES[Math.min(localMultiKills, 4)] : '';
  const streakTitle = STREAK_TITLES[streak] || '';
  if (!multiTitle && !streakTitle) return;
  ui.showStreakCallout(multiTitle || streakTitle, multiTitle && streakTitle ? streakTitle : `${streak} kill streak`);
  sound.streak(Math.max(localMultiKills - 1, streakTitle ? Math.ceil(streak / 3) : 0));
}

// Every way the local player can go down ends here: the death screen covers the respawn wait
function handleLocalDeath(killerId = null, spell = null, verb = 'by') {
  const killer = killerId != null ? getCombatTarget(killerId) : null;
  ui.showDeathScreen({
    killer: killerId != null ? getPlayerLabel(killerId) : null,
    verb,
    spell,
    killerHp: killer?.health,
    streakEnded: killStreaks.get(localActorId) || 0,
  });
  killStreaks.set(localActorId, 0);
  localMultiKills = 0;
  lastHitOnMe = null;
  sound.death();

  // Freeze the view where you fell, still facing the way you were looking; updateCamera turns it to the killer
  killCam = killer ? {
    pos: camera.position.clone(),
    look: camera.position.clone().add(camera.getWorldDirection(new THREE.Vector3())),
    targetId: killerId,
  } : null;

  localPlayer.respawn(pickSpawnPoint(localPlayer));
  localPlayer.respawnTimer = RESPAWN_DELAY;
  _knockbackVel.set(0, 0, 0);
  playerVelocityY = 0;
  network.sendRespawn();
  ui.setHealth(localPlayer.health);
}

/** Tilts the view away from whoever just hit you, harder for bigger hits. */
function kickView(damage, attackerId) {
  if (reducedMotion?.matches || !controls.isLocked) return;
  const strength = clamp(damage / KICK_FULL_DAMAGE, 0.35, 1.2);
  let side = 0;
  let front = 1;
  const attacker = getCombatTarget(attackerId);
  if (attacker) {
    const dx = attacker.position.x - localPlayer.position.x;
    const dz = attacker.position.z - localPlayer.position.z;
    const dist = Math.hypot(dx, dz) || 1;
    side = (dx * Math.cos(cameraYaw) - dz * Math.sin(cameraYaw)) / dist;
    front = (-dx * Math.sin(cameraYaw) - dz * Math.cos(cameraYaw)) / dist;
  }
  // Head-on hits still need some roll to be felt; pick a side at random
  if (Math.abs(side) < 0.5) side = 0.5 * (Math.abs(side) > 0.1 ? Math.sign(side) : Math.random() < 0.5 ? -1 : 1);
  viewKick.targetRoll = clamp(viewKick.targetRoll + side * strength * KICK_ROLL, -KICK_ROLL * 1.2, KICK_ROLL * 1.2);
  viewKick.targetNod = clamp(viewKick.targetNod + front * strength * KICK_NOD, -KICK_NOD * 1.2, KICK_NOD * 1.2);
}

/** 1 right on top of an ultimate, down to 0 at ULT_FEEL_RANGE; 0 when you're not in the match. */
function ultCloseness(at) {
  if (!controls.isLocked) return 0;
  const p = localPlayer.position;
  return Math.max(0, 1 - Math.hypot(at.x - p.x, at.y - p.y, at.z - p.z) / ULT_FEEL_RANGE);
}

/**
 * How something at `at` sounds from where the camera is: quieter with distance, panned to its side, and
 * duller from behind. Null when it's out of `range` or you're not in the match.
 */
function hearFrom(at, range) {
  if (!controls.isLocked) return null;
  const dist = _toSound.subVectors(at, camera.position).length();
  if (!(dist < range)) return null; // also turns away positions that aren't numbers
  // Right next to you a sound has no clear side
  const sideness = Math.min(1, dist / 3) / (dist || 1);
  const pan = _toSound.dot(_hearAxis.setFromMatrixColumn(camera.matrixWorld, 0)) * sideness;
  const behind = Math.max(0, _toSound.dot(_hearAxis.setFromMatrixColumn(camera.matrixWorld, 2)) * sideness);
  return { level: (1 - dist / range) ** 1.4, pan: pan * 0.9, muffle: 0.45 * behind + 0.45 * (dist / range) };
}

/** Someone else's spell leaving their wand. */
function hearCast(at, spell) {
  const heard = hearFrom(at, CAST_HEAR_RANGE);
  if (heard) sound.at(heard, () => sound.cast(spell));
}

/** The thump of being hit, from the side it came from. */
function hearHurt(damage, attackerId) {
  const attacker = getCombatTarget(attackerId);
  const heard = attacker && hearFrom(attacker.position, Infinity);
  if (heard) sound.at({ level: 1, pan: heard.pan }, () => sound.hurt(damage));
  else sound.hurt(damage);
}

/** Footsteps of another wizard, worked out from how far they've moved. */
function hearSteps(id, player) {
  const p = player.position;
  const from = player.stepFrom ??= { x: p.x, z: p.z, walked: 0 };
  const moved = Math.hypot(p.x - from.x, p.z - from.z);
  from.x = p.x;
  from.z = p.z;
  if (player.isRespawning || moved > 2) from.walked = 0; // moved to a spawn point, not walking
  else from.walked += moved;
  if (from.walked < STRIDE) return;
  from.walked = 0;
  const heard = hearFrom(p, STEP_HEAR_RANGE);
  if (!heard || p.y - getGroundY(p.x, p.z, p.y) > 0.3) return; // in the air
  if (!isEnemy(localActorId, id)) heard.level *= 0.4; // teammates shouldn't cover the steps that matter
  sound.at(heard, () => sound.footstep());
}

function resetViewKick() {
  viewShake = ultPunch = castKick = 0;
  viewKick.roll = viewKick.nod = viewKick.targetRoll = viewKick.targetNod = 0;
}

function applyViewKick(delta) {
  const follow = 1 - Math.exp(-KICK_ATTACK * delta);
  const recover = Math.exp(-KICK_RECOVER * delta);
  viewKick.roll += (viewKick.targetRoll - viewKick.roll) * follow;
  viewKick.nod += (viewKick.targetNod - viewKick.nod) * follow;
  viewKick.targetRoll *= recover;
  viewKick.targetNod *= recover;
  // The scope magnifies everything, so a nod there is toned down to match
  camera.rotateX(viewKick.nod * (1 - 0.7 * aimBlend));
  camera.rotateZ(viewKick.roll);

  if (viewShake > 0) {
    const t = clock.elapsedTime;
    const amount = SHAKE_ANGLE * viewShake * viewShake * (1 - 0.7 * aimBlend);
    camera.rotateX(amount * 0.6 * Math.sin(t * 61));
    camera.rotateY(amount * 0.6 * Math.sin(t * 53 + 1.3));
    camera.rotateZ(amount * Math.sin(t * 47 + 2.1));
    viewShake = Math.max(0, viewShake - SHAKE_FADE * delta);
  }
  ultPunch = ultPunch < 0.005 ? 0 : ultPunch * Math.exp(-5 * delta);
  castKick = castKick < 0.005 ? 0 : castKick * Math.exp(-CAST_KICK_RECOVER * delta);
}

function refreshUltUi() {
  ui.setUlt(ultCharge, ULTIMATES[selectedSpell].name);
  touchUi?.setUlt(ultCharge);
}

// Bot host only: bots fill their meters by the same rules as players, just slower
function chargeBotUlt(botId, amount) {
  const bot = bots.get(botId);
  if (!bot?.ai || bot.ult >= 1 || !(amount > 0)) return;
  bot.ult = Math.min(1, bot.ult + amount * BOT_ULT_RATE);
  if (bot.ult >= 1) bot.ultWait = BOT_ULT_WAIT_MIN + Math.random() * (BOT_ULT_WAIT_MAX - BOT_ULT_WAIT_MIN);
}

function addUltCharge(amount) {
  if (ultCharge >= 1 || !(amount > 0)) return;
  ultCharge = Math.min(1, ultCharge + amount);
  if (ultCharge >= 1) sound.ultReady();
  refreshUltUi();
}

// The caster's client applies every hit it scores, from spells and ultimates alike
function applyLocalHit(targetId, damage, spell, dir = null, fromUlt = false) {
  network.sendHit(targetId, damage, spell, spell === 'air' ? dir : null, null, fromUlt);
  const target = getCombatTarget(targetId);
  if (!target) return;
  // Ultimates also put their effect on bots this client runs, so a Frost Nova really stops them
  if (fromUlt && bots.get(targetId)?.ai) target.applySpellEffect(spell);

  const dead = target.takeDamage(damage);
  chargeBotUlt(targetId, damage * ULT_CHARGE.perDamageTaken);
  ui.addDamageNumber(damage, 'dealt');
  queueLifetimeStats({ damage_dealt: damage });
  progressDailyQuests('damage_dealt', damage);
  // Ultimate damage doesn't refill the meter, or one ultimate could chain straight into the next
  if (!fromUlt) addUltCharge(damage * ULT_CHARGE.perDamage);
  if (!dead) {
    sound.hitConfirm(spell === 'freeze' ? 'ice' : spell);
    ui.showHitMarker();
    return;
  }
  sound.kill();
  ui.showHitMarker(true);
  ui.showKillConfirm(getPlayerLabel(targetId));
  if (!fromUlt) addUltCharge(ULT_CHARGE.perKill);

  // Only the simulating client moves a respawned body; mirrored copies just reset health
  if (target.isLocal) target.respawn(pickSpawnPoint(target));
  else target.health = 100;
  // Remote humans sit out the respawn wait; hide them now rather than when their respawn event lands
  if (remotePlayers.has(targetId)) target.respawnTimer = RESPAWN_DELAY;
  handleDefeat(localActorId, targetId, 'You', getPlayerLabel(targetId));
  network.sendKill(localActorId, targetId);
  const mine = scores.get(localActorId);
  if (mine) network.sendScoreUpdate(localActorId, mine.kills, mine.deaths);
}

function handleDefeat(killerId, victimId, killerLabel, victimLabel) {
  ensureScoreEntry(killerId).kills++;
  ensureScoreEntry(victimId).deaths++;
  recordStreak(killerId, victimId);
  scoreTeamKill(killerId, victimId);
  if (killerId === localActorId) queueLifetimeStats({ kills: 1 });
  if (killerId === localActorId) awardCoins(1);
  if (killerId === localActorId) progressDailyQuests('kills', 1);
  if (victimId === localActorId) queueLifetimeStats({ deaths: 1 });
  refreshScoreboard();
  updateLocalKDA();
  if (killerId === localActorId) {
    ui.addKillEntry(`You defeated ${victimLabel}!`);
  } else if (victimId === localActorId) {
    ui.addKillEntry(`${killerLabel} defeated you!`);
  }
}

// Runs on the bot host for hits landed by a bot's fireball or ultimate
function handleBotHit(botId, targetId, damage, spell, dir, fromUlt = false) {
  // Bots only fight each other in team deathmatch, and never their own team
  if ((isBotId(targetId) && !isTeamMode(gameMode)) || !isEnemy(botId, targetId)) return;
  network.sendHit(targetId, damage, spell, spell === 'air' ? dir : null, botId, fromUlt);
  // As with players, ultimate damage doesn't refill the meter
  const charge = (amount) => { if (!fromUlt) chargeBotUlt(botId, amount); };
  if (isBotId(targetId)) {
    const target = bots.get(targetId)?.player;
    if (!target) return;
    charge(damage * ULT_CHARGE.perDamage);
    chargeBotUlt(targetId, damage * ULT_CHARGE.perDamageTaken);
    if (fromUlt) target.applySpellEffect(spell);
    if (!target.takeDamage(damage)) return;
    target.respawn(pickSpawnPoint(target));
  } else if (targetId === localActorId) {
    if (localPlayer.isRespawning) return;
    const dead = localPlayer.takeDamage(damage);
    charge(damage * ULT_CHARGE.perDamage);
    if (spell === 'air' && dir) _knockbackVel.set(dir.x, 0, dir.z).normalize().multiplyScalar(30);
    hearHurt(damage, botId);
    ui.addDamageNumber(damage, 'taken');
    queueLifetimeStats({ damage_taken: damage });
    addUltCharge(damage * ULT_CHARGE.perDamageTaken);
    localPlayer.applySpellEffect(spell);
    lastHitOnMe = { id: botId, spell, at: performance.now() };
    ui.setHealth(localPlayer.health);
    if (!dead) {
      kickView(damage, botId);
      return;
    }
    handleLocalDeath(botId, spell);
  } else {
    const target = remotePlayers.get(targetId);
    if (!target || target.isRespawning) return;
    charge(damage * ULT_CHARGE.perDamage);
    if (!target.takeDamage(damage)) return;
    target.health = 100;
    target.respawnTimer = RESPAWN_DELAY;
  }
  charge(ULT_CHARGE.perKill);
  handleDefeat(botId, targetId, getPlayerLabel(botId), getPlayerLabel(targetId));
  network.sendKill(botId, targetId);
}

function handleRemoteHitDefeat(actorNr, spell) {
  handleLocalDeath(actorNr, spell);
  queueLifetimeStats({ deaths: 1 });
  ui.addKillEntry(`${getPlayerLabel(actorNr)} defeated you!`);
}

function init() {
  // Initialize Vercel Speed Insights
  injectSpeedInsights();

  const canvas = document.getElementById('game-canvas');
  const heroPreviewCanvas = document.getElementById('hero-preview-canvas');
  const playerNameInput = document.getElementById('player-name-input');
  const playCard = document.getElementById('lo-play-card');
  crosshairEl = document.getElementById('crosshair');
  scopeOverlayEl = document.getElementById('scope-overlay');
  const skinButtons = [...document.querySelectorAll('.lo-skin-btn')];
  let stoneMat;
  ({ scene, camera, renderer, colliders, stoneMat } = createScene(canvas));
  // Phone GPUs drive very dense screens; 1.5x keeps it sharp without halving the frame rate
  if (TOUCH_MODE) renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  scene.add(camera);
  settings = loadSettings();
  camera.fov = settings.fov;
  camera.updateProjectionMatrix();

  const storedName = localStorage.getItem('wand-ops-player-name');
  isGuestMode = localStorage.getItem('wand-ops-guest-mode') === 'true';
  const guestProfile = readGuestProfile();
  localPlayerName = sanitizePlayerName(storedName);
  ownedSkinIds = new Set(guestProfile.owned_skins);
  dailyQuestState = guestProfile.daily_quests;
  localSkinId = ownsSkin(guestProfile.selected_skin_id)
    ? guestProfile.selected_skin_id
    : DEFAULT_SKIN_ID;
  coinCount = readGuestCoins();
  playerNameInput.value = localPlayerName;

  controls = new Controls({ touch: TOUCH_MODE });
  ui = new UIManager();
  ui.setMinimapLayout(colliders);
  if (TOUCH_MODE) {
    document.body.classList.add('touch-controls');
    touchUi = attachTouchControls(controls, {
      onScores: (show) => (show ? ui.showScoreboard() : ui.hideScoreboard()),
      onPause: () => controls.exitLock(),
    });
  }
  fireballs = new FireballManager(scene);
  ultFx = new UltimateFx(scene, stoneMat, fireballs.particles, {
    // Far-off ultimates still carry, just quieter
    sound: (kind, at) => {
      const play = () => sound.ultimate(kind, 0.3 + 0.7 * ultCloseness(at));
      const heard = hearFrom(at, Infinity);
      if (heard) sound.at({ level: 1, pan: heard.pan }, play);
      else play();
    },
    shake: (at, strength) => {
      if (!reducedMotion?.matches) viewShake = Math.max(viewShake, strength * ultCloseness(at));
    },
    flash: (at, color, alpha) => ui.flashUltimate(color, alpha * ultCloseness(at) * (reducedMotion?.matches ? 0.4 : 1)),
  });
  // Three.js layers filter lights too, so the wand pass needs the scene's lights, the ultimates' one
  // included: if the two passes saw different lights, every material would be set up again each frame
  scene.traverse((obj) => { if (obj.isLight) obj.layers.enable(FIRST_PERSON_LAYER); });
  ultFx.prewarm(renderer, camera);
  toggleAuthModal(false);
  setupFirebaseAuth();
  setupTopBar();
  updateLifetimeStatsUi();
  updateCoinUi();
  renderDailyQuests();
  renderSkinShop();

  if (heroPreviewCanvas) {
    previewScene = new THREE.Scene();
    // Frames the whole model (about 2.6 tall from boots to hat tip) with room for the oval mask
    previewCamera = new THREE.PerspectiveCamera(28, 200 / 260, 0.1, 100);
    previewCamera.position.set(0, 1.0, 7.1);
    previewCamera.lookAt(0, 0.42, 0);

    previewRenderer = new THREE.WebGLRenderer({
      canvas: heroPreviewCanvas,
      alpha: true,
      antialias: true,
    });
    previewRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    previewRenderer.setClearColor(0x000000, 0);

    const keyLight = new THREE.DirectionalLight(0xf8eaff, 2.9);
    keyLight.position.set(2.8, 3.4, 4.4);
    previewScene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x74b9ff, 1.4);
    rimLight.position.set(-2.4, 2.2, -3.2);
    previewScene.add(rimLight);

    const fillLight = new THREE.AmbientLight(0xffffff, 1.65);
    previewScene.add(fillLight);

    const floorGlow = new THREE.Mesh(
      new THREE.CircleGeometry(1.35, 32),
      new THREE.MeshBasicMaterial({
        color: 0x6f5cff,
        transparent: true,
        opacity: 0.16,
      }),
    );
    floorGlow.rotation.x = -Math.PI / 2;
    floorGlow.position.set(0, -0.98, 0);
    previewScene.add(floorGlow);

    previewModel = createWizardModel(getSkinConfig(localSkinId).body, {
      includeNameTag: false,
    });
    previewModel.scale.setScalar(1.18);
    previewModel.position.set(0, -0.18, 0);
    previewModel.rotation.y = Math.PI - 0.58; // the model's front faces -Z; start three-quarters toward the camera
    previewScene.add(previewModel);
    updateHeroPreviewSize();
  }

  localPlayer = new Player(scene, true, getSkinConfig(localSkinId).body);
  localPlayer.respawn(pickSpawnPoint(localPlayer));
  localPlayer.setName(localPlayerName);
  localPlayer.setSkin(localSkinId);
  localPlayer.group.visible = false;
  firstPersonWand = createFirstPersonWand();
  // On a phone's narrow landscape view the wand would fill a big chunk of the screen
  if (TOUCH_MODE) firstPersonWand.scale.multiplyScalar(0.8);
  // Always drawn, just see-through between casts, so the first cast doesn't stop to set it up
  wandFlash = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeGlowTexture(), transparent: true, opacity: 0, depthWrite: false, depthTest: false }));
  wandFlash.position.z = -0.92;
  wandFlash.layers.set(FIRST_PERSON_LAYER);
  firstPersonWand.add(wandFlash);
  camera.add(firstPersonWand);
  applyFirstPersonWandSkin(firstPersonWand, localSkinId);
  applyHomepageSkinPreview(localSkinId);
  renderSkinShop();

  playerNameInput.addEventListener('click', (e) => e.stopPropagation());
  playerNameInput.addEventListener('keydown', (e) => e.stopPropagation());
  let nameSendTimer = null;
  playerNameInput.addEventListener('input', () => {
    // Cleaned for the game only: writing it back here would eat the space you're about to type after
    localPlayerName = sanitizePlayerName(playerNameInput.value);
    localStorage.setItem('wand-ops-player-name', localPlayerName);
    localPlayer.setName(localPlayerName);
    if (localActorId >= 0) {
      playerNames.set(localActorId, localPlayerName);
      refreshScoreboard();
      // Send once typing pauses rather than per keystroke, which would trip other players' rate limit
      clearTimeout(nameSendTimer);
      nameSendTimer = setTimeout(() => network.sendPlayerName(localActorId, localPlayerName), NAME_SEND_DELAY_MS);
    }
  });

  playerNameInput.addEventListener('change', () => {
    playerNameInput.value = localPlayerName;
  });

  skinButtons.forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const skinId = btn.dataset.skin;
      if (ownsSkin(skinId)) {
        setLocalSkin(skinId);
        renderSkinShop();
        await persistProfile();
        return;
      }
      await buySkin(skinId);
    });
  });

  document.querySelectorAll('.spell-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      selectedSpell = btn.dataset.spell;
      document.querySelectorAll('.spell-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      ui.setSpell(selectedSpell);
      touchUi?.setSpellIcon(SPELL_LABELS[selectedSpell].split(' ')[0]);
      refreshUltUi();
      updateWeaponStats(selectedSpell);
    });
  });
  ui.setSpell(selectedSpell);
  touchUi?.setSpellIcon(SPELL_LABELS[selectedSpell].split(' ')[0]);
  refreshUltUi();
  updateWeaponStats(selectedSpell);

  network = new NetworkManager({
    onConnected(actorNr) {
      localActorId = actorNr;
      localPlayer.id = actorNr;
      // New room (first join or a mode switch): start somewhere safe
      localPlayer.respawn(pickSpawnPoint(localPlayer));
      playerNames.set(actorNr, localPlayerName);
      playerSkins.set(actorNr, localSkinId);
      scores.set(actorNr, { kills: 0, deaths: 0, assists: 0 });
      updateLocalKDA();
      refreshBots();
      refreshScoreboard();
      network.sendPlayerName(actorNr, localPlayerName);
      network.sendPlayerSkin(actorNr, localSkinId);
    },

    onPlayerJoin(actorNr) {
      if (actorNr === localActorId) return;
      if (remotePlayers.has(actorNr)) return;
      const player = new Player(scene, false, remoteColor(actorNr));
      player.id = actorNr;
      player.setName(`Wizard ${actorNr}`);
      remotePlayers.set(actorNr, player);
      playerNames.set(actorNr, `Wizard ${actorNr}`);
      playerSkins.set(actorNr, DEFAULT_SKIN_ID);
      scores.set(actorNr, { kills: 0, deaths: 0, assists: 0 });
      refreshBots();
      updateDisplayedPlayerCount();
      refreshScoreboard();
      if (localActorId >= 0) {
        const mine = scores.get(localActorId);
        if (mine) network.sendScoreUpdate(localActorId, mine.kills, mine.deaths);
        network.sendPlayerName(localActorId, localPlayerName);
        network.sendPlayerSkin(localActorId, localSkinId);
      }
      if (isBotHost()) {
        sendBotState();
        sendAllPickups();
        bots.forEach((_, id) => {
          const s = scores.get(id);
          if (s) network.sendScoreUpdate(id, s.kills, s.deaths);
        });
      }
    },

    onPlayerLeave(actorNr) {
      const player = remotePlayers.get(actorNr);
      if (!player) return;
      player.remove();
      remotePlayers.delete(actorNr);
      scores.delete(actorNr);
      playerNames.delete(actorNr);
      playerSkins.delete(actorNr);
      refreshBots();
      updateDisplayedPlayerCount();
      refreshScoreboard();
    },

    onPosition(actorNr, data) {
      const p = remotePlayers.get(actorNr);
      if (p) {
        p.targetPosition.set(data.x, data.y, data.z);
        p.targetRotation = data.r;
      }
    },

    onFireball(actorNr, data) {
      const pos = new THREE.Vector3(data.px, data.py, data.pz);
      const dir = new THREE.Vector3(data.dx, data.dy, data.dz);
      fireballs.spawn(pos, dir, isBotId(data.o) ? data.o : actorNr, data.sp || 'fire');
      hearCast(pos, data.sp || 'fire');
    },

    onKill(sender, { killerId, victimId }) {
      if (!Number.isInteger(killerId) || !Number.isInteger(victimId) || killerId === victimId) return;
      // The killer reports a kill (the bot host for its bots); a victim may report its own burn-out
      if (!mayReportFor(sender, killerId) && victimId !== sender) return;
      if (victimId === localActorId) {
        // This client already showed the death when the hit landed
        ensureScoreEntry(killerId).kills++;
        ensureScoreEntry(victimId).deaths++;
        recordStreak(killerId, victimId);
        scoreTeamKill(killerId, victimId);
        refreshScoreboard();
      } else {
        handleDefeat(killerId, victimId, getPlayerLabel(killerId), getPlayerLabel(victimId));
      }
      // Only a burn-out reports a kill on our behalf; our other kills are counted when they land
      if (killerId === localActorId) {
        sound.kill();
        ui.showHitMarker(true);
        ui.showKillConfirm(getPlayerLabel(victimId));
        addUltCharge(ULT_CHARGE.perKill);
        const victim = remotePlayers.get(victimId);
        if (victim) victim.health = 100;
      }
      const bot = bots.get(victimId);
      if (bot) {
        if (bot.ai) bot.player.respawn(pickSpawnPoint(bot.player));
        else bot.player.health = 100;
      }
      refreshScoreboard();
      updateLocalKDA();
    },

    onUlt(actorNr, data) {
      const ult = ULTIMATES[data.k];
      if (!ult) return;
      lastUltAt.set(actorNr, performance.now());
      const ok = (v) => Number.isFinite(v) && Math.abs(v) < 200;
      const caster = isBotId(data.b) && runsBots(actorNr) ? data.b : actorNr;
      ui.addKillEntry(`${getPlayerLabel(caster)} unleashed ${ult.name}!`, 'streak');
      if (data.k === 'lightning') {
        const pts = Array.isArray(data.p) ? data.p : [];
        if (pts.length < 2 || pts.length > ult.maxTargets + 1) return;
        if (!pts.every((p) => Array.isArray(p) && p.length === 3 && p.every(ok))) return;
        ultFx.chain(pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
        return;
      }
      if (![data.x, data.y, data.z].every(ok)) return;
      const at = new THREE.Vector3(data.x, data.y, data.z);
      if (data.k === 'fire') {
        ultFx.meteor(at, ult.delay, ult.radius);
        return;
      }
      if (data.k === 'ice') ultFx.nova(at, ult.radius);
      else if (data.k === 'air') ultFx.cyclone(at, ult.radius);
      else if (data.k === 'earth') addStoneWall(stoneWallBox(at.x, at.z, data.a === 'x' ? 'x' : 'z'), at.y);
    },

    onChat(actorNr, { m }) {
      addChatMessage(actorNr, m);
    },

    onBotState(actorNr, { b }) {
      if (isBotHost() || !Array.isArray(b)) return;
      // Only the bot host (lowest-numbered player) may drive the bots
      for (const id of remotePlayers.keys()) if (id < actorNr) return;
      const seen = new Set();
      for (const [id, x, y, z, r, rawName, rawSkin] of b) {
        if (!isBotId(id)) continue;
        seen.add(id);
        const name = sanitizePlayerName(rawName);
        const skinId = sanitizeSkinId(rawSkin);
        let bot = bots.get(id);
        if (!bot) {
          addBot(id, name, false, new THREE.Vector3(x, y, z), skinId);
          bot = bots.get(id);
          applyTeamVisuals();
        } else if (bot.name !== name) {
          bot.name = name;
          bot.player.setName(name);
          playerNames.set(id, name);
          refreshScoreboard();
        }
        if (bot.player.skinId !== skinId) {
          bot.player.setSkin(skinId);
          playerSkins.set(id, skinId);
        }
        bot.player.targetPosition.set(x, y, z);
        bot.player.targetRotation = r;
      }
      for (const id of [...bots.keys()]) {
        if (!seen.has(id)) removeBot(id);
      }
    },

    onScoreUpdate(sender, { actorNr, kills, deaths }) {
      if (actorNr === localActorId || !mayReportFor(sender, actorNr)) return;
      const count = (v) => Number.isInteger(v) && v >= 0;
      if (!count(kills) || !count(deaths)) return;
      scores.set(actorNr, { kills, deaths, assists: scores.get(actorNr)?.assists ?? 0 });
      refreshScoreboard();
    },

    onPlayerName(sender, { actorNr, name }) {
      if (actorNr !== sender) return; // players may only rename themselves
      const cleanName = sanitizePlayerName(name);
      playerNames.set(actorNr, cleanName);
      const player = remotePlayers.get(actorNr);
      if (player) player.setName(cleanName);
      refreshScoreboard();
    },

    onPlayerSkin(sender, { actorNr, skinId }) {
      if (actorNr !== sender) return;
      const cleanSkin = sanitizeSkinId(skinId);
      playerSkins.set(actorNr, cleanSkin);
      const player = remotePlayers.get(actorNr);
      if (player) player.setSkin(cleanSkin);
    },

    onRespawn(actorNr) {
      const p = remotePlayers.get(actorNr);
      if (p) {
        p.health = 100;
        p.burnTimer = 0;
        p.slowTimer = 0;
        p.silenceTimer = 0;
        p.hitFlashTimer = 0;
        p.respawnTimer = RESPAWN_DELAY;
      }
    },

    // A slow connection got through after we'd given up and started solo play
    onSoloEnd() {
      clearRoomState();
    },

    onConnectionFailed(reason) {
      // Not shown in the lobby any more; keep the reason somewhere for debugging
      console.warn(`Multiplayer unavailable, playing solo: ${reason}`);
      clearRoomState(); // the connection may have dropped mid-match
      localActorId = 1;
      localPlayer.id = 1;
      playerNames.set(1, localPlayerName);
      playerSkins.set(1, localSkinId);
      ensureScoreEntry(localActorId);
      updateLocalKDA();
      refreshBots();
      refreshScoreboard();
    },

    onHit(actorNr, data) {
      // Team deathmatch has no friendly fire
      if (!isEnemy(isBotId(data.by) ? data.by : actorNr, data.targetId)) return;
      const ultHit = data.u === 1 && performance.now() - (lastUltAt.get(actorNr) ?? -Infinity) < ULT_HIT_WINDOW_MS;
      const spellCap = SPELL_CONFIG[data.sp]?.damage ?? MAX_SPELL_HIT_DAMAGE; // each wand's own damage, not the strongest's
      const damage = clamp(Number(data.damage) || 0, 0, ultHit ? ULT_MAX_DAMAGE : spellCap);
      // Only a genuine ultimate hit may freeze; anything else claiming to counts as plain ice
      const effect = data.sp === 'freeze' && !ultHit ? 'ice' : (data.sp || 'fire');
      if (data.targetId === localActorId) {
        // A hit already in flight when we went down shouldn't kill us twice
        if (localPlayer.isRespawning) return;
        const dead = localPlayer.takeDamage(damage);
        hearHurt(damage, isBotId(data.by) ? data.by : actorNr);
        ui.addDamageNumber(damage, 'taken');
        queueLifetimeStats({ damage_taken: damage });
        addUltCharge(damage * ULT_CHARGE.perDamageTaken);
        localPlayer.applySpellEffect(effect);
        lastHitOnMe = { id: isBotId(data.by) ? data.by : actorNr, spell: effect, at: performance.now() };

        if (data.sp === 'air' && Number.isFinite(data.kx) && Number.isFinite(data.kz)) {
          _knockbackVel.set(data.kx, 0, data.kz).normalize().multiplyScalar(30);
        }

        ui.setHealth(localPlayer.health);
        const attackerId = isBotId(data.by) ? data.by : actorNr;
        if (dead) handleRemoteHitDefeat(attackerId, effect);
        else kickView(damage, attackerId);
      } else {
        const target = getCombatTarget(data.targetId);
        if (target && !target.isRespawning) {
          if (ultHit && bots.get(data.targetId)?.ai) target.applySpellEffect(effect);
          target.takeDamage(damage);
          chargeBotUlt(data.targetId, damage * ULT_CHARGE.perDamageTaken);
          if (actorNr === localActorId) ui.addDamageNumber(damage, 'dealt');
        }
      }
    },

    // Team deathmatch: the bot host's teams and scores replace ours
    onTeams(sender, { t, s }) {
      if (!isTeamMode(gameMode) || isBotHost() || !runsBots(sender) || !Array.isArray(t)) return;
      teams.clear();
      for (const entry of t) {
        if (Array.isArray(entry) && Number.isInteger(entry[0]) && (entry[1] === 0 || entry[1] === 1)) teams.set(entry[0], entry[1]);
      }
      if (!roundOver && Array.isArray(s) && s.length === 2 && s.every((v) => Number.isInteger(v) && v >= 0 && v <= modeGoal(gameMode))) {
        teamScores = [s[0], s[1]];
      }
      applyTeamVisuals();
      refreshScoreboard();
      updateTeamHud();
    },

    onRoundEnd(sender, { w }) {
      if (!isTeamMode(gameMode) || !runsBots(sender) || (w !== 0 && w !== 1)) return;
      startRoundBreak(w);
    },

    // Potions: the bot host announces spawns and who got each one; anyone may ask to claim one
    onPickup(sender, data) {
      if (!data) return;
      if (data.k === 's' && runsBots(sender)) {
        if (isValidPickup(data.i, data.t, data.x, data.z, data.y) && pickups.size < PICKUP_MAX + 2) addPickup(data.i, data.t, data.x, data.z, data.y);
      } else if (data.k === 'a' && runsBots(sender) && Array.isArray(data.l)) {
        data.l.slice(0, PICKUP_MAX + 2).forEach((e) => {
          if (Array.isArray(e) && isValidPickup(e[0], e[1], e[2], e[3], e[4])) addPickup(e[0], e[1], e[2], e[3], e[4]);
        });
      } else if (data.k === 'c' && isBotHost()) {
        // First claim wins; the claimant must be standing near it (as we see them)
        const pickup = pickups.get(data.i);
        const claimant = remotePlayers.get(sender);
        if (!pickup || !claimant || claimant.isRespawning) return;
        const near = Math.hypot(claimant.position.x - pickup.x, claimant.position.z - pickup.z) <= PICKUP_RADIUS + 4
          && Math.abs(claimant.position.y - pickup.y) <= 3;
        if (near) hostResolvePickup(pickup.id, sender, data.h);
      } else if (data.k === 't' && runsBots(sender) && !isBotHost()) {
        const winner = Number(data.w);
        if (Number.isInteger(winner)) resolvePickup(data.i, winner, Number(data.h) || 0);
      }
    },

    // Control point: the bot host's capture bar and points replace ours
    onControlPoint(sender, { c, p, x }) {
      if (gameMode !== 'cp' || roundOver || isBotHost() || !runsBots(sender)) return;
      const goal = modeGoal('cp');
      if (!Number.isFinite(c) || !Array.isArray(p) || p.length !== 2
        || !p.every((v) => Number.isFinite(v) && v >= 0 && v <= goal + 1)) return;
      controlPoint.control = clamp(c, -1, 1);
      controlPoint.points = [p[0], p[1]];
      controlPoint.contested = x === 1;
      teamScores = controlPoint.points.map((v) => Math.min(goal, Math.floor(v)));
      updateTeamHud();
    },
  }, GAME_MODES[gameMode].room, GAME_MODES[gameMode].maxPlayers);

  network.connect();

  const footerVersion = document.getElementById('footer-version');
  if (footerVersion) footerVersion.textContent = `V${APP_VERSION}`;
  renderWizardNews();
  applySeasonalLogo();

  const footerCopy = document.getElementById('footer-copy');
  if (footerCopy) footerCopy.textContent = `© ${new Date().getFullYear()} Blue Wizard Digital`;

  ui.showOverlay(true);
  ui.setHealth(100);
  updateDisplayedPlayerCount();
  ui.setKDA(0, 0, 0);
  refreshScoreboard();

  playCard.addEventListener('click', (e) => {
    e.stopPropagation();
    controls.requestLock();
  });
  document.querySelectorAll('.lo-mode-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setGameMode(btn.dataset.mode);
    });
    btn.addEventListener('pointerenter', () => showModeRule(btn.dataset.mode));
    btn.addEventListener('pointerleave', () => showModeRule());
    btn.addEventListener('focus', () => showModeRule(btn.dataset.mode));
    btn.addEventListener('blur', () => showModeRule());
  });
  renderModeToggle();
  updateTeamHud();

  // Show the controls card for the first few seconds of each match; Tab brings the strip back later
  const controlsCard = document.getElementById('controls-card');
  let controlsCardShown = false;
  let controlsCardTimer = 0;
  const hideControlsCard = () => {
    clearTimeout(controlsCardTimer);
    controlsCard?.classList.remove('is-visible');
  };

  controls.onLockChange = (locked) => {
    if (locked) {
      ui.showOverlay(false);
      if (controlsCard && !controlsCardShown) {
        controlsCardShown = true;
        controlsCard.classList.add('is-visible');
        controlsCardTimer = setTimeout(hideControlsCard, 9000);
      }
    } else {
      ui.showOverlay(true);
      ui.hideScoreboard();
      closeHudChat();
    }
  };

  document.addEventListener('keydown', (e) => {
    if (e.code === 'Tab') {
      // Only claim Tab in-game, so it still moves focus between lobby fields
      if (!controls.isLocked) return;
      e.preventDefault();
      hideControlsCard();
      ui.showScoreboard();
    }
  });

  document.addEventListener('keyup', (e) => {
    if (e.code === 'Tab') ui.hideScoreboard();
  });
  // A missed keyup (e.g. alt-tabbing away) would otherwise leave the scoreboard stuck open
  window.addEventListener('blur', () => ui.hideScoreboard());

  window.addEventListener('resize', updateHeroPreviewSize);

  clock.start();
  loop();
}

function getGroundY(x, z, currentY) {
  return groundYAt(x, z, currentY, colliders);
}

let _fpsFrames = 0, _fpsAccum = 0;

function loop() {
  requestAnimationFrame(loop);
  const delta = Math.min(clock.getDelta(), 0.05);
  _fpsFrames++;
  _fpsAccum += delta;
  if (_fpsAccum >= 0.5) {
    const fpsEl = document.getElementById('fps-counter');
    if (fpsEl) fpsEl.textContent = `${Math.round(_fpsFrames / _fpsAccum)} FPS`;
    _fpsFrames = 0;
    _fpsAccum = 0;
  }
  update(delta);
  updateCamera(delta);
  if (ui && colliders) ui.renderMinimap(getMinimapPlayers(), colliders.arenaSize, localPlayer?.rotation || 0, getControlPointMarker(), getPickupMarkers());
  renderer.render(scene, camera);
  renderFirstPersonPass();
  renderHeroPreview(delta);
}

function renderFirstPersonPass() {
  // A color background forces a full clear on render, which would wipe the world pass
  const background = scene.background;
  scene.background = null;
  renderer.autoClear = false;
  renderer.clearDepth();
  camera.layers.set(FIRST_PERSON_LAYER);
  renderer.render(scene, camera);
  camera.layers.set(0);
  renderer.autoClear = true;
  scene.background = background;
}

function update(delta) {
  aimBlend = THREE.MathUtils.lerp(aimBlend, controls.isAiming ? 1 : 0, 1 - Math.exp(-delta * 14));
  if (localActorId < 0) return;
  if (controls.isLocked) updateLocalPlayer(delta);
  // Keeps running in the menu so a bot host doesn't freeze the bots for everyone else
  updateWorld(delta);
}

function updateLocalPlayer(delta) {
  const { dx, dy } = controls.consumeMouseDelta();
  // The kill cam owns the view; mouse movement then is dropped so you respawn facing where you were
  if (!killCam) {
    const sens = MOUSE_SENS * (TOUCH_MODE ? settings.lookSensitivity : settings.sensitivity);
    cameraYaw -= dx * sens;
    cameraPitch = clamp(cameraPitch - dy * sens, PITCH_MIN, PITCH_MAX);
  }

  localPlayer.rotation = cameraYaw;

  // On the death screen you can't move or cast (and can only look around if there's no kill cam)
  if (localPlayer.isRespawning) {
    controls.consumeClick();
    controls.consumeJump();
    controls.consumeUlt();
    castBuffer = jumpBuffer = 0;
    return;
  }

  _moveDir.set(0, 0, 0);
  if (controls.isDown('KeyW') || controls.isDown('ArrowUp')) _moveDir.z -= 1;
  if (controls.isDown('KeyS') || controls.isDown('ArrowDown')) _moveDir.z += 1;
  if (controls.isDown('KeyA') || controls.isDown('ArrowLeft')) _moveDir.x -= 1;
  if (controls.isDown('KeyD') || controls.isDown('ArrowRight')) _moveDir.x += 1;
  // The touch joystick is analog: a half push walks at half speed
  let moveScale = 1;
  if (_moveDir.lengthSq() === 0 && (controls.stick.x || controls.stick.y)) {
    _moveDir.set(controls.stick.x, 0, controls.stick.y);
    moveScale = Math.min(1, _moveDir.length());
  }

  // Walking and knockback share one displacement, applied in collision-checked sub-steps so a
  // fast frame or an air-spell shove can't carry the player through a thin wall
  _stepDelta.set(0, 0, 0);
  // Frozen by a Frost Nova: rooted in place (knockback still carries you)
  if (_moveDir.lengthSq() > 0 && localPlayer.freezeTimer <= 0) {
    _moveDir.normalize().applyAxisAngle(_yAxis, cameraYaw);
    const speed = localPlayer.slowTimer > 0 ? MOVE_SPEED * SLOW_FACTOR : MOVE_SPEED;
    _stepDelta.addScaledVector(_moveDir, speed * moveScale * delta);
  }
  if (_knockbackVel.lengthSq() > 0.01) {
    _stepDelta.addScaledVector(_knockbackVel, delta);
    _knockbackVel.multiplyScalar(Math.max(0, 1 - delta * 7));
  }
  const fromX = localPlayer.position.x;
  const fromZ = localPlayer.position.z;
  moveWithCollisions(localPlayer.position, _stepDelta, colliders);

  // Pressing jump just before you land still jumps, as you touch down
  jumpBuffer = controls.consumeJump() ? INPUT_BUFFER : Math.max(0, jumpBuffer - delta);
  if (jumpBuffer > 0 && isGrounded && localPlayer.groundedTimer <= 0 && localPlayer.freezeTimer <= 0) {
    jumpBuffer = 0;
    playerVelocityY = JUMP_VELOCITY;
    isGrounded = false;
    sound.jump();
  }
  playerVelocityY -= GRAVITY * delta;
  localPlayer.position.y += playerVelocityY * delta;
  const groundY = getGroundY(localPlayer.position.x, localPlayer.position.z, localPlayer.position.y);
  if (localPlayer.position.y <= groundY) {
    const fallSpeed = -playerVelocityY;
    localPlayer.position.y = groundY;
    playerVelocityY = 0;
    isGrounded = true;
    if (fallSpeed > LAND_SPEED_MIN) {
      sound.land(clamp((fallSpeed - LAND_SPEED_MIN) / (LAND_SPEED_MAX - LAND_SPEED_MIN), 0, 1));
      walked = 0;
    }
    // Measured from where you really got to, so walking into a wall is silent
    if (_moveDir.lengthSq() > 0) walked += Math.hypot(localPlayer.position.x - fromX, localPlayer.position.z - fromZ);
    if (walked >= STRIDE) {
      walked = 0;
      sound.footstep(0.3);
    }
  }

  ui.setEffect(
    localPlayer.freezeTimer > 0 ? 'freeze'
      : localPlayer.burnTimer > 0 ? 'burn'
      : localPlayer.slowTimer > 0 ? 'slow'
        : localPlayer.silenceTimer > 0 ? 'silence'
          : localPlayer.groundedTimer > 0 ? 'ground'
            : null
  );

  shootTimer -= delta;
  castBuffer = controls.consumeClick() ? INPUT_BUFFER : Math.max(0, castBuffer - delta);
  if ((controls.fireHeld || castBuffer > 0) && shootTimer <= 0 && localPlayer.silenceTimer <= 0) {
    castBuffer = 0;
    shootTimer = castCooldown(selectedSpell);
    castFireball();
  }
  if (controls.consumeUlt()) castUltimate();
}

// Runs in the menu too, so pausing can't put the fire out
function updateBurn(delta) {
  if (localPlayer.burnTimer <= 0 || localPlayer.isRespawning) return;
  const dead = localPlayer.takeDamage(localPlayer.burnDps * delta);
  ui.setHealth(localPlayer.health);
  if (!dead) return;
  const burner = lastHitOnMe?.spell === 'fire' && performance.now() - lastHitOnMe.at < 6000 ? lastHitOnMe.id : null;
  handleLocalDeath(burner, burner != null ? 'fire' : null, 'Burned by');
  // Only this client saw the burn finish, so it reports the kill for the burner
  if (burner != null) {
    handleDefeat(burner, localActorId, getPlayerLabel(burner), getPlayerLabel(localActorId));
    network.sendKill(burner, localActorId);
  } else {
    ensureScoreEntry(localActorId).deaths++;
    queueLifetimeStats({ deaths: 1 });
    refreshScoreboard();
    updateLocalKDA();
  }
  const mine = scores.get(localActorId);
  if (mine) network.sendScoreUpdate(localActorId, mine.kills, mine.deaths);
}

function updateWorld(delta) {
  updatePickups(delta);
  updateControlPoint(delta);
  sound.updateHeartbeat(localPlayer.health, controls.isLocked);
  updateBurn(delta);
  bots.forEach((bot, id) => {
    if (!bot.ai) return;
    const target = getBotTarget(id, bot.player.position);
    bot.ai.anchor = gameMode === 'cp' && !roundOver ? CONTROL_POINT : null;
    bot.ai.anchorVia = bot.ai.anchor ? controlPointWaypoint(bot.player.position.x, bot.player.position.z) : null;
    const botShot = bot.ai.update(delta, target);
    if (bot.ult >= 1 && target) updateBotUlt(id, bot, target, delta);
    if (!botShot) return;
    fireballs.spawn(botShot.position, botShot.direction, id, botShot.spell);
    hearCast(botShot.position, botShot.spell);
    network.sendFireball(botShot.position, botShot.direction, botShot.spell, id);
  });

  const wasRespawning = localPlayer.isRespawning;
  localPlayer.update(delta);
  if (wasRespawning && !localPlayer.isRespawning && controls.isLocked) sound.respawn();
  ui.updateDeathScreen(localPlayer.respawnTimer);
  ultFx.update(delta);
  bots.forEach((bot, id) => { bot.player.update(delta); hearSteps(id, bot.player); });
  remotePlayers.forEach((p, id) => { p.update(delta); hearSteps(id, p); });

  fireballs.viewerId = localActorId;
  fireballs.update(delta, getCombatTargets(), getSimulatedOwners(), (ownerId, targetId, damage, spell, dir) => {
    if (ownerId === localActorId) {
      applyLocalHit(targetId, damage, spell, dir);
      return;
    }

    if (isBotId(ownerId)) handleBotHit(ownerId, targetId, damage, spell, dir);
  }, colliders, isEnemy);

  netTimer += delta;
  if (netTimer >= NET_TICK) {
    netTimer = 0;
    network.sendPosition(localPlayer.position, localPlayer.rotation);
    // Sent even when empty so mirrors drop bots once the lobby fills up
    if (remotePlayers.size && isBotHost()) sendBotState();
    updateDisplayedPlayerCount();
  }

  // Corrects any drift in everyone's team scores, and catches players who missed an update
  teamSyncTimer += delta;
  if (teamSyncTimer >= TEAM_SYNC_INTERVAL) {
    teamSyncTimer = 0;
    if (remotePlayers.size) sendTeams();
  }
}

// ── Ultimates ──────────────────────────────────────────────────────────────
const _ultFwd = new THREE.Vector3();
const _ultEye = new THREE.Vector3();
const _ultTmp = new THREE.Vector3();

function aimDirection(out) {
  return out.set(
    -Math.sin(cameraYaw) * Math.cos(cameraPitch),
    Math.sin(cameraPitch),
    -Math.cos(cameraYaw) * Math.cos(cameraPitch)
  );
}

// Floor surface under (x, z) for something at height y: overhead ledges like the gate arch don't count
function floorBelow(x, z, y) {
  return getGroundY(x, z, y + GROUND_Y) - GROUND_Y;
}

function lineOfSight(a, b) {
  const steps = Math.ceil(a.distanceTo(b) / 0.5);
  for (let i = 1; i < steps; i++) {
    if (pointInSolid(_ultTmp.lerpVectors(a, b, i / steps), colliders)) return false;
  }
  return true;
}

const chestOf = (player) => player.position.clone().setY(player.position.y + 0.6);

// Everyone your ultimate can hit: the match minus you, or the other team (respawning players are already left out)
function ultTargets() {
  const targets = getCombatTargets();
  for (const id of targets.keys()) if (!isEnemy(localActorId, id)) targets.delete(id);
  return targets;
}

// Where the meteor lands: march along the aim ray until it meets a floor, a wall or a tree
function meteorPoint(range) {
  const p = new THREE.Vector3();
  for (let d = 0.5; d <= range; d += 0.5) {
    p.copy(_ultEye).addScaledVector(_ultFwd, d);
    if (Math.abs(p.x) > colliders.arenaSize || Math.abs(p.z) > colliders.arenaSize) break;
    if (pointInSolid(p, colliders) || p.y <= floorBelow(p.x, p.z, p.y)) break;
  }
  p.x = clamp(p.x, -colliders.arenaSize + 1, colliders.arenaSize - 1);
  p.z = clamp(p.z, -colliders.arenaSize + 1, colliders.arenaSize - 1);
  return p.setY(floorBelow(p.x, p.z, p.y + 0.5));
}

// The enemy nearest your crosshair in sight, then up to two more, each jumping from the last
function chainTargets(ult) {
  const pool = ultTargets();
  const hits = [];
  let best = null;
  let bestDot = ult.cone;
  for (const [id, player] of pool) {
    const chest = chestOf(player);
    const to = chest.clone().sub(_ultEye);
    const dist = to.length();
    if (dist > ult.range) continue;
    const dot = to.divideScalar(dist).dot(_ultFwd);
    if (dot > bestDot && lineOfSight(_ultEye, chest)) { best = { id, at: chest }; bestDot = dot; }
  }
  if (!best) return hits;
  hits.push(best);
  pool.delete(best.id);
  return extendChain(hits, pool, ult);
}

// Each jump goes to the nearest enemy left in the pool that the last one can see
function extendChain(hits, pool, ult) {
  while (hits.length < ult.maxTargets) {
    const from = hits[hits.length - 1].at;
    let next = null;
    let nextDist = ult.jump;
    for (const [id, player] of pool) {
      const chest = chestOf(player);
      const dist = chest.distanceTo(from);
      if (dist < nextDist && lineOfSight(from, chest)) { next = { id, at: chest }; nextDist = dist; }
    }
    if (!next) break;
    hits.push(next);
    pool.delete(next.id);
  }
  return hits;
}

// A wall across your line of sight, snapped to the arena's grid so it lines up with the castle
function stoneWallBox(cx, cz, axis) {
  const { width, depth } = ULTIMATES.earth;
  const [w, d] = axis === 'x' ? [width, depth] : [depth, width];
  return { xMin: cx - w / 2, xMax: cx + w / 2, zMin: cz - d / 2, zMax: cz + d / 2 };
}

function addStoneWall(box, floorY) {
  const { height, duration } = ULTIMATES.earth;
  box.maxY = floorY + height;
  box.stoneWall = true; // lets clearRoomState find it
  const remove = () => {
    const i = colliders.boxes.indexOf(box);
    if (i >= 0) colliders.boxes.splice(i, 1);
  };
  // Solid only while it stands fully raised, so what blocks you matches what you see
  ultFx.wall(box, floorY, height, duration, {
    onRisen: () => colliders.boxes.push(box),
    onSinking: remove,
    onEnd: remove,
  });
}

function castUltimate() {
  if (ultCharge < 1 || localPlayer.isRespawning || localPlayer.silenceTimer > 0) return;
  const spell = selectedSpell;
  const ult = ULTIMATES[spell];
  const me = localPlayer.position;
  aimDirection(_ultFwd);
  _ultEye.set(me.x, me.y + EYE_HEIGHT, me.z);
  const round = (v) => +v.toFixed(2);
  let payload;
  // Hits land after the cast event goes out: receivers only accept ultimate-sized hits from a
  // player whose ultimate they've just seen
  let strike = () => {};

  if (spell === 'fire') {
    const point = meteorPoint(ult.range);
    ultFx.meteor(point, ult.delay, ult.radius, () => {
      for (const [id, player] of ultTargets()) {
        const dx = player.position.x - point.x;
        const dz = player.position.z - point.z;
        if (dx * dx + dz * dz <= ult.radius ** 2 && Math.abs(player.position.y - point.y) < 4) {
          applyLocalHit(id, ult.damage, 'fire', null, true);
        }
      }
    });
    payload = { k: spell, x: round(point.x), y: round(point.y), z: round(point.z) };
  } else if (spell === 'ice') {
    strike = () => {
      for (const [id, player] of ultTargets()) {
        if (player.position.distanceTo(me) <= ult.radius) applyLocalHit(id, ult.damage, 'freeze', null, true);
      }
    };
    ultFx.nova(me, ult.radius);
    payload = { k: spell, x: round(me.x), y: round(me.y), z: round(me.z) };
  } else if (spell === 'lightning') {
    const hits = chainTargets(ult);
    if (!hits.length) {
      ui.flashUltMessage('No target in sight');
      return;
    }
    // From the wand tip (ahead, a little right and down), not the camera, so the first stretch isn't a blur
    const start = _ultEye.clone().addScaledVector(_ultFwd, 1.6)
      .add(new THREE.Vector3(Math.cos(cameraYaw) * 0.3, -0.35, -Math.sin(cameraYaw) * 0.3));
    strike = () => {
      for (const hit of hits) applyLocalHit(hit.id, ult.damage, 'lightning', null, true);
    };
    const points = [start, ...hits.map((h) => h.at)];
    ultFx.chain(points);
    payload = { k: spell, p: points.map((v) => [round(v.x), round(v.y), round(v.z)]) };
  } else if (spell === 'air') {
    // Grounded (Earth) keeps you down: the blast still goes off, you just don't take off
    if (localPlayer.groundedTimer <= 0) {
      playerVelocityY = ult.launch;
      isGrounded = false;
    }
    strike = () => {
      for (const [id, player] of ultTargets()) {
        if (player.position.distanceTo(me) > ult.radius) continue;
        const away = player.position.clone().sub(me).setY(0);
        if (away.lengthSq() < 0.01) away.set(_ultFwd.x, 0, _ultFwd.z);
        applyLocalHit(id, ult.damage, 'air', away.normalize(), true);
      }
    };
    ultFx.cyclone(me, ult.radius);
    payload = { k: spell, x: round(me.x), y: round(me.y), z: round(me.z) };
  } else {
    // Wall faces you: aiming mostly along z means it spans x, and vice versa
    const axis = Math.abs(_ultFwd.z) >= Math.abs(_ultFwd.x) ? 'x' : 'z';
    const flat = _ultTmp.set(_ultFwd.x, 0, _ultFwd.z).normalize();
    const cx = clamp(me.x + flat.x * ult.distance, -colliders.arenaSize + 1, colliders.arenaSize - 1);
    const cz = clamp(me.z + flat.z * ult.distance, -colliders.arenaSize + 1, colliders.arenaSize - 1);
    const floorY = getGroundY(cx, cz, me.y) - GROUND_Y;
    addStoneWall(stoneWallBox(cx, cz, axis), floorY);
    payload = { k: spell, x: round(cx), y: round(floorY), z: round(cz), a: axis };
  }

  ultCharge = 0;
  refreshUltUi();
  network.sendUlt(payload);
  strike();
  if (!reducedMotion?.matches) ultPunch = 1;
  ui.showUltimateBanner(ult.icon, ult.name, spell);
  ui.addKillEntry(`You unleashed ${ult.name}!`, 'streak');
}

// What a bot's ultimate can hit: humans in free-for-all, the other team (bots too) in team deathmatch
function botUltTargets(botId) {
  const targets = getCombatTargets();
  for (const id of targets.keys()) {
    if ((isBotId(id) && !isTeamMode(gameMode)) || !isEnemy(botId, id)) targets.delete(id);
  }
  return targets;
}

function updateBotUlt(botId, bot, target, delta) {
  bot.ultWait -= delta;
  if (bot.ultWait > 0 || bot.player.silenceTimer > 0 || bot.player.freezeTimer > 0) return;
  // Nothing suits the fight right now (out of range or out of sight): look again shortly
  if (!castBotUltimate(botId, bot, target)) bot.ultWait = 0.5;
}

// Bot host only. Picks the ultimate that fits the fight: a blast when you're close, lightning or a
// meteor when you're in sight further out. Bots never cast Stone Wall. Returns false if nothing fits.
function castBotUltimate(botId, bot, target) {
  const me = bot.player.position;
  const eye = new THREE.Vector3(me.x, me.y + EYE_HEIGHT, me.z);
  const chest = chestOf(target);
  const dist = eye.distanceTo(chest);
  const seen = lineOfSight(eye, chest);
  const coin = Math.random() < 0.5;
  const spell = dist <= ULTIMATES.ice.radius * 0.8 ? (coin ? 'ice' : 'air')
    : seen && dist <= ULTIMATES.lightning.range ? (coin ? 'lightning' : 'fire')
      : seen && dist <= ULTIMATES.fire.range ? 'fire'
        : null;
  if (!spell) return false;

  const ult = ULTIMATES[spell];
  const hit = (id, damage, sp, dir = null) => handleBotHit(botId, id, damage, sp, dir, true);
  const round = (v) => +v.toFixed(2);
  let payload;
  let strike = () => {};

  if (spell === 'fire') {
    // Dropped where you stand: the warning ring gives you a second to get clear
    const t = target.position;
    const point = new THREE.Vector3(t.x, floorBelow(t.x, t.z, t.y), t.z);
    ultFx.meteor(point, ult.delay, ult.radius, () => {
      for (const [id, player] of botUltTargets(botId)) {
        const dx = player.position.x - point.x;
        const dz = player.position.z - point.z;
        if (dx * dx + dz * dz <= ult.radius ** 2 && Math.abs(player.position.y - point.y) < 4) hit(id, ult.damage, 'fire');
      }
    });
    payload = { k: spell, x: round(point.x), y: round(point.y), z: round(point.z) };
  } else if (spell === 'lightning') {
    const pool = botUltTargets(botId);
    pool.delete(target.id);
    const hits = extendChain([{ id: target.id, at: chest }], pool, ult);
    const start = eye.clone().addScaledVector(chest.clone().sub(eye).normalize(), 0.8);
    strike = () => {
      for (const h of hits) hit(h.id, ult.damage, 'lightning');
    };
    const points = [start, ...hits.map((h) => h.at)];
    ultFx.chain(points);
    payload = { k: spell, p: points.map((v) => [round(v.x), round(v.y), round(v.z)]) };
  } else {
    const center = me.clone();
    strike = () => {
      for (const [id, player] of botUltTargets(botId)) {
        if (player.position.distanceTo(center) > ult.radius) continue;
        if (spell === 'ice') {
          hit(id, ult.damage, 'freeze');
          continue;
        }
        const away = player.position.clone().sub(center).setY(0);
        if (away.lengthSq() < 0.01) away.set(1, 0, 0);
        hit(id, ult.damage, 'air', away.normalize());
      }
    };
    if (spell === 'ice') ultFx.nova(center, ult.radius);
    else ultFx.cyclone(center, ult.radius);
    payload = { k: spell, x: round(center.x), y: round(center.y), z: round(center.z) };
  }

  bot.ult = 0;
  // `b` names the bot, so other players' feeds credit it rather than the host
  network.sendUlt({ ...payload, b: botId });
  strike();
  ui.addKillEntry(`${getPlayerLabel(botId)} unleashed ${ult.name}!`, 'streak');
  return true;
}

function castFireball() {
  aimDirection(_forward);

  const spawnPos = localPlayer.position.clone()
    .add(new THREE.Vector3(0, EYE_HEIGHT, 0))
    .addScaledVector(_forward, 0.5);

  fireballs.spawn(spawnPos, _forward.clone(), localActorId, selectedSpell);
  network.sendFireball(spawnPos, _forward, selectedSpell);
  sound.cast(selectedSpell);
  castKick = CAST_KICK[selectedSpell] ?? 1;
  queueLifetimeStats({ spells_cast: 1 });
  progressDailyQuests('spells_cast', 1);
}

// Player collision lets the eye reach a wall face, which is inside the camera's near plane and
// fills the screen with stone. Keep the camera (not the player) a little way off solid geometry.
const CAMERA_CLEARANCE = 0.35;

function keepCameraOutOfSolids() {
  if (!colliders) return;
  const pos = camera.position;
  const m = CAMERA_CLEARANCE;
  for (const tree of colliders.trees) {
    if (tree.maxY !== undefined && pos.y >= tree.maxY) continue;
    const dx = pos.x - tree.x;
    const dz = pos.z - tree.z;
    const minDist = tree.radius + m;
    const distSq = dx * dx + dz * dz;
    if (distSq < minDist * minDist && distSq > 0.0001) {
      const scale = minDist / Math.sqrt(distSq);
      pos.x = tree.x + dx * scale;
      pos.z = tree.z + dz * scale;
    }
  }
  for (const box of colliders.boxes || []) {
    if (pos.y >= box.maxY) continue;
    if (pos.x <= box.xMin - m || pos.x >= box.xMax + m || pos.z <= box.zMin - m || pos.z >= box.zMax + m) continue;
    const dxMin = pos.x - (box.xMin - m);
    const dxMax = (box.xMax + m) - pos.x;
    const dzMin = pos.z - (box.zMin - m);
    const dzMax = (box.zMax + m) - pos.z;
    const minD = Math.min(dxMin, dxMax, dzMin, dzMax);
    if (minD === dxMin) pos.x = box.xMin - m;
    else if (minD === dxMax) pos.x = box.xMax + m;
    else if (minD === dzMin) pos.z = box.zMin - m;
    else pos.z = box.zMax + m;
  }
}

// Stairs lift the player a whole step the instant they cross its edge, which reads as a hop. While
// on a staircase the eye height eases toward the real height instead; jumping and falling stay exact.
const STAIR_EYE_EASE = 14;       // 1/s; ~0.07s to cover most of a step
const STAIR_EYE_GRACE = 0.3;     // keep easing briefly after leaving the stairs so the last step settles
let _eyeY = null;
let _eyeEaseTimer = 0;
let _lastEyeT = 0;

function smoothedEyeY() {
  const now = performance.now();
  const dt = Math.min(0.1, Math.max(0, (now - _lastEyeT) / 1000));
  _lastEyeT = now;
  const target = localPlayer.position.y + EYE_HEIGHT;

  if (isOverRamp(localPlayer.position.x, localPlayer.position.z, colliders)) _eyeEaseTimer = STAIR_EYE_GRACE;
  else _eyeEaseTimer = Math.max(0, _eyeEaseTimer - dt);

  const jumpingUp = playerVelocityY > 1;
  const easing = _eyeEaseTimer > 0 && !jumpingUp && _eyeY !== null && Math.abs(target - _eyeY) < 1.6;
  _eyeY = easing ? _eyeY + (target - _eyeY) * (1 - Math.exp(-STAIR_EYE_EASE * dt)) : target;
  return _eyeY;
}

function updateKillCam(delta) {
  const killer = getCombatTarget(killCam.targetId);
  if (killer) {
    _killCamTarget.copy(killer.position);
    _killCamTarget.y += KILL_CAM_HEAD_Y;
    killCam.look.lerp(_killCamTarget, 1 - Math.exp(-delta * 5));
  }
  camera.position.copy(killCam.pos);
  camera.lookAt(killCam.look);
  camera.fov = THREE.MathUtils.lerp(camera.fov, KILL_CAM_FOV, 1 - Math.exp(-delta * 3));
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  if (killer) {
    // Marker above the killer's name tag, drawn on top so it shows even when they're behind a wall
    _killCamTarget.y += 1.45;
    _killCamTarget.project(camera);
    ui.setKillCamMarker(_killCamTarget.z < 1 ? _killCamTarget : null);
  } else {
    ui.setKillCamMarker(null);
  }
  if (firstPersonWand) firstPersonWand.visible = false;
  if (scopeOverlayEl) scopeOverlayEl.style.opacity = '0';
  if (crosshairEl) crosshairEl.style.opacity = '0';
}

// Slow orbit around the arena while the lobby is up; holds still for players who prefer reduced motion
function updateLobbyCamera() {
  const angle = 0.8 + (reducedMotion?.matches ? 0 : clock.elapsedTime * LOBBY_CAM_SPEED);
  camera.position.set(Math.cos(angle) * LOBBY_CAM_RADIUS, LOBBY_CAM_HEIGHT, Math.sin(angle) * LOBBY_CAM_RADIUS);
  camera.lookAt(0, 2, 0);
  if (camera.fov !== LOBBY_CAM_FOV) {
    camera.fov = LOBBY_CAM_FOV;
    camera.updateProjectionMatrix();
  }
  if (firstPersonWand) firstPersonWand.visible = false;
}

function updateCamera(delta = 0) {
  if (!controls.isLocked) {
    resetViewKick();
    updateLobbyCamera();
    return;
  }
  if (killCam && !localPlayer.isRespawning) {
    killCam = null;
    ui.setKillCamMarker(null);
  }
  if (killCam) {
    resetViewKick();
    updateKillCam(delta);
    return;
  }
  if (firstPersonWand) firstPersonWand.visible = true;

  camera.position.set(
    localPlayer.position.x,
    smoothedEyeY(),
    localPlayer.position.z
  );
  keepCameraOutOfSolids();

  _lookAt.set(
    localPlayer.position.x - Math.sin(cameraYaw) * Math.cos(cameraPitch),
    camera.position.y + Math.sin(cameraPitch),
    localPlayer.position.z - Math.cos(cameraYaw) * Math.cos(cameraPitch)
  );
  camera.lookAt(_lookAt);
  applyViewKick(delta);

  if (firstPersonWand) {
    const sway = controls.isLocked ? clock.elapsedTime : 0;
    const moving = _moveDir.lengthSq() > 0 ? 1 - aimBlend * 0.85 : 0;
    firstPersonWand.position.lerpVectors(_wandBasePos, _wandAimPos, aimBlend);
    firstPersonWand.position.x += Math.sin(sway * 7.5) * 0.012 * moving;
    firstPersonWand.position.y += Math.cos(sway * 15) * 0.01 * moving;
    firstPersonWand.rotation.set(
      THREE.MathUtils.lerp(WAND_HIP_ROT.x, 0, aimBlend) + Math.sin(sway * 8.5) * 0.015 * moving,
      THREE.MathUtils.lerp(WAND_HIP_ROT.y, 0, aimBlend),
      THREE.MathUtils.lerp(WAND_HIP_ROT.z, 0, aimBlend)
    );
    // Thrust the wand up and forward as an ultimate goes off
    firstPersonWand.position.y += 0.1 * ultPunch;
    firstPersonWand.position.z -= 0.14 * ultPunch;
    firstPersonWand.rotation.x += 0.35 * ultPunch;
    // Ordinary casts kick it back and up, much less down the scope so your aim stays readable
    const recoil = castKick * (1 - 0.75 * aimBlend) * (reducedMotion?.matches ? 0.35 : 1);
    firstPersonWand.position.z += 0.11 * recoil;
    firstPersonWand.position.y += 0.02 * recoil;
    firstPersonWand.rotation.x += 0.2 * recoil;
    firstPersonWand.rotation.z += 0.07 * recoil;
    const glow = Math.min(1, castKick * 1.6);
    if (glow > 0) wandFlash.material.color.setHex(spellGlow(selectedSpell));
    wandFlash.material.opacity = glow;
    wandFlash.scale.setScalar((0.3 + 0.4 * glow) * (1 - 0.6 * aimBlend));
  }

  camera.fov = THREE.MathUtils.lerp(settings.fov + ULT_PUNCH_FOV * ultPunch, ADS_FOV, aimBlend);
  camera.updateProjectionMatrix();

  if (scopeOverlayEl) {
    const scopeStrength = THREE.MathUtils.smoothstep(aimBlend, 0.72, 0.98);
    scopeOverlayEl.style.opacity = String(scopeStrength);
    if (crosshairEl) crosshairEl.style.opacity = String(1 - scopeStrength);
  }
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function updateHeroPreviewSize() {
  const previewCanvas = document.getElementById('hero-preview-canvas');
  if (!previewRenderer || !previewCamera || !previewCanvas) return;
  const rect = previewCanvas.getBoundingClientRect();
  const width = Math.max(1, Math.floor(rect.width));
  const height = Math.max(1, Math.floor(rect.height));
  previewRenderer.setSize(width, height, false);
  previewCamera.aspect = width / height;
  previewCamera.updateProjectionMatrix();
}

function renderHeroPreview(delta) {
  if (!previewRenderer || !previewScene || !previewCamera || !previewModel) return;
  previewModel.rotation.y += delta * 0.55;
  previewModel.position.y = -0.18 + Math.sin(clock.elapsedTime * 1.8) * 0.035;
  previewRenderer.render(previewScene, previewCamera);
}

function hexToRgba(hex, alpha) {
  const r = (hex >> 16) & 0xff;
  const g = (hex >> 8) & 0xff;
  const b = hex & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Phones, and tablets without a mouse, play with on-screen controls. The browser's phone flag comes first:
// Samsung Galaxy phones in Chrome report a hovering fine pointer as if a mouse were plugged in, so pointer
// media queries alone miss them. ?touch=1 forces touch mode on any device, ?touch=0 forces desktop controls.
const touchParam = new URLSearchParams(location.search).get('touch');
const IS_PHONE = navigator.userAgentData?.mobile || /Android.+Mobile|iPhone|iPod/i.test(navigator.userAgent);
const IS_TOUCH_TABLET = navigator.maxTouchPoints > 0
  && window.matchMedia('(pointer: coarse)').matches
  && !window.matchMedia('(any-pointer: fine)').matches;
const TOUCH_MODE = touchParam !== null ? touchParam !== '0' : IS_PHONE || IS_TOUCH_TABLET;

init();
