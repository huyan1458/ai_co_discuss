import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { open_project } from '../runner/adapters/api_files.mjs';
import { run_image_tool, unsent_images } from '../runner/adapters/api_images.mjs';
import { run_video_tool } from '../runner/adapters/api_videos.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { DEFAULT_IMAGE_LIMITS, image_settings, room_image, save_image_settings } from '../runner/image_service.mjs';
import { DEFAULT_VIDEO_LIMITS, room_video, save_video_settings, video_check, video_settings } from '../runner/video_service.mjs';

const KEY = 'test-provider-key';
const OWNER_TOKEN = 'test-owner-token';
const ATTACHMENT = 'f'.repeat(32);
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const MP4 = Buffer.from('00000018667479706d703432', 'hex');

/** Build an isolated provider and attachment service to exercise actual HTTP payloads. */
async function fixture(t, generate) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(request.url, 'http://localhost');
    requests.push({ url, headers: request.headers, body, method: request.method });
    if (url.pathname === '/api/rooms/media/attachments') return response.end(JSON.stringify({
      attachment: { id: ATTACHMENT, file_name: url.searchParams.get('file_name') },
    }));
    if (url.pathname === `/api/rooms/media/attachments/${ATTACHMENT}/content`) return response.end(PNG);
    return generate(url.pathname, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const site = `http://127.0.0.1:${server.address().port}`;
  const base_url = `${site}/v1`;
  const home = mkdtempSync(join(tmpdir(), 'media-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const api_key_ref = save_api_key(home, { base_url, api_key: KEY }).api_key_ref;
  return { home, base_url, api_key_ref, requests, context: { home, site, room: 'media', token: OWNER_TOKEN } };
}

test('old and new image settings, model override, full generation options and owner upload', async t => {
  const { home, base_url, api_key_ref, requests, context } = await fixture(t, (_, response) => response.end(JSON.stringify({
    data: [{ b64_json: PNG.toString('base64'), revised_prompt: 'revised' }], usage: { total_tokens: 5 },
  })));
  const saved = { base_url, api_key_ref, model: 'default-image' };
  writeFileSync(join(home, 'image-settings.json'), JSON.stringify(saved));
  assert.deepEqual(image_settings(home).limits, DEFAULT_IMAGE_LIMITS);
  assert.equal(room_image(home, { image_generation: true, image_mode: 'codex' }), null);
  save_image_settings(home, { ...saved, limits: { max_n: 2, max_quality: 'high', max_pixels: 1_048_576 } });
  context.image = room_image(home, { image_generation: true });
  const options = { prompt: 'Use SVG', model: 'example/custom-image', size: '1024x1024', quality: 'high',
    background: 'opaque', complexity: 'low', output_format: 'svg', n: 1, moderation: 'low' };
  const result = await run_image_tool(context, 'generate_image', { ...options, svg_model: 'author',
    svg_reasoning_effort: 'medium', file_name: 'design' });
  assert.equal(result.error, undefined);
  assert.equal(result.model, options.model);
  assert.deepEqual(result.usage, { total_tokens: 5 });
  assert.deepEqual(result.images, [{ attachment_id: ATTACHMENT, file_name: 'design.svg', size: PNG.length, revised_prompt: 'revised' }]);
  assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(requests[0].body), { ...options, svg: { model: 'author', reasoning: { effort: 'medium' } } });
  assert.equal(requests[1].url.searchParams.get('actor'), '用户');
  assert.equal(requests[1].headers['x-discussion-token'], OWNER_TOKEN);
  assert.equal(requests[1].headers.authorization, undefined);
  assert.deepEqual(requests[1].body, PNG);
  for (const patch of [{ n: 3 }, { n: '1' }, { size: 'auto' }, { size: '1536x1024' }, { quality: 'max' }, { model: '../invalid' }]) {
    assert.ok((await run_image_tool(context, 'generate_image', { ...options, ...patch })).error);
  }
  assert.equal(requests.length, 2);
  await run_image_tool(context, 'generate_image', { ...options, quality: 'auto' });
  assert.equal(JSON.parse(requests[2].body).quality, 'high');
});

test('image edit references, exclusive mask and markup, and upstream error redaction', async t => {
  let calls = 0;
  const { base_url, requests, context } = await fixture(t, (_, response) => {
    if (calls++ === 0) return response.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    response.statusCode = 429;
    response.end(JSON.stringify({ error: { message: `${KEY} ${OWNER_TOKEN}` } }));
  });
  Object.assign(context, { image: { base_url, model: 'image', key: KEY }, participant: 'artist',
    directory: context.home, generated_attachments: [] });
  const reference = { attachment_id: ATTACHMENT };
  const args = { prompt: 'edit', images: [reference], output_format: 'gif', frame_count: 4, frame_duration_ms: 330, input_fidelity: 'low' };
  const result = await run_image_tool(context, 'edit_image', { ...args, markup: reference });
  const image_url = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.equal(requests[2].url.pathname, '/v1/images/edits');
  assert.deepEqual(JSON.parse(requests[2].body), { ...args, model: 'image', images: [{ image_url }], markup: { image_url } });
  assert.equal(result.error, undefined);
  assert.equal(requests[3].url.searchParams.get('actor'), 'artist');
  assert.deepEqual(context.generated_attachments, [ATTACHMENT]);
  assert.equal(unsent_images(context)[0].attachment_id, ATTACHMENT);
  const masked = await run_image_tool(context, 'edit_image', { ...args, output_format: 'webp', output_compression: 45, mask: reference });
  assert.match(masked.error, /HTTP 429/);
  assert.ok(!masked.error.includes(KEY) && !masked.error.includes(OWNER_TOKEN));
  const { mask, output_compression } = JSON.parse(requests[6].body);
  assert.deepEqual(mask, { image_url });
  assert.equal(output_compression, 45);
  assert.ok((await run_image_tool(context, 'edit_image', { ...args, markup: reference, mask: reference })).error);
  assert.equal(requests.length, 7);
});

test('video configuration, free check, multipart references, polling, download, upload and project save', async t => {
  const { home, base_url, api_key_ref, requests, context } = await fixture(t, (path, response) => {
    if (path === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'video-custom' }] }));
    if (path === '/v1/videos') return response.end(JSON.stringify({ id: 'video-1', status: 'queued' }));
    if (path === '/v1/videos/video-1') return response.end(JSON.stringify({ id: 'video-1', status: 'completed' }));
    return response.end(MP4);
  });
  assert.deepEqual(video_settings(home).limits, DEFAULT_VIDEO_LIMITS);
  const limits = { max_seconds: 8, allowed_sizes: ['1280x720'] };
  const settings = save_video_settings(home, { base_url, api_key_ref, model: 'video-custom', limits });
  assert.deepEqual(settings.limits, limits);
  assert.ok(!JSON.stringify(settings).includes(KEY));
  assert.deepEqual(await video_check(home), { ok: true });
  assert.equal(room_video(home, {}), null);
  context.video = room_video(home, { video_generation: true });
  context.project = open_project({ cwd: home, project_access: 'write' });
  const result = await run_video_tool(context, { prompt: 'animate', seconds: 8, model: 'video-overridden',
    size: '1280x720', input_reference: { attachment_id: ATTACHMENT }, file_name: 'clip', save_path: 'videos/clip' });
  assert.deepEqual(result, { model: 'video-overridden', video: { id: 'video-1', attachment_id: ATTACHMENT,
    file_name: 'clip.mp4', size: MP4.length, saved_path: 'videos/clip.mp4', seconds: 8, resolution: '1280x720' } });
  assert.deepEqual(readFileSync(join(home, 'videos', 'clip.mp4')), MP4);
  assert.deepEqual(requests.map(({ url }) => url.pathname), ['/v1/models', `/api/rooms/media/attachments/${ATTACHMENT}/content`,
    '/v1/videos', '/v1/videos/video-1', '/v1/videos/video-1/content', '/api/rooms/media/attachments']);
  const post = requests[2];
  assert.equal(post.method, 'POST');
  assert.equal(post.headers.authorization, `Bearer ${KEY}`);
  assert.equal(post.headers['x-discussion-token'], undefined);
  const form = await new Response(post.body, { headers: { 'Content-Type': post.headers['content-type'] } }).formData();
  assert.equal(form.get('model'), 'video-overridden');
  assert.equal(form.get('prompt'), 'animate');
  assert.equal(form.get('seconds'), '8');
  assert.equal(form.get('size'), '1280x720');
  assert.deepEqual(Buffer.from(await form.get('input_reference').arrayBuffer()), PNG);
  assert.equal(requests[5].url.searchParams.get('actor'), '用户');
  assert.deepEqual(requests[5].body, MP4);
});

test('video limits reject locally and terminal failure never downloads or uploads', async t => {
  const { base_url, requests, context } = await fixture(t, (_, response) => response.end(JSON.stringify({
    id: 'video-2', status: 'failed', error: { message: KEY },
  })));
  context.video = { base_url, key: KEY, model: 'video', limits: { max_seconds: 8, allowed_sizes: ['1280x720'] } };
  for (const patch of [{ seconds: 12 }, { size: '720x1280' }, { model: 'not a model' }]) {
    await assert.rejects(run_video_tool(context, { prompt: 'animate', ...patch }));
  }
  assert.equal(requests.length, 0);
  await assert.rejects(run_video_tool(context, { prompt: 'animate' }), error => /failed/.test(error.message) && !error.message.includes(KEY));
  assert.equal(requests.length, 1);
});
