# Timeline editor

**Status:** done. The engine part (field channels, labels, events, goto / pause, `.anim` assets, preview), the editor
(`src/editor/timeline.ts`: preview wired through `Editor.withRestPose()`, dope sheet, key editing, copy and paste of
keys, labels and events, record mode, onion skinning in `onionSkin.ts`), and the inspector marks animated fields
(`InspectorPanel.markAnimated`). The curve editor and the sequencer come later (see "Out of scope"). Roadmap: Phase 2,
"Timeline editor".

Flash-style timelines in Messier: keyframe any field of any component on an object or its children, hold or tween
between keys, put labels and events on the timeline, and drive it from scripts with `gotoAndPlay` / `stop`. Each
instance of a prefab plays its own timeline, as each MovieClip did.

## What exists

- `AnimationClip` (`animation.ts`): channels of keys (`step`, `linear` with slerp, `cubic` Hermite) on one object
  each, found by a *path* from the animator's object, so a cloned hierarchy plays on its own objects.
- `Animator` (`animator.ts`): playbacks, crossfades, layers (override / additive) and a state machine. It builds the
  pose in flat buffers, a fixed 10-float slot (position, rotation, scale) per animated transform, over each object's
  rest pose. It doesn't write properties that no playback animates.
- Clips come only from glTF files and are saved as `{ asset, index }` refs. `Animator`s only run while the scene runs.

## Mapping Flash onto the engine

| Flash | Messier |
|---|---|
| MovieClip timeline | A clip played by an `Animator` on the object (see "Player" below) |
| Symbol / instance | Prefab plus its `.anim` clip asset |
| Layer | A row in the dope sheet: one animated object (path) and its channels |
| Keyframe, hold | A key; `step` interpolation holds it until the next |
| Motion / classic tween | `linear` or `cubic` keys on any numeric field |
| Object on stage for frames N–M | An `active` channel (always stepped) |
| Frame script | Animation event |
| Frame label, `gotoAndPlay`, `stop` | Clip labels and `Animator` methods |
| Nested MovieClip (plays on its own) | A child with its own `Animator`, which already works |
| Graphic symbol (synced to parent) | A clip track that plays a child's clip at an offset, deferred to the sequencer |
| Shape tween | `Shape2D` points when the counts match; meshes wait for morph targets |
| Onion skin | Ghost poses drawn in the overlay pass (2D first) |

## Engine design

### Generic channels

`AnimationChannel` gains a target besides the transform properties:

```ts
interface AnimationChannel {
  path: string;
  /** 'position' | 'rotation' | 'scale', or a component field: 'light.intensity', 'material.baseColor', 'shape2d.color',
   *  'active', or '<ScriptName>.<param>'. */
  property: string;
  interpolation: Interpolation;
  times: Float32Array;
  values: Float32Array;
}
```

- A field's width comes from its current value when bound: a number is 1, a `vec3`/`vec4` array its length, and a
  boolean is 1 (0 / 1, always sampled as `step`). Strings and enums are out of scope for now; if they're needed, store
  an index into a per-channel table and step them.
- Components are found the way the `*_FIELDS` lists and `COMPONENT_KEYS` name them (`material`, `light`, `camera`,
  `rigidBody`, `shape2d`, `text2d`, `audioSource`), plus scripts by name. A field that doesn't resolve leaves the
  channel unbound, as a path does now.
- Only fields in the component's `*_FIELDS` list (or a script's numeric params) can be animated. Those are the fields
  that are saved, cloned and shown in the inspector, so a recorded key always has a matching inspector row.
- Material fields animate the renderer's own material. `MeshRenderer.clone()` already copies materials, so instances
  don't share them. An animated material no longer batches with its look-alikes in the frames where it differs
  (`materialHash()` sees the change). That's correct and needs no extra work.

### Animator changes

- The pose buffers get a second kind of slot: one per bound *(object, field)* with its width, alongside the
  transform slots. Its rest value is the field's value when first bound. The blend works as it does for transforms:
  weighted sum for numbers, `step` for booleans (the heaviest playback wins), override or additive per layer.
- Writes go through a small setter per field kind that copies into the existing array (`color[0] = …`) instead of
  replacing it, so the inspector and anything holding the array keep seeing the live value. Materials and lights are
  read from their fields every frame, so no dirty flag is needed.

### Player

No new component. A Flash-style timeline is an `Animator` without layers playing one clip, which already works:
`play(name)`, `speed`, `loop`, `playOnStart`. Added on `Animator`:

```ts
gotoAndPlay(labelOrSeconds: string | number, name?: string): boolean;
gotoAndStop(labelOrSeconds: string | number, name?: string): boolean;
pause(): void;            // holds the playheads; `paused`
resume(): void;
time: number;             // seconds into the base layer's state (existing; setting it seeks)
readonly finished: Signal<[state: string, layer: number]>;
```

A label resolves in the current clip unless a state or clip is named. `stop()` keeps its old meaning (clears every
layer, keeps the pose); pausing is a separate flag, so a script that stops the playhead doesn't change the saved
`speed`.

