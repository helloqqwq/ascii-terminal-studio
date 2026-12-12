const fs = require('node:fs');
const { spawn } = require('node:child_process');

const framePath = process.env.ASCII_FRAME_PATH;
const inputPath = process.env.ASCII_INPUT_PATH || '';
const ffplayPath = process.env.ASCII_FFPLAY_PATH || 'ffplay';
const pythonPath = process.env.ASCII_PYTHON_PATH || 'python';
const audioScript = process.env.ASCII_AUDIO_SCRIPT || '';
const statusPath = process.env.ASCII_STATUS_PATH;
const controlPath = process.env.ASCII_CONTROL_PATH;
const columns = Number(process.env.ASCII_COLUMNS);
const rows = Number(process.env.ASCII_ROWS);
const fps = Number(process.env.ASCII_FPS);
const loop = process.env.ASCII_LOOP === '1';
let soundEnabled = process.env.ASCII_SOUND !== '0';
const expectedBytes = rows * (columns + 1) - 1;
const colorBytes = columns * rows * 3;
const expectedColorBytes = expectedBytes + 1 + colorBytes;
let colorEnabled = process.env.ASCII_COLOR !== '0';
const frameDuration = 1000 / fps;

if (!framePath || !statusPath || !expectedBytes) {
  console.error('缺少播放器参数。请从网页启动终端。');
  process.exit(1);
}

let fd;
let position = 0;
let frameIndex = 0;
let paused = false;
let ended = false;
let quitting = false;
let lastStatusWrite = 0;
let nextFrameAt = performance.now();
let audioChild = null;
let audioGeneration = 0;
let audioUnavailable = false;

