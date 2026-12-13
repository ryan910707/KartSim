/**
 * kartai race stepping, shared by the headless training environment
 * (kartai/sim/env.ts imports this file) and the in-game true replay
 * (kartai/true-replay.ts). One copy of the code drives both, so a race the AI
 * ran in training replays in the browser frame for frame.
 *
 *   action (32 ms) → keys → DrivingInputAccumulator → vehicle commands
 *   frame (16 ms)  → NormalRaceCoordinator.run → updateModeInventory → transform animation slot
 *
 * One action step holds the keys for `tickMs`, split into `tickMs / frameMs`
 * physics frames. Keys change only on the first frame of a step.
 */
import { DrivingAction, DrivingInputAccumulator } from "../input/driving-input";

// ---------------------------------------------------------------- actions

/**
 * Action layout. IDs are fixed: new options are only ever appended so older
 * models keep working.
 *   steer:    0 none, 1 left, 2 right
 *   throttle: 0 none, 1 forward, 2 brake/reverse
 *   drift:    0 released, 1 held
 *   boost:    0 released, 1 held (a boost fires on the press)
 */
export interface KartAction { steer: number; throttle: number; drift: number; boost: number }
export const ACTION_DIMS = [3, 3, 2, 2] as const;
export const NEUTRAL_ACTION: KartAction = { steer: 0, throttle: 0, drift: 0, boost: 0 };

export function actionFromArray(values: ArrayLike<number>): KartAction {
  return { steer: values[0]!, throttle: values[1]!, drift: values[2]!, boost: values[3]! };
}

/** The key-log state number of an action: steer + 3·throttle + 9·drift + 18·boost. */
export function actionState(action: KartAction): number {
  return action.steer + 3 * action.throttle + 9 * action.drift + 18 * action.boost;
}

export function actionFromState(state: number): KartAction {
  return { steer: state % 3, throttle: Math.floor(state / 3) % 3, drift: Math.floor(state / 9) % 2,
    boost: Math.floor(state / 18) % 2 };
}

/**
 * Action layout v2 (2026-12-13): every key on its own, so left and right can
 * be held together (the last one pressed steers), plus the Exceed key, and a
 * tap: a key already held is released and pressed again within the step's
 * first frame (link 噴: a second 小噴 cancels the first one's flame at once).
 *   left, right, drift, boost, exceed: 0 released, 1 held, 2 tap (pressed again if held; else pressed)
 *   forward: 0 none, 1 held, 2 tap, 3 reverse (brake) held
 * After a tap the key is held.
 */
export interface KeyAction { left: number; right: number; forward: number; drift: number; boost: number; exceed: number }
export const KEY_ACTION_DIMS = [3, 3, 4, 3, 3, 3] as const;
export const NEUTRAL_KEYS: KeyAction = { left: 0, right: 0, forward: 0, drift: 0, boost: 0, exceed: 0 };
export const TAP = 2;

export function isKeyAction(action: KartAction | KeyAction): action is KeyAction {
  return (action as KeyAction).left !== undefined;
}

export function keyActionFromArray(values: ArrayLike<number>): KeyAction {
  return { left: values[0]!, right: values[1]!, forward: values[2]!, drift: values[3]!, boost: values[4]!,
    exceed: values[5]! };
}

/** The same keys as a v1 action (no taps, at most one arrow, no Exceed). */
export function keysOfAction(action: KartAction): KeyAction {
  return { left: action.steer === 1 ? 1 : 0, right: action.steer === 2 ? 1 : 0,
    forward: action.throttle === 2 ? 3 : action.throttle, drift: action.drift, boost: action.boost, exceed: 0 };
}

/** Key-log state number of a v2 action: mixed radix in KEY_ACTION_DIMS order. */
export function keyActionState(keys: KeyAction): number {
  return keys.left + 3 * (keys.right + 3 * (keys.forward + 4 * (keys.drift + 3 * (keys.boost + 3 * keys.exceed))));
}

export function keyActionFromState(state: number): KeyAction {
  const take = (n: number) => { const v = state % n; state = Math.floor(state / n); return v; };
  return { left: take(3), right: take(3), forward: take(4), drift: take(3), boost: take(3), exceed: take(3) };
}

export function hasTap(keys: KeyAction): boolean {
  return keys.left === TAP || keys.right === TAP || keys.forward === TAP || keys.drift === TAP
    || keys.boost === TAP || keys.exceed === TAP;
}

