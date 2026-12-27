// Making pictures (textures, sprites, skies) with the image models of the services the assistant signs in to.
import { http, type ImagePart } from './llm';
import type { ProviderId } from './providers';

export type ImageShape = 'square' | 'wide' | 'tall';

export interface ImageRequest {
  prompt: string;
  shape: ImageShape;
  /** A see-through background, where the model can (else it's asked for a plain one). */
  transparent: boolean;
  signal?: AbortSignal;
}

export interface MadeImage {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: ImagePart['mediaType'];
  model: string;
  /** In dollars, from list prices; null when it can't be told. */
  cost: number | null;
}

/** An account that can make pictures. */
export interface ImageAccount {
  provider: ProviderId;
  key: string;
  baseUrl?: string;
}

interface ImageService {
  baseUrl: string;
  transparent: boolean;
  make(base: string, key: string, r: ImageRequest): Promise<Omit<MadeImage, 'bytes' | 'mediaType'> & { data: string }>;
}

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

/** The image in an OpenAI-style reply. */
function firstData(reply: Record<string, unknown>): string {
  return (reply.data as { b64_json?: string }[] | undefined)?.[0]?.b64_json ?? '';
}

/** The base64 of the first image anywhere in a reply: where Gemini puts it depends on the API's revision. */
function findImage(v: unknown): string {
  if (typeof v !== 'object' || v === null) return '';
  const o = v as Record<string, unknown>;
  const type = o.mime_type ?? o.mimeType;
  if (typeof o.data === 'string' && (o.type === 'image' || (typeof type === 'string' && type.startsWith('image/')))) return o.data;
  for (const x of Object.values(o)) {
    const found = findImage(x);
    if (found) return found;
  }
  return '';
}

const SERVICES: Partial<Record<ProviderId, ImageService>> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    transparent: true,
    async make(base, key, r) {
      const model = 'gpt-image-2.6-flare';
      const reply = await json(
        await http(`${base}/images/generations`, {
          service: 'OpenAI', signal: r.signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: { model, prompt: r.prompt, size: { square: '1024x1024', wide: '1536x1024', tall: '1024x1536' }[r.shape], quality: 'medium', output_format: 'png', background: r.transparent ? 'transparent' : 'opaque' },
        }),
      );
      const out = (reply.usage as { output_tokens?: number } | undefined)?.output_tokens;
      // $30 per million image tokens; the prompt's are a rounding error.
      return { data: firstData(reply), model, cost: typeof out === 'number' ? (out * 30) / 1e6 : null };
    },
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com',
    transparent: true,
    async make(base, key, r) {
      const model = 'gemini-nano-banana-3';
      // Without the Api-Revision header of Google's examples: it isn't allowed from a browser.
      const reply = await json(
        await http(`${base}/v1beta/interactions`, {
          service: 'Gemini', signal: r.signal, headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
          body: {
            model, input: [{ type: 'text', text: r.prompt }],
            response_format: { type: 'image', mime_type: 'image/png', image_size: '1K', aspect_ratio: { square: '1:1', wide: '3:2', tall: '2:3' }[r.shape], background: r.transparent ? 'transparent' : 'opaque' },
          },
        }),
      );
      return { data: findImage(reply), model, cost: 0.0336 };
    },
  },
  xai: {
    baseUrl: 'https://api.x.ai/v1',
    transparent: false,
    async make(base, key, r) {
      const model = 'grok-imagine-image-2.0';
      const reply = await json(
        await http(`${base}/images/generations`, {
          service: 'xAI', signal: r.signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: { model, prompt: r.prompt, aspect_ratio: { square: '1:1', wide: '3:2', tall: '2:3' }[r.shape], response_format: 'b64_json' },
        }),
      );
      return { data: firstData(reply), model, cost: 0.04 };
    },
  },
};

export const canMakeImages = (id: ProviderId): boolean => !!SERVICES[id];

export async function makeImage(account: ImageAccount, request: ImageRequest): Promise<MadeImage> {
  const service = SERVICES[account.provider];
  if (!service) throw new Error(`${account.provider} has no image model here`);
  const prompt = request.transparent && !service.transparent ? `${request.prompt}. On a plain white background.` : request.prompt;
  const { data, model, cost } = await service.make((account.baseUrl?.trim() || service.baseUrl).replace(/\/+$/, ''), account.key, { ...request, prompt });
  if (!data) throw new Error('The reply had no picture in it (the service may have declined the request)');
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const mediaType = sniff(bytes);
  if (!mediaType) throw new Error("The reply's picture isn't a PNG, JPEG or WebP");
  return { bytes, mediaType, model, cost };
}

/** What an image file is, by its first bytes: services don't always say, or send another format than asked. */
function sniff(b: Uint8Array): ImagePart['mediaType'] | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}
