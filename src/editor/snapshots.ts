// Project snapshots: whole copies of the project kept in this browser, taken before each AI session (the assistant's
// chats, an agent on the editor bridge) and by hand, and put back from ☰ → Snapshots…. The undo history covers single
// steps of the open page; a snapshot covers everything (all scenes, scripts, assets and settings) and a reload. Asset
// files are stored once per content, so a snapshot of an unchanged project costs little more than its scenes.
import { Project, type ProjectManifest } from '../engine';
import { idbDone, idbRequest, openHistoryDB } from './historyDB';

/** Snapshots kept per project; the oldest go first. */
export const KEPT_SNAPSHOTS = 12;

export interface SnapshotInfo {
  id: string;
  /** Which project it's of (see projectKey()). */
  project: string;
  time: number;
  /** Why it was taken. */
  label: string;
  scenes: number;
  scripts: number;
}

interface SnapshotRecord extends SnapshotInfo {
  manifest: string;
  /** Content hashes of each asset's files, by asset id, in file order. */
  files: Record<string, string[]>;
}

async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Hashing is the slow part, and assets rarely change: their byte arrays are replaced, never written to.
const hashes = new WeakMap<Uint8Array, string>();

/** Stores a snapshot. When nothing changed since the project's newest one, that one is returned instead. */
export async function takeSnapshot(project: Project, key: string, label: string): Promise<SnapshotInfo> {
  const manifest = JSON.stringify(project.manifest());
  const assets = project.referencedAssets();
  const files: Record<string, string[]> = {};
  const contents = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const a of assets) {
    files[a.id] = [];
    for (const f of a.files) {
      let h = hashes.get(f.bytes);
      if (!h) hashes.set(f.bytes, (h = await hash(f.bytes)));
      files[a.id].push(h);
      contents.set(h, f.bytes);
    }
  }
  const db = await openHistoryDB();
  const known = new Set((await idbRequest<IDBValidKey[]>(db.transaction('blobs').objectStore('blobs').getAllKeys())).map(String));
  const newest = (await records(key))[0];
  if (newest && newest.manifest === manifest && JSON.stringify(newest.files) === JSON.stringify(files)) return info(newest);
  const record: SnapshotRecord = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    project: key,
    time: Date.now(),
    label,
    scenes: project.scenes.length,
    scripts: project.scripts.length,
    manifest,
    files,
  };
  const tx = db.transaction(['snapshots', 'blobs'], 'readwrite');
  for (const [h, bytes] of contents) if (!known.has(h)) tx.objectStore('blobs').put(bytes, h);
  tx.objectStore('snapshots').put(record);
  await idbDone(tx);
  await prune(key);
  return info(record);
}

/** A project's snapshots, newest first. */
export async function listSnapshots(key: string): Promise<SnapshotInfo[]> {
  return (await records(key)).map(info);
}

export async function loadSnapshot(id: string): Promise<Project> {
  const db = await openHistoryDB();
  const record = await idbRequest<SnapshotRecord | undefined>(db.transaction('snapshots').objectStore('snapshots').get(id));
  if (!record) throw new Error("The snapshot isn't there any more");
  const wanted = [...new Set(Object.values(record.files).flat())];
  const store = db.transaction('blobs').objectStore('blobs');
  const blobs = new Map(await Promise.all(wanted.map(async (h) => [h, await idbRequest<Uint8Array<ArrayBuffer> | undefined>(store.get(h))] as const)));
  const lost = wanted.filter((h) => !blobs.get(h)).length;
  if (lost) throw new Error(`${lost} of its files ${lost > 1 ? 'are' : 'is'} missing from the browser's storage`);
  const manifest = JSON.parse(record.manifest) as ProjectManifest;
  // fromManifest() asks for files asset by asset, in order.
  const next = new Map<string, number>();
  return Project.fromManifest(manifest, (asset) => {
    const i = next.get(asset.id) ?? 0;
    next.set(asset.id, i + 1);
    return blobs.get(record.files[asset.id]?.[i] ?? '') ?? null;
  });
}

async function records(key: string): Promise<SnapshotRecord[]> {
  const db = await openHistoryDB();
  const all = await idbRequest<SnapshotRecord[]>(db.transaction('snapshots').objectStore('snapshots').getAll());
  return all.filter((r) => r.project === key).sort((a, b) => b.time - a.time);
}

/** Drops the oldest snapshots over the limit, then the files no snapshot uses. One transaction, so tabs don't race. */
async function prune(key: string): Promise<void> {
  const db = await openHistoryDB();
  const tx = db.transaction(['snapshots', 'blobs'], 'readwrite');
  const done = idbDone(tx);
  const all = await idbRequest<SnapshotRecord[]>(tx.objectStore('snapshots').getAll());
  const old = all.filter((r) => r.project === key).sort((a, b) => b.time - a.time).slice(KEPT_SNAPSHOTS);
  if (old.length) {
    for (const r of old) tx.objectStore('snapshots').delete(r.id);
    const used = new Set(all.filter((r) => !old.includes(r)).flatMap((r) => Object.values(r.files).flat()));
    for (const h of await idbRequest<IDBValidKey[]>(tx.objectStore('blobs').getAllKeys())) if (!used.has(String(h))) tx.objectStore('blobs').delete(h);
  }
  await done;
}

const info = ({ id, project, time, label, scenes, scripts }: SnapshotRecord): SnapshotInfo => ({ id, project, time, label, scenes, scripts });
