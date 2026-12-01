/** Async OpenAI-compatible Videos API. Provider credentials stay on the runner. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MODEL_ID } from '../image_service.mjs';
import { t } from '../i18n.mjs';
import { validate_video_limits } from '../video_service.mjs';
import { read_media_reference, media_file_name, redact_media_text, upload_generated_media } from './api_images.mjs';
import { write_new_project_file } from './api_files.mjs';

const VIDEO_TIMEOUT_MS = 900_000;
const POLL_MS = 2_000;
const HEARTBEAT_MS = 30_000;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const VIDEO_ID = /^[a-zA-Z0-9_-]{1,256}$/;

/** Build the multipart create request, including real bytes rather than room URLs for references. */
async function video_body(context, args) {
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error(t('prompt 不能为空'));
  const model = args.model === undefined ? context.video.model : args.model;
  if (typeof model !== 'string' || !MODEL_ID.test(model)) throw new Error(t('model 须为有效的模型 ID'));
  const { seconds, size } = validate_video_limits(args, context.video.limits);
  const form = new FormData();
  for (const [field, value] of Object.entries({ model, prompt: args.prompt, seconds, size })) form.set(field, String(value));
  if (args.input_reference != null) {
    const { data, type } = await read_media_reference(context, args.input_reference, 'input_reference');
    if (type === 'image/gif') throw new Error(t('视频参考图须为 PNG、JPEG 或 WebP'));
    form.set('input_reference', new Blob([data], { type }), `reference.${type.split('/')[1]}`);
  }
  return { form, model, seconds, size };
}

/** Contact only the configured provider origin, with one timeout for the entire generation. */
async function provider(context, signal, path, body) {
  let response;
  try {
    response = await fetch(`${context.video.base_url}${path}`, { method: body ? 'POST' : 'GET', body, signal, redirect: 'error',
      headers: { Authorization: `Bearer ${context.video.key}` } });
  } catch {
    context.signal?.throwIfAborted();
    throw new Error(t('视频接口请求超时或连接失败（结果不明，可能已计费）'));
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(t('视频接口返回 HTTP {status}', { status: response.status }));
  }
  return response;
}

/** Wait for completion. The ID used for status/download is only accepted from creation. */
async function wait_for_video(context, signal, form) {
  let job = await (await provider(context, signal, '/videos', form)).json().catch(() => null);
  const id = job?.id;
  if (typeof id !== 'string' || !VIDEO_ID.test(id)) throw new Error(t('视频接口未返回有效的任务 ID'));
  while (job?.status === 'queued' || job?.status === 'in_progress') {
    await delay(POLL_MS, undefined, { signal });
    job = await (await provider(context, signal, `/videos/${id}`)).json().catch(() => null);
  }
  if (job?.status === 'failed' || job?.status === 'cancelled' || job?.status === 'canceled') {
    throw new Error(t('视频任务未成功完成（{status}）', { status: job.status }));
  }
  if (job?.status !== 'completed') throw new Error(t('视频接口返回了无法识别的任务状态'));
  return id;
}

/** Download only MP4 bytes and bound memory even if the response omits Content-Length. */
async function download_video(context, signal, id) {
  const response = await provider(context, signal, `/videos/${id}/content`);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body || []) {
    length += chunk.byteLength;
    if (length > MAX_VIDEO_BYTES) throw new Error(t('下载的视频超过 256 MiB'));
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  if (bytes.length < 12 || bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error(t('视频接口没有返回 MP4 内容'));
  return bytes;
}

/** Generate, optionally save in a writable project, and upload with the authenticated room actor. */
export async function run_video_tool(context, args) {
  if (args.save_path !== undefined && !context.project?.writable) throw new Error(t('save_path 需要可写的项目目录'));
  const timeout = AbortSignal.timeout(VIDEO_TIMEOUT_MS);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const heartbeat = setInterval(() => context.on_activity?.('tool', 'generate_video', undefined, { synthetic: true }), HEARTBEAT_MS);
  try {
    const { form, model, seconds, size } = await video_body(context, args);
    const id = await wait_for_video(context, signal, form);
    const data = await download_video(context, signal, id);
    const name = media_file_name(args, 0, 1, 'mp4', 'video');
    const path = args.save_path ? `${args.save_path.replace(/\.[A-Za-z0-9]{1,5}$/, '')}.mp4`
      : context.project?.roots[0]?.writable ? `videos/${randomUUID().slice(0, 6)}-${name}` : '';
    const saved = path ? write_new_project_file(context.project, path, data) : null;
    if (saved) context.on_edits?.([saved.path]);
    const attachment = await upload_generated_media(context, name, data);
    return { video: { attachment_id: attachment.id, file_name: attachment.file_name, size: data.length,
      ...(saved ? { saved_path: saved.shown } : {}), id, seconds, resolution: size }, model };
  } catch (error) {
    context.signal?.throwIfAborted();
    if (timeout.aborted) throw new Error(t('视频接口请求超时或连接失败（结果不明，可能已计费）'));
    throw new Error(redact_media_text(error.message || error, context.video?.key, context.token));
  } finally {
    clearInterval(heartbeat);
  }
}
