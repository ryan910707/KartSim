import { tr } from "../i18n/locale";
import { parseKeyLog } from "../kartai/replay-core";
import { noteReplayRecorded } from "./ready-replays";

/**
 * The record key for an imported kartai replay: the track's record key plus
 * `\0kartai:<hash>`, so each AI file is its own 我的回放 entry and the
 * player's own record ghost for the track is left alone. The same file
 * imported twice gets the same key.
 */
export function kartaiReplayKey(recordKey: string, description: string | undefined, bytes: Uint8Array): string {
  if (!parseKeyLog(description)) return recordKey;
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 0x01000193) >>> 0;
  return `${recordKey}\0kartai:${hash.toString(16).padStart(8, "0")}`;
}
/** Import, export, and track-switch workflow for the Ghost menu. */

export interface GhostImportSelection {
  trackId: string;
  speed: unknown;
  booster: unknown;
  version: unknown;
}

export interface GhostImportSource {
  record: { stamps: unknown[] };
}

export interface GhostImportResult {
  key: string;
  sources: GhostImportSource[];
  summary: Record<string, unknown>;
}

export interface GhostMenuOptions {
  currentGhostKey(): string | undefined;
  deleteGhost(key: string): Promise<unknown>;
  exportGhost?(key: string): Promise<unknown>;
  reportError(message: string): void;
  speedVersion(): unknown;
  resolveGhostKartTitle(kartId: unknown): Promise<string | undefined>;
  importGhost(key: string, sources: GhostImportSource[],
    summary: Record<string, unknown>, bytes: Uint8Array): Promise<unknown>;
  resolveGhostTrack(trackId: string): Promise<{
    track: { title: string; id: string };
    selection?: unknown;
  } | undefined>;
  selectGhostTrack(selection: unknown, speed: unknown, booster: unknown,
    version: unknown): Promise<unknown>;
}

export interface GhostMenuHost {
  options: GhostMenuOptions;
  input: { files?: ArrayLike<{ arrayBuffer(): Promise<ArrayBuffer> }> | null;
    value: string };
  disposed: boolean;
  importRevision: number;
  pendingTrackSwitch?: Promise<unknown>;
  isCurrentImport(revision: number): boolean;
  switchToImportedTrack(selection: GhostImportSelection, zCeiling: number,
    frameCount: number, revision: number): Promise<void>;
}

export interface GhostMenuImportDependencies {
  decodeKsv(bytes: Uint8Array): {
    info: { players: Array<{ equipment: { kart?: unknown } }>; description?: string };
    zCeiling: number;
  };
  toGhostRecord(info: unknown, speedVersion: unknown): GhostImportResult;
  toSelection(info: unknown, speedVersion: unknown): GhostImportSelection;
  selectionLabel(selection: GhostImportSelection): string;
  mergeTrackSelection(selection: unknown,
    track: { title: string; id: string }): unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function deleteGhostFromMenu(host: GhostMenuHost): Promise<void> {
  const key = host.options.currentGhostKey();
  if (!key) {
    host.options.reportError(tr("当前地图没有记录，无法删除影子。"));
    return;
  }
  try {
    await host.options.deleteGhost(key);
  } catch (error) {
    host.options.reportError(tr("删除失败：{value}", { value: String(errorMessage(error)) }));
  }
}

export async function exportGhostFromMenu(host: GhostMenuHost): Promise<void> {
  const key = host.options.currentGhostKey();
  if (!key) {
    host.options.reportError(tr("当前地图没有记录，无法导出 KSV。 "));
    return;
  }
  try {
    if (!host.options.exportGhost) throw new Error(tr("导出功能尚未就绪。 "));
    await host.options.exportGhost(key);
  } catch (error) {
    host.options.reportError(tr("导出失败：{value}", { value: String(errorMessage(error)) }));
  }
}

export function isCurrentGhostImport(host: GhostMenuHost,
  revision: number): boolean {
  return !host.disposed && host.importRevision === revision;
}

export async function importSelectedGhostFile(host: GhostMenuHost,
  dependencies: GhostMenuImportDependencies): Promise<void> {
  const file = host.input.files?.[0];
  if (!file || host.disposed) return;
  const revision = ++host.importRevision;
  const speedVersion = host.options.speedVersion();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!host.isCurrentImport(revision)) return;
    const { info, zCeiling } = dependencies.decodeKsv(bytes);
    const imported = dependencies.toGhostRecord(info, speedVersion);
    const selection = dependencies.toSelection(info, speedVersion);
    const kartId = info.players[0]?.equipment.kart;
    const kartName = kartId === undefined ? ""
      : (await host.options.resolveGhostKartTitle(kartId)) ?? "";
    if (!host.isCurrentImport(revision)) return;
    // kartai: every AI replay keeps its own card in 我的回放 instead of taking the
    // track's record slot (which holds one ghost and would be overwritten).
    const key = kartaiReplayKey(imported.key, info.description, bytes);
    await host.options.importGhost(key, imported.sources,
      { ...imported.summary, kartName }, bytes);
    if (key !== imported.key) noteReplayRecorded(key);
    if (!host.isCurrentImport(revision)) return;
    const frameCount = Math.max(...imported.sources.map(source =>
      source.record.stamps.length));
    await host.switchToImportedTrack(selection, zCeiling, frameCount, revision);
  } catch (error) {
    if (host.isCurrentImport(revision)) {
      host.options.reportError(tr("导入失败：{value}", { value: String(errorMessage(error)) }));
    }
  } finally {
    if (host.isCurrentImport(revision)) host.input.value = "";
  }
}

export async function switchToImportedGhostTrack(host: GhostMenuHost,
  selection: GhostImportSelection, zCeiling: number, frameCount: number,
  revision: number,
  dependencies: GhostMenuImportDependencies): Promise<void> {
  const found = await host.options.resolveGhostTrack(selection.trackId);
  if (!host.isCurrentImport(revision)) return;
  if (!found) {
    host.options.reportError(
      tr("已导入影子：地图 {value} 不在当前目录，无法自动切换 {value2}（zCeiling {value3}，{value4} 帧）", { value: String(selection.trackId), value2: String(dependencies.selectionLabel(selection)), value3: String(zCeiling), value4: String(frameCount) }),
    );
    return;
  }
  if (!found.selection) {
    host.options.reportError(
      tr("已导入影子：{value} ({value2})；READY 未就绪，未能自动切换 {value3}（zCeiling {value4}，{value5} 帧）", { value: String(found.track.title), value2: String(found.track.id), value3: String(dependencies.selectionLabel(selection)), value4: String(zCeiling), value5: String(frameCount) }),
    );
    return;
  }
  if (host.pendingTrackSwitch) {
    await host.pendingTrackSwitch.catch(() => {});
  }
  if (!host.isCurrentImport(revision)) return;
  const pending = host.options.selectGhostTrack(
    dependencies.mergeTrackSelection(found.selection, found.track),
    selection.speed, selection.booster, selection.version,
  );
  host.pendingTrackSwitch = pending;
  try {
    await pending;
  } finally {
    if (host.pendingTrackSwitch === pending) host.pendingTrackSwitch = undefined;
  }
}
