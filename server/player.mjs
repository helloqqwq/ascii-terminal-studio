import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const playerScript = path.join(__dirname, 'terminal-player.cjs');
const audioScript = path.join(__dirname, 'audio_player.py');

export function launchTerminalPlayer({ filePath, inputPath, ffplayPath, pythonPath, statusPath, controlPath, options, frames, jobId }) {
  if (process.platform !== 'win32') {
    throw new Error('真实独立终端播放目前仅支持 Windows。网页预览仍可使用。');
  }

  const env = {
    ...process.env,
    ASCII_FRAME_PATH: filePath,
    ASCII_INPUT_PATH: inputPath || '',
    ASCII_FFPLAY_PATH: ffplayPath || 'ffplay',
    ASCII_PYTHON_PATH: pythonPath || process.env.PYTHON_PATH?.trim() || 'python',
    ASCII_AUDIO_SCRIPT: audioScript,
    ASCII_STATUS_PATH: statusPath,
    ASCII_CONTROL_PATH: controlPath,
    ASCII_COLUMNS: String(options.columns),
    ASCII_ROWS: String(options.rows),
    ASCII_FPS: String(options.fps),
    ASCII_LOOP: options.loop ? '1' : '0',
    ASCII_SOUND: options.sound !== false ? '1' : '0',
    ASCII_COLOR: options.color !== false ? '1' : '0',
    ASCII_JOB_ID: jobId,
    ASCII_FRAME_COUNT: String(frames),
  };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;

  let child;
  let mode = 'windows-terminal';
  const wtArgs = [
    'new-tab',
    '--title', 'ASCII VIDEO',
    process.execPath,
    playerScript,
  ];

  try {
    // 由 Windows Terminal 分配真实控制台和输入/输出句柄，不能把 stdio 设为 ignore。
    child = spawn('wt.exe', wtArgs, {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
  } catch {
    mode = 'console';
    child = spawn(process.execPath, [playerScript], {
      env,
      detached: true,
      stdio: 'inherit',
      windowsHide: false,
      creationFlags: 0x10,
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ pid: child.pid, mode });
    }, 700);

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法打开 Windows Terminal：${error.message}`));
    });

    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      resolve({ pid: child.pid, mode });
    });
  });
}

export function stopTerminalProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}