// ---------------------------------------------------------------- race timeline

/**
 * Countdown of an official race (timeattack/lifecycle.ts): GO comes 7 s after
 * the race begins, the kart is locked until then, and a forward press or
 * release within ±100 ms of GO starts the start boost. Ghost recordings run
 * on this timeline, so GO is at 7000 ms in a .ksv.
 */
export const COUNTDOWN_MS = 7000;
export const START_BOOST_WINDOW_MS = 100;

// ---------------------------------------------------------------- input

type KeyName = "left" | "right" | "forward" | "reverse" | "drift" | "boost" | "exceed";
type Held = Record<KeyName, boolean>;

function heldKeys(keys: KeyAction): Held {
  return {
    left: keys.left !== 0,
    right: keys.right !== 0,
    forward: keys.forward === 1 || keys.forward === TAP,
    reverse: keys.forward === 3,
    drift: keys.drift !== 0,
    boost: keys.boost !== 0,
    exceed: keys.exceed !== 0,
  };
}

function tappedKeys(keys: KeyAction): Partial<Record<KeyName, boolean>> {
  return { left: keys.left === TAP, right: keys.right === TAP, forward: keys.forward === TAP,
    drift: keys.drift === TAP, boost: keys.boost === TAP, exceed: keys.exceed === TAP };
}

/**
 * Turns an action into the key presses a player makes and routes them through
 * KartSim's own input accumulator and time-attack command handling
 * (timeattack/driving-input-bridge.ts for a keyboard player: no touch
 * auto-forward, no gamepad, nitro-seamless off).
 */
export class InputBridge {
  readonly accumulator = new DrivingInputAccumulator();
  private held: Held = heldKeys(NEUTRAL_KEYS);
  /** Keys that went down / up this step (a tap of a held key is in both). */
  readonly pressedKeys = new Set<KeyName>();
  readonly releasedKeys = new Set<KeyName>();
  /** Commands the vehicle received this step, for logging and tests. */
  readonly commandLog: string[] = [];
  /**
   * Mini boosts (小噴) started this step. The engine starts one when the
   * forward key goes down while the post-drift window is open
   * (driftLifecycleB50 > 0), and closes the window when it does.
   */
  miniBoosts = 0;
  /** Start boosts (起步加速) started this step. */
  startBoosts = 0;
  /** Nitro boosters spent this step (a booster press that used a slot). */
  boostUses = 0;
  /** Drifts started this step. */
  driftStarts = 0;
  /** True while the race clock is within ±100 ms of GO (isStartBoosterWindow). */
  startBoostWindow = false;

  constructor(private readonly kart: any) {}

  /** The snapshot the physics reads each frame (one reused object). */
  snapshot(): any { return this.accumulator.snapshot(); }

  /** Release every key without sending commands (used on reset). */
  clear(): void {
    this.accumulator.cancel();
    this.held = heldKeys(NEUTRAL_KEYS);
  }

  /** The key held now, as the game sees it. */
  isHeld(key: KeyName): boolean { return this.held[key]; }

  /** Steering the game applies now: 1 left, 2 right, 0 none (the last arrow pressed wins). */
  get steer(): number {
    const raw = (this.accumulator as any).rawSteer as number;
    return raw > 0 ? 1 : raw < 0 ? 2 : 0;
  }

  /**
   * Press and release keys so the held set matches the action (v1 or v2).
   * Order within the frame: releases, then taps of held keys (up, down), then
   * presses. Steering goes before drift so pressing both in one step starts a
   * drift, as a player's chord would; a v1 action never taps.
   */
  apply(action: KartAction | KeyAction): void {
    this.commandLog.length = 0;
    this.miniBoosts = 0;
    this.startBoosts = 0;
    this.boostUses = 0;
    this.driftStarts = 0;
    this.pressedKeys.clear();
    this.releasedKeys.clear();
    const keys = isKeyAction(action) ? action : keysOfAction(action);
    const next = heldKeys(keys);
    const taps = tappedKeys(keys);
    const A = DrivingAction as Record<string, number>;
    const keyAction: Record<KeyName, number> = {
      left: A.SteerLeft!, right: A.SteerRight!, forward: A.Forward!,
      reverse: A.Reverse!, drift: A.Drift!, boost: A.UseItemOrBooster!, exceed: A.GaugeState!,
    };
    const order: KeyName[] = ["left", "right", "drift", "forward", "reverse", "boost", "exceed"];
    const events: { action: number; down: boolean }[] = [];
    for (const key of order)
      if (this.held[key] && !next[key]) { events.push({ action: keyAction[key], down: false }); this.releasedKeys.add(key); }
    for (const key of order)
      if (this.held[key] && next[key] && taps[key]) {
        events.push({ action: keyAction[key], down: false }, { action: keyAction[key], down: true });
        this.releasedKeys.add(key);
        this.pressedKeys.add(key);
      }
    for (const key of order)
      if (!this.held[key] && next[key]) { events.push({ action: keyAction[key], down: true }); this.pressedKeys.add(key); }
    this.held = next;
    if (events.length > 0)
      (this.accumulator as any).dispatch(events, (effect: any) => this.route(effect));
  }

