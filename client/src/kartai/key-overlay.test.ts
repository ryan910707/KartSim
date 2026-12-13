import assert from "node:assert/strict";
import test from "node:test";
import { kartaiStateAt, parseKartaiKeyLog } from "./key-overlay";

test("kartai key log: parse the description and look up held keys by time", () => {
  const log = parseKartaiKeyLog('KARTAI_KEYS/1 {"dt":32,"k":[0,0,7008,4,9000,13],"e":[7008,1]}');
  assert.ok(log);
  assert.equal(kartaiStateAt(log, 0), 0);
  assert.equal(kartaiStateAt(log, 7000), 0);
  assert.equal(kartaiStateAt(log, 7008), 4);      // ← + ↑
  assert.equal(kartaiStateAt(log, 8999), 4);
  assert.equal(kartaiStateAt(log, 9000), 13);     // ← + ↑ + drift
  assert.equal(kartaiStateAt(log, 99999), 13);
});

test("kartai key log: ordinary replays have no overlay", () => {
  assert.equal(parseKartaiKeyLog(""), undefined);
  assert.equal(parseKartaiKeyLog(undefined), undefined);
  assert.equal(parseKartaiKeyLog("一般的錄像說明"), undefined);
  assert.equal(parseKartaiKeyLog("KARTAI_KEYS/1 {broken"), undefined);
});

test("kartai key log v2: each key on its own, taps flash only on their step", async () => {
  const { keyActionState } = await import("./replay-core");
  const { kartaiKeysAt } = await import("./key-overlay");
  const both = keyActionState({ left: 1, right: 2, forward: 1, drift: 1, boost: 0, exceed: 0 });
  const held = keyActionState({ left: 1, right: 1, forward: 1, drift: 1, boost: 0, exceed: 0 });
  const log = parseKartaiKeyLog(`KARTAI_KEYS/2 {"dt":32,"av":2,"k":[7008,${both},7040,${held}],"e":[]}`);
  assert.ok(log);
  assert.deepEqual(kartaiKeysAt(log, 7008), { left: 1, right: 2, forward: 1, drift: 1, boost: 0, exceed: 0 });
  assert.equal(kartaiKeysAt(log, 6990).right, 2, "a tap shows during its step (t − dt, t]");
  assert.equal(kartaiKeysAt(log, 7020).right, 1, "after its step the key is just held");
  assert.deepEqual(kartaiKeysAt(log, 7040), { left: 1, right: 1, forward: 1, drift: 1, boost: 0, exceed: 0 });
});