### Labels and events

```ts
interface AnimationLabel { name: string; time: number }
interface AnimationEvent { time: number; name: string; arg?: number | string }
```

Both live on the `AnimationClip`. Events fire through `Animator.animationEvent: Signal<[name, arg, clip]>`, and the
animator also calls a method of that name on the live behaviours of its object if one exists (as Unity does), never a
method `Behaviour` itself has. The rules:

- An event fires when the playhead crosses or lands on its time during playback. A frame that covers a loop wrap
  fires the events before the end of the clip, then those from the start up to the new time. With a large `dt`, every
  event crossed fires, in order.
- Playing backwards fires them in reverse order.
- Jumps (`play` at a time, `gotoAnd*`, setting `time`, previews and scrubbing in the editor) fire none of the events
  they skip. Playing from a time does fire an event exactly at that time, so a clip's event at 0 fires when it starts.
- A crossfade's outgoing playback stops firing once its weight is below one half. A blend tree fires its heaviest
  clip's events.
- Events fire after `updateAnimators()` has written the pose, so a handler sees the pose at that time.
- Events on non-base layers fire too, and the handler receives the clip.

### `.anim` assets

A clip made in the editor is a JSON asset (`assets/**/*.anim`, kind `'animation'`), with its keys as plain number
arrays plus labels, events and the editor frame rate:

```json
{ "format": "messier-animation", "version": 1, "name": "Door", "frameRate": 30, "channels": [ … ], "labels": [ … ], "events": [ … ] }
```

It's saved as a `{ asset, index: 0 }` ref, as images and sounds are, so `ProjectResources.animation()` and
`Project.usedAssetIds` need only the new kind. The folder sync reloads one changed outside the editor and swaps it into
live animators, as it does with meshes. glTF clips stay read-only; editing one saves a copy as an `.anim` ("Duplicate
as editable"). The file carries its own `version` for later migrations; it isn't a scene, so `SCENE_VERSION` doesn't
change.

### Time

Keys are stored in seconds. The `frameRate` is only for the editor: the dope sheet's columns and snapping. That keeps
playback independent of the game's frame rate and lets glTF clips and `.anim` clips mix.

## Editor design

### Edit-mode preview

The editor poses the objects without running the scene: `Animator.preview(clip, time)` samples one clip over the rest
pose with no events, and `Animator.endPreview()` writes the rest pose back.

This is the hard part. The project autosaves by serializing the live scene once a second, and prefab instances are
saved as diffs from their prefab, so a posed object would be saved with its pose and every animated field would
become an override. Previewing must not change what gets saved. Two options:

1. **Restore around saves:** the `ProjectManager` asks the animators to restore the rest pose before it serializes
   and to pose them again afterwards. It's simple, but every other reader of the live scene (prefab Apply, Create
   Prefab, copy and paste, Build) has to do the same.
2. **Serialize from the rest pose:** `serializeScene()` reads an animated field's rest value instead of its live value
   while a preview is active. It's a single place, but a field that is being keyed while recording has to update the
   rest value too.

