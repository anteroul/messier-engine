// The editor's second IndexedDB database: project snapshots (snapshots.ts) and the assistant's chats
// (assistant/chats.ts). Apart from the project autosave's (project.ts), so neither can block the other's upgrades.
let dbPromise: Promise<IDBDatabase> | null = null;

export type HistoryStore = 'snapshots' | 'blobs' | 'chats';

export function openHistoryDB(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('messier-history', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('snapshots', { keyPath: 'id' });
      req.result.createObjectStore('blobs');
      req.result.createObjectStore('chats', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  }));
}

export function idbRequest<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

export function idbDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}
