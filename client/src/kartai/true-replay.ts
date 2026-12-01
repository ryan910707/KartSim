/**
 * kartai 真實回放 (true replay): re-run an AI race from the key log in its
 * .ksv, on the player's own race pipeline, so the screen is the game itself:
 * dashboard and drift gauge, nitro slots, drift smoke and skid marks, wheels,
 * chase camera and sound.
 *
 * How it stays identical to training:
 *   - the race clock is virtual: every stage update advances exactly one
 *     physics frame (sim.frameMs), however fast the display runs
 *     (app/frame-loop.ts asks virtualFrames());
 *   - the physics frames are run by replay-core.ts's RaceStepper, the same
 *     code kartai trains with (timeattack/driving-loop.ts calls run());
 *   - the kart is rebuilt with the run's own settings (spec tuning, collision
 *     box, charger) and placed on the start line as kartai places it;
 *   - keyboard input is ignored, nitro-seamless is off and the dual booster
 *     auto-arms, as in training.
 * Checkpoints recorded in training (KARTAI_KEYS/2) are compared every frame
 * and the console shows 同步 ✓ or the deviation.
 *
 * It runs as a story race (selection.story) so the result is never saved as
 * the player's record nor settled with the server.
 */
import { tr } from "../i18n/locale";
import { bundledVehicleSpecCatalog } from "../physics/bundled";
import { vehiclePhysicsParameters } from "../driving/physics-parameters";
import type { ReadyOptions, ReadySelection } from "../timeattack/ready-flow";
import type { ReadyHomeController } from "../timeattack/ready-home";
import {
  COUNTDOWN_MS, KeyLogPlayer, PLACEHOLDER_COLLISION, RaceStepper, simSpec,
  type KartaiKeyLog, type ReplaySimConfig,
} from "./replay-core";
import { mountKartaiKeyOverlay, type KartaiKeyOverlay } from "./key-overlay";

/** Settings of v1 replays (before 2026-11-30): kart 1587, 32 ms frames, placeholder box, charger off. */
function legacySim(log: KartaiKeyLog, laps: number): ReplaySimConfig {
  return {
    kartId: 1587, speedClass: 7, engineGrade: 9,
    visual: { transformTime: 700, autoChargeLowSpeed: 120, isTransformAutoCharge: true,
      wheelPosition: Math.fround(0.8), driftGaugeReset: true },
    collision: { ...PLACEHOLDER_COLLISION }, charger: false, frameMs: 32, tickMs: log.dt, laps,
  };
}

/** A checkpoint further off than this counts as out of sync. */
const SYNC_TOLERANCE_M = 0.05;
const SPEEDS = [0.25, 0.5, 1, 2];

export class TrueReplay {
  readonly sim: ReplaySimConfig;
  speed = 1;
  paused = false;
  stepper: RaceStepper | undefined;
  player: KeyLogPlayer | undefined;
  private virtualNow: number | undefined;
  private lastReal = 0;
  private accumulated = 0;
  private originNowMs = 0;
  /** The race stage's host (has returnToReady, which the Ready controller's host does not). */
  raceHost: { returnToReady?(): unknown } | undefined;

  constructor(readonly log: KartaiKeyLog, laps: number) {
    this.sim = log.sim ?? legacySim(log, laps);
  }

  get frameMs(): number { return this.sim.frameMs; }
  /** Episode clock (ms): 0 = start of the countdown, GO = 7000 (the ghost timeline). */
  get clockMs(): number { return this.stepper?.clockMs ?? 0; }
  get maxDeviation(): number { return this.player?.maxDeviation ?? 0; }
  get inSync(): boolean { return this.maxDeviation <= SYNC_TOLERANCE_M; }

  /**
   * The virtual stage times to run for one display frame: whole frames of
   * real time × speed (none while paused), at most 8 per display frame.
   */
  virtualFrames(realNowMs: number): number[] {
    if (this.virtualNow === undefined) {
      this.virtualNow = realNowMs;
      this.lastReal = realNowMs;
      return [realNowMs];
    }
    const dt = Math.min(250, Math.max(0, realNowMs - this.lastReal));
    this.lastReal = realNowMs;
    if (!this.paused) this.accumulated += dt * this.speed;
    const times: number[] = [];
    while (this.accumulated >= this.frameMs && times.length < 8) {
      this.accumulated -= this.frameMs;
      this.virtualNow += this.frameMs;
      times.push(this.virtualNow);
    }
    if (times.length === 8) this.accumulated = 0;
    return times;
  }

