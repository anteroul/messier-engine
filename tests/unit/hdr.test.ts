import { check, eq } from './harness';
import { decodeHDR, encodeHDR, toHalf, isImageFile, loadImageTexture } from '@root/src/engine/loaders/index.ts';

// Radiance .hdr panoramas: decoding RGBE (flat and run-length encoded), the encoder, half floats for the GPU copy.

const header = (w: number, h: number) => Array.from(new TextEncoder().encode(`#?RADIANCE\n# made by a test\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`));

// ---- flat pixels
{
  // (128, 64, 0, e 129): 128 · 2^(129 − 136) = 1, 0.5, 0. e 0 is black whatever the mantissas.
  const img = decodeHDR(new Uint8Array([...header(2, 1), 128, 64, 0, 129, 200, 200, 200, 0]));
  eq('flat pixels: RGBE to linear floats, e 0 black', [img.width, img.height, ...img.data], [2, 1, 1, 0.5, 0, 1, 0, 0, 0, 1]);
}

// ---- run-length encoded scanlines
{
  const w = 10;
  // Per channel: R a run of 10 × 128; G 10 literals 0…9 × 16; B a run of 4 then 6 literals; E a run of 10 × 130.
  const line = [2, 2, 0, w, 128 + 10, 128, 10, ...Array.from({ length: 10 }, (_, i) => i * 16), 128 + 4, 32, 6, 1, 2, 3, 4, 5, 6, 128 + 10, 130];
  const img = decodeHDR(new Uint8Array([...header(w, 2), ...line, ...line]));
  const px = (x: number) => [...img.data.subarray(x * 4, x * 4 + 3)];
  const f = 2 ** (130 - 136);
  eq('run-length scanlines decode per channel', [px(0), px(3), px(9)], [[128 * f, 0, 32 * f], [128 * f, 48 * f, 32 * f], [128 * f, 144 * f, 6 * f]]);
  eq('…on every row', [...img.data.subarray(w * 4, w * 4 + 3)], px(0));
}

// ---- the encoder round trip, and bright values
{
  const data = new Float32Array([0.02, 0.03, 0.05, 1, 1, 1, 1, 1, 37.5, 30, 20, 1, 0, 0, 0, 1]);
  const back = decodeHDR(encodeHDR({ width: 4, height: 1, data })).data;
  // RGBE shares one exponent per pixel: every channel is good to about 1/128 of the pixel's brightest one.
  const peak = (i: number) => Math.max(data[i - (i % 4)], data[i - (i % 4) + 1], data[i - (i % 4) + 2], 1e-3);
  const worst = Math.max(...[...data].map((v, i) => (i % 4 === 3 ? 0 : Math.abs(back[i] - v) / peak(i))));
  check('encodes and decodes within RGBE\'s precision (1/128 of the brightest channel), far brighter than 1 included', worst < 1 / 128 && back[8] > 37, `${worst}`);
}

// ---- the encoder's run-length scanlines: a wide image with runs and noise comes back exactly as the flat bytes would
{
  const w = 300, h = 3, data = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = i % 50 < 30 ? 0.25 : ((i * 7919) % 97) / 10;
    data.set([v, v * 0.5, (i % 3) * 0.1, 1], i * 4);
  }
  const bytes = encodeHDR({ width: w, height: h, data });
  const back = decodeHDR(bytes).data;
  const narrow = decodeHDR(encodeHDR({ width: 4, height: 1, data: data.slice(0, 16) })).data;
  check('the encoder run-length encodes wide images (smaller than flat) and they decode the same as flat ones', bytes.length < w * h * 4 &&
    [...narrow].every((v, i) => v === back[i]) && back.every((v, i) => i % 4 === 3 || Math.abs(v - data[i]) <= Math.max(data[i - (i % 4)], data[i - (i % 4) + 1], data[i - (i % 4) + 2]) / 128),
    `${bytes.length}`);
}

// ---- errors
for (const [what, bytes] of [
  ['not Radiance', new TextEncoder().encode('P6\n1 1\n255\n')],
  ['another orientation', new Uint8Array([...new TextEncoder().encode('#?RADIANCE\n\n+Y 1 +X 1\n'), 0, 0, 0, 0])],
  ['XYZE', new Uint8Array([...new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_xyze\n\n-Y 1 +X 1\n'), 0, 0, 0, 0])],
  ['cut short', new Uint8Array(header(4, 4))],
] as const) {
  let message = '';
  try {
    decodeHDR(bytes);
  } catch (e) {
    message = (e as Error).message;
  }
  check(`refuses ${what}`, message.startsWith('HDR:'), message);
}

// ---- half floats
eq('half floats', [1, 0.5, 2, 65504, 1e6, 0, -2, 1 / 3].map(toHalf), [0x3c00, 0x3800, 0x4000, 0x7bff, 0x7c00, 0, 0xc000, 0x3555]);
check('tiny values become subnormals, not zero', toHalf(1e-6) > 0 && toHalf(1e-6) < 0x400);

// ---- loading as an image asset
{
  check('.hdr files are images', isImageFile('assets/sky/Night.hdr') && isImageFile('X.HDR'));
  const bytes = encodeHDR({ width: 8, height: 4, data: new Float32Array(8 * 4 * 4).fill(2) });
  const tex = await loadImageTexture('Night.hdr', bytes.buffer);
  eq('loads into a texture holding its float pixels, named after the file', [tex.name, tex.hdr?.width, tex.hdr?.height, tex.hdr?.data[0], tex.source.width], ['Night', 8, 4, 2, 8]);
}
