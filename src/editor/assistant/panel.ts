// The assistant's side panel (✦ Assistant, Ctrl+I): signing in to an AI provider, picking a model, and the chat. The
// model changes the open scene through the agent tools (editorHost.ts); each change is an undo step, and deleting
// asks first. Replies stream in; tool calls show as cards that open to their input and result.
import { el } from '../ui';
import type { Editor } from '../editor';
import type { Command } from '../history';
import { Conversation, type Listener } from '../../agent/llm/conversation';
import {
  exchangeOpenRouterCode, loadAccounts, loadSettings, maskKey, removeAccount, saveAccount, saveSettings, startOpenRouterSignIn, verifyAccount,
  waitForOAuthReply, type Account, type AssistantSettings,
} from './accounts';
import { addSpending, overLimit, spentThisMonth } from './budget';
import { chatTitle, deleteChat, listChats, newChatId, saveChat, type ChatRecord } from './chats';
import { inputTarget } from '../../agent/describe';
import { EditorAgent } from './editorHost';
import { VoiceInput } from './voice';
import { costOf, listedPrice, money } from '../../agent/llm/prices';
import { canMakeImages } from '../../agent/llm/images';
import { EFFORTS, LLMError, type Effort, type ImagePart, type ModelInfo, type ToolCall, type ToolResult, type Usage } from '../../agent/llm/llm';
import { renderMarkdown } from './markdown';
import { SYSTEM_PROMPT } from '../../agent/llm/prompt';
import { adapterFor, provider, PROVIDERS, type ProviderId } from '../../agent/llm/providers';

type Screen = 'chat' | 'signin' | 'account';

interface ReplyView {
  root: HTMLElement;
  text: HTMLElement;
  thinking: HTMLDetailsElement | null;
  thinkingText: HTMLElement | null;
  raw: string;
  rawThinking: string;
  pending: boolean;
}

interface ToolView {
  root: HTMLDetailsElement;
  id: string;
  name: string;
  status: HTMLElement;
  label: HTMLElement;
  body: HTMLElement;
  started: boolean;
}

export class AssistantPanel {
  readonly root: HTMLElement;
  private readonly body: HTMLElement;
  private readonly chip: HTMLElement;
  private readonly newChat: HTMLButtonElement;
  /** The arrow beside New chat: the project's earlier chats. */
  private readonly chatMenu: HTMLDetailsElement;
  private readonly agent: EditorAgent;
  private settings: AssistantSettings = loadSettings();
  private accounts = loadAccounts();
  private readonly models: Partial<Record<ProviderId, ModelInfo[]>> = {};
  private loading: Promise<ModelInfo[]> | null = null;
  private conversation = new Conversation(SYSTEM_PROMPT);
  private running: AbortController | null = null;
  private signingIn: AbortController | null = null;
  private screen: Screen = 'chat';
  private attachView = false;
  /** The conversation's place among the saved ones. */
  private chatId = newChatId();
  private chatCost = 0;
  /** A snapshot of the project was taken since this conversation was started or opened. */
  private snapshotTaken = false;

  // The chat: built once, kept while other screens show.
  private readonly chat: HTMLElement;
  private readonly log: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly send: HTMLButtonElement;
  private readonly modelSelect: HTMLSelectElement;
  private readonly effortSelect: HTMLSelectElement;
  private readonly attach: HTMLButtonElement;
  private readonly mic: HTMLButtonElement;
  private readonly voice: VoiceInput;