  /**
   * Called by the driving loop once the countdown has been scheduled
   * (lifecycle.startAtMs = now + 7000): rebuild and place the kart as kartai
   * does, and start the stepper at episode clock 0 = this frame.
   */
  begin(host: any, nowMs: number): void {
    this.raceHost = host;
    const physics = host.getPhysics();
    const track = host.getTrack();
    const sim = this.sim;
    const spec = simSpec(bundledVehicleSpecCatalog().lookup(sim.kartId, sim.speedClass).spec, sim);
    const tuning = vehiclePhysicsParameters(spec as never, sim.visual as never, sim.engineGrade) as Record<string, unknown>;
    if (!sim.charger) tuning.chargerEnabled = false;
    Object.assign(physics.tuning, tuning);
    physics.collisionShape.rawHalfWidth = sim.collision.rawHalfWidth;
    physics.collisionShape.rawHalfLength = sim.collision.rawHalfLength;
    // kartai's defaults: the dual booster auto-arms, no nitro-seamless.
    physics.dualBoostAuto = true;
    physics.dualBoostAutoArm = true;
    host.nitroSeamless?.setMode?.("off");
    physics.cancelControls();
    physics.resetFromRouteFrame(track.getStart());   // resets the runtime from the tuning above
    track.resetRouteState(physics, physics.body.position);
    const coordinator = host.session.coordinator;
    coordinator.synchronizePositionAnchor();
    this.stepper = new RaceStepper(physics, coordinator,
      { frameMs: sim.frameMs, tickMs: sim.tickMs, visual: sim.visual, laps: sim.laps });
    this.stepper.begin(nowMs, true);
    this.originNowMs = nowMs;
    this.player = new KeyLogPlayer(this.log, this.stepper);
    this.player.checkStart();
  }

  /**
   * The physics of this stage update: one recorded frame (more only if the
   * virtual clock skipped). Returns what coordinator.run would have.
   */
  run(nowMs: number): { schedule: any; route: any; gaugeFilled: boolean } {
    const stepper = this.stepper!;
    let result: ReturnType<KeyLogPlayer["frame"]> | undefined;
    let gaugeFilled = false;
    let guard = 0;
    do {
      result = this.player!.frame();
      gaugeFilled ||= result.gaugeFilled;
    } while (stepper.nowMs < nowMs && ++guard < 64);
    return { schedule: result.schedule, route: result.route, gaugeFilled };
  }

  /** The animation input the stepper consumed this frame (for the kart view's own animation). */
  animationInput(): unknown { return this.stepper?.lastAnimationInput; }

  /** Race time (ms from GO) on the replay clock. */
  get raceTimeMs(): number { return this.clockMs - COUNTDOWN_MS; }
  get physicsNowMs(): number { return this.stepper?.nowMs ?? this.originNowMs; }
}

/** The true replay of a race session, if it is one (carried by its story request). */
export function trueReplayOf(session: unknown): TrueReplay | undefined {
  const replay = (session as { selection?: { story?: { kartaiReplay?: unknown } } } | undefined)
    ?.selection?.story?.kartaiReplay;
  return replay instanceof TrueReplay ? replay : undefined;
}

export interface TrueReplayRequest {
  trackId: string;
  trackPath: string;
  log: KartaiKeyLog;
  onReturn(): void;
}

/** Start the true replay of a kartai .ksv; resolves once the race is running. */
export async function startTrueReplay(controller: ReadyHomeController, request: TrueReplayRequest): Promise<void> {
  const host = controller.host;
  const library = host.getLibrary();
  if (!library) throw new Error(tr("缺少资源库。"));
  const previous = host.getSelection();
  if (!previous) throw new Error(tr("请先在计时赛选好车辆和人物。"));
  const previousOptions = host.getReadyOptions();
  const replay = new TrueReplay(request.log, request.log.sim?.laps ?? 3);
  const catalog = await library.timeAttackGarageCatalog() as
    { karts: Array<{ itemId: number; path: string; systemKey?: unknown }> };
  const kart = catalog.karts.find(entry => entry.itemId === replay.sim.kartId);
  if (!kart) throw new Error(tr("车库里没有 {kart} 号车。", { kart: String(replay.sim.kartId) }));
  const previousSeamless = (host as any).nitroSeamless?.getMode?.();
  let overlay: KartaiKeyOverlay | undefined;
  let console: TrueReplayConsole | undefined;
  const restore = (): void => {
    overlay?.dispose();
    console?.dispose();
    overlay = undefined;
    console = undefined;
    if (previousSeamless) (host as any).nitroSeamless?.setMode?.(previousSeamless);
    host.setSelection(previous);
    host.setReadyOptions(previousOptions);
    controller.homeRequested = true;
    controller.homePage = "single";
  };
  const selection: ReadySelection = {
    ...previous, mapPath: request.trackPath, trackId: request.trackId,
    vehiclePath: kart.path, vehicleItemId: kart.itemId, vehicleSystemKey: kart.systemKey,
    story: { ghosts: [], restore, onReturn: () => request.onReturn(), kartaiReplay: replay },
  } as ReadySelection;
  const options: ReadyOptions = { ...previousOptions, speed: replay.sim.speedClass === 4 ? 4 : 7,
    settingSpeed: replay.sim.speedClass === 4 ? 4 : 7, version: "国服", booster: 0, showGhost: false };
  await controller.startRaceFromReady(selection, options);
  if (controller.disposed) return;
  if (host.shell.current === "Ready") {
    restore();
    throw new Error(tr("录像未能开始播放。"));
  }
  const root = host.root as HTMLElement;
  overlay = mountKartaiKeyOverlay(root, request.log, () => replay.clockMs);
  console = new TrueReplayConsole(root, replay, () => {
    // Leave the race the way its menu does (race-asset-builder onMenu → host.returnToReady).
    const target = replay.raceHost?.returnToReady ? replay.raceHost : host as { returnToReady?(): unknown };
    Promise.resolve(target.returnToReady?.()).catch(error => {
      console?.showError(error instanceof Error ? error.message : String(error));
    });
  });
}

