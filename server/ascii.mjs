import { spawn, execFileSync } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';

function ffmpegMajorVersion(command) {
  try {
    const output = execFileSync(command, ['-version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // 旧版 git 构建号形如 N-55702，不能当作 ffmpeg 主版本；libavutil 56+ 对应 ffmpeg 4+。
    const match = output.match(/libavutil\s+(\d+)\./i);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function resolveFfmpegPath() {
  const explicit = process.env.FFMPEG_PATH?.trim();
  if (explicit) return explicit;
  if (ffmpegMajorVersion('ffmpeg') >= 56) return 'ffmpeg';

  // 兼容本机 PATH 中遗留的旧版 ffmpeg；优先使用已安装的 imageio-ffmpeg。
  for (const python of ['python', 'py']) {
    try {
      const candidate = execFileSync(python, [
        '-c',
        'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())',
      ], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (candidate && ffmpegMajorVersion(candidate) >= 56) return candidate;
    } catch {}
  }

  return 'ffmpeg';
}

export const FFMPEG_PATH = resolveFfmpegPath();

function resolvePythonPath() {
  const explicit = process.env.PYTHON_PATH?.trim();
  if (explicit) return explicit;
  for (const python of ['python', 'py']) {
    try {
      execFileSync(python, ['-c', 'import av, sounddevice'], {
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      return python;
    } catch {}
  }
  return 'python';
}

export const PYTHON_PATH = resolvePythonPath();

function resolveFfplayPath() {
  const explicit = process.env.FFPLAY_PATH?.trim();
  if (explicit) return explicit;

  const sibling = path.join(path.dirname(FFMPEG_PATH), process.platform === 'win32' ? 'ffplay.exe' : 'ffplay');
  if (existsSync(sibling)) return sibling;

  for (const python of ['python', 'py']) {
    try {
      const candidate = execFileSync(python, ['-c', 'import sysconfig; print(sysconfig.get_path("scripts"))'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const executable = path.join(candidate, process.platform === 'win32' ? 'ffplay.exe' : 'ffplay');
      if (existsSync(executable)) return executable;
    } catch {}
  }
  return process.platform === 'win32' ? 'ffplay.exe' : 'ffplay';
}

export const FFPLAY_PATH = resolveFfplayPath();
export const FFPROBE_PATH = process.env.FFPROBE_PATH?.trim() || 'ffprobe';

export const CHARSETS = {
  standard: ' .:-=+*#%@',
  detailed: ' .,:;irsXA253hMHGS#9B&@',
  blocks: ' .:O#',
};

const CHARSET_KEYS = new Set(Object.keys(CHARSETS));

function integerInRange(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function parseRatio(value, fallback = 1) {
  if (!value || value === '0:1') return fallback;
  const [numerator, denominator] = String(value).split(':').map(Number);
  if (!numerator || !denominator) return fallback;
  return numerator / denominator;
}

export function videoAspectRatio(video) {
  const width = Number(video?.width) || 16;
  const height = Number(video?.height) || 9;
  const rotation = Math.abs(Number(video?.rotation) || 0) % 180;
  const rotated = rotation === 90;
  const displayWidth = rotated ? height : width;
  const displayHeight = rotated ? width : height;
  const sampleAspect = parseRatio(video?.sampleAspectRatio);
  return (displayWidth * sampleAspect) / displayHeight;
}

export function normalizeOptions(input = {}, video = null) {
  input = input && typeof input === 'object' ? input : {};
  const columns = integerInRange(input.columns, 110, 40, 240);
  const fps = integerInRange(input.fps, 15, 6, 30);
  const charset = CHARSET_KEYS.has(input.charset) ? input.charset : 'standard';
  const aspect = videoAspectRatio(video);
  // 终端字符格通常高度约为宽度的两倍，因此行数按显示比例再乘 0.5。
  const rows = Math.min(240, Math.max(8, Math.round((columns / aspect) * 0.5)));

  return {
    columns,
    rows,
    fps,
    charset,
    loop: input.loop === true,
    sound: input.sound !== false,
    color: input.color !== false,
  };
}

function runProcess(command, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      reject(new Error('视频信息读取超时。'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes < 32_000_000) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16_000) stderr += chunk.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout: Buffer.concat(stdoutChunks).toString('binary'), stderr });
      }
      else reject(new Error(stderr.trim().split('\n').slice(-3).join('\n') || `进程退出码 ${code}`));
    });
  });
}

export async function probeVideo(filePath) {
  const { stdout } = await runProcess(FFPROBE_PATH, [
    '-v', 'error',
    '-show_entries',
    'stream=index,codec_type,width,height,r_frame_rate,sample_aspect_ratio,duration,tags=rotate,side_data_list=rotation:format=duration',
    '-of', 'json',
    filePath,
  ]);

  const probe = JSON.parse(stdout);
  const streams = probe.streams || [];
  const stream = streams.find((item) => item.codec_type === 'video');
  const audioStream = streams.find((item) => item.codec_type === 'audio');
  if (!stream?.width || !stream?.height) {
    throw new Error('未在文件中找到可解码的视频画面。');
  }

  const duration = Number(stream.duration || probe.format?.duration || 0);
  const rotation = Number(
    stream.tags?.rotate ||
    stream.side_data_list?.find((item) => item.rotation)?.rotation ||
    0,
  );

  return {
    width: stream.width,
    height: stream.height,
    sampleAspectRatio: stream.sample_aspect_ratio || '1:1',
    rotation,
    duration: Number.isFinite(duration) ? duration : 0,
    hasAudio: Boolean(audioStream),
    audioStreamIndex: Number.isInteger(audioStream?.index) ? audioStream.index : null,
  };
}

function createCharacterTable(charset) {
  const characters = CHARSETS[charset] || CHARSETS.standard;
  const table = new Uint8Array(256);
  for (let value = 0; value < 256; value += 1) {
    const index = Math.min(characters.length - 1, Math.floor((value / 256) * characters.length));
    table[value] = characters.charCodeAt(index);
  }
  return table;
}

export function renderFrame(rgb, columns, rows, charset) {
  const table = createCharacterTable(charset);
  const visualLength = rows * (columns + 1) - 1;
  const output = Buffer.allocUnsafe(visualLength + columns * rows * 3 + 1);
  const colorOffset = visualLength + 1;
  let sourceOffset = 0;
  let targetOffset = 0;
  let colorTarget = colorOffset;

  output[visualLength] = 1; // 帧格式版本：1 表示 RGB 颜色数据
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      const index = sourceOffset + x * 3;
      const luminance = Math.round(rgb[index] * 0.2126 + rgb[index + 1] * 0.7152 + rgb[index + 2] * 0.0722);
      output[targetOffset] = table[luminance];
      output[colorTarget++] = rgb[index];
      output[colorTarget++] = rgb[index + 1];
      output[colorTarget++] = rgb[index + 2];
      targetOffset += 1;
    }
    sourceOffset += columns * 3;
    if (y < rows - 1) output[targetOffset++] = 10;
  }

  return output;
}

export function frameVisualLength(columns, rows) {
  return rows * (columns + 1) - 1;
}

async function readExactly(fileHandle, length, position) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fileHandle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

async function extractRawFrame(filePath, options, seekSeconds = 0) {
  const filters = [
    `scale=${options.columns}:${options.rows}:flags=lanczos`,
    'eq=contrast=1.06:saturation=1.18:brightness=0.015',
    'format=rgb24',
  ].join(',');

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
  ];
  if (seekSeconds > 0) args.push('-ss', seekSeconds.toFixed(3));
  args.push(
    '-i', filePath,
    '-an', '-sn', '-dn',
    '-frames:v', '1',
    '-vf', filters,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-',
  );

  const { stdout } = await runProcess(FFMPEG_PATH, args, { timeoutMs: 45_000 });
  return Buffer.from(stdout, 'binary');
}