  private tryStartBoost(): void {
    if (!this.startBoostWindow) return;
    const before = this.kart.runtime.physicsState;
    this.kart.startRaceBooster();
    if (before !== 1 && this.kart.runtime.physicsState === 1) this.startBoosts += 1;
  }

  /** routeBaseDrivingCommand + routeTimeAttackRaceCommand for the racing phase. */
  private route(command: { kind: string }): void {
    this.commandLog.push(command.kind);
    const snapshot = this.snapshot();
    switch (command.kind) {
      case "drift-start":
        this.driftStarts += 1;
        this.kart.handleDrivingCommand(command, snapshot);
        return;
      case "drift-stop":
      case "reverse-down":
      case "reverse-up":
        this.kart.handleDrivingCommand(command, snapshot);
        return;
      case "forward-up":
        this.kart.handleDrivingCommand(command, snapshot);
        this.tryStartBoost();
        return;
      case "forward-down": {
        const windowOpen = this.kart.runtime.driftLifecycleB50 > 0;
        this.kart.handleDrivingCommand(command, snapshot);
        if (windowOpen && this.kart.runtime.physicsState === 2) this.miniBoosts += 1;
        this.tryStartBoost();
        this.kart.startPlayBooster(snapshot);
        return;
      }
      case "use-item-or-booster": {
        const filled = () => this.kart.runtime.speedSlots.filter((slot: number) => slot >= 0).length;
        const before = filled();
        this.kart.handleDrivingCommand(command, snapshot);
        if (filled() < before) this.boostUses += 1;
        return;
      }
      case "instant-acceleration":
      case "reorder-items":
        this.kart.handleDrivingCommand(command, snapshot);
        return;
    }
  }
}

// ---------------------------------------------------------------- transform animation

/** A kart's visual settings that the physics depends on (from its param.xml). */
export interface KartVisual {
  /** Ms the kart takes to transform (0 = the animation clip's own length). */
  transformTime: number;
  /** Above this speed (km/h) the kart transforms and may charge by speed. */
  autoChargeLowSpeed: number;
  isTransformAutoCharge: boolean;
  wheelPosition: number;
  driftGaugeReset: boolean;
}

const CLIP_FALLBACK_MS = 300;
const NEXT_STATE: Record<number, number | undefined> = { 1: 2, 6: 2, 3: 0, 4: 5 };

export interface AnimationInput {
  physicsState: number;
  displaySpeedKmh: number;
  dualMode: number;
}

/**
 * The kart transform animation, which feeds back into the physics.
 *
 * In the game, the kart model's animation (generated/library.js class `vh`)
 * runs every frame from the physics' animation input and writes its state
 * back with `setAnimationSlot`. While the slot is 2, 4, 5 or 6 (transformed),
 * a transform-booster kart boosts with `transAccelFactor` instead of
 * `boostAccelFactor` (driving/continuous-motion.ts). This class reproduces
 * the state machine on the race clock (training has no kart model; the true
 * replay uses it too so the thrust matches training):
 *
 *   0 normal → 1 transforming (transformTime ms) → 2 transformed
 *   2 → 3 transforming back → 0 (clip length; physics treats 1 and 3 like 0)
 *   dual booster: 2 → 4 → 5 (dual transformed) → 6 → 2
 *
 * "Charging" (transform) is on while speed > autoChargeLowSpeed (when the
 * kart auto-charges) or while boosting (physicsState 3–11), as in
 * world/kart-presentation-view.ts `updateAnimation`. A state that ends on its
 * clip's own length ends after CLIP_FALLBACK_MS; entering dual use is
 * triggered when physicsState becomes 10.
 */