  constructor(private readonly editor: Editor) {
    this.agent = new EditorAgent(editor);
    this.chip = el('button', { class: 'assistant-chip', type: 'button', title: 'Account and model' });
    this.chip.addEventListener('click', () => this.go(this.screen === 'account' ? 'chat' : 'account'));
    this.newChat = el('button', { class: 'btn btn-small', type: 'button', title: 'Start a new conversation', text: 'New chat' });
    this.newChat.addEventListener('click', () => {
      this.go('chat');
      this.reset();
    });
    this.chatMenu = this.buildChatMenu();
    const close = el('button', { class: 'btn btn-small', type: 'button', title: 'Close (Ctrl+I)', 'aria-label': 'Close the assistant', text: '×' });
    close.addEventListener('click', () => this.setVisible(false));
    const title = el('div', { class: 'panel-title panel-title-row' }, [el('span', { text: 'Assistant' }), el('div', { class: 'group panel-actions' }, [this.chip, el('div', { class: 'btn-split' }, [this.newChat, this.chatMenu]), close])]);
    this.body = el('div', { class: 'assistant-body' });
    this.root = el('aside', { id: 'assistant-panel', class: 'panel assistant-panel', 'aria-label': 'Assistant' }, [title, this.body]);
    this.root.hidden = true;

    this.log = el('div', { class: 'assistant-log', role: 'log', 'aria-live': 'polite' });
    this.input = el('textarea', {
      class: 'assistant-input',
      rows: 3,
      placeholder: 'Ask for a change: "add a red sphere that bounces", "light this like a sunset"… (Enter sends, Shift+Enter: new line)',
      'aria-label': 'Message to the assistant',
      spellcheck: 'true',
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.submit();
      } else if (e.key === 'Escape' && this.running) {
        e.preventDefault();
        this.running.abort();
      }
    });
    this.send = el('button', { class: 'btn btn-primary assistant-send', type: 'button', text: 'Send' });
    this.send.addEventListener('click', () => (this.running ? this.running.abort() : void this.submit()));
    this.modelSelect = el('select', { class: 'assistant-model', 'aria-label': 'Model', title: 'Model' });
    this.modelSelect.addEventListener('change', () => this.setModel(this.modelSelect.value));
    this.effortSelect = el('select', { class: 'assistant-effort', 'aria-label': 'Effort', title: 'How much the model thinks: more is slower and costs more' });
    this.effortSelect.append(new Option('Effort: default', 'default'), ...EFFORTS.map((e) => new Option(`Effort: ${e}`, e)));
    this.effortSelect.addEventListener('change', () => {
      this.settings.effort = this.effortSelect.value as Effort | 'default';
      saveSettings(this.settings);
    });
    this.attach = el('button', { class: 'btn btn-small assistant-attach', type: 'button', text: '📷', title: 'Send a picture of the view with the message', 'aria-pressed': 'false' });
    this.attach.addEventListener('click', () => {
      this.attachView = !this.attachView;
      this.updateComposer();
    });
    this.mic = el('button', {
      class: 'btn btn-small assistant-mic', type: 'button', text: '🎤', 'aria-label': 'Dictate', 'aria-pressed': 'false',
      title: "Dictate the message. Your browser turns speech into text, usually on its maker's servers",
    });
    this.mic.hidden = !VoiceInput.supported;
    this.voice = new VoiceInput(this.input, () => this.updateComposer(), (message) => {
      this.log.append(el('div', { class: 'msg msg-notice', text: message }));
      this.scroll(true);
    });
    this.mic.addEventListener('click', () => this.voice.toggle());
    const row = el('div', { class: 'assistant-composer-row' }, [this.attach, this.mic, this.modelSelect, this.effortSelect, el('span', { class: 'spacer' }), this.send]);
    this.chat = el('div', { class: 'assistant-chat' }, [this.log, el('div', { class: 'assistant-composer' }, [this.input, row])]);
    this.greet();
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  setVisible(on: boolean): void {
    if (on === this.visible) return;
    this.root.hidden = !on;
    if (!on) this.voice.cancel();
    document.body.classList.toggle('assistant-open', on);
    if (on) {
      if (!this.account()) this.go('signin');
      else this.go(this.screen);
      if (this.screen === 'chat') this.input.focus();
      // The project may have been opened since the list was made.
      if (this.conversation.empty && !this.running) this.greet();
    }
    this.editor.assistantToggled();
  }

  toggle(): void {
    this.setVisible(!this.visible);
  }

  // ---- state

  private account(): Account | undefined {
    const id = this.settings.provider;
    return id ? this.accounts[id] : undefined;
  }

  private model(): ModelInfo | undefined {
    const id = this.settings.provider;
    const list = id ? this.models[id] : undefined;
    if (!id || !list?.length) return undefined;
    return list.find((m) => m.id === this.settings.models[id]) ?? provider(id).pickModel(list);
  }

  private setModel(id: string): void {
    const p = this.settings.provider;
    if (!p) return;
    this.settings.models[p] = id;
    saveSettings(this.settings);
    this.updateComposer();
  }

  /** The active account's models, fetched once (which also checks the key). */
  private ensureModels(): Promise<ModelInfo[]> {
    const account = this.account();
    if (!account) return Promise.reject(new LLMError('Sign in first', 'auth'));
    const cached = this.models[account.provider];
    if (cached) return Promise.resolve(cached);
    return (this.loading ??= verifyAccount(account)
      .then((list) => {
        this.models[account.provider] = list;
        return list;
      })
      .finally(() => {
        this.loading = null;
        this.updateComposer();
      }));
  }

  private go(screen: Screen, message = ''): void {
    if (screen !== 'signin') this.signingIn?.abort();
    this.screen = screen === 'chat' && !this.account() ? 'signin' : screen;
    if (this.screen === 'chat') {
      this.body.replaceChildren(this.chat);
      this.updateComposer();
      if (this.account() && !this.models[this.account()!.provider]) {
        this.ensureModels().catch((err) => this.problem(err as Error));
      }
    } else if (this.screen === 'signin') {
      this.body.replaceChildren(this.buildSignIn(this.settings.provider ?? 'anthropic', message));
    } else {
      this.body.replaceChildren(this.buildAccount());
    }
    this.updateChip();
  }

  private updateChip(): void {
    const a = this.account();
    const m = this.model();
    this.chip.textContent = a ? `${provider(a.provider).label}${m ? ` · ${m.name}` : ''} ▾` : 'Sign in ▾';
    this.newChat.disabled = this.running !== null || this.conversation.empty;
    const arrow = this.chatMenu.querySelector('summary')!;
    arrow.setAttribute('aria-disabled', String(this.running !== null));
    arrow.title = this.running ? 'Earlier chats (when the assistant is done)' : 'Earlier chats';
    if (this.running) this.chatMenu.open = false;
  }

