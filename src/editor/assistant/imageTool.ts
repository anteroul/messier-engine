// The assistant's generate_image: a picture from an image model, kept as an asset of the project like an imported file.
// The model then uses it with set_material, set_image2d or the sky.
import { makeImage, type ImageAccount, type ImageShape } from '../../agent/llm/images';
import { object, string } from '../../agent/schema';
import type { AgentTool } from '../../agent/tools';
import type { Editor } from '../editor';

/** What each use adds to the prompt, so the result works in a game without the model having to know how. */
const USES: Record<string, string> = {
  texture: 'Seamless tileable texture, seen straight on, evenly lit, without shadows, borders, text or perspective',
  sprite: 'A single game sprite, centered and whole, without text or a frame',
  picture: '',
};

export interface ImageSource {
  account: ImageAccount;
  /** Why no more may be spent, or null. */
  allow(): string | null;
  /** Called with what a picture cost. */
  paid(cost: number | null): void;
}

export function generateImageTool(editor: Editor, source: ImageSource, signal: () => AbortSignal | undefined): AgentTool {
  return {
    name: 'generate_image',
    description:
      'Makes a picture with an image model and adds it to the project as an image asset; returns its path, to use with set_material (baseColorTexture), ' +
      "set_image2d (texture) or set_scene_settings (sky). It costs the user money and takes a while: use it when they ask for a generated texture or picture, not for plain colors, and don't make variants unasked.",
    input: object(
      {
        name: string('File name, without extension'),
        prompt: string('What it shows: subject, style, colors'),
        use: string('texture (tiles over surfaces), sprite (see-through background) or picture', Object.keys(USES)),
        shape: string('Default square', ['square', 'wide', 'tall']),
      },
      ['name', 'prompt', 'use'],
    ),
    mutates: true,
    scoped: false,
    async run(input) {
      const no = source.allow();
      if (no) return { text: no, isError: true };
      const use = String(input.use);
      try {
        const made = await makeImage(source.account, {
          prompt: [String(input.prompt).trim(), USES[use]].filter(Boolean).join('. '),
          shape: (input.shape as ImageShape | undefined) ?? 'square',
          transparent: use === 'sprite',
          signal: signal(),
        });
        source.paid(made.cost);
        const stem = String(input.name).replace(/\.\w+$/, '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim() || 'Image';
        const file = new File([made.bytes], `${stem}.${made.mediaType === 'image/jpeg' ? 'jpg' : made.mediaType.slice(6)}`, { type: made.mediaType });
        const [asset] = await editor.project.importFiles([file]);
        if (!asset) return { text: "The picture was made but couldn't be added to the project", isError: true };
        return { text: JSON.stringify({ asset: asset.path ?? asset.name, id: asset.id, model: made.model, note: 'Undo keeps the file; it can be deleted in the assets panel.' }) };
      } catch (err) {
        return { text: `No picture was made: ${(err as Error).message}`, isError: true };
      }
    },
  };
}
