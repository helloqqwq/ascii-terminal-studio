import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import {
  FFMPEG_PATH,
  FFPROBE_PATH,
  FFPLAY_PATH,
  PYTHON_PATH,
  normalizeOptions,
  probeVideo,
  createPreview,
  convertVideoToAscii,
} from './ascii.mjs';
import { launchTerminalPlayer, stopTerminalProcess } from './player.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const dataDir = path.join(rootDir, '.data');
const uploadsDir = path.join(dataDir, 'uploads');
const jobsDir = path.join(dataDir, 'jobs');
const videosFile = path.join(dataDir, 'videos.json');
const currentOptionsFile = path.join(dataDir, 'current-options.json');

const HOST = process.env.ASCII_HOST?.trim() || '127.0.0.1';
const PORT = Number(process.env.ASCII_PORT || 4173);
const MAX_UPLOAD_BYTES = Number(process.env.ASCII_MAX_UPLOAD_BYTES || 4 * 1024 ** 3);

await fs.mkdir(uploadsDir, { recursive: true });
await fs.mkdir(jobsDir, { recursive: true });

/** @type {Map<string, any>} */
const videos = new Map();
/** @type {Map<string, any>} */
const jobs = new Map();

async function loadVideos() {
  try {
    const data = JSON.parse(await fs.readFile(videosFile, 'utf8'));
    for (const video of data.videos || []) {
      try {
        await fs.access(video.path);
        videos.set(video.id, video);
      } catch {
        // 已被手动删除的上传文件不再出现在历史中。
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('视频记录读取失败，将使用空记录。');
  }
}

async function saveVideos() {
  const temporary = `${videosFile}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ videos: [...videos.values()] }, null, 2));
  await fs.rename(temporary, videosFile);
}

async function saveCurrentOptions(options) {
  try {
    await fs.writeFile(currentOptionsFile, JSON.stringify(options));
  } catch {
    // 参数记忆失败不影响视频处理。
  }
}

async function loadCurrentOptions() {
  try {
    return JSON.parse(await fs.readFile(currentOptionsFile, 'utf8'));
  } catch {
    return null;
  }
}

async function restoreLatestJob() {
  const latestVideo = [...videos.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
  if (!latestVideo) return;

  let entries = [];
  try {
    entries = await fs.readdir(jobsDir, { withFileTypes: true });
  } catch {
    return;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
    if (latestVideo.latestJobId && entry.name !== latestVideo.latestJobId) continue;
    const jobDir = path.join(jobsDir, entry.name);
    const framePath = path.join(jobDir, 'frames.bin');
    try {
      const stat = await fs.stat(framePath);
      if (stat.size > 4) candidates.push({ id: entry.name, framePath, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates) {
    const statusPath = path.join(jobsDir, candidate.id, 'terminal.json');
    let terminalStatus = null;
    try {
      terminalStatus = JSON.parse(await fs.readFile(statusPath, 'utf8'));
    } catch {}

    const options = normalizeOptions(await loadCurrentOptions(), latestVideo.metadata);
    const visualLength = options.rows * (options.columns + 1) - 1;
    const expected = visualLength + 1 + options.columns * options.rows * 3;
    const handle = await fs.open(candidate.framePath, 'r');
    const lengthBuffer = Buffer.alloc(4);
    let valid = false;
    try {
      await handle.read(lengthBuffer, 0, 4, 0);
      const frameLength = lengthBuffer.readUInt32BE(0);
      valid = frameLength === expected || frameLength === visualLength;
    } catch {} finally {
      await handle.close();
    }
    if (!valid) continue;

    const job = {
      id: candidate.id,
      videoId: latestVideo.id,
      status: 'ready',
      progress: 1,
      frames: Math.max(0, Math.floor((await fs.stat(candidate.framePath)).size / (expected + 4))),
      error: null,
      options,
      framePath: candidate.framePath,
      inputPath: latestVideo.path,
      statusPath,
      controlPath: path.join(jobsDir, candidate.id, 'control'),
      terminal: terminalStatus?.pid ? {
        pid: terminalStatus.pid,
        state: terminalStatus.state === 'closed' ? 'closed' : 'closed',
      } : null,
      createdAt: new Date(candidate.mtimeMs).toISOString(),
      completedAt: new Date(candidate.mtimeMs).toISOString(),
      cancelRequested: false,
      terminalError: null,
      restored: true,
    };
    jobs.set(job.id, job);
    latestVideo.latestJobId = job.id;
    break;
  }
}

function publicVideo(video) {
  return {
    id: video.id,
    name: video.name,
    size: video.size,
    uploadedAt: video.uploadedAt,
    metadata: video.metadata,
    latestJobId: video.latestJobId || null,
    sourceUrl: `/api/videos/${video.id}/source`,
  };
}

async function readTerminalStatus(job) {
  if (!job.statusPath) return null;
  try {
    return JSON.parse(await fs.readFile(job.statusPath, 'utf8'));
  } catch {
    return null;
  }
}

function jobSnapshot(job, terminalStatus = null) {
  return {
    id: job.id,
    videoId: job.videoId,
    status: job.status,
    progress: job.progress,
    frames: job.frames,
    error: job.error,
    options: job.options,
    terminal: job.terminal ? {
      pid: terminalStatus?.pid || job.terminal.pid,
      state: terminalStatus?.state || job.terminal.state || 'playing',
      frame: terminalStatus?.frame || 0,
    } : null,
    warning: job.terminalError || null,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
  };
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function sendError(response, status, message) {
  sendJson(response, status, { error: message });
}

async function readJson(request) {
  const contentType = request.headers['content-type'] || '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw Object.assign(new Error('请求必须使用 JSON。'), { statusCode: 415 });
  }

  const declaredLength = Number(request.headers['content-length'] || 0);
  if (declaredLength > 1_000_000) {
    throw Object.assign(new Error('请求内容过大。'), { statusCode: 413 });
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw Object.assign(new Error('请求内容过大。'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }

  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON 格式无效。'), { statusCode: 400 });
  }
}

function assertSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  const expectedHost = request.headers.host;
  try {
    const url = new URL(origin);
    if (url.host !== expectedHost) {
      throw Object.assign(new Error('拒绝跨来源的本地控制请求。'), { statusCode: 403 });
    }
  } catch (error) {
    if (error.statusCode) throw error;
    throw Object.assign(new Error('请求来源无效。'), { statusCode: 403 });
  }
}

function safeFileName(rawName) {
  let name = 'video';
  try {
    name = decodeURIComponent(rawName || 'video');
  } catch {}
  name = path.basename(name).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180).trim();
  return name || 'video';
}

function extensionFor(name) {
  const extension = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.video';
}

async function handleUpload(request, response) {
  const contentType = (request.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/octet-stream')) {
    throw Object.assign(new Error('请以原始视频流上传文件。'), { statusCode: 415 });
  }

  const declaredLength = Number(request.headers['content-length'] || 0);
  if (declaredLength > MAX_UPLOAD_BYTES) {
    throw Object.assign(new Error('视频超过允许的 4 GB 上限。'), { statusCode: 413 });
  }

  const id = randomUUID();
  const name = safeFileName(request.headers['x-file-name']);
  const filePath = path.join(uploadsDir, `${id}${extensionFor(name)}`);
  let received = 0;
  let fileHandle;

  try {
    fileHandle = await fs.open(filePath, 'wx');
    for await (const chunk of request) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) {
        throw Object.assign(new Error('视频超过允许的 4 GB 上限。'), { statusCode: 413 });
      }
      let chunkOffset = 0;
      while (chunkOffset < chunk.length) {
        const { bytesWritten } = await fileHandle.write(chunk, chunkOffset, chunk.length - chunkOffset, null);
        if (bytesWritten === 0) throw new Error('写入上传文件失败。');
        chunkOffset += bytesWritten;
      }
    }
    await fileHandle.close();
    fileHandle = null;

    if (received === 0) {
      throw Object.assign(new Error('上传文件为空。'), { statusCode: 400 });
    }

    const metadata = await probeVideo(filePath);
    const video = {
      id,
      name,
      size: received,
      path: filePath,
      uploadedAt: new Date().toISOString(),
      metadata,
    };
    videos.set(id, video);
    await saveVideos();

    const options = normalizeOptions({}, metadata);
    sendJson(response, 201, { video: publicVideo(video), options });
  } catch (error) {
    if (fileHandle) await fileHandle.close().catch(() => {});
    await fs.unlink(filePath).catch(() => {});
    throw error;
  }
}

const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

async function serveVideoSource(request, response, video) {
  const stat = await fs.stat(video.path);
  const range = request.headers.range;
  const contentType = VIDEO_MIME[path.extname(video.path)] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    let start;
    let end;
    if (match) {
      if (!match[1] && match[2]) {
        const suffix = Number(match[2]);
        start = Math.max(0, stat.size - suffix);
        end = stat.size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= stat.size) {
      response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      response.end();
      return;
    }

    response.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(video.path, { start, end }).pipe(response);
    return;
  }

  response.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (request.method === 'HEAD') response.end();
  else createReadStream(video.path).pipe(response);
}

function getVideo(videoId) {
  const video = videos.get(videoId);
  if (!video) throw Object.assign(new Error('视频不存在，请重新导入。'), { statusCode: 404 });
  return video;
}

function getJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) throw Object.assign(new Error('播放任务不存在。'), { statusCode: 404 });
  return job;
}

async function handlePreview(video, request, response) {
  const body = await readJson(request);
  const options = normalizeOptions(body, video.metadata);
  const preview = await createPreview(video.path, options, video.metadata.duration);
  sendJson(response, 200, {
    preview: preview.text,
    colors: preview.colors,
    colorVersion: preview.version,
    options,
  });
}

function terminateJobTerminal(job) {
  if (!job.terminal) return;
  const terminal = job.terminal;
  sendControl(job, 'quit');
  const statusPath = job.statusPath;
  setTimeout(async () => {
    // wt.exe 只是启动器，不能按其 PID 结束整个终端窗口；优先退出实际 Node 播放器。
    let pid = terminal.mode === 'console' ? terminal.pid : null;
    try {
      const status = JSON.parse(await fs.readFile(statusPath, 'utf8'));
      if (Number.isInteger(status.pid)) pid = status.pid;
    } catch {}
    if (pid) stopTerminalProcess(pid);
  }, 1200).unref?.();
  job.terminal = null;
}

function sendControl(job, command) {
  if (!job.controlPath) return;
  const temporary = `${job.controlPath}.${process.pid}.tmp`;
  return fs.writeFile(temporary, command, 'utf8')
    .then(async () => {
      try {
        await fs.rename(temporary, job.controlPath);
      } catch {
        await fs.unlink(job.controlPath).catch(() => {});
        await fs.rename(temporary, job.controlPath);
      }
    })
    .catch(() => {});
}

async function startTerminal(job) {
  if (job.status !== 'ready') {
    throw Object.assign(new Error('ASCII 视频尚未转换完成。'), { statusCode: 409 });
  }

  if (job.terminal) {
    const status = await readTerminalStatus(job);
    if (status?.state && status.state !== 'closed' && status.state !== 'ended') {
      return jobSnapshot(job, status);
    }
  }

  job.terminalError = null;
  await fs.unlink(job.statusPath).catch(() => {});
  await fs.unlink(job.controlPath).catch(() => {});
  const terminal = await launchTerminalPlayer({
    filePath: job.framePath,
    inputPath: job.inputPath,
    ffplayPath: FFPLAY_PATH,
    pythonPath: PYTHON_PATH,
    statusPath: job.statusPath,
    controlPath: job.controlPath,
    options: job.options,
    frames: job.frames,
    jobId: job.id,
  });
  job.terminal = { ...terminal, state: 'playing' };
  return jobSnapshot(job, { state: 'playing', frame: 0 });
}

async function runConversion(job, video, autoplay) {
  job.status = 'converting';
  job.progress = 0;
  job.error = null;

  try {
    const result = await convertVideoToAscii({
      inputPath: video.path,
      outputPath: job.framePath,
      options: job.options,
      duration: video.metadata.duration,
      isCancelled: () => job.cancelRequested,
      onProgress: ({ frames, progress }) => {
        job.frames = frames;
        job.progress = progress;
      },
    });

    job.frames = result.frames;
    job.progress = 1;
    job.status = 'ready';
    job.completedAt = new Date().toISOString();

    if (autoplay) {
      try {
        await startTerminal(job);
      } catch (error) {
        job.terminalError = error.message;
      }
    }
  } catch (error) {
    if (error.code === 'CANCELLED' || job.cancelRequested) {
      job.status = 'cancelled';
    } else {
      console.error('ASCII 转换失败：', error);
      job.status = 'error';
      job.error = error.message || '视频转换失败。';
    }
    await fs.unlink(job.framePath).catch(() => {});
  }
}

async function handleRender(video, request, response) {
  const body = await readJson(request);
  const options = normalizeOptions(body, video.metadata);

  for (const previous of jobs.values()) {
    if (previous.videoId === video.id && ['queued', 'converting'].includes(previous.status)) {
      previous.cancelRequested = true;
    }
  }

  const id = randomUUID();
  const jobDir = path.join(jobsDir, id);
  await fs.mkdir(jobDir, { recursive: true });
  const job = {
    id,
    videoId: video.id,
    status: 'queued',
    progress: 0,
    frames: 0,
    error: null,
    options,
    framePath: path.join(jobDir, 'frames.bin'),
    inputPath: video.path,
    statusPath: path.join(jobDir, 'terminal.json'),
    controlPath: path.join(jobDir, 'control'),
    terminal: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    cancelRequested: false,
    terminalError: null,
  };
  jobs.set(id, job);
  video.latestJobId = id;
  await saveVideos().catch(() => {});
  await saveCurrentOptions(options);

  // 同一视频只保留最近一次任务，释放内存中的旧记录；磁盘文件由系统保留。
  for (const [oldId, oldJob] of jobs) {
    if (oldId !== id && oldJob.videoId === video.id && ['ready', 'error', 'cancelled'].includes(oldJob.status)) {
      terminateJobTerminal(oldJob);
      jobs.delete(oldId);
    }
  }

  sendJson(response, 202, { job: jobSnapshot(job) });
  void runConversion(job, video, body.autoplay === true);
}

async function handleJobAction(job, request, response) {
  const body = await readJson(request);
  const action = String(body.action || '');

  if (action === 'cancel') {
    if (['queued', 'converting'].includes(job.status)) {
      job.cancelRequested = true;
      sendJson(response, 200, { job: jobSnapshot(job) });
      return;
    }
    if (job.status === 'ready') terminateJobTerminal(job);
    sendJson(response, 200, { job: jobSnapshot(job) });
    return;
  }

  if (action === 'start') {
    const snapshot = await startTerminal(job);
    sendJson(response, 200, { job: snapshot, warning: job.terminalError });
    job.terminalError = null;
    return;
  }

  if (action === 'stop') {
    if (['queued', 'converting'].includes(job.status)) job.cancelRequested = true;
    else terminateJobTerminal(job);
    sendJson(response, 200, { job: jobSnapshot(job) });
    return;
  }

  if (!job.terminal) {
    throw Object.assign(new Error('终端尚未打开。'), { statusCode: 409 });
  }

  if (!['pause', 'resume', 'replay', 'mute', 'unmute', 'color', 'monochrome'].includes(action)) {
    throw Object.assign(new Error('不支持的播放操作。'), { statusCode: 400 });
  }

  await sendControl(job, action);
  if (action === 'pause') job.terminal.state = 'paused';
  if (action === 'resume' || action === 'replay' || action === 'unmute') job.terminal.state = 'playing';

  setTimeout(async () => {
    const status = await readTerminalStatus(job);
    if (status && job.terminal) job.terminal.state = status.state;
  }, 350).unref?.();

  sendJson(response, 200, { job: jobSnapshot(job) });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(request, response, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendError(response, 400, '路径无效。');
    return;
  }

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const filePath = path.resolve(publicDir, relative);
  if (!filePath.startsWith(`${publicDir}${path.sep}`) && filePath !== path.join(publicDir, 'index.html')) {
    sendError(response, 403, '拒绝访问。');
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error('not file');
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(filePath).pipe(response);
  } catch {
    sendError(response, 404, '页面或资源不存在。');
  }
}

const server = http.createServer(async (request, response) => {
  try {
    assertSameOrigin(request);
    const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);
    const { pathname } = url;
    const method = request.method || 'GET';

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(response, 200, {
        ok: true,
        platform: process.platform,
        node: process.version,
        ffmpeg: FFMPEG_PATH,
        ffprobe: FFPROBE_PATH,
        ffplay: FFPLAY_PATH,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/videos') {
      sendJson(response, 200, {
        videos: [...videos.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)).map(publicVideo),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/videos') {
      await handleUpload(request, response);
      return;
    }

    const sourceMatch = pathname.match(/^\/api\/videos\/([\w-]+)\/source$/);
    if ((method === 'GET' || method === 'HEAD') && sourceMatch) {
      await serveVideoSource(request, response, getVideo(sourceMatch[1]));
      return;
    }

    const previewMatch = pathname.match(/^\/api\/videos\/([\w-]+)\/preview$/);
    if (method === 'POST' && previewMatch) {
      const video = getVideo(previewMatch[1]);
      await handlePreview(video, request, response);
      return;
    }

    const renderMatch = pathname.match(/^\/api\/videos\/([\w-]+)\/render$/);
    if (method === 'POST' && renderMatch) {
      const video = getVideo(renderMatch[1]);
      await handleRender(video, request, response);
      return;
    }

    const framesMatch = pathname.match(/^\/api\/jobs\/([\w-]+)\/frames$/);
    if ((method === 'GET' || method === 'HEAD') && framesMatch) {
      const job = getJob(framesMatch[1]);
      if (job.status !== 'ready') {
        throw Object.assign(new Error('动画尚未生成完成。'), { statusCode: 409 });
      }
      const stat = await fs.stat(job.framePath);
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (request.method === 'HEAD') response.end();
      else createReadStream(job.framePath).pipe(response);
      return;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([\w-]+)$/);
    if (method === 'GET' && jobMatch) {
      const job = getJob(jobMatch[1]);
      const status = await readTerminalStatus(job);
      sendJson(response, 200, { job: jobSnapshot(job, status) });
      return;
    }

    const actionMatch = pathname.match(/^\/api\/jobs\/([\w-]+)\/actions$/);
    if (method === 'POST' && actionMatch) {
      const job = getJob(actionMatch[1]);
      await handleJobAction(job, request, response);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendError(response, 404, '接口不存在。');
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendError(response, 405, '不支持的请求方法。');
      return;
    }

    await serveStatic(request, response, pathname);
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = error.statusCode || (error.code === 'ENOENT' ? 404 : 500);
    if (status >= 500) console.error(error);
    sendError(response, status, status >= 500 && !error.expose ? error.message || '服务处理失败。' : error.message);
  }
});

await loadVideos();
await restoreLatestJob();

server.listen(PORT, HOST, () => {
  const address = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  console.log(`ASCII Terminal Studio: ${address}`);
  console.log(`本地数据目录: ${dataDir}`);
  console.log('按 Ctrl+C 停止网页服务；已打开的播放窗口可独立关闭。');

  if (process.platform === 'win32' && process.env.ASCII_NO_OPEN !== '1') {
    const opener = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    opener.on('error', () => {});
    opener.unref();
  }
});

function shutdown() {
  for (const job of jobs.values()) terminateJobTerminal(job);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
