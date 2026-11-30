/**
 * kartai key overlay: while a replay is watched (OB 观看), show the keys the
 * AI held and its start boost / mini boost / nitro / wall-hit moments.
 *
 * The key log travels inside the .ksv itself, in the header's `description`
 * text, written by kartai (kartai/sim/ksv.ts):
 *
 *   KARTAI_KEYS/1 {"dt":32,"k":[t, state, …],"e":[t, events, …]}
 *   KARTAI_KEYS/2 the same plus the recipe for the true replay (replay-core.ts)
 *
 * Times are on the ghost timeline (the countdown starts at 0, GO is 7000 ms),
 * the same clock the replay viewer plays (ReplayClock.current).
 * state = steer + 3·throttle + 9·drift + 18·boost
 *   steer 0 none / 1 left / 2 right; throttle 0 none / 1 forward / 2 brake.
 * events bits: 1 start boost, 2 mini boost, 4 nitro, 8 wall hit, 16 drift start,
 * 32 gauge full (a nitro gained).
 * A .ksv without the prefix (any normal replay) shows no overlay.
 */
import { decodeKsvFile } from "../game/ghost/ksv-codec";
import { ksvCompression } from "../codecs/ksv-compression";

export type { KartaiKeyLog } from "./replay-core";
import { keyStateAt, parseKeyLog, type KartaiKeyLog } from "./replay-core";

/** The key log (KARTAI_KEYS/1 or /2) of a description, or undefined for a normal replay. */
export const parseKartaiKeyLog = parseKeyLog;

/** Read the key log from .ksv bytes, or undefined for a replay without one. */
export function readKartaiKeyLog(ksv: Uint8Array, trackId: string): KartaiKeyLog | undefined {
  const preferred = trackId.toLowerCase() === "transformer_r02" ? 3000 : 1500;
  for (const zCeiling of [preferred, preferred === 1500 ? 3000 : 1500]) {
    try {
      return parseKartaiKeyLog(decodeKsvFile(ksv, zCeiling, ksvCompression).description);
    } catch { /* try the other z ceiling */ }
  }
  return undefined;
}

/** Held keys at `timeMs`: the last change at or before it. */
export const kartaiStateAt = keyStateAt;

const EVENT_LABELS: Array<[number, string, string]> = [
  [1, "起步加速", "#38d39f"],
  [2, "小噴", "#4fb3ff"],
  [4, "氮氣", "#c38bff"],
  [16, "甩尾", "#ffb347"],
  [32, "集滿", "#ffd23f"],
  [8, "撞牆", "#ff5d5d"],
];
const EVENT_SHOW_MS = 700;

const STYLE = `
.kartai-keys { position: absolute; left: 24px; top: 50%; transform: translateY(-50%); z-index: 50;
  pointer-events: none; font: 600 14px/1 system-ui, sans-serif; color: #fff;
  background: rgba(10, 16, 28, 0.55); border-radius: 10px; padding: 12px; display: grid; gap: 10px; }
.kartai-keys .title { font-size: 11px; letter-spacing: .08em; opacity: .7; text-align: center; }
.kartai-keys .arrows { display: grid; grid-template-columns: repeat(3, 44px); grid-template-rows: repeat(2, 44px); gap: 4px; }
.kartai-keys .key { display: grid; place-items: center; border-radius: 6px; border: 2px solid rgba(255,255,255,.35);
  background: rgba(255,255,255,.08); transition: background 40ms, border-color 40ms; }
.kartai-keys .key.on { background: #ffd23f; border-color: #ffd23f; color: #1a1a1a; }
.kartai-keys .up { grid-column: 2; grid-row: 1; }
.kartai-keys .left { grid-column: 1; grid-row: 2; }
.kartai-keys .down { grid-column: 2; grid-row: 2; }
.kartai-keys .right { grid-column: 3; grid-row: 2; }
.kartai-keys .mods { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.kartai-keys .mods .key { height: 32px; font-size: 13px; }
.kartai-keys .mods .key.on.drift { background: #ffb347; border-color: #ffb347; }
.kartai-keys .mods .key.on.nitro { background: #c38bff; border-color: #c38bff; }
.kartai-keys .events { display: grid; gap: 4px; min-height: 22px; }
.kartai-keys .event { border-radius: 4px; padding: 4px 6px; text-align: center; color: #111; }
`;

export interface KartaiKeyOverlay { dispose(): void }

/** Mount the overlay on `root` and follow `nowMs()` (the replay clock) every frame. */
export function mountKartaiKeyOverlay(root: HTMLElement, log: KartaiKeyLog,
  nowMs: () => number): KartaiKeyOverlay {
  const style = document.createElement("style");
  style.textContent = STYLE;
  const panel = document.createElement("div");
  panel.className = "kartai-keys";
  panel.innerHTML = `
    <div class="title">AI 按鍵</div>
    <div class="arrows">
      <div class="key up">↑</div><div class="key left">←</div>
      <div class="key down">↓</div><div class="key right">→</div>
    </div>
    <div class="mods"><div class="key drift">漂移</div><div class="key nitro">氮氣</div></div>
    <div class="events"></div>`;
  if (getComputedStyle(root).position === "static") root.style.position = "relative";
  root.append(style, panel);
  const key = (name: string) => panel.querySelector<HTMLElement>(`.${name}`)!;
  const keys = { up: key("up"), down: key("down"), left: key("left"), right: key("right"),
    drift: key("drift"), nitro: key("nitro") };
  const eventsBox = panel.querySelector<HTMLElement>(".events")!;

  let lastState = -1;
  let lastEvents = "";
  let frame = 0;
  const render = () => {
    const time = nowMs();
    const state = kartaiStateAt(log, time);
    if (state !== lastState) {
      lastState = state;
      const steer = state % 3, throttle = Math.floor(state / 3) % 3;
      const drift = Math.floor(state / 9) % 2, boost = Math.floor(state / 18) % 2;
      keys.left.classList.toggle("on", steer === 1);
      keys.right.classList.toggle("on", steer === 2);
      keys.up.classList.toggle("on", throttle === 1);
      keys.down.classList.toggle("on", throttle === 2);
      keys.drift.classList.toggle("on", drift === 1);
      keys.nitro.classList.toggle("on", boost === 1);
    }
    // Events in the last EVENT_SHOW_MS of replay time.
    let bits = 0;
    for (let i = 0; i < log.e.length; i += 2) {
      const at = log.e[i]!;
      if (at > time) break;
      if (time - at <= EVENT_SHOW_MS) bits |= log.e[i + 1]!;
    }
    const shown = EVENT_LABELS.filter(([bit]) => bits & bit);
    const signature = shown.map(([, label]) => label).join(",");
    if (signature !== lastEvents) {
      lastEvents = signature;
      eventsBox.replaceChildren(...shown.map(([, label, color]) => {
        const tag = document.createElement("div");
        tag.className = "event";
        tag.style.background = color;
        tag.textContent = label;
        return tag;
      }));
    }
    frame = requestAnimationFrame(render);
  };
  frame = requestAnimationFrame(render);
  return {
    dispose() {
      cancelAnimationFrame(frame);
      panel.remove();
      style.remove();
    },
  };
}
