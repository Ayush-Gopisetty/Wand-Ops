import * as Photon from 'photon-realtime';

const APP_ID      = import.meta.env.VITE_PHOTON_APP_ID ?? '';
const APP_VERSION = '1.0';
const REGION      = 'us'; // us | eu | asia | jp …

// Photon custom event codes
export const EV_POSITION = 1; // { x, y, z, r }
export const EV_FIREBALL = 2; // { px, py, pz, dx, dy, dz }
export const EV_HIT      = 3; // { targetId, damage }
export const EV_KILL         = 4; // { killerId, victimId }
export const EV_SCORE_UPDATE = 5; // { actorNr, kills, deaths }
export const EV_RESPAWN      = 6; // {} — sent by victim on respawn
export const EV_PLAYER_NAME  = 7; // { actorNr, name }
export const EV_PLAYER_SKIN  = 8; // { actorNr, skinId }
export const EV_BOT_STATE    = 9; // { b: [[id, x, y, z, r, name], ...] } — sent by the bot host
export const EV_CHAT         = 10; // { m: text }
export const EV_ULT          = 11; // { k: spell, ... } — an ultimate was cast; damage still travels as EV_HIT
export const EV_TEAMS        = 12; // { t: [[id, team], ...], s: [blue, red] } — team deathmatch, sent by the bot host
export const EV_PICKUP       = 15; // { k: 's'|'a'|'t', ... } — potion spawns (bot host) and pickups (anyone)
export const EV_CP           = 14; // { c, p: [blue, red], x } — control point state, sent by the bot host
export const EV_ROUND        = 13; // { w: team } — a team reached the kill target, sent by the bot host

// Per-sender token buckets as [refill per second, burst]. Normal play stays well under these:
// positions and bot state tick at 13 Hz, a player fires at most every 0.5s, and the bot host
// also relays its bots' shots, hits and scores. Anything past the limit is a flood and is dropped.
const EVENT_LIMITS = {
  [EV_POSITION]:     [30, 40],
  [EV_FIREBALL]:     [10, 15],
  [EV_HIT]:          [12, 20],
  [EV_KILL]:         [4, 8],
  [EV_SCORE_UPDATE]: [6, 12],
  [EV_RESPAWN]:      [2, 4],
  [EV_PLAYER_NAME]:  [2, 6],
  [EV_PLAYER_SKIN]:  [2, 6],
  [EV_BOT_STATE]:    [30, 40],
  [EV_CHAT]:         [1.5, 4],
  [EV_ULT]:          [0.3, 2], // the meter takes far longer than this to refill
  [EV_TEAMS]:        [2, 6],
  [EV_ROUND]:        [0.2, 2],
  [EV_CP]:           [6, 12], // the host sends 4 a second
  [EV_PICKUP]:       [4, 10],
};
const TOTAL_LIMIT = [100, 140]; // all event types combined, per sender

const JOIN_TIMEOUT_MS = 10000; // no room by then: play solo

export class NetworkManager {
  constructor(callbacks, roomName, maxPlayers = 8) {
    this.callbacks       = callbacks;
    this.roomName        = roomName;
    this.maxPlayers      = maxPlayers;
    this.client          = null;
    this.localActorNr    = -1;
    this.connected       = false;
    this._requestedRoom  = null;  // the room we've asked Photon for, until it answers
    this._failed         = false; // gave up on multiplayer; solo play is running
    this._joinTimer      = null;
    this._buckets        = new Map();
    this._warned         = new Set();
  }

  // Token-bucket check for one event from one sender
  _take(key, [rate, burst]) {
    const now = performance.now() / 1000;
    let bucket = this._buckets.get(key);
    if (!bucket) {
      bucket = { tokens: burst, t: now };
      this._buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.t) * rate);
    bucket.t = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  _allowEvent(actorNr, code, content) {
    const limit = EVENT_LIMITS[code];
    if (!limit || !content || typeof content !== 'object') return false;
    if (this._take(`${actorNr}`, TOTAL_LIMIT) && this._take(`${actorNr}:${code}`, limit)) return true;
    if (!this._warned.has(actorNr)) {
      this._warned.add(actorNr);
      console.warn(`[Network] Rate-limiting player ${actorNr}: dropping excess events.`);
    }
    return false;
  }

  _forgetActor(actorNr) {
    for (const key of this._buckets.keys()) {
      if (key === `${actorNr}` || key.startsWith(`${actorNr}:`)) this._buckets.delete(key);
    }
    this._warned.delete(actorNr);
  }

  connect() {
    // ── Offline fallback when App ID is missing ───────────────────────────
    if (!APP_ID) {
      console.warn('[Network] VITE_PHOTON_APP_ID not set — offline mode.');
      setTimeout(() => {
        this.localActorNr = 1;
        this.connected    = true;
        this.callbacks.onConnected(1);
      }, 300);
      return;
    }

    // ── Real Photon connection ────────────────────────────────────────────
    console.log('[Network] App ID loaded:', APP_ID.slice(0, 8) + '…');
    console.log('[Network] Connecting to region:', REGION);
    Photon.PhotonPeer.setWebSocketImpl(WebSocket);
    this._startJoinTimer();
    this._openClient();
  }