export class TransformAnimation {
  state = 0;
  private enteredAt = 0;
  private durationOverride = 0;
  private previousPhysicsState = 0;

  constructor(private readonly visual: KartVisual, private readonly enabled: boolean) {}

  reset(nowMs: number): void {
    this.enter(0, nowMs, 0);
    this.previousPhysicsState = 0;
  }

  /** One frame: returns the animation slot to write back into the physics. */
  update(nowMs: number, input: AnimationInput | undefined): number {
    if (!this.enabled) return 0;
    if (input) {
      const charging =
        (this.visual.isTransformAutoCharge && input.displaySpeedKmh > this.visual.autoChargeLowSpeed) ||
        (input.physicsState > 2 && input.physicsState < 12);
      this.updateDual(nowMs, charging, input.dualMode, input.physicsState);
      if (charging && (this.state === 0 || this.state === 3)) this.enter(1, nowMs, this.visual.transformTime);
      else if (!charging && (this.state === 1 || this.state === 2)) this.enter(3, nowMs, 0);
      if (input.physicsState === 10 && this.previousPhysicsState !== 10 && this.state < 4)
        this.enter(4, nowMs, 1);                     // enterDualUse
      this.previousPhysicsState = input.physicsState;
    }
    return this.advance(nowMs);
  }

  private updateDual(nowMs: number, charging: boolean, dualMode: number, physicsState: number): void {
    if (dualMode === 1 || dualMode === 2) {
      if (charging && this.state === 2) this.enter(4, nowMs, this.visual.transformTime);
      return;
    }
    if (physicsState !== 10 && (this.state === 4 || this.state === 5)) this.enter(6, nowMs, 0);
  }

  private advance(nowMs: number): number {
    const duration = this.durationOverride > 0 ? this.durationOverride : CLIP_FALLBACK_MS;
    const next = NEXT_STATE[this.state];
    if (next !== undefined && nowMs - this.enteredAt >= duration) this.enter(next, nowMs, 0);
    return this.state;
  }

  private enter(state: number, nowMs: number, durationOverride: number): void {
    this.state = state;
    this.enteredAt = nowMs;
    this.durationOverride = durationOverride > 0 ? durationOverride : 0;
  }

  /** The physics boosts with transAccelFactor in these slots. */
  static isTransformed(slot: number): boolean {
    return slot === 2 || slot === 4 || slot === 5 || slot === 6;
  }
}

// ---------------------------------------------------------------- stepping

export interface StepperOptions {
  /** Physics frame length (ms). 16 since 2026-11-30; 32 = one frame per step (older replays). */
  frameMs: number;
  /** Action length (ms); a multiple of frameMs. */
  tickMs: number;
  visual: KartVisual;
  /** Laps of a full race; a frame whose route lap goes past it finishes the race. */
  laps: number;
}

export interface StepResult {
  /** Route state after the last frame. */
  route: any;
  /** Full drift gauges turned into a nitro during the step, and whether one found both slots full. */
  gaugeFills: number;
  wastedFill: boolean;
  /** A side wall was touched at the end of any frame of the step. */
  wallHit: boolean;
  /** Episode clock (ms) at which the race counts as finished, if it finished in this step. */
  finishClockMs?: number;
}

/**
 * Runs a kart through a race on a fixed clock. `clockMs` is the episode
 * timeline (0 = start of the countdown for an official race, GO = 7000);
 * `nowMs` is the physics clock (any origin; only differences matter).
 */
export class RaceStepper {
  readonly input: InputBridge;
  readonly animation: TransformAnimation;
  clockMs = 0;
  nowMs = 0;
  official = true;
  /** False while an official race is still in its countdown. */
  released = true;
  /** Slot written into the physics by the last frame. */
  animationSlot = 0;
  /** The animation input the last frame consumed (the true replay hands it to the kart view). */
  lastAnimationInput: AnimationInput | undefined;
  /** Episode clock of the finish (see finish rule in frame()), once finished. */
  finishClockMs: number | undefined;
  private frameIndex = 0;

