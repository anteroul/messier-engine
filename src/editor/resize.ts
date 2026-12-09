import { preferences } from './preferences';
import { el } from './ui';

/**
 * One resizable panel edge. The panel's size lives in a CSS variable on `host` (the layout reads it), clamped to
 * [min, max()], and is remembered in the editor preferences (Preferences → Reset panel layout forgets it).
 */
export interface ResizableEdge {
  /** Measured for the size, and holds the handle. */
  panel: HTMLElement;
  /** Which edge of the panel moves: dragging it away from the panel makes the panel bigger. */
  side: 'left' | 'right' | 'top' | 'bottom';
  /** Where the variable is set: an ancestor whose layout uses it. */
  host: HTMLElement;
  variable: string;
  min: number;
  max: () => number;
  label: string;
}

const KEY_STEP = 16;
/** Room the viewport keeps, whatever the panels' sizes. The CSS caps side panels at 40vw and the dock at 60vh too. */
export const MIN_CENTER_WIDTH = 320;
const MIN_VIEWPORT_HEIGHT = 160;
const TOOLBAR_HEIGHT = 42;

/**
 * Gives the hierarchy, the inspector, the assistant (right of the inspector, when it's open) and the dock under the
 * viewport (assets and timeline share its height) a handle on their inner edge.
 */
export function bindPanelResizing(
  app: HTMLElement,
  panels: { hierarchy: HTMLElement; inspector: HTMLElement; dock: HTMLElement[]; assistant: HTMLElement },
): void {
  addResizeHandle({
    panel: panels.hierarchy,
    side: 'right',
    host: app,
    variable: '--hierarchy-width',
    min: 160,
    max: () => widthBeside(app, panels.inspector, panels.assistant),
    label: 'Resize the hierarchy',
  });
  addResizeHandle({
    panel: panels.inspector,
    side: 'left',
    host: app,
    variable: '--inspector-width',
    min: 240,
    max: () => widthBeside(app, panels.hierarchy, panels.assistant),
    label: 'Resize the inspector',
  });
  addResizeHandle({
    panel: panels.assistant,
    side: 'left',
    host: app,
    variable: '--assistant-width',
    min: 280,
    max: () => widthBeside(app, panels.hierarchy, panels.inspector),
    label: 'Resize the assistant',
  });
  for (const panel of panels.dock) {
    addResizeHandle({
      panel,
      side: 'top',
      host: app,
      variable: '--dock-height',
      min: 100,
      max: () => Math.min(app.clientHeight * 0.6, app.clientHeight - TOOLBAR_HEIGHT - MIN_VIEWPORT_HEIGHT),
      label: 'Resize the bottom panel',
    });
  }
}

/** The most a side panel of `container` can take next to the `others` (the other side panels) and the center. */
export function widthBeside(container: HTMLElement, ...others: HTMLElement[]): number {
  const w = container.clientWidth;
  return Math.min(w * 0.4, w - others.reduce((sum, o) => sum + o.getBoundingClientRect().width, 0) - MIN_CENTER_WIDTH);
}

/**
 * A handle on the edge: drag it to resize, double-click to reset (the CSS default), or focus it and use the arrow
 * keys. A size saved earlier is applied at once.
 */
export function addResizeHandle(edge: ResizableEdge): HTMLElement {
  const { panel, side, host, variable } = edge;
  const vertical = side === 'top' || side === 'bottom';
  const saved = preferences.get().panelSizes[variable];
  if (saved !== undefined) host.style.setProperty(variable, `${saved}px`);
  preferences.onChange((s) => {
    if (s.panelSizes[variable] === undefined) host.style.removeProperty(variable);
  });
  const handle = el('div', {
    class: `resize-handle resize-${side}`,
    role: 'separator',
    tabindex: '0',
    'aria-orientation': vertical ? 'horizontal' : 'vertical',
    'aria-label': edge.label,
    title: `${edge.label} (double-click to reset)`,
  });
  panel.append(handle);

  const current = () => {
    const rect = panel.getBoundingClientRect();
    return vertical ? rect.height : rect.width;
  };
  const set = (size: number) => {
    const clamped = Math.round(Math.max(edge.min, Math.min(Math.max(edge.min, edge.max()), size)));
    host.style.setProperty(variable, `${clamped}px`);
    return clamped;
  };
  const save = (size: number | null) => preferences.setPanelSize(variable, size);
  // Moving the right or bottom edge right or down grows the panel; the left and top edges grow it the other way.
  const sign = side === 'right' || side === 'bottom' ? 1 : -1;

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const start = vertical ? e.clientY : e.clientX;
    const startSize = current();
    let size = startSize;
    document.body.classList.add(vertical ? 'resizing-rows' : 'resizing-columns');
    const move = (ev: PointerEvent) => {
      size = set(startSize + sign * ((vertical ? ev.clientY : ev.clientX) - start));
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      document.body.classList.remove('resizing-rows', 'resizing-columns');
      save(size);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  });
  handle.addEventListener('dblclick', () => {
    host.style.removeProperty(variable);
    save(null);
  });
  handle.addEventListener('keydown', (e) => {
    const keys = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
    const i = keys.indexOf(e.key);
    if (i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    // Down and right point the same way as +1.
    save(set(current() + (i === 1 ? 1 : -1) * sign * KEY_STEP));
  });
  return handle;
}