  /** Opens a connection from scratch, dropping any earlier one. */
  _openClient() {
    if (this.client) {
      // A connection that hung or died can still report in much later; nobody should be listening
      const nothing = () => {};
      Object.assign(this.client, {
        onStateChange: nothing, onJoinRoom: nothing, onActorJoin: nothing, onActorLeave: nothing,
        onEvent: nothing, onError: nothing, onOperationResponse: nothing,
      });
      this.client.disconnect();
    }
    this._requestedRoom = null;

    const LBC  = Photon.LoadBalancing.LoadBalancingClient;
    const PROT = Photon.ConnectionProtocol;

    this.client = new LBC(PROT.Wss, APP_ID, APP_VERSION);

    this.client.autoJoinLobby = false; // the lobby only lists rooms, and we ask for ours by name

    // ── State changes ─────────────────────────────────────────────────────
    this.client.onStateChange = (state) => {
      console.log('[Network] State:', state);
      this._joinRoom();
    };

    // ── Room events ───────────────────────────────────────────────────────
    this.client.onJoinRoom = () => {
      const joined = this._requestedRoom;
      this._requestedRoom = null;
      if (joined !== this.roomName) {
        // The mode was changed while this join was on its way: carry on to the right room
        this.client.leaveRoom();
        return;
      }
      console.log('[Network] Joined room — multiplayer active.');
      clearTimeout(this._joinTimer);
      if (this._failed) {
        this._failed = false;
        this.callbacks.onSoloEnd();
      }
      this.localActorNr = this.client.myActor().actorNr;
      this.connected    = true;

      const actors = this.client.myRoomActors();
      Object.keys(actors).forEach(key => {
        const nr = parseInt(key, 10);
        if (nr !== this.localActorNr) this.callbacks.onPlayerJoin(nr);
      });

      this.callbacks.onConnected(this.localActorNr);
    };

    this.client.onActorJoin = (actor) => {
      if (!this.connected) return;
      if (actor.actorNr !== this.localActorNr) {
        this.callbacks.onPlayerJoin(actor.actorNr);
      }
    };

    this.client.onActorLeave = (actor) => {
      if (!this.connected) return;
      this._forgetActor(actor.actorNr);
      this.callbacks.onPlayerLeave(actor.actorNr);
    };

    // ── Custom events ─────────────────────────────────────────────────────
    this.client.onEvent = (code, content, actorNr) => {
      if (!this.connected || !this._allowEvent(actorNr, code, content)) return;
      switch (code) {
        case EV_POSITION: this.callbacks.onPosition(actorNr, content); break;
        case EV_FIREBALL: this.callbacks.onFireball(actorNr, content); break;
        case EV_HIT:      this.callbacks.onHit(actorNr, content);      break;
        case EV_KILL:         this.callbacks.onKill(actorNr, content); break;
        case EV_SCORE_UPDATE: this.callbacks.onScoreUpdate(actorNr, content); break;
        case EV_RESPAWN:      this.callbacks.onRespawn(actorNr);     break;
        case EV_PLAYER_NAME:  this.callbacks.onPlayerName(actorNr, content); break;
        case EV_PLAYER_SKIN:  this.callbacks.onPlayerSkin(actorNr, content); break;
        case EV_BOT_STATE:    this.callbacks.onBotState(actorNr, content); break;
        case EV_CHAT:         this.callbacks.onChat(actorNr, content); break;
        case EV_ULT:          this.callbacks.onUlt(actorNr, content); break;
        case EV_TEAMS:        this.callbacks.onTeams(actorNr, content); break;
        case EV_ROUND:        this.callbacks.onRoundEnd(actorNr, content); break;
        case EV_CP:           this.callbacks.onControlPoint(actorNr, content); break;
        case EV_PICKUP:       this.callbacks.onPickup(actorNr, content); break;
      }
    };

    this.client.onError = (code, msg) => {
      console.error('[Photon error]', code, msg);
      this._requestedRoom = null;
      this._fail(`Photon error ${code}`);
    };

    // Photon reports a refused join (the room is full, say) here
    this.client.onOperationResponse = (errCode, errMsg, code) => {
      if (!errCode || code !== Photon.LoadBalancing.Constants.OperationCode.JoinGame) return;
      console.warn('[Network] Join refused:', errCode, errMsg);
      const wanted = this._requestedRoom === this.roomName;
      this._requestedRoom = null;
      if (wanted) this._fail(`Room unavailable (${errCode})`);
      else this._openClient(); // the mode was changed meanwhile: try the new room
    };

    this.client.connectToRegionMaster(REGION);
  }