  constructor(readonly kart: any, public coordinator: any, readonly options: StepperOptions) {
    if (options.tickMs % options.frameMs !== 0) throw new Error("tickMs 必須是 frameMs 的整數倍");
    this.input = new InputBridge(kart);
    this.animation = new TransformAnimation(options.visual, kart.tuning.useTransformBooster === true);
  }

  get framesPerStep(): number { return this.options.tickMs / this.options.frameMs; }
  /** Milliseconds until GO (≤ 0 once the race has started; always ≤ 0 for practice runs). */
  get msToGo(): number { return this.official ? COUNTDOWN_MS - this.clockMs : -this.clockMs; }

  /** Start the clocks after the kart has been placed (the caller resets the kart and route). */
  begin(nowMs: number, official: boolean): void {
    this.official = official;
    this.clockMs = 0;
    this.nowMs = nowMs;
    this.frameIndex = 0;
    this.finishClockMs = undefined;
    this.input.clear();
    this.kart.setRaceMotionLocked(official);
    this.released = !official;
    this.kart.synchronizeClock(nowMs);
    this.animation.reset(nowMs);
    this.animationSlot = 0;
    this.lastAnimationInput = undefined;
    this.kart.setAnimationSlot(0);
  }

  /** Whether the next frame is the first of an action step (keys may change). */
  get atStepBoundary(): boolean { return this.frameIndex % this.framesPerStep === 0; }

  /**
   * One physics frame in the time-attack order: at the new time, release the
   * race if GO has come, apply the keys (only on the first frame of a step;
   * the start-boost window is checked at that time), run the physics and
   * route, turn a full gauge into a nitro, and write the animation slot back.
   *
   * Finish rule: the game's lifecycle checks the lap of the route state left
   * by the previous frame, so the race finishes at the clock of the frame
   * after the one that crossed the line (crossing frame + frameMs).
   */
  frame(action: KartAction | KeyAction | undefined, onKeys?: () => void):
    { route: any; schedule: any; gaugeFilled: boolean; slotsWereFull: boolean } {
    const frameMs = this.options.frameMs;
    this.clockMs += frameMs;
    this.nowMs += frameMs;
    if (!this.released && this.msToGo <= 0) {
      this.released = true;
      this.kart.setRaceMotionLocked(false);
    }
    if (action) {
      this.input.startBoostWindow = this.official && Math.abs(this.msToGo) <= START_BOOST_WINDOW_MS;
      this.input.apply(action);
      onKeys?.();
    }
    this.frameIndex += 1;
    const { route, schedule } = this.coordinator.run(this.nowMs, this.input.snapshot());
    // What the time-attack loop does after the physics each frame:
    // a full drift gauge becomes a nitro (timeattack/driving-loop.ts) …
    const runtime = this.kart.runtime;
    const slotsWereFull = !runtime.speedSlots.includes(-1);
    const gaugeFilled = this.kart.updateModeInventory() === true;
    // … and the kart model's animation writes its slot back (timeattack/stage-update.ts).
    this.lastAnimationInput = this.kart.consumeKartAnimationInput();
    this.animationSlot = this.animation.update(this.nowMs, this.lastAnimationInput);
    this.kart.setAnimationSlot(this.animationSlot);
    if (this.official && this.finishClockMs === undefined && route.lap > this.options.laps)
      this.finishClockMs = this.clockMs + frameMs;
    return { route, schedule, gaugeFilled, slotsWereFull };
  }

  /** One action step: `framesPerStep` frames, the keys set on the first. */
  step(action: KartAction | KeyAction, onKeys?: () => void): StepResult {
    const finishedBefore = this.finishClockMs !== undefined;
    let gaugeFills = 0;
    let wastedFill = false;
    let wallHit = false;
    let route: any;
    for (let k = 0; k < this.framesPerStep; k++) {
      const result = this.frame(k === 0 ? action : undefined, k === 0 ? onKeys : undefined);
      route = result.route;
      if (result.gaugeFilled) {
        gaugeFills += 1;
        if (result.slotsWereFull) wastedFill = true;
      }
      if (this.kart.runtime.collisionMotionHit === true) wallHit = true;
    }
    return { route, gaugeFills, wastedFill, wallHit,
      finishClockMs: !finishedBefore ? this.finishClockMs : undefined };
  }
}

// ---------------------------------------------------------------- key log (.ksv description)

