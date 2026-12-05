import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runImageGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const MODEL = 'gemini-2.5-flash-image';
const URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

let image: string;
function seed() { getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('google',?,?,'image',1,1)").run(MODEL, MODEL); }
function ok(b64: string) { return Response.json({ candidates: [{ content: { parts: [{ text: 'here you go' }, { inlineData: { mimeType: 'image/jpeg', data: b64 } }] } }] }); }
beforeEach(async () => {
  const sharp = (await import('sharp')).default;
  image = (await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).jpeg().toBuffer()).toString('base64');
  process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const e = encrypt('google-synthetic-key'); getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('google','test',?,?,?,'healthy',1)").run(e.encrypted, e.iv, e.authTag);
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });
describe('Google image dispatch', () => {
  it('routes gemini-2.5-flash-image to generateContent and reads inlineData past text parts', async () => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok(image));
    expect(await runImageGeneration(MODEL, { prompt: 'A blue circle' })).toMatchObject({ platform: 'google', modelId: MODEL, images: [{ b64_json: image }] });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(URL);
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('google-synthetic-key');
    expect(JSON.parse(String(init?.body))).toEqual({
      contents: [{ parts: [{ text: 'A blue circle' }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    });
  });
  it.each([['1024x1024', '1:1'], ['1792x1024', '16:9'], ['1024x1792', '9:16']])('maps size %s to aspectRatio %s', async (size, ratio) => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok(image));
    await runImageGeneration(MODEL, { prompt: 'circle', size });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).generationConfig.imageConfig).toEqual({ aspectRatio: ratio });
  });
  it.each([{ size: '1200x1024' }, { size: '512x256' }, { n: 2 }])('rejects options the model cannot honor without calling upstream %j', async params => {
    seed(); const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration(MODEL, { prompt: 'circle', ...params })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not send an untested image model upstream', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('google','imagen-4.0-generate-001','imagen','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('imagen-4.0-generate-001', { prompt: 'circle' })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([null, {}, { candidates: [] }, { candidates: [{ content: { parts: [{ text: 'no image' }] } }] }, { candidates: [{ content: { parts: [{ inlineData: { data: 'not b64 !!' } }] } }] }, { candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from('{}').toString('base64') } }] } }] }])('rejects malformed or imageless responses %j', async body => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(body));
    await expect(runImageGeneration(MODEL, { prompt: 'circle' })).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('preserves native rate limits with their Retry-After', async () => {
    seed(); vi.spyOn(global, 'fetch').mockResolvedValue(new Response('{"error":"quota"}', { status: 429, headers: { 'Retry-After': '10' } }));
    const error = await runImageGeneration(MODEL, { prompt: 'circle' }).catch(e => e);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 10000 });
  });
  it('rejects an unsuccessful response flagged by promptFeedback', async () => {
    seed(); vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ promptFeedback: { blockReason: 'SAFETY' } }));
    await expect(runImageGeneration(MODEL, { prompt: 'circle' })).rejects.toMatchObject({ status: 502 });
  });
  it('rejects an image whose declared mimeType contradicts its bytes', async () => {
    seed();
    vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: image } }] } }] }));
    await expect(runImageGeneration(MODEL, { prompt: 'circle' })).rejects.toMatchObject({ status: 502 });
  });
  it('maps non-exact sizes to the nearest supported aspect ratio', async () => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok(image));
    await runImageGeneration(MODEL, { prompt: 'portrait', size: '768x1024' });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).generationConfig.imageConfig).toEqual({ aspectRatio: '3:4' });
  });
});

describe('Google image editing', () => {
  it('passes validated source images as inlineData ahead of the prompt', async () => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok(image));
    const result = await runImageGeneration(MODEL, { prompt: 'turn the object red', image: [image] });
    expect(result.platform).toBe('google');
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: 'image/jpeg', data: image } },
      { text: 'turn the object red' },
    ]);
  });
  it('edits with up to three source images and refuses a fourth', async () => {
    seed(); const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok(image));
    await runImageGeneration(MODEL, { prompt: 'combine', image: [image, image, image] });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).contents[0].parts).toHaveLength(4);
    fetch.mockClear();
    await expect(runImageGeneration(MODEL, { prompt: 'combine', image: [image, image, image, image] })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