  // ── Internal ────────────────────────────────────────────────────────────────
  /** Asks for the current room once Photon is ready for it; does nothing if it isn't, or if we've already asked. */
  _joinRoom() {
    const { State } = Photon.LoadBalancing.LoadBalancingClient;
    const state = this.client.state();
    if (this.connected || this._requestedRoom || (state !== State.ConnectedToMaster && state !== State.JoinedLobby)) return;
    console.log(`[Network] Joining room ${this.roomName}…`);
    this._requestedRoom = this.roomName;
    this.client.joinRoom(this.roomName, { createIfNotExists: true }, { maxPlayers: this.maxPlayers });
  }

  _startJoinTimer() {
    clearTimeout(this._joinTimer);
    this._joinTimer = setTimeout(() => this._fail('Connection timed out'), JOIN_TIMEOUT_MS);
  }

  /** Falls back to solo play. After a timeout the join may still get through, which ends solo play again. */
  _fail(reason) {
    clearTimeout(this._joinTimer);
    if (this._failed) return;
    this._failed = true;
    this.connected = false;
    this.callbacks.onConnectionFailed(reason);
  }

  /** Leaves the current room for another (a different game mode); onConnected fires again once inside. */
  switchRoom(roomName, maxPlayers = 8) {
    this.roomName = roomName;
    this.maxPlayers = maxPlayers;
    const wasConnected = this.connected;
    this.connected = false;
    this._buckets.clear();
    this._warned.clear();
    if (!this.client) {
      if (!wasConnected) return; // already starting: onConnected is on its way
      // Offline: there's no room to leave, so just start over
      setTimeout(() => {
        this.connected = true;
        this.callbacks.onConnected(this.localActorNr);
      }, 0);
      return;
    }
    const hadFailed = this._failed;
    this._failed = false;
    this._startJoinTimer();
    // Leaving reconnects to the master server, and onStateChange joins the new room from there
    if (wasConnected) this.client.leaveRoom();
    else if (hadFailed) this._openClient();
    // Otherwise a join is already under way: it picks up the new name, or onJoinRoom corrects it
  }

  // ── Public send helpers ─────────────────────────────────────────────────────
  sendPosition(position, rotation) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_POSITION, {
      x: +position.x.toFixed(3),
      y: +position.y.toFixed(3),
      z: +position.z.toFixed(3),
      r: +rotation.toFixed(4),
    });
  }

  // ownerId is set when the bot host fires on behalf of a bot
  sendFireball(position, direction, spell = 'fire', ownerId = null) {
    if (!this.connected || !this.client) return;
    const data = {
      px: +position.x.toFixed(3), py: +position.y.toFixed(3), pz: +position.z.toFixed(3),
      dx: +direction.x.toFixed(4), dy: +direction.y.toFixed(4), dz: +direction.z.toFixed(4),
      sp: spell,
    };
    if (ownerId !== null) data.o = ownerId;
    this.client.raiseEvent(EV_FIREBALL, data);
  }

  // attackerId is set when the bot host reports a hit by a bot; ult marks a hit from an ultimate
  sendHit(targetId, damage, spell = 'fire', dir = null, attackerId = null, ult = false) {
    if (!this.connected || !this.client) return;
    const data = { targetId, damage, sp: spell };
    if (dir) { data.kx = +dir.x.toFixed(3); data.ky = +dir.y.toFixed(3); data.kz = +dir.z.toFixed(3); }
    if (attackerId !== null) data.by = attackerId;
    if (ult) data.u = 1;
    this.client.raiseEvent(EV_HIT, data);
  }

  sendBotState(bots) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_BOT_STATE, { b: bots });
  }

  sendUlt(data) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_ULT, data);
  }

  sendTeams(teams, scores) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_TEAMS, { t: teams, s: scores });
  }

  sendPickup(data) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_PICKUP, data);
  }

  sendControlPoint(data) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_CP, data);
  }

  sendRoundEnd(winner) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_ROUND, { w: winner });
  }

  sendChat(text) {
    if (!this.isOnline()) return;
    this.client.raiseEvent(EV_CHAT, { m: text });
  }

  /** True only in a real Photon room; offline mode has no client. */
  isOnline() {
    return this.connected && Boolean(this.client);
  }

  sendKill(killerId, victimId) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_KILL, { killerId, victimId });
  }

  sendScoreUpdate(actorNr, kills, deaths) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_SCORE_UPDATE, { actorNr, kills, deaths });
  }

  sendRespawn() {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_RESPAWN, {});
  }

  sendPlayerName(actorNr, name) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_PLAYER_NAME, { actorNr, name });
  }

  sendPlayerSkin(actorNr, skinId) {
    if (!this.connected || !this.client) return;
    this.client.raiseEvent(EV_PLAYER_SKIN, { actorNr, skinId });
  }

  /** Number of players currently in the room. */
  getPlayerCount() {
    if (!this.connected) return 1;
    if (!this.client) return 1;
    try {
      const actors = this.client.myRoomActors();
      return actors ? Object.keys(actors).length : 1;
    } catch { return 1; }
  }
}
