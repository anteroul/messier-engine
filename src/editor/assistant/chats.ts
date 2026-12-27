// The assistant's conversations, kept in this browser per project, so a reload (or a day) doesn't lose them. Messages
// are stored as they are, provider's own records included, so a chat can go on where it stopped.
import type { ChatMessage } from '../../agent/llm/llm';
import { idbDone, idbRequest, openHistoryDB } from '../historyDB';

/** Chats kept per project; the ones left longest go first. */
const KEPT_CHATS = 30;

export interface ChatRecord {
  id: string;
  project: string;
  /** The first thing the user asked. */
  title: string;
  /** When it was last used. */
  time: number;
  messages: ChatMessage[];
  /** What the next request starts with, in tokens (Conversation.tokens). */
  tokens: number;
  /** What it cost so far, in dollars, as far as prices are known. */
  cost: number;
}

export const newChatId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export async function saveChat(chat: ChatRecord): Promise<void> {
  const db = await openHistoryDB();
  const tx = db.transaction('chats', 'readwrite');
  const done = idbDone(tx);
  const store = tx.objectStore('chats');
  store.put(chat);
  const mine = (await idbRequest<ChatRecord[]>(store.getAll())).filter((c) => c.project === chat.project).sort((a, b) => b.time - a.time);
  for (const old of mine.slice(KEPT_CHATS)) store.delete(old.id);
  await done;
}

/** A project's chats, the last used first. */
export async function listChats(project: string): Promise<ChatRecord[]> {
  const db = await openHistoryDB();
  const all = await idbRequest<ChatRecord[]>(db.transaction('chats').objectStore('chats').getAll());
  return all.filter((c) => c.project === project).sort((a, b) => b.time - a.time);
}

export async function deleteChat(id: string): Promise<void> {
  const db = await openHistoryDB();
  const tx = db.transaction('chats', 'readwrite');
  tx.objectStore('chats').delete(id);
  await idbDone(tx);
}

export function chatTitle(messages: readonly ChatMessage[]): string {
  const first = messages.find((m) => m.role === 'user');
  const text = first?.role === 'user' ? first.text.replace(/\s+/g, ' ').trim() : '';
  return text.length > 70 ? `${text.slice(0, 69)}…` : text || 'Chat';
}