function stopAudio() {
  audioGeneration += 1;
  const child = audioChild;
  audioChild = null;
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

function startAudio(seconds = 0) {
  if (!soundEnabled || !inputPath || audioUnavailable || paused || ended || quitting) return;
  stopAudio();
  const generation = audioGeneration;
  const seek = Math.max(0, seconds);
  const usePython = Boolean(audioScript);
  const command = usePython ? pythonPath : ffplayPath;
  const args = usePython
    ? [audioScript, '--input', inputPath, '--seek', seek.toFixed(3)]
    : [
        '-v', 'error', '-nostats', '-vn', '-nodisp', '-autoexit',
        '-ss', seek.toFixed(3),
        '-i', inputPath,
      ];

  try {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    audioChild = child;
    child.on('error', () => {
      if (generation === audioGeneration) audioUnavailable = true;
      if (audioChild === child) audioChild = null;
    });
    child.on('close', () => {
      if (audioChild === child) audioChild = null;
    });
  } catch {
    audioUnavailable = true;
  }
}

function pausePlayback() {
  paused = true;
  stopAudio();
  nextFrameAt = performance.now();
  writeStatus('paused', true);
}

function resumePlayback() {
  if (ended) return;
  paused = false;
  nextFrameAt = performance.now();
  const elapsedFrames = Math.max(0, frameIndex - 1);
  startAudio(elapsedFrames / fps);
  writeStatus('playing', true);
}

function writeStatus(state, force = false) {
  const now = Date.now();
  if (!force && now - lastStatusWrite < 400) return;
  lastStatusWrite = now;
  try {
    fs.writeFileSync(statusPath, JSON.stringify({
      pid: process.pid,
      state,
      frame: frameIndex,
      updatedAt: new Date().toISOString(),
    }));
  } catch {
    // 状态文件只用于网页显示，不应影响终端播放。
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readFrame() {
  const lengthBuffer = Buffer.alloc(4);
  const lengthRead = fs.readSync(fd, lengthBuffer, 0, 4, position);
  if (lengthRead === 0) return null;
  if (lengthRead !== 4) throw new Error('帧索引不完整。');

  const length = lengthBuffer.readUInt32BE(0);
  if (length !== expectedBytes && length !== expectedColorBytes) throw new Error('帧尺寸不匹配。');

  const frame = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fs.readSync(fd, frame, offset, length - offset, position + 4 + offset);
    if (bytesRead === 0) throw new Error('帧数据不完整。');
    offset += bytesRead;
  }

  position += 4 + length;
  frameIndex += 1;
  return frame;
}

let outputPending = false;
let currentColor = '';

function ansiColor(r, g, b) {
  // 提高暗色字符的可见度，同时保留原视频色相。
  const luminance = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const lift = luminance < 42 && luminance > 0 ? 42 / luminance : 1;
  const red = Math.min(255, Math.round(r * lift));
  const green = Math.min(255, Math.round(g * lift));
  const blue = Math.min(255, Math.round(b * lift));
  return `\x1b[38;2;${red};${green};${blue}m`;
}

function colorizeFrame(frame) {
  if (frame.length !== expectedColorBytes || frame[expectedBytes] !== 1) {
    return frame.subarray(0, expectedBytes);
  }

  const parts = ['\x1b[0m'];
  let pixelIndex = 0;
  currentColor = '';

  for (let index = 0; index < expectedBytes; index += 1) {
    const code = frame[index];
    if (code === 10) {
      parts.push('\x1b[0m\n');
      currentColor = '';
      continue;
    }

    if (code !== 32) {
      const offset = expectedBytes + 1 + pixelIndex * 3;
      const color = ansiColor(frame[offset], frame[offset + 1], frame[offset + 2]);
      if (color !== currentColor) {
        parts.push(color);
        currentColor = color;
      }
    }
    parts.push(String.fromCharCode(code));
    pixelIndex += 1;
  }
  parts.push('\x1b[0m');
  return parts.join('');
}

function draw(frame) {
  // 控制台输出跟不上帧率时跳帧，避免积压几秒后才显示旧画面。
  if (outputPending) return false;
  outputPending = true;
  const output = colorEnabled ? colorizeFrame(frame) : frame.subarray(0, expectedBytes);
  process.stdout.write('\x1b[H');
  process.stdout.write(output, () => {
    outputPending = false;
  });
  return true;
}

function showEnd() {
  ended = true;
  stopAudio();
  writeStatus('ended', true);
  process.stdout.write('\n\n  PLAYBACK COMPLETE\n  [R] Replay    [Q / Esc] Exit');
}

function replay() {
  position = 0;
  frameIndex = 0;
  ended = false;
  paused = false;
  nextFrameAt = performance.now();
  process.stdout.write('\x1b[2J');
  startAudio(0);
  writeStatus('playing', true);
}

function cleanup() {
  if (quitting) return;
  quitting = true;
  stopAudio();
  try {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  } catch {}
  try {
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  } catch {}
  try {
    fs.closeSync(fd);
  } catch {}
  writeStatus('closed', true);
  try {
    if (controlPath && fs.existsSync(controlPath)) fs.unlinkSync(controlPath);
  } catch {}
}

function quit() {
  cleanup();
  process.exit(0);
}

process.on('exit', () => {
  try {
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  } catch {}
});
process.on('SIGINT', quit);
process.on('SIGTERM', quit);

process.stdin.on('data', (chunk) => {
  const key = chunk.toString('utf8');
  if (key === 'q' || key === 'Q' || key === '\u001b' || key === '\u0003') {
    quit();
  } else if (key === ' ') {
    if (ended) return;
    if (paused) resumePlayback();
    else pausePlayback();
  } else if (key === 'r' || key === 'R') {
    replay();
  } else if (key === 'c' || key === 'C') {
    colorEnabled = !colorEnabled;
  }
});

function pollCommands() {
  if (!controlPath || !fs.existsSync(controlPath)) return;
  let command = '';
  try {
    command = fs.readFileSync(controlPath, 'utf8').trim();
    fs.unlinkSync(controlPath);
  } catch {
    return;
  }

  if (command === 'quit') quit();
  if (command === 'pause' || command === 'resume') {
    if (!ended) {
      if (command === 'pause') pausePlayback();
      else resumePlayback();
    }
  }
  if (command === 'replay') replay();
  if (command === 'mute') {
    soundEnabled = false;
    stopAudio();
  }
  if (command === 'unmute') {
    soundEnabled = true;
    if (!paused && !ended) startAudio(Math.max(0, frameIndex - 1) / fps);
  }
  if (command === 'color') colorEnabled = true;
  if (command === 'monochrome') colorEnabled = false;
}

async function main() {
  fd = fs.openSync(framePath, 'r');
  try {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
  } catch {
    console.error('此窗口不支持键盘控制，但仍可自动播放。');
  }

  process.title = `ASCII VIDEO  ${columns}×${rows}  ${fps} FPS`;
  // 兼容支持 xterm 窗口尺寸控制的终端；不支持时忽略，不影响播放。
  process.stdout.write(`\x1b[8;${rows + 3};${columns + 2}t`);
  process.stdout.write('\x1b[?25l\x1b[?1049h\x1b[2J');
  startAudio(0);
  writeStatus('playing', true);

  while (!quitting) {
    pollCommands();
    if (paused || ended) {
      await sleep(60);
      continue;
    }

    const now = performance.now();
    const wait = nextFrameAt - now;
    if (wait > 0) await sleep(Math.min(wait, 100));
    if (performance.now() < nextFrameAt) continue;

    const frame = readFrame();
    if (!frame) {
      if (loop) {
        position = 0;
        frameIndex = 0;
        nextFrameAt = performance.now();
              startAudio(0);
        continue;
      }
      showEnd();
      continue;
    }

    draw(frame);
    writeStatus('playing');

    nextFrameAt += frameDuration;
    if (nextFrameAt < performance.now() - frameDuration * 4) {
      nextFrameAt = performance.now();
    }
  }
}

main().catch((error) => {
  cleanup();
  console.error(`\n播放失败：${error.message}`);
  process.exitCode = 1;
});
