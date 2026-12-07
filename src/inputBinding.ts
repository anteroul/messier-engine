// Forwards the mouse over a game canvas to `input`, for the built player and the editor's Play mode. The engine never
// listens to the DOM, so this lives with the hosts; the player imports it too, so it may only import the engine barrel.
import { input } from './engine';

export interface MouseBindingOptions {
  /** Whether the game has the mouse right now (the editor: only while playing). Default: always. */
  active?: () => boolean;
  /** Whether a script may lock the pointer right now (the editor: only through a scene camera). Default: always. */
  canLock?: () => boolean;
}

/** Back and forward: the browser navigates on their release unless it's cancelled. */
const NAV_BUTTONS = new Set([3, 4]);

export function bindMouse(canvas: HTMLCanvasElement, options: MouseBindingOptions = {}): void {
  const active = options.active ?? (() => true);
  const canLock = options.canLock ?? (() => true);
  const move = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    input.mouseMove(e.clientX - r.left, e.clientY - r.top, e.movementX, e.movementY);
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!active()) return;
    move(e);
    input.mouseButtons(e.buttons);
    // A release outside the canvas still arrives. A locked pointer needs no capture (its events all come here), and
    // browsers refuse to capture one: setPointerCapture() throws while the document has a pointer lock.
    if (!document.pointerLockElement) canvas.setPointerCapture(e.pointerId);
    if (input.wantsPointerLock && !input.pointerLocked && canLock()) {
      // Older browsers return nothing; a refused lock (too soon after Esc) is not an error worth logging.
      Promise.resolve(canvas.requestPointerLock()).catch(() => {});
    }
  });
  // Moves also carry chords: a second button pressed or let go while another is held fires no pointerdown/up.
  canvas.addEventListener('pointermove', (e) => {
    if (!active()) return;
    move(e);
    input.mouseButtons(e.buttons);
  });
  const up = (e: PointerEvent) => {
    if (active()) input.mouseButtons(e.buttons);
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