export async function createPreview(filePath, options, duration = 0) {
  const seek = duration > 2 ? Math.min(1, duration * 0.1) : 0;
  let raw = await extractRawFrame(filePath, options, seek);
  if (raw.length < options.columns * options.rows * 3 && seek > 0) {
    raw = await extractRawFrame(filePath, options, 0);
  }

  const expected = options.columns * options.rows * 3;
  if (raw.length < expected) throw new Error('无法读取视频预览帧，请确认视频没有损坏。');
  const frame = renderFrame(raw.subarray(0, expected), options.columns, options.rows, options.charset);
  const visualLength = frameVisualLength(options.columns, options.rows);
  return {
    text: frame.subarray(0, visualLength).toString('ascii'),
    colors: Buffer.from(frame.subarray(visualLength + 1)).toString('base64'),
    version: 1,
  };
}

async function writeAll(fileHandle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await fileHandle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) throw new Error('写入 ASCII 帧失败。');
    offset += bytesWritten;
  }
}

export async function convertVideoToAscii({
  inputPath,
  outputPath,
  options,
  duration = 0,
  onProgress = () => {},
  onChild = () => {},
  isCancelled = () => false,
}) {
  const { columns, rows, fps, charset } = options;
  const frameBytes = columns * rows * 3;
  const filters = [
    `fps=${fps}`,
    `scale=${columns}:${rows}:flags=lanczos`,
    'eq=contrast=1.06:saturation=1.18:brightness=0.015',
    'format=rgb24',
  ].join(',');

  const child = spawn(FFMPEG_PATH, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', inputPath,
    '-an', '-sn', '-dn',
    '-vf', filters,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-',
  ], {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  onChild(child);

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-12_000);
  });

  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });

  const fileHandle = await fs.open(outputPath, 'w');
  const startedAt = Date.now();
  let frames = 0;
  let leftover = Buffer.alloc(0);
  let lastProgressAt = 0;

  try {
    for await (const chunk of child.stdout) {
      if (isCancelled()) {
        child.kill('SIGTERM');
        break;
      }

      const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      let offset = 0;

      while (data.length - offset >= frameBytes) {
        const rgb = data.subarray(offset, offset + frameBytes);
        const ascii = renderFrame(rgb, columns, rows, charset);
        const record = Buffer.allocUnsafe(4 + ascii.length);
        record.writeUInt32BE(ascii.length, 0);
        ascii.copy(record, 4);
        await writeAll(fileHandle, record);

        frames += 1;
        offset += frameBytes;

        const now = Date.now();
        if (now - lastProgressAt > 200) {
          lastProgressAt = now;
          const estimated = duration > 0 ? Math.min(0.99, frames / fps / duration) : 0;
          onProgress({ frames, progress: estimated });
        }
      }

      leftover = data.subarray(offset);
    }

    const { code, signal } = await exitPromise;
    if (isCancelled() || signal === 'SIGTERM') {
      const error = new Error('转换已停止。');
      error.code = 'CANCELLED';
      throw error;
    }
    if (code !== 0) {
      throw new Error(stderr.trim().split('\n').slice(-4).join('\n') || `ffmpeg 退出码 ${code}`);
    }
    if (frames === 0) throw new Error('视频没有可转换的画面帧。');

    onProgress({
      frames,
      progress: 1,
      elapsedMs: Date.now() - startedAt,
    });
    return { frames };
  } finally {
    await fileHandle.close();
    if (!child.killed) child.kill('SIGTERM');
  }
}

export async function readAsciiFrame(fileHandle, position, options) {
  const lengthBuffer = await readExactly(fileHandle, 4, position);
  if (lengthBuffer.length === 0) return { eof: true, position };
  if (lengthBuffer.length !== 4) throw new Error('ASCII 文件已损坏。');

  const length = lengthBuffer.readUInt32BE(0);
  const expected = options.rows * (options.columns + 1) - 1;
  if (length !== expected) throw new Error('ASCII 帧尺寸与播放参数不一致。');

  const frame = await readExactly(fileHandle, length, position + 4);
  if (frame.length !== length) throw new Error('ASCII 帧数据不完整。');
  return {
    eof: false,
    frame,
    position: position + 4 + length,
  };
}
