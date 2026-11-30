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
