import { check, eq, near } from './harness';
import { InputState } from '@root/src/engine/input.ts';
import { Camera } from '@root/src/engine/camera.ts';

// ---- buttons come from PointerEvent.buttons, chords included
{
  const i = new InputState();
  i.mouseButtons(1);
  check('left down and pressed', i.isDown('MouseLeft') && i.pressed('MouseLeft') && !i.isDown('MouseRight'));
  i.endFrame();
  check('pressed lasts one frame', i.isDown('MouseLeft') && !i.pressed('MouseLeft'));
  i.mouseButtons(1 | 2); // right added while left is held: a pointermove, not a pointerdown
  check('chorded right pressed', i.pressed('MouseRight') && !i.pressed('MouseLeft'));
  i.endFrame();
  i.mouseButtons(1);
  check('chorded right released, left still held', i.released('MouseRight') && !i.isDown('MouseRight') && i.isDown('MouseLeft'));
  i.endFrame();
  i.mouseButtons(4 | 8 | 16);
  eq('middle, back and forward', ['MouseMiddle', 'MouseBack', 'MouseForward'].map((c) => i.pressed(c)), [true, true, true]);
  check('left released with them', i.released('MouseLeft'));
  i.endFrame();
  i.mouseButtons(0);
  check('all up', i.keys.length === 0 && i.released('MouseMiddle', 'MouseBack') && i.released('MouseForward'));
}

// ---- a click between two frames still counts once
{
  const i = new InputState();
  i.mouseButtons(1);
  i.mouseButtons(0);
  check('tap is pressed and released, not held', i.pressed('MouseLeft') && i.released('MouseLeft') && !i.isDown('MouseLeft'));
  i.endFrame();
  check('and gone next frame', !i.pressed('MouseLeft') && !i.released('MouseLeft'));
}

// ---- mouse codes mix with keys
{
  const i = new InputState();
  i.keyDown('Space');
  check('isDown across keys and buttons', i.isDown('MouseLeft', 'Space'));
  i.mouseButtons(2);
  eq('custom axis from buttons', i.axis(['MouseLeft'], ['MouseRight']), 1);
  i.mouseButtons(3);
  eq('both buttons cancel', i.axis(['MouseLeft'], ['MouseRight']), 0);
  i.reset();
  check('reset releases buttons', !i.isDown('MouseLeft', 'MouseRight', 'Space'));
  i.mouseButtons(1);
  check('a button held across a reset presses again', i.pressed('MouseLeft'));
}

// ---- position and movement
{
  const i = new InputState();
  check('not over before a move', !i.mouseOver);
  i.mouseMove(10, 20, 3, -1);
  i.mouseMove(12, 21, 2, 1);
  eq('position is the last one', [...i.mousePosition], [12, 21]);
  eq('movement adds up over the frame', [...i.mouseDelta], [5, 0]);
  check('over after a move', i.mouseOver);
  i.endFrame();
  eq('movement zeroed by endFrame', [...i.mouseDelta], [0, 0]);
  eq('position kept', [...i.mousePosition], [12, 21]);
  i.mouseLeave();
  check('not over after leaving', !i.mouseOver);
}

// ---- wheel: about 1 per notch in every delta mode, positive up
{
  const i = new InputState();
  i.mouseWheel(0, -100, 0);
  near('pixels: a notch up', i.scroll[1], 1);
  i.mouseWheel(0, 3, 1);
  near('lines: a notch down cancels it', i.scroll[1], 0);
  i.mouseWheel(1, 2, 2);
  near('pages', [...i.scroll], [1, -2]);
  i.endFrame();
  eq('scroll zeroed by endFrame', [...i.scroll], [0, 0]);
  i.mouseWheel(0, 50, 0);
  i.reset();
  eq('and by reset', [...i.scroll], [0, 0]);
}

// ---- ray under the pointer
{
  const i = new InputState();
  eq('no ray before a frame', i.mouseRay(), null);
  const cam = new Camera();
  cam.position = [0, 0, 10];
  cam.target = [0, 0, 0];
  cam.aspect = 2;
  i.setView(cam, 200, 100);
  eq('no ray while the pointer is off the canvas', i.mouseRay(), null);
  i.mouseMove(100, 50, 0, 0);
  const center = i.mouseRay()!;
  near('center ray looks along the view', center.dir, [0, 0, -1]);
  near('from the near plane', center.origin, [0, 0, 10 - cam.near], 1e-3);
  i.mouseMove(200, 50, 0, 0);
  const right = i.mouseRay()!;
  // The right edge of a 55° vertical view with aspect 2: x = 2·tan(27.5°) per unit of depth.
  const t = Math.tan((55 / 2) * Math.PI / 180) * 2;
  near('right edge ray', right.dir, [t / Math.hypot(t, 1), 0, -1 / Math.hypot(t, 1)], 1e-4);
  i.mouseMove(0, 0, 0, 0);
  const corner = i.mouseRay()!;
  check('top-left ray goes up and left', corner.dir[0] < 0 && corner.dir[1] > 0);
  i.pointerLockChanged(true);
  i.mouseLeave();
  near('locked: through the center, even off the canvas', i.mouseRay()!.dir, [0, 0, -1]);
  i.setView(cam, 0, 0);
  eq('no ray for a hidden canvas', i.mouseRay(), null);
}

// ---- pointer lock requests go through the host
{
  const i = new InputState();
  let released = 0;
  i.releasePointerLock = () => released++;
  i.lockPointer();
  check('lockPointer only asks', i.wantsPointerLock && !i.pointerLocked && released === 0);
  i.pointerLockChanged(true);
  check('the host reports the lock', i.pointerLocked && i.mouseOver);
  i.lockPointer(false);
  check('unlocking asks the host at once', !i.wantsPointerLock && released === 1);
  i.pointerLockChanged(false);
  i.lockPointer();
  i.pointerLockChanged(true);
  i.reset();
  check('reset lets go and forgets the request', !i.wantsPointerLock && released === 2);
}