Chosen: (1), behind `Editor.withRestPose(fn)` (the timeline's `suspend()`): autosave's capture, prefab Create /
Apply and the instance change count, copy / cut / duplicate (through `ActionHost.withRestPose`) go through it, and
Play and scene loads end the preview first.

### Dope sheet

A bottom panel, shown for the selected object or the nearest ancestor with an `Animator`:

- A clip picker, the frame ruler, play / pause / loop, the playhead (scrubbing calls `preview`), labels above the
  ruler and events as markers below it.
- One row per animated object (path), expandable into one row per channel. Keys are diamonds. Click a key to select it;
  drag to move it (snapped to frames); Delete removes it; Ctrl+C / Ctrl+V copies keys to the playhead; a context menu
  sets the interpolation.
- Every edit is a `Command` on `editor.history`.

### Record mode

With record on, an edit in the inspector or with a gizmo on any object under the animator adds or replaces a key at
the playhead for each changed field (transform edits key all three components of the property). Inspector fields
don't all go through the undo history, so instead of hooking each one, the panel remembers every animatable value
after each preview and keys what differs once it has held still for a quarter second with no pointer down. Undo and
redo reset that baseline (`History.onUndoRedo`), and a record step's undo puts the old values back. A key added to a
field with no channel creates the channel, with the field's value at frame 0 as its first key, so the rest of the
clip doesn't jump.

### Onion skinning

When the panel poses the playhead, it first poses the clip a few frames before and after it (`onionCount` ghosts a
side, `onionStep` frames apart) and captures outlines of every live renderer under the animator: `Shape2D` outlines
and `Text2D` bounds (screen-space ones in the HUD), rigid meshes' boxes and skinned meshes' bones. Outlines that
match the playhead's pose are dropped, so only what moves gets ghosts. The editor draws them over everything, red
before and blue after, fainter with distance. A full translucent render of each ghost is out of scope.

Copied keys keep their object paths and their times relative to the earliest, so they paste at the playhead in the
same clip or another one under any animator; a pasted key replaces one at its time, and an existing channel keeps
its interpolation.

## User experience

### Timelines decide values, scripts decide what happens

In Flash the main timeline was the program: game states were frames, code was scattered across them, and
`gotoAndStop(10)` could land on a frame where the objects the code expected didn't exist yet. Here a timeline is an
asset that one component plays on one object's subtree. Scenes and scripts still structure the game; a timeline
opens a door, slides in a panel, bobs a pickup or plays a cutscene.

The rule: **a timeline only decides values; scripts decide what happens.** The editor always shows which of the
two controls a value.

### Where it could confuse, and the fix

| Problem | Why | Fix |
|---|---|---|
| "My script sets the position and nothing happens" | Animators run after `update`, so an animated field is overwritten every frame | The inspector marks animated fields as driven, with a link to the animator. Document that `lateUpdate` runs after animators. A field animated on a higher layer is handed back by setting that layer's weight to 0 (the base layer always covers fully) |
| Logic hidden in clips, like frame scripts | Events become control flow | Events carry only a name and an argument; the logic stays in scripts. The dope sheet shows each event's handler and warns when there's none |
| Objects appearing and disappearing on frames | `active` channels | Objects always exist, they're only inactive, so references stay valid (unlike Flash). The hierarchy marks objects a timeline activates |
| The scene looks different from what's saved | Edit-mode preview poses objects | A "Previewing frame N" banner. Preview ends on deselect, on Play and when the panel closes. Saving always uses the rest pose |
| Keys recorded by accident | Record mode | Red-tinted fields and viewport border while recording. Recording turns off on Play and on deselect |
| Waiting for an animation in gameplay code | No coroutines | `onFinished` / `onEvent` signals and `isPlaying`. Awaitable helpers can come with "Save data, tweens, timers" (Phase 4) |

### One project format

Games and animations share one project format. Separate formats would split assets, scripts and tests, and the line
blurs quickly anyway: games need cutscenes and animated UI, and interactive animations need input and logic. The
difference in workflow belongs to the editor:

- **Workspace layouts:** "Game" (large viewport, dope sheet collapsed) and "Animation" (large dope sheet, onion
  skinning, frame stepping). An editor preference, perhaps with a hint in `project.json`; the file format doesn't
  change.
- **Project templates:** "Empty game" (camera, light, a player script) and "Animation" (an orthographic camera and a
  root object with an `Animator` and `playOnStart`). Both build the same kind of game page.

An animation-first project is then a game whose logic is mostly one timeline, and nothing in the runtime tells them
apart.

### Cutscenes are objects, not scenes

`SceneManager.loadScene()` replaces the active scene, and there is no additive loading. A cutscene in a scene of its
own would lose the game's live state (where the player stands, which enemies are alive), and the game would have to
rebuild it afterwards. So an in-game cutscene is an object in the scene: a cutscene root, often a prefab placed in
the scene or spawned with `Scene.instantiate()`, that holds the timeline, its own camera and its props.

- **Camera takeover already works.** `scene.activeCamera()` picks the live camera with the highest priority, so
  activating the cutscene's camera cuts to it and deactivating it cuts back.
- **Bindings are the missing piece.** Channel paths only reach the animator's subtree, but a cutscene has to move
  objects it doesn't own, such as the player or a door. The sequencer needs named track targets assigned per
  instance (in the inspector, or `bind('Player', obj)` from a script) and saved as object references. That's the main
  design work the sequencer adds.
- A standalone intro or outro can still be its own scene: a scene whose root plays a timeline.

## Out of scope (later)

- Curve editor (tangent handles for `cubic` keys).
- Cutscene sequencer: tracks that play other objects' clips, audio, camera cuts and activations at offsets. This is
  also where graphic symbols (clips synced to the parent's timeline) belong. It depends on bindings (see "Cutscenes
  are objects, not scenes").
- Morph targets and mesh shape tweens; root motion.

## Testing

- `tests/unit/animation.test.ts`: sampling generic channels (numbers, colors, booleans stepped), binding through
  `*_FIELDS` and script params, the event rules above (loop wrap, large `dt`, reverse, `goto` doesn't fire), labels.
- An `.anim` round trip through a folder project, and a prefab instance whose animator was previewed saves no
  overrides.
- `test:ui`: record a key with the gizmo, scrub, undo, and check the saved scene is unposed.

## Open questions

- Events call behaviour methods by name and emit `animationEvent` (decided). A typo still fails silently, so the dope
  sheet should warn when no behaviour has the method.
- How are sequencer bindings saved? Today `serialize.ts` saves an `id` only inside prefabs (`ObjectData.id`,
  `pickId()`), and nothing saves a reference to another object. Scene objects could get ids the same way (a new key
  old readers ignore, so no `SCENE_VERSION` bump), or bindings could be paths from the scene root (which break on a
  rename). Ids are proposed.
- Should frame-based clips be able to play at a fixed frame rate (stepped playhead, for pixel-art animation)? A
  per-clip `snapPlayback` flag would cover it.
