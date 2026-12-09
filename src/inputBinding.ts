// Forwards the mouse, touches and gamepads of a game's page to `input`, for the built player and the editor's Play
// mode. The engine never listens to the DOM, so this lives with the hosts; the player imports it too, so it may only
// import the engine barrel.
import { input } from './engine';

export interface PointerBindingOptions {
  /** Whether the game has the pointer right now (the editor: only while playing). Default: always. */
  active?: () => boolean;
  /** Whether a script may lock the pointer right now (the editor: only through a scene camera). Default: always. */
  canLock?: () => boolean;
}

/** Back and forward: the browser navigates on their release unless it's cancelled. */
const NAV_BUTTONS = new Set([3, 4]);

/**
 * The mouse, pens and touches over `canvas`. Every finger goes to `input.touches`; the first one also acts as the
 * mouse (`'MouseLeft'` and `mousePosition`), so games made for the mouse work on touch screens.
 */
export function bindPointer(canvas: HTMLCanvasElement, options: PointerBindingOptions = {}): void {
  const active = options.active ?? (() => true);
  const canLock = options.canLock ?? (() => true);
  const local = (e: PointerEvent): [number, number] => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const move = (e: PointerEvent) => {
    const [x, y] = local(e);
    input.mouseMove(x, y, e.movementX, e.movementY);
  };
  // A release outside the canvas still arrives. A locked pointer needs no capture (its events all come here), and
  // browsers refuse to capture one: setPointerCapture() throws while the document has a pointer lock.
  const capture = (e: PointerEvent) => {
    if (document.pointerLockElement) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is gone already (a touch the browser cancelled).
    }
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!active()) return;
    if (e.pointerType === 'touch') {
      input.touchStart(e.pointerId, ...local(e));
      if (!e.isPrimary) return capture(e);
    }
    move(e);
    input.mouseButtons(e.buttons);
    capture(e);
    if (input.wantsPointerLock && !input.pointerLocked && canLock()) {
      // Older browsers return nothing; a refused lock (too soon after Esc) is not an error worth logging.
      Promise.resolve(canvas.requestPointerLock()).catch(() => {});
    }
  });
  // Moves also carry chords: a second button pressed or let go while another is held fires no pointerdown/up.
  canvas.addEventListener('pointermove', (e) => {
    if (!active()) return;
    if (e.pointerType === 'touch') {
      input.touchMove(e.pointerId, ...local(e));
      if (!e.isPrimary) return;
    }
    move(e);
    input.mouseButtons(e.buttons);
  });
  const up = (e: PointerEvent) => {
    if (!active()) return;
    if (e.pointerType === 'touch') {
      input.touchEnd(e.pointerId);
      if (!e.isPrimary) return;
    }
    input.mouseButtons(e.buttons);
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointerleave', () => input.mouseLeave());
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!active()) return;
      e.preventDefault(); // the page doesn't scroll under the game
      input.mouseWheel(e.deltaX, e.deltaY, e.deltaMode);
    },
    { passive: false },
  );
  // Right click, Back and Forward belong to the game. (Firefox may still navigate on Back/Forward.)
  canvas.addEventListener('contextmenu', (e) => {
    if (active()) e.preventDefault();
  });
  const stopNavigation = (e: MouseEvent) => {
    if (active() && NAV_BUTTONS.has(e.button)) e.preventDefault();
  };
  canvas.addEventListener('mouseup', stopNavigation);
  canvas.addEventListener('auxclick', stopNavigation);

  document.addEventListener('pointerlockchange', () => input.pointerLockChanged(document.pointerLockElement === canvas));
  input.releasePointerLock = () => {
    if (document.pointerLockElement === canvas) document.exitPointerLock();
  };
}

/**
 * Lets `input` read the gamepads (polled once a frame). Browsers only list a pad after a button on it was pressed
 * with the page in front, and only on https or localhost pages (and files).
 */
export function bindGamepads(options: { active?: () => boolean } = {}): void {
  const active = options.active ?? (() => true);
  input.gamepadSource = () => {
    if (!active() || typeof navigator.getGamepads !== 'function') return [];
    try {
      return navigator.getGamepads();
    } catch {
      return []; // a frame the page doesn't allow gamepads in
    }
  };
}