  private updateComposer(): void {
    const id = this.settings.provider;
    const list = id ? (this.models[id] ?? []) : [];
    const model = this.model();
    const options = list.length ? list : model ? [model] : [];
    const same = this.modelSelect.options.length === options.length && options.every((m, i) => this.modelSelect.options[i].value === m.id);
    if (!same) this.modelSelect.replaceChildren(...options.map((m) => new Option(m.name, m.id)));
    if (!options.length) this.modelSelect.replaceChildren(new Option(this.loading ? 'Loading models…' : 'No models', ''));
    if (model) this.modelSelect.value = model.id;
    this.modelSelect.disabled = this.running !== null || !list.length;
    const efforts = model?.efforts ?? [];
    this.effortSelect.hidden = !efforts.length;
    for (const o of this.effortSelect.options) o.hidden = o.value !== 'default' && !efforts.includes(o.value as Effort);
    this.effortSelect.value = efforts.includes(this.settings.effort as Effort) ? this.settings.effort : 'default';
    this.effortSelect.disabled = this.running !== null;
    this.attach.hidden = !!model && !model.vision;
    this.mic.classList.toggle('active', this.voice.listening);
    this.mic.setAttribute('aria-pressed', String(this.voice.listening));
    this.mic.disabled = this.running !== null;
    this.attach.classList.toggle('active', this.attachView);
    this.attach.setAttribute('aria-pressed', String(this.attachView));
    this.send.textContent = this.running ? 'Stop' : 'Send';
    this.send.title = this.running ? 'Stop (Esc)' : 'Send (Enter)';
    this.send.classList.toggle('stop', this.running !== null);
    this.updateChip();
  }

  /** Clears the conversation. */
  reset(): void {
    if (this.running) return;
    this.conversation = new Conversation(SYSTEM_PROMPT);
    this.chatId = newChatId();
    this.chatCost = 0;
    this.snapshotTaken = false;
    this.greet();
    this.updateChip();
    this.input.focus();
  }

  /** What an empty chat shows: what the assistant does, and the project's earlier chats. */
  private greet(): void {
    const earlier = el('div', { class: 'assistant-chats' });
    void this.listEarlier(earlier);
    this.log.replaceChildren(
      el('div', { class: 'assistant-empty' }, [
        el('p', { text: 'Tell the assistant what to build or change in this scene: objects, lights, materials, physics, scripts.' }),
        el('p', { class: 'hint', text: 'Every change appears at once and is one undo step (Ctrl+Z). It asks before deleting anything, and keeps a snapshot of the project from before each chat (☰ → Snapshots…).' }),
        earlier,
      ]),
    );
  }

  private async listEarlier(into: HTMLElement): Promise<void> {
    let chats: ChatRecord[];
    try {
      chats = await listChats(this.editor.project.key);
    } catch {
      return; // No storage: no earlier chats.
    }
    if (!chats.length) return;
    into.replaceChildren(el('h4', { text: 'Earlier chats' }), ...chats.slice(0, 10).map((c) => this.chatRow(c, () => this.openChat(c))));
  }

  private chatRow(c: ChatRecord, pick: () => void): HTMLElement {
    const current = c.id === this.chatId;
    const open = el('button', { class: 'assistant-chat-open', type: 'button', title: c.title, 'aria-current': current && 'true' }, [
      el('span', { text: c.title }),
      el('time', { text: new Date(c.time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) }),
    ]);
    open.addEventListener('click', pick);
    const drop = el('button', { class: 'btn btn-small', type: 'button', title: 'Delete this chat', 'aria-label': `Delete the chat "${c.title}"`, text: '×' });
    const line = el('div', { class: 'assistant-chat-row' }, [open, drop]);
    drop.addEventListener('click', () => {
      if (this.running) return;
      deleteChat(c.id).then(
        () => {
          line.remove();
          // The open chat would be saved again with its next message.
          if (c.id === this.chatId) this.reset();
        },
        (err: Error) => this.problem(err),
      );
    });
    return line;
  }