/**
 * The AI's key presses and the settings needed to re-run its race, carried
 * in the .ksv header's `description` text. KartSim keeps imported .ksv bytes
 * as they are, so one file holds the ghost, the keys and the replay recipe.
 * Times are on the ghost timeline (GO at 7000 ms).
 *
 *   KARTAI_KEYS/1 {"dt":32,"k":[t, state, …],"e":[t, events, …]}
 *   KARTAI_KEYS/2 {… v1 …, "sim":{…}, "chk":[t, x, y, z, gauge, pending, …], "finish": ms}
 *
 * k: one pair per change of held keys; state = actionState(keys). The keys at
 *    time t were applied in the step that ends at t.
 * e: one pair per step with events (TRACE_EVENT bits).
 * sim: kart, collision box, charger and frame settings of the run (v2).
 * chk: checkpoints every CHECKPOINT_MS of position and gauge (v2), to verify a re-run.
 */
export const KEY_LOG_PREFIX_V1 = "KARTAI_KEYS/1 ";
export const KEY_LOG_PREFIX = "KARTAI_KEYS/2 ";
export const CHECKPOINT_MS = 500;
export const CHECKPOINT_FIELDS = 6;

export interface KartCollision {
  rawHalfWidth: number; rawHalfLength: number; scaleX: number; scaleY: number; rawHeight: number;
}

export interface ReplaySimConfig {
  kartId: number;
  speedClass: number;
  engineGrade: number;
  visual: KartVisual;
  collision: KartCollision;
  charger: boolean;
  frameMs: number;
  tickMs: number;
  laps: number;
  /** Flying pet (飛寵) and the start accelerations it gives this kart (absent = no pet). */
  flyingPet?: FlyingPetStart;
}

/** A flying pet's effect on the kart: its folder and the resulting spec start accelerations. */
export interface FlyingPetStart {
  folder: string;
  startForwardAccelItem: number;
  startForwardAccelSpeed: number;
}

/**
 * The release's flying-pet start acceleration (generated/library.js W20 / $x):
 * base = forwardAccel × the kart's StartForwardAccelFactor (param.xml body) + a
 * fitted offset, then + the pet's StartForwardAccel value. Pets with only start
 * values change nothing else; garage tuning deltas are 0 without upgrades.
 */
export function flyingPetStartAccel(kartFactor: number, forwardAccel: number, petValue: number): number {
  const f = Math.fround;
  const t = Number(f(kartFactor).toPrecision(7)), accel = Number(f(forwardAccel).toPrecision(7));
  const offsets = new Map([[1.65, -158.679], [1.7, -171.212], [1.8, -191.644], [1.85, -204.276], [1.9, -211.547], [2.1, -240.324]]);
  const base = t ? f(accel * t + (offsets.get(t) ?? -58.8 * t * t)) : f(forwardAccel);
  return f(f(base + petValue) + 0);
}

/** The spec a run uses: the bundled spec with its flying pet's start accelerations. */
export function simSpec<T extends object>(spec: T, sim: Pick<ReplaySimConfig, "flyingPet">): T {
  if (!sim.flyingPet) return spec;
  return { ...spec, startForwardAccelItem: sim.flyingPet.startForwardAccelItem,
    startForwardAccelSpeed: sim.flyingPet.startForwardAccelSpeed };
}

export interface KartaiKeyLog {
  /** Ms between steps. */
  dt: number;
  /** Action layout of the states in `k`: 1 (absent) = KartAction, 2 = KeyAction (then a state with a tap is logged on every step it is used). */
  av?: number;
  k: number[];
  e: number[];
  sim?: ReplaySimConfig;
  chk?: number[];
  /** Race time (ms) of the finish, when the run finished. */
  finish?: number;
}

/** The placeholder collision box of runs before 2026-11-30 (KartSim's physics-test values). */
export const PLACEHOLDER_COLLISION: KartCollision = { rawHalfWidth: 0.9, rawHalfLength: 1.5, scaleX: 1, scaleY: 1, rawHeight: 1 };

export function encodeKeyLog(log: KartaiKeyLog): string {
  return (log.sim ? KEY_LOG_PREFIX : KEY_LOG_PREFIX_V1) + JSON.stringify(log);
}

