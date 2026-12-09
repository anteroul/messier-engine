import type { Component } from '../engine/component';
import type { GameObject } from '../engine/scene';

// The edits agent tools make, recorded as they're made: each knows how to take itself back. The editor turns one
// tool call's ChangeSet into one undo step that shares its history with manual edits; the command line saves the
// scene instead and drops it. Objects and components are kept (detached, not destroyed), so undo puts the same
// instances back and references held elsewhere (other undo steps, the selection) stay valid.

interface Step {
  undo(): void;
  redo(): void;
}

const copy = <T>(v: T): T => (Array.isArray(v) ? ([...v] as T) : v);

export class ChangeSet {
  private readonly steps: Step[] = [];

  /** Nothing was changed. */
  get empty(): boolean {
    return this.steps.length === 0;
  }

  /** Sets `holder[key]`, remembering what it was (arrays are copied, both ways). No-op when the value is equal. */
  set<T extends object, K extends keyof T>(holder: T, key: K, value: T[K]): void {
    const before = copy(holder[key]);
    if (equal(before, value)) return;
    const after = copy(value);
    holder[key] = copy(after);
    this.steps.push({ undo: () => void (holder[key] = copy(before)), redo: () => void (holder[key] = copy(after)) });
  }

  /** Attaches a detached component at `index` (default: last). */
  attach(obj: GameObject, component: Component, index?: number): void {
    const at = index ?? obj.components.length;
    const apply = () => {
      if (!component.attached) obj.attachComponent(component, Math.min(at, obj.components.length));
    };
    apply();
    this.steps.push({ undo: () => void obj.detachComponent(component), redo: apply });
  }

  /** Detaches a component; undo attaches it back where it was. */
  detach(obj: GameObject, component: Component): void {
    const index = obj.components.indexOf(component);
    if (index < 0) return;
    obj.detachComponent(component);
    this.steps.push({
      undo: () => {
        if (!component.attached) obj.attachComponent(component, Math.min(index, obj.components.length));
      },
      redo: () => void obj.detachComponent(component),
    });
  }

  /** Puts a detached object under `parent` at `index` (default: last), keeping its local transform. */
  insert(parent: GameObject, obj: GameObject, index?: number): void {
    const at = index ?? parent.children.length;
    const apply = () => void parent.add(obj, Math.min(at, parent.children.length));
    apply();
    this.steps.push({ undo: () => parent.remove(obj), redo: apply });
  }

  /** Takes an object (with its descendants) out of the hierarchy; undo puts it back where it was. */
  remove(obj: GameObject): void {
    const parent = obj.parent;
    if (!parent) return;
    const index = parent.children.indexOf(obj);
    parent.remove(obj);
    this.steps.push({ undo: () => void parent.add(obj, Math.min(index, parent.children.length)), redo: () => parent.remove(obj) });
  }

  /** Moves an object under `parent` at `index` (default: last), keeping its world transform unless `keepWorld` is false. */
  reparent(obj: GameObject, parent: GameObject, keepWorld: boolean, index?: number): void {
    const oldParent = obj.parent;
    if (!oldParent) return;
    const oldIndex = oldParent.children.indexOf(obj);
    const before = obj.transform.snapshot();
    obj.transform.setParent(parent.transform, keepWorld, index === undefined ? undefined : Math.min(index, parent.children.length));
    const newIndex = parent.children.indexOf(obj);
    const after = obj.transform.snapshot();
    this.steps.push({
      undo: () => {
        oldParent.add(obj, Math.min(oldIndex, oldParent.children.length));
        obj.transform.copyFrom(before);
      },
      redo: () => {
        parent.add(obj, Math.min(newIndex, parent.children.length));
        obj.transform.copyFrom(after);
      },
    });
  }

  /** Any other change: `apply` has already been done; `revert` undoes it. */
  custom(apply: () => void, revert: () => void): void {
    this.steps.push({ undo: revert, redo: apply });
  }

  undo(): void {
    for (let i = this.steps.length - 1; i >= 0; i--) this.steps[i].undo();
  }

  redo(): void {
    for (const s of this.steps) s.redo();
  }
}

function equal(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}