  private buildChatMenu(): HTMLDetailsElement {
    const arrow = el('summary', { class: 'btn btn-small', title: 'Earlier chats', 'aria-label': 'Earlier chats', text: '▾' });
    const items = el('div', { class: 'menu-items assistant-chat-menu' });
    const menu = el('details', { class: 'menu' }, [arrow, items]);
    arrow.addEventListener('click', (e) => {
      if (this.running) e.preventDefault();
    });
    menu.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !menu.open) return;
      e.preventDefault();
      e.stopPropagation();
      menu.open = false;
      arrow.focus();
    });
    menu.addEventListener('toggle', () => void this.fillChatMenu(menu, items));
    return menu;
  }

  /** Lists every kept chat, read anew each time the menu opens. */
  private async fillChatMenu(menu: HTMLDetailsElement, items: HTMLElement): Promise<void> {
    items.replaceChildren();
    if (!menu.open) return;
    const chats = await listChats(this.editor.project.key).catch((): ChatRecord[] => []); // No storage: no earlier chats.
    if (!menu.open) return;
    items.replaceChildren(
      el('div', { class: 'menu-title', text: 'Earlier chats' }),
      ...chats.map((c) =>
        this.chatRow(c, () => {
          menu.open = false;
          this.go('chat');
          if (c.id !== this.chatId) this.openChat(c);
        }),
      ),
    );
    if (!chats.length) items.append(el('p', { class: 'hint', text: 'No earlier chats in this project yet.' }));
  }

  /** Shows a saved chat and goes on with it. */
  private openChat(chat: ChatRecord): void {
    if (this.running) return;
    this.conversation = new Conversation(SYSTEM_PROMPT, chat.messages, chat.tokens);
    this.chatId = chat.id;
    this.chatCost = chat.cost;
    this.snapshotTaken = false;
    this.log.replaceChildren();
    for (const m of chat.messages) {
      if (m.role === 'user') {
        this.log.append(el('div', { class: 'msg msg-user' }, [el('div', { class: 'msg-text', text: m.text })]));
      } else if (m.role === 'assistant') {
        if (m.text) this.log.append(el('div', { class: 'msg msg-assistant' }, [el('div', { class: 'msg-text' }, [renderMarkdown(m.text)])]));
      } else {
        for (const r of m.results) {
          const call = chat.messages.flatMap((x) => (x.role === 'assistant' ? x.toolCalls : [])).find((c) => c.id === r.callId);
          this.log.append(
            el('details', { class: `msg msg-tool ${r.isError ? 'failed' : 'done'}` }, [
              el('summary', {}, [
                el('span', { class: 'tool-icon', text: '⚙' }),
                el('span', { class: 'tool-label', text: call ? describeCall(call) : r.name }),
                el('span', { class: 'tool-status', text: r.isError ? '✕' : '✓' }),
              ]),
              el('div', { class: 'tool-body' }, [el('pre', { class: 'tool-result', text: pretty(r.text) })]),
            ]),
          );
        }
      }
    }
    this.log.append(el('div', { class: 'msg msg-notice', text: 'An earlier chat. The project may have changed since.' }));
    this.scroll(true);
    this.updateChip();
    this.input.focus();
  }

  private async keepChat(project: string): Promise<void> {
    const c = this.conversation;
    if (c.empty) return;
    await saveChat({ id: this.chatId, project, title: chatTitle(c.messages), time: Date.now(), messages: c.messages, tokens: c.tokens, cost: this.chatCost });
  }

  /** One copy of the project from before a chat's first change. The chat goes on without when it can't be kept. */
  private async takeSnapshot(): Promise<void> {
    if (this.snapshotTaken) return;
    this.snapshotTaken = true;
    try {
      await this.editor.project.snapshot('Before an assistant chat');
    } catch (err) {
      this.log.append(el('div', { class: 'msg msg-notice', text: `No snapshot of the project could be kept (${(err as Error).message}), so only undo takes this chat's changes back.` }));
    }
  }

  /** What a request cost, in dollars; null when the model has no known price. */
  private costOf(u: Usage, id: string): number | null {
    const p = this.settings.provider;
    const list = (p && this.models[p]) || [];
    const chosen = this.model();
    for (const m of [list.find((x) => x.id === id) ?? { id }, ...(chosen ? [chosen] : [])]) {
      const own = this.settings.prices[`${p}/${m.id}`];
      const cost = costOf(u, own ? { id: m.id, price: { ...own, cacheRead: own.input } } : m);
      if (cost !== null) return cost;
    }
    return null;
  }

  // ---- chat

  private spend(usage: Spent, cost: number | null): void {
    if (cost === null) return;
    usage.cost = (usage.cost ?? 0) + cost;
    this.chatCost += cost;
    addSpending(cost);
  }

  /** The account pictures are made with: the one in use, or another signed-in one whose service has an image model. */
  private imageAccount(): Account | null {
    const all = [this.account(), ...Object.values(this.accounts)];
    return all.find((a): a is Account => !!a && canMakeImages(a.provider)) ?? null;
  }

  private async submit(): Promise<void> {
    const text = this.input.value.trim();
    const account = this.account();
    if (!text || this.running) return;
    if (!account) return this.go('signin');
    this.voice.cancel();
    this.log.querySelector('.assistant-empty')?.remove();
    const controller = new AbortController();
    this.running = controller;
    this.input.value = '';
    const userItem = el('div', { class: 'msg msg-user' }, [el('div', { class: 'msg-text', text })]);
    this.log.append(userItem);
    this.scroll(true);
    this.updateComposer();
    const before = this.agent.commands.length;
    const usage: Spent = { input: 0, output: 0, cacheRead: 0, model: '', cost: null };
    const project = this.editor.project.key;
    try {
      await this.takeSnapshot();
      const models = await this.ensureModels();
      const model = this.model() ?? models[0];
      const images: ImagePart[] = [];
      if (this.attachView && model.vision) {
        const shot = await this.agent.capture('editor');
        images.push({ mediaType: 'image/jpeg', data: shot.data });
        userItem.append(el('div', { class: 'msg-note', text: '📷 with a picture of the view' }));
        // One message at a time: pictures cost tokens on every request after this one too.
        this.attachView = false;
      }
      const allow = () => overLimit(this.settings.limits, usage.cost ?? 0, spentThisMonth());
      const painter = this.imageAccount();
      const tools = this.agent.tools(model.vision, painter && { account: painter, allow, paid: (cost) => this.spend(usage, cost) });
      await this.conversation.send({
        adapter: adapterFor(account.provider, account.key, account.baseUrl),
        model,
        effort: this.settings.effort === 'default' ? undefined : this.settings.effort,
        text,
        images,
        context: this.agent.context(),
        runner: this.agent.runner(tools, this.settings.confirmDeletes),
        listener: this.listener(usage),
        signal: controller.signal,
        allow,
      });
    } catch (err) {
      this.problem(err as Error);
    } finally {
      this.running = null;
      void this.keepChat(project).catch(() => undefined);
      this.footer(this.agent.commands.slice(before), usage);
      this.updateComposer();
      if (this.visible && this.screen === 'chat') this.input.focus();
    }
  }

  /** Updates the log as the conversation goes. */
  private listener(usage: Spent): Listener {
    let reply: ReplyView | null = null;
    const tools: ToolView[] = [];
    let frame = 0;
    const render = () => {
      frame = 0;
      if (!reply) return;
      reply.text.replaceChildren(renderMarkdown(reply.raw));
      if (reply.thinkingText) reply.thinkingText.textContent = reply.rawThinking;
      this.scroll();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };
    const newReply = (): ReplyView => {
      const text = el('div', { class: 'msg-text' });
      const root = el('div', { class: 'msg msg-assistant pending' }, [text]);
      this.log.append(root);
      this.scroll();
      return { root, text, thinking: null, thinkingText: null, raw: '', rawThinking: '', pending: true };
    };
    const settle = () => {
      if (frame) cancelAnimationFrame(frame);
      render();
      if (!reply) return;
      reply.root.classList.remove('pending');
      if (!reply.raw && !reply.rawThinking) reply.root.remove();
      reply = null;
    };
    const toolView = (id: string, name: string): ToolView => {
      const status = el('span', { class: 'tool-status', text: '…' });
      const label = el('span', { class: 'tool-label', text: name });
      const body = el('div', { class: 'tool-body' });
      const root = el('details', { class: 'msg msg-tool' }, [el('summary', {}, [el('span', { class: 'tool-icon', text: '⚙' }), label, status]), body]);
      this.log.append(root);
      this.scroll();
      const view = { root, id, name, status, label, body, started: false };
      tools.push(view);
      return view;
    };
    const find = (call: ToolCall): ToolView =>
      tools.find((t) => !t.started && t.id && t.id === call.id) ?? tools.find((t) => !t.started && t.name === call.name) ?? toolView(call.id, call.name);
    return {
      requesting: (retry) => {
        if (retry || !reply) reply = newReply();
      },
      text: (delta) => {
        reply ??= newReply();
        reply.raw += delta;
        schedule();
      },
      thinking: (delta) => {
        reply ??= newReply();
        if (!reply.thinking) {
          reply.thinkingText = el('div', { class: 'msg-thinking-text' });
          reply.thinking = el('details', { class: 'msg-thinking' }, [el('summary', { text: 'Thinking' }), reply.thinkingText]);
          reply.root.prepend(reply.thinking);
        }
        reply.rawThinking += delta;
        schedule();
      },
      toolRequested: (id, name) => {
        settle();
        toolView(id, name);
      },
      toolStarted: (call) => {
        settle();
        const v = find(call);
        v.started = true;
        v.label.textContent = describeCall(call);
        v.root.classList.add('running');
        v.body.replaceChildren(el('pre', { class: 'tool-input', text: JSON.stringify(call.input, null, 2) }));
      },
      toolFinished: (call, result) => this.finishTool(tools.find((t) => t.started && (t.id === call.id || t.name === call.name) && t.root.classList.contains('running')) ?? null, result),
      confirm: (call, question, signal) => this.confirm(tools.find((t) => t.started && t.root.classList.contains('running') && t.name === call.name) ?? null, question, signal),
      discarded: () => {
        if (frame) cancelAnimationFrame(frame);
        render();
        if (reply) {
          if (reply.raw || reply.rawThinking) {
            reply.root.classList.remove('pending');
            reply.root.classList.add('discarded');
            reply.root.append(el('div', { class: 'msg-note', text: 'Not kept: the reply stopped.' }));
          } else reply.root.remove();
        }
        reply = null;
      },
      notice: (text) => {
        settle();
        this.log.append(el('div', { class: 'msg msg-notice', text }));
        this.scroll();
      },
      error: (err) => {
        settle();
        this.problem(err);
      },
      usage: (u, model) => {
        settle();
        usage.input += u.input;
        usage.output += u.output;
        usage.cacheRead += u.cacheRead;
        usage.model = model;
        this.spend(usage, this.costOf(u, model));
      },
    };
  }

  private finishTool(view: ToolView | null, result: ToolResult): void {
    if (!view) return;
    view.root.classList.remove('running');
    view.root.classList.add(result.isError ? 'failed' : 'done');
    view.status.textContent = result.isError ? '✕' : '✓';
    view.status.title = result.isError ? 'Failed' : 'Done';
    view.body.querySelector('.assistant-confirm')?.remove();
    view.body.append(el('pre', { class: 'tool-result', text: pretty(result.text) }));
    if (result.image) {
      const img = el('img', { class: 'tool-image', alt: 'Screenshot the assistant took', src: `data:${result.image.mediaType};base64,${result.image.data}` });
      view.body.append(img);
      view.root.open = true;
    }
    if (result.isError) view.root.title = result.text.slice(0, 300);
    this.scroll();
  }

  /** Asks inside the tool's card; resolves to whether to go ahead. */
  private confirm(view: ToolView | null, question: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const allow = el('button', { class: 'btn btn-primary', type: 'button', text: 'Allow' });
      const deny = el('button', { class: 'btn', type: 'button', text: 'Deny' });
      const box = el('div', { class: 'assistant-confirm', role: 'group', 'aria-label': 'Confirm' }, [el('p', { text: question }), el('div', { class: 'assistant-confirm-actions' }, [allow, deny])]);
      const done = (ok: boolean) => {
        signal.removeEventListener('abort', onAbort);
        box.replaceWith(el('p', { class: 'msg-note', text: ok ? 'Allowed.' : 'Denied.' }));
        resolve(ok);
      };
      const onAbort = () => done(false);
      allow.addEventListener('click', () => done(true));
      deny.addEventListener('click', () => done(false));
      signal.addEventListener('abort', onAbort, { once: true });
      if (view) {
        view.root.open = true;
        view.root.classList.add('asking');
        view.body.append(box);
      } else this.log.append(box);
      this.scroll(true);
      allow.focus();
    });
  }

  /** Under a finished exchange: the tokens it used, and undoing what it changed. */
  private footer(commands: Command[], usage: Spent): void {
    const parts: HTMLElement[] = [];
    if (usage.input || usage.output) {
      const model = this.models[this.settings.provider!]?.find((m) => m.id === usage.model)?.name ?? usage.model;
      parts.push(el('span', { class: 'msg-usage', text: `${model ? `${model} · ` : ''}${count(usage.input)} in${usage.cacheRead ? ` (${count(usage.cacheRead)} cached)` : ''} · ${count(usage.output)} out${usage.cost !== null ? ` · ~${money(usage.cost)}` : ''}`, title: 'Tokens, and an estimate of the cost from list prices: the provider\'s bill is what counts' }));
    }
    if (commands.length) {
      const undo = el('button', { class: 'btn btn-small', type: 'button', text: `↶ Undo ${commands.length} change${commands.length > 1 ? 's' : ''}` });
      undo.title = 'Undo everything this reply changed';
      undo.addEventListener('click', () => {
        const history = this.editor.history;
        if (!history.endsWith(commands)) {
          this.log.append(el('div', { class: 'msg msg-notice', text: "Those changes aren't the newest in the undo history anymore: undo them with Ctrl+Z." }));
          this.scroll(true);
          return;
        }
        for (let i = 0; i < commands.length; i++) this.editor.undo();
        undo.disabled = true;
        undo.textContent = 'Undone';
      });
      parts.push(undo);
    }
    if (parts.length) {
      this.log.append(el('div', { class: 'msg-footer' }, parts));
      this.scroll();
    }
  }

  private problem(err: Error): void {
    const auth = err instanceof LLMError && err.kind === 'auth';
    const box = el('div', { class: 'msg msg-error', role: 'alert' }, [el('div', { text: err.message })]);
    if (auth) {
      const again = el('button', { class: 'btn btn-small', type: 'button', text: 'Sign in again' });
      again.addEventListener('click', () => this.go('signin'));
      box.append(again);
      const id = this.settings.provider;
      if (id) delete this.models[id];
    }
    this.log.append(box);
    this.scroll(true);
  }

  /** Keeps the newest message in view, unless the user scrolled up to read (`force` scrolls anyway). */
  private scroll(force = false): void {
    const log = this.log;
    if (force || log.scrollHeight - log.scrollTop - log.clientHeight < 120) log.scrollTop = log.scrollHeight;
  }

  // ---- signing in

  private buildSignIn(selected: ProviderId, message: string): HTMLElement {
    const p = provider(selected);
    const existing = this.accounts[selected];
    const cards = el(
      'div',
      { class: 'assistant-providers', role: 'radiogroup', 'aria-label': 'AI provider' },
      PROVIDERS.map((q) => {
        const card = el('button', { class: 'assistant-provider', type: 'button', role: 'radio', 'aria-checked': String(q.id === selected), 'data-provider': q.id }, [
          el('strong', { text: q.label }),
          el('span', { text: q.blurb }),
          this.accounts[q.id] ? el('span', { class: 'assistant-signed', text: 'signed in' }) : null,
        ]);
        card.addEventListener('click', () => this.body.replaceChildren(this.buildSignIn(q.id, '')));
        return card;
      }),
    );
    const key = el('input', {
      class: 'text assistant-key',
      type: 'password',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: p.keyPlaceholder,
      'aria-label': `${p.label} API key`,
    });
    key.value = existing?.key ?? '';
    const base = el('input', { class: 'text assistant-base', type: 'url', spellcheck: 'false', placeholder: p.baseUrl, 'aria-label': 'Base URL' });
    base.value = existing?.baseUrl ?? '';
    const remember = el('input', { type: 'checkbox' });
    remember.checked = existing?.remember ?? true;
    const status = el('p', { class: 'assistant-status', role: 'status' });
    if (message) status.textContent = message;
    const submit = el('button', { class: 'btn btn-primary', type: 'submit', text: p.auth === 'optional' ? 'Connect' : 'Sign in' });
    const form = el('form', { class: 'assistant-form' });
    const keyRow = el('label', { class: 'assistant-field' }, [el('span', { text: p.auth === 'optional' ? 'API key (if the server needs one)' : 'API key' }), key]);
    const baseRow = el('label', { class: 'assistant-field' }, [el('span', { text: 'Server URL' }), base]);
    if (p.id === 'compatible') {
      base.value ||= p.baseUrl;
      form.append(baseRow, keyRow);
    } else {
      form.append(keyRow);
      if (p.keyUrl) form.append(el('p', { class: 'hint' }, [el('a', { href: p.keyUrl, target: '_blank', rel: 'noopener noreferrer', text: `Get an API key from ${p.label} ↗` })]));
      form.append(el('details', { class: 'assistant-advanced' }, [el('summary', { text: 'Advanced' }), baseRow, el('p', { class: 'hint', text: `For a proxy or gateway. Empty: ${p.baseUrl}` })]));
    }
    form.append(el('label', { class: 'assistant-check' }, [remember, el('span', { text: 'Stay signed in on this device' })]), el('div', { class: 'assistant-form-actions' }, [submit]), status);

    const finish = async (account: Account) => {
      status.textContent = 'Checking the account…';
      status.classList.remove('error');
      try {
        const models = await verifyAccount(account);
        saveAccount(account);
        this.accounts = loadAccounts();
        this.models[account.provider] = models;
        this.settings.provider = account.provider;
        const saved = this.settings.models[account.provider];
        if (!saved || !models.some((m) => m.id === saved)) this.settings.models[account.provider] = provider(account.provider).pickModel(models)?.id ?? models[0].id;
        saveSettings(this.settings);
        this.go('chat');
        const m = this.model();
        this.log.append(el('div', { class: 'msg msg-notice', text: `Signed in to ${provider(account.provider).label}${m ? `. Using ${m.name}` : ''}.` }));
        this.scroll(true);
        this.input.focus();
      } catch (err) {
        status.textContent = (err as Error).message;
        status.classList.add('error');
      }
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void finish({ provider: selected, key: key.value.trim(), baseUrl: base.value.trim() === p.baseUrl ? '' : base.value.trim(), remember: remember.checked });
    });

    const parts: (HTMLElement | null)[] = [
      el('h3', { text: 'Sign in to an AI provider' }),
      el('p', { class: 'hint', text: 'The assistant runs on the AI model you choose, on your own account.' }),
      cards,
      el('h4', { text: p.label }),
    ];
    if (p.auth === 'oauth') {
      const oauth = el('button', { class: 'btn btn-primary assistant-oauth', type: 'button', text: `Sign in with ${p.label}` });
      oauth.addEventListener('click', () => {
        // Opened now, inside the click, so popup blockers let it through; it's pointed at the sign-in page after.
        const popup = window.open('about:blank', 'messier-oauth', 'popup,width=540,height=720');
        void this.oauth(popup, status, base.value.trim(), remember, finish);
      });
      parts.push(oauth, el('p', { class: 'hint', text: 'Or paste an API key:' }));
    }
    parts.push(
      form,
      el('p', {
        class: 'hint assistant-privacy',
        text: `Your key stays in this browser and is only sent to ${p.id === 'compatible' ? 'that server' : p.label}. Scripts of the projects you play run in this page too, so only play projects you trust while signed in.`,
      }),
    );
    if (this.account()) {
      const back = el('button', { class: 'btn', type: 'button', text: 'Back to the chat' });
      back.addEventListener('click', () => this.go('chat'));
      parts.push(back);
    }
    return el('div', { class: 'assistant-signin' }, parts);
  }

  /** OpenRouter's sign-in: its page in a popup, the code back through oauth-callback.html, then a key for it. */
  private async oauth(popup: Window | null, status: HTMLElement, baseUrl: string, remember: HTMLInputElement, finish: (a: Account) => Promise<void>): Promise<void> {
    this.signingIn?.abort();
    const controller = new AbortController();
    this.signingIn = controller;
    status.classList.remove('error');
    try {
      const start = await startOpenRouterSignIn(baseUrl || undefined);
      const cancel = el('button', { class: 'btn btn-small', type: 'button', text: 'Cancel' });
      cancel.addEventListener('click', () => controller.abort());
      const link = el('a', { href: start.url, target: '_blank', rel: 'noopener', text: 'open the sign-in page' });
      if (popup) popup.location.href = start.url;
      let code: string;
      if (start.callback) {
        status.replaceChildren(`Approve the sign-in in the ${popup ? 'window that opened' : 'new tab'} (or `, link, ') ', cancel);
        const reply = await waitForOAuthReply(start.state, controller.signal);
        if (!reply.code) throw new LLMError(`The sign-in was cancelled${reply.error ? ` (${reply.error})` : ''}`, 'auth');
        code = reply.code;
      } else {
        // OpenRouter only sends people back to https pages or localhost: it shows a code to paste instead.
        const field = el('input', { class: 'text', type: 'text', spellcheck: 'false', placeholder: 'The code OpenRouter shows', 'aria-label': 'Sign-in code' });
        const go = el('button', { class: 'btn btn-primary btn-small', type: 'button', text: 'Continue' });
        status.replaceChildren(`Approve the sign-in (`, link, '), then paste the code it shows: ', field, go, cancel);
        code = await new Promise<string>((resolve, reject) => {
          go.addEventListener('click', () => field.value.trim() && resolve(field.value.trim()));
          controller.signal.addEventListener('abort', () => reject(new LLMError('Sign-in cancelled', 'aborted')), { once: true });
        });
      }
      status.textContent = 'Getting a key from OpenRouter…';
      const key = await exchangeOpenRouterCode(code, start.verifier, baseUrl || undefined);
      await finish({ provider: 'openrouter', key, baseUrl, remember: remember.checked });
    } catch (err) {
      if (!(err instanceof LLMError && err.kind === 'aborted')) {
        status.textContent = (err as Error).message;
        status.classList.add('error');
      } else status.textContent = '';
    } finally {
      if (this.signingIn === controller) this.signingIn = null;
    }
  }

  // ---- account

  private buildAccount(): HTMLElement {
    const a = this.account();
    if (!a) return this.buildSignIn('anthropic', '');
    const p = provider(a.provider);
    const signOut = el('button', { class: 'btn', type: 'button', text: 'Sign out' });
    signOut.addEventListener('click', () => {
      removeAccount(a.provider);
      this.accounts = loadAccounts();
      delete this.models[a.provider];
      const other = PROVIDERS.find((q) => this.accounts[q.id]);
      this.settings.provider = other?.id ?? null;
      saveSettings(this.settings);
      this.go(other ? 'account' : 'signin', other ? '' : `Signed out of ${p.label}.`);
    });
    const another = el('button', { class: 'btn', type: 'button', text: 'Use another provider…' });
    another.addEventListener('click', () => this.body.replaceChildren(this.buildSignIn(PROVIDERS.find((q) => q.id !== a.provider)!.id, '')));
    const model = el('select', { 'aria-label': 'Model' });
    const fill = () => {
      const list = this.models[a.provider] ?? [];
      model.replaceChildren(...(list.length ? list.map((m) => new Option(m.name === m.id ? m.id : `${m.name} (${m.id})`, m.id)) : [new Option('Loading models…', '')]));
      const current = this.model();
      if (current) model.value = current.id;
      model.disabled = !list.length;
    };
    fill();
    model.addEventListener('change', () => {
      this.setModel(model.value);
      this.go('account');
    });
    if (!this.models[a.provider]) {
      this.ensureModels()
        .then(fill)
        .catch((err) => {
          model.replaceChildren(new Option((err as Error).message, ''));
        });
    }
    const confirmDeletes = el('input', { type: 'checkbox' });
    confirmDeletes.checked = this.settings.confirmDeletes;
    confirmDeletes.addEventListener('change', () => {
      this.settings.confirmDeletes = confirmDeletes.checked;
      saveSettings(this.settings);
    });
    const spending = this.buildSpending(a.provider);
    const others = PROVIDERS.filter((q) => q.id !== a.provider && this.accounts[q.id]).map((q) => {
      const use = el('button', { class: 'btn btn-small', type: 'button', text: `Use ${q.label}` });
      use.addEventListener('click', () => {
        this.settings.provider = q.id;
        saveSettings(this.settings);
        this.go('account');
      });
      return use;
    });
    const back = el('button', { class: 'btn btn-primary', type: 'button', text: 'Back to the chat' });
    back.addEventListener('click', () => this.go('chat'));
    return el('div', { class: 'assistant-account' }, [
      el('h3', { text: 'Account' }),
      el('p', { text: `Signed in to ${p.label}${a.key ? ` with ${maskKey(a.key)}` : ''}${a.baseUrl ? ` at ${a.baseUrl}` : ''}, ${a.remember ? 'kept on this device' : 'for this browser session'}.` }),
      el('div', { class: 'assistant-form-actions' }, [signOut, another]),
      el('label', { class: 'assistant-field' }, [el('span', { text: 'Model' }), model]),
      el('label', { class: 'assistant-check' }, [confirmDeletes, el('span', { text: 'Ask before deleting objects or scripts' })]),
      spending,
      others.length ? el('div', { class: 'assistant-form-actions' }, [el('span', { class: 'hint', text: 'Also signed in:' }), ...others]) : null,
      el('div', { class: 'assistant-form-actions' }, [back]),
    ]);
  }

  /** This month's cost, the limits on it, and the model's price when nobody knows it. */
  private buildSpending(id: ProviderId): HTMLElement {
    const dollars = (value: number, label: string, set: (v: number) => void) => {
      const input = el('input', { class: 'text', type: 'number', min: 0, step: 'any', placeholder: 'No limit', 'aria-label': label });
      if (value > 0) input.value = String(value);
      input.addEventListener('change', () => {
        set(Math.max(0, Number(input.value) || 0));
        saveSettings(this.settings);
      });
      return input;
    };
    const { limits, prices } = this.settings;
    const box = el('div', { class: 'assistant-spending' }, [
      el('h4', { text: 'Spending' }),
      el('p', { class: 'hint', text: `About ${money(spentThisMonth())} this month, from list prices, in this browser. Requests stop once a limit is reached; the last one may go a little over. For a hard limit, set one with the provider.` }),
      el('label', { class: 'assistant-field' }, [el('span', { text: 'Limit per month ($)' }), dollars(limits.month, 'Limit per month in dollars', (v) => (limits.month = v))]),
      el('label', { class: 'assistant-field' }, [el('span', { text: 'Limit per message ($)' }), dollars(limits.message, 'Limit per message in dollars', (v) => (limits.message = v))]),
    ]);
    const m = this.model();
    if (m && !m.price && !listedPrice(m.id)) {
      const key = `${id}/${m.id}`;
      const own = prices[key] ?? { input: 0, output: 0 };
      const set = (part: 'input' | 'output') => (v: number) => {
        own[part] = v;
        if (own.input || own.output) prices[key] = own;
        else delete prices[key];
      };
      const price = (part: 'input' | 'output', label: string) => {
        const input = dollars(own[part], label, set(part));
        input.placeholder = 'Unknown';
        return el('label', { class: 'assistant-field' }, [el('span', { text: label }), input]);
      };
      box.append(
        el('p', { class: 'hint', text: `The price of ${m.name} isn't known, so its cost isn't counted and the limits don't hold for it. Fill it in if it costs something:` }),
        price('input', '$ per million tokens in'),
        price('output', '$ per million tokens out'),
      );
    }
    return box;
  }
}

/** A reply's tokens and cost so far. */
type Spent = Usage & { model: string; cost: number | null };

/** A tool call in a few words: `set_material · Cube`. */
function describeCall(call: ToolCall): string {
  const i = call.input;
  const target = inputTarget(i) ?? i.view;
  return target ? `${call.name} · ${cut(String(target))}` : call.name;
}

const cut = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

function pretty(text: string): string {
  let out = text;
  try {
    out = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Not JSON: as it is.
  }
  return out.length > 6000 ? `${out.slice(0, 6000)}\n…` : out;
}

function count(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}