/** Pause / speed / exit buttons and the sync indicator (DOM, top centre). */
class TrueReplayConsole {
  private readonly element: HTMLDivElement;
  private readonly status: HTMLSpanElement;
  private readonly clock: HTMLSpanElement;
  private frame = 0;

  constructor(root: HTMLElement, private readonly replay: TrueReplay, onExit: () => void) {
    const style = document.createElement("style");
    style.textContent = `
.kartai-true { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 60;
  display: flex; gap: 6px; align-items: center; padding: 6px 10px; border-radius: 10px;
  background: rgba(10, 16, 28, 0.6); color: #fff; font: 600 13px/1 system-ui, sans-serif; }
.kartai-true button { font: inherit; color: #fff; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.3);
  border-radius: 6px; padding: 5px 9px; cursor: pointer; }
.kartai-true button.on { background: #ffd23f; border-color: #ffd23f; color: #1a1a1a; }
.kartai-true .tag { opacity: .75; margin-right: 4px; }
.kartai-true .ok { color: #38d39f; }
.kartai-true .bad { color: #ff5d5d; }
.kartai-true .clock { min-width: 64px; text-align: right; font-variant-numeric: tabular-nums; }`;
    this.element = document.createElement("div");
    this.element.className = "kartai-true";
    this.element.append(style);
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = tr("真實回放");
    this.element.append(tag);
    const pause = this.button(tr("暫停"), () => {
      replay.paused = !replay.paused;
      pause.textContent = replay.paused ? tr("播放") : tr("暫停");
    });
    const speedButtons = SPEEDS.map(speed => {
      const b = this.button(`${speed}×`, () => {
        replay.speed = speed;
        speedButtons.forEach((other, i) => other.classList.toggle("on", SPEEDS[i] === speed));
      });
      b.classList.toggle("on", speed === replay.speed);
      return b;
    });
    this.button(tr("離開"), onExit);
    this.clock = document.createElement("span");
    this.clock.className = "clock";
    this.status = document.createElement("span");
    this.element.append(this.clock, this.status);
    // Stop keyboard and pointer events reaching the race below.
    this.element.addEventListener("pointerdown", event => event.stopPropagation());
    root.append(this.element);
    const tick = (): void => {
      this.update();
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private button(label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", event => { event.stopPropagation(); onClick(); b.blur(); });
    this.element.append(b);
    return b;
  }

  private update(): void {
    const t = this.replay.raceTimeMs;
    this.clock.textContent = t < 0 ? `-${(-t / 1000).toFixed(1)}` : (t / 1000).toFixed(2);
    const r = this.replay;
    if (!r.log.chk) {
      this.status.className = "";
      this.status.textContent = tr("（舊檔，無檢查點）");
    } else if (r.inSync) {
      this.status.className = "ok";
      this.status.textContent = tr("同步 ✓");
    } else {
      this.status.className = "bad";
      this.status.textContent = tr("偏差 {m} m（{t} s）", {
        m: r.maxDeviation.toFixed(2), t: ((r.player!.maxDeviationAtMs - COUNTDOWN_MS) / 1000).toFixed(2) });
    }
  }

  showError(message: string): void {
    this.status.className = "bad";
    this.status.textContent = message;
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.element.remove();
  }
}
