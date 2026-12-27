// Voice input for the assistant: the browser's own speech recognition (Chrome, Edge and Safari have it, Firefox
// doesn't), which types what it hears into the message box. The browser does the recognizing, usually on its maker's
// servers, so the button says so; no AI provider gets the sound.
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionClass(): (new () => Recognition) | null {
  const w = window as unknown as Record<string, (new () => Recognition) | undefined>;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const ERRORS: Record<string, string> = {
  'not-allowed': 'The browser may not use the microphone: allow it for this page.',
  'service-not-allowed': "This browser doesn't allow speech recognition here.",
  'audio-capture': 'No microphone was found.',
  network: "The browser's speech recognition couldn't be reached.",
};

export class VoiceInput {
  private active: Recognition | null = null;

  constructor(
    private readonly input: HTMLTextAreaElement,
    /** Listening started or stopped. */
    private readonly changed: () => void,
    private readonly failed: (message: string) => void,
  ) {}

  static get supported(): boolean {
    return recognitionClass() !== null;
  }

  get listening(): boolean {
    return this.active !== null;
  }

  toggle(): void {
    if (this.active) this.active.stop();
    else this.start();
  }

  /** Stops at once; words not settled yet are left as they are in the box. */
  cancel(): void {
    const r = this.active;
    if (!r) return;
    this.active = null;
    r.onresult = r.onend = r.onerror = null;
    r.abort();
    this.changed();
  }

  private start(): void {
    const Class = recognitionClass();
    if (!Class) return;
    const r = new Class();
    r.lang = navigator.language;
    r.continuous = true;
    r.interimResults = true;
    // What's in the box stays; what's heard goes after it.
    const before = this.input.value.trimEnd();
    r.onresult = (e) => {
      let heard = '';
      for (let i = 0; i < e.results.length; i++) heard += e.results[i][0].transcript;
      this.input.value = [before, heard.trim()].filter(Boolean).join(' ');
      this.input.scrollTop = this.input.scrollHeight;
    };
    r.onerror = (e) => {
      // Silence and our own stop aren't worth a message.
      if (e.error !== 'no-speech' && e.error !== 'aborted') this.failed(ERRORS[e.error] ?? `Speech recognition failed (${e.error}).`);
    };
    r.onend = () => {
      if (this.active !== r) return;
      this.active = null;
      this.changed();
      this.input.focus();
    };
    this.active = r;
    try {
      r.start();
    } catch (err) {
      this.active = null;
      this.failed(`Speech recognition couldn't start: ${(err as Error).message}`);
    }
    this.changed();
  }
}