export function parseKeyLog(description: string | undefined): KartaiKeyLog | undefined {
  if (!description) return undefined;
  const prefix = description.startsWith(KEY_LOG_PREFIX) ? KEY_LOG_PREFIX
    : description.startsWith(KEY_LOG_PREFIX_V1) ? KEY_LOG_PREFIX_V1 : undefined;
  if (!prefix) return undefined;
  try {
    const log = JSON.parse(description.slice(prefix.length)) as KartaiKeyLog;
    return Array.isArray(log.k) && Array.isArray(log.e) ? log : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Held keys at `timeMs`: the last change at or before it. With `exactTaps`
 * (v2 logs) a tap counts only in the step it was logged for: after it, the
 * same keys stay held without the tap.
 */
export function keyStateAt(log: KartaiKeyLog, timeMs: number, exactTaps = false): number {
  let low = 0;
  let high = log.k.length / 2 - 1;
  let state = 0;
  let at = -Infinity;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (log.k[mid * 2]! <= timeMs) { state = log.k[mid * 2 + 1]!; at = log.k[mid * 2]!; low = mid + 1; }
    else high = mid - 1;
  }
  if (exactTaps && at !== timeMs) {
    const keys = keyActionFromState(state);
    if (hasTap(keys)) state = keyActionState(withoutTaps(keys));
  }
  return state;
}

/** The held keys a tap leaves behind. */
export function withoutTaps(keys: KeyAction): KeyAction {
  const t = (v: number) => v === TAP ? 1 : v;
  return { left: t(keys.left), right: t(keys.right), forward: t(keys.forward), drift: t(keys.drift),
    boost: t(keys.boost), exceed: t(keys.exceed) };
}

/** Records checkpoints while a race runs (one every CHECKPOINT_MS of episode clock). */
export function checkpointDue(previousClockMs: number, clockMs: number): boolean {
  return Math.floor(previousClockMs / CHECKPOINT_MS) !== Math.floor(clockMs / CHECKPOINT_MS);
}

export function checkpointOf(clockMs: number, kart: any): number[] {
  const p = kart.body.position;
  return [clockMs, p.x, p.y, p.z, kart.runtime.committedGauge, kart.runtime.pendingGauge];
}

/** Largest position difference (m) between a recorded and a re-run checkpoint. */
export function checkpointDistance(recorded: number[], offset: number, rerun: number[]): number {
  return Math.hypot(recorded[offset + 1]! - rerun[1]!, recorded[offset + 2]! - rerun[2]!,
    recorded[offset + 3]! - rerun[3]!);
}

// ---------------------------------------------------------------- re-running a key log

/** Feeds a recorded key log into a RaceStepper and checks its checkpoints. */
export class KeyLogPlayer {
  private chkIndex = 0;
  /** Largest checkpoint position difference so far (m), and where it happened. */
  maxDeviation = 0;
  maxDeviationAtMs = 0;
  checkpointsChecked = 0;

  constructor(readonly log: KartaiKeyLog, readonly stepper: RaceStepper) {}

  /** Keys for the step that ends at `endClockMs` (keys at t were applied in the step ending at t). */
  actionForStepEnding(endClockMs: number): KartAction | KeyAction {
    const state = keyStateAt(this.log, endClockMs, this.log.av === 2);
    return this.log.av === 2 ? keyActionFromState(state) : actionFromState(state);
  }

  /** One physics frame of the recorded race; checks a checkpoint when one falls on this frame. */
  frame(): ReturnType<RaceStepper["frame"]> {
    const s = this.stepper;
    const action = s.atStepBoundary ? this.actionForStepEnding(s.clockMs + s.options.tickMs) : undefined;
    const result = s.frame(action);
    this.check();
    return result;
  }

  private check(): void {
    const chk = this.log.chk;
    if (!chk) return;
    const clock = this.stepper.clockMs;
    while (this.chkIndex < chk.length && chk[this.chkIndex]! < clock) this.chkIndex += CHECKPOINT_FIELDS;
    if (this.chkIndex >= chk.length || chk[this.chkIndex] !== clock) return;
    const d = checkpointDistance(chk, this.chkIndex, checkpointOf(clock, this.stepper.kart));
    this.checkpointsChecked += 1;
    if (d > this.maxDeviation) { this.maxDeviation = d; this.maxDeviationAtMs = clock; }
  }

  /** Verify the first checkpoint (the placed start) without running a frame. */
  checkStart(): void { this.check(); }
}
