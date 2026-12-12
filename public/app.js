const $ = (id) => document.getElementById(id);

const state = {
  video: null,
  options: { columns: 110, fps: 15, charset: 'standard', loop: false, sound: true, color: true },
  preview: '',
  previewColors: null,
  currentFrame: null,
  currentColors: null,
  colorScale: 1,
  previewTimer: null,
  previewLoading: false,
  previewSequence: 0,
  sourceUrl: null,
  view: 'ascii',
  fit: true,
  playing: false,
  frameBuffer: null,
  frameStreamReader: null,
  frameEnded: false,
  frameOffset: 0,
  frameIndex: 0,
  nextFrameAt: 0,
  lastFrameAt: 0,
  animationTimer: null,
  job: null,
  pollTimer: null,
  toastTimer: null,
};

const metricContext = document.createElement('canvas').getContext('2d');
metricContext.font = '10px "Cascadia Mono", Consolas, monospace';
const CELL_WIDTH = metricContext.measureText('M').width || 6;
const CELL_HEIGHT = 10.5;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`本地服务返回了无效响应（${response.status}）。`);
  }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const remainder = whole % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function setError(message = '') {
  $('error-message').textContent = message;
  $('error-message').hidden = !message;
}

function toast(message, duration = 3600) {
  clearTimeout(state.toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  state.toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, duration);
}

function setLoading(loading, text = '正在读取视频…') {
  state.previewLoading = loading;
  $('loading-text').textContent = text;
  $('preview-loading').hidden = !loading;
}

function setServerOnline(online, text) {
  $('server-status').classList.toggle('is-online', online);
  $('server-status').classList.toggle('is-offline', !online);
  $('server-status-text').textContent = text;
}

function updateRangeFill(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const percent = ((value - min) / (max - min)) * 100;
  input.style.setProperty('--fill', `${percent}%`);
}

function syncControls(options = state.options) {
  state.options = {
    columns: Number(options.columns),
    fps: Number(options.fps),
    charset: options.charset,
    loop: Boolean(options.loop),
    sound: options.sound !== false,
    color: options.color !== false,
  };

  $('columns').value = state.options.columns;
  $('columns-value').value = state.options.columns;
  $('fps').value = state.options.fps;
  $('fps-value').value = state.options.fps;
  $('charset').value = state.options.charset;
  $('loop').checked = state.options.loop;
  $('sound').checked = state.options.sound;
  $('color').checked = state.options.color;

  updateRangeFill($('columns'));
  updateRangeFill($('fps'));
  updateRowsHint();
  syncAudioSettings();
  $('source-video').loop = state.options.loop;
}

function updateRowsHint() {
  let aspect = 16 / 9;
  const meta = state.video?.metadata;
  if (meta?.width && meta?.height) {
    const rotated = Math.abs(Number(meta.rotation) || 0) % 180 === 90;
    aspect = rotated ? meta.height / meta.width : meta.width / meta.height;
    const [numerator, denominator] = String(meta.sampleAspectRatio || '1:1').split(':').map(Number);
    if (numerator && denominator) aspect *= numerator / denominator;
  }
  const rows = Math.min(240, Math.max(8, Math.round((state.options.columns / aspect) * 0.5)));
  $('rows-hint').textContent = `约 ${rows} 行`;
}

function currentOptions() {
  return { ...state.options };
}

function validateNumber(input, range) {
  let value = Number(input.value);
  if (!Number.isFinite(value)) value = Number(input.defaultValue);
  value = Math.min(range.max, Math.max(range.min, Math.round(value)));
  input.value = value;
  return value;
}

function syncAudioSettings() {
  const video = $('source-video');
  video.muted = !state.options.sound;
  video.volume = 0.85;
}

function showView(view) {
  state.view = view;
  const ascii = view === 'ascii';
  $('ascii-stage').hidden = !ascii || !state.preview;
  $('source-video').hidden = ascii;
  $('tab-ascii').classList.toggle('is-active', ascii);
  $('tab-source').classList.toggle('is-active', !ascii);
  $('tab-ascii').setAttribute('aria-selected', String(ascii));
  $('tab-source').setAttribute('aria-selected', String(!ascii));

  if (!ascii) {
    stopAsciiPlayback();
    $('ascii-preview').textContent = state.preview;
    if (state.sourceUrl && !$('source-video').src) $('source-video').src = state.sourceUrl;
  } else {
    if (!$('source-video').paused) $('source-video').pause();
    fitAscii();
  }
  syncAudioSettings();
  updatePlaybackUi();
}

function decodeBase64Bytes(base64) {
  if (!base64) return null;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function drawColorFrame(text, colors) {
  const canvas = $('color-preview');
  if (!text || !colors || state.view !== 'ascii' || !state.options.color) {
    canvas.hidden = true;
    $('ascii-preview').hidden = false;
    return;
  }

  const columns = state.options.columns;
  const rows = state.options.rows || text.split('\n').length;
  const cellWidth = CELL_WIDTH;
  const cellHeight = CELL_HEIGHT;

  const stage = $('ascii-stage');
  const availableWidth = Math.max(80, stage.clientWidth - 44);
  const availableHeight = Math.max(60, stage.clientHeight - 36);
  const scale = state.fit
    ? Math.min(availableWidth / (columns * cellWidth), availableHeight / (rows * cellHeight), 4)
    : Math.max(1, Math.min(2.2, 1100 / columns / 6));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const displayWidth = Math.max(1, Math.floor(columns * cellWidth * scale));
  const displayHeight = Math.max(1, Math.floor(rows * cellHeight * scale));

  canvas.width = Math.round(displayWidth * dpr);
  canvas.height = Math.round(displayHeight * dpr);
  canvas.style.width = `${displayWidth}px`;
  canvas.style.height = `${displayHeight}px`;
  const context = canvas.getContext('2d');
  context.scale(dpr * scale, dpr * scale);
  context.font = '10px "Cascadia Mono", Consolas, monospace';
  context.textBaseline = 'top';
  context.clearRect(0, 0, columns * cellWidth, rows * cellHeight);

  const lines = text.split('\n');
  let pixel = 0;
  for (let y = 0; y < rows; y += 1) {
    const line = lines[y] || '';
    for (let x = 0; x < columns; x += 1) {
      const character = line[x];
      if (!character) continue;
      if (character !== ' ') {
        const offset = pixel * 3;
        let red = colors[offset] || 0;
        let green = colors[offset + 1] || 0;
        let blue = colors[offset + 2] || 0;
        const luminance = red * 0.2126 + green * 0.7152 + blue * 0.0722;
        if (luminance > 0 && luminance < 42) {
          const lift = Math.min(255, 42 / luminance);
          red = Math.min(255, red * lift);
          green = Math.min(255, green * lift);
          blue = Math.min(255, blue * lift);
        }
        context.fillStyle = `rgb(${Math.round(red)},${Math.round(green)},${Math.round(blue)})`;
        context.fillText(character, x * cellWidth, y * cellHeight);
      }
      pixel += 1;
    }
  }

  state.colorScale = scale;
  canvas.hidden = false;
  $('ascii-preview').hidden = true;
}

function fitAscii() {
  if (!state.preview) return;
  if (state.currentFrame && state.currentColors && state.options.color) {
    drawColorFrame(state.currentFrame, state.currentColors);
    return;
  }

  const pre = $('ascii-preview');
  const canvas = $('color-preview');
  canvas.hidden = true;
  pre.hidden = false;
  pre.style.transform = 'none';

  if (!state.fit) {
    const columns = state.options.columns;
    const approximateFont = Math.max(10, Math.min(18, 1100 / columns));
    pre.style.fontSize = `${approximateFont}px`;
    pre.style.lineHeight = '1.05';
    pre.style.transform = 'none';
    return;
  }

  const stage = $('ascii-stage');
  const availableWidth = stage.clientWidth - 44;
  const availableHeight = stage.clientHeight - 36;
  if (availableWidth <= 0 || availableHeight <= 0) return;

  const measure = document.createElement('span');
  measure.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font-family:"Cascadia Mono",Consolas,monospace;font-size:10px;line-height:1.05;';
  measure.textContent = state.preview.split('\n')[0] || '0';
  document.body.appendChild(measure);
  const naturalWidth = measure.getBoundingClientRect().width || 1;
  measure.remove();

  const lines = state.preview.split('\n').length;
  const naturalHeight = lines * 10 * 1.05;
  const scale = Math.min(availableWidth / naturalWidth, availableHeight / naturalHeight, 3);
  pre.style.fontSize = `${10 * scale}px`;
  pre.style.lineHeight = '1.05';
}

function setPreview(preview, options, colors = null) {
  stopAsciiPlayback();
  state.preview = preview;
  state.previewColors = decodeBase64Bytes(colors);
  state.currentFrame = preview;
  state.currentColors = state.previewColors;
  if (options) syncControls(options);
  $('ascii-preview').textContent = preview;
  $('empty-state').hidden = true;
  $('ascii-stage').hidden = state.view !== 'ascii';
  $('source-video').hidden = state.view === 'ascii';
  $('preview-state').textContent = '预览已就绪';
  $('preview-meta').textContent = `${state.options.columns} COL · ${state.options.fps} FPS`;
  $('timecode').textContent = `00:00 / ${formatTime(state.video?.metadata?.duration)}`;
  $('preview-play').disabled = false;
  requestAnimationFrame(fitAscii);
}

async function requestPreview({ autoplay = false } = {}) {
  if (!state.video) return;
  const sequence = ++state.previewSequence;
  clearTimeout(state.previewTimer);
  setLoading(true, autoplay ? '正在生成预览…' : '正在调整字符画面…');

  try {
    const data = await api(`/api/videos/${state.video.id}/preview`, {
      method: 'POST',
      body: JSON.stringify(currentOptions()),
    });
    if (sequence !== state.previewSequence) return;
    state.options = data.options;
    syncControls(data.options);
    setPreview(data.preview, data.options, data.colors);
    setError('');
    if (autoplay) await startGeneration();
  } catch (error) {
    if (sequence !== state.previewSequence) return;
    setError(error.message);
    if (autoplay) toast(`视频已导入，但自动生成失败：${error.message}`, 6500);
  } finally {
    if (sequence === state.previewSequence) setLoading(false);
  }
}

function schedulePreview() {
  if (!state.video || $('controls').disabled) return;
  state.previewSequence += 1;
  stopAsciiPlayback();
  $('preview-state').textContent = '参数已修改，等待刷新';
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(() => {
    void requestPreview();
  }, 420);
}

async function uploadVideo(file) {
  if (!file) return;
  if (file.size > 4 * 1024 ** 3) {
    setError('视频超过 4 GB 上限。');
    return;
  }

  stopAsciiPlayback();
  state.previewSequence += 1;
  state.video = null;
  state.preview = '';
  state.job = null;
  setError('');
  setLoading(true, '正在上传并读取视频信息…');
  $('empty-state').hidden = true;
  $('ascii-stage').hidden = true;
  $('source-video').hidden = true;
  $('generate').disabled = true;
  $('controls').disabled = true;
  $('file-card').hidden = true;
  $('terminal-actions').hidden = true;
  $('progress-block').hidden = true;
  setTerminalState('等待视频');

  try {
    const response = await fetch('/api/videos', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: file,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '视频导入失败。');

    state.video = data.video;
    if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
    state.sourceUrl = URL.createObjectURL(file);
    $('source-video').src = state.sourceUrl;
    $('source-video').load();

    $('file-card').hidden = false;
    $('file-name').textContent = data.video.name;
    $('file-name').title = data.video.name;
    const meta = data.video.metadata;
    const resolution = meta.width && meta.height ? `${meta.width}×${meta.height}` : '视频';
    $('file-info').textContent = `${formatBytes(data.video.size)} · ${resolution} · ${formatTime(meta.duration)}`;
    $('preview-meta').textContent = `${resolution} · ${formatTime(meta.duration)}`;
    $('controls').disabled = false;
    $('generate').disabled = false;
    $('generate-label').textContent = '生成并在终端播放';
    syncControls(data.options);
    showView('ascii');
    await requestPreview({ autoplay: true });
  } catch (error) {
    setLoading(false);
    $('empty-state').hidden = false;
    $('preview-state').textContent = '导入失败';
    setError(error.message);
    toast(error.message, 6000);
  } finally {
    $('file-input').value = '';
  }
}

function setTerminalState(label, tone = '') {
  $('terminal-state').textContent = label;
  $('terminal-state').className = `terminal-state${tone ? ` is-${tone}` : ''}`;
}

function updateJob(job) {
  if (!job) return;
  state.job = job;

  if (job.options) {
    // 任务参数是实际转换参数，不覆盖用户尚未重新生成的编辑值。
    $('preview-meta').title = `当前任务：${job.options.columns}×${job.options.rows} / ${job.options.fps} FPS`;
  }

  const active = ['queued', 'converting'].includes(job.status);
  $('generate').disabled = !state.video || active;
  $('generate-label').textContent = active
    ? '正在生成 ASCII 动画…'
    : job.status === 'error' || job.status === 'cancelled'
      ? '重新生成并播放'
      : '重新生成并播放';

  $('progress-block').hidden = !active && job.status !== 'ready';
  if (active) {
    const percent = Math.round(Math.max(0, Math.min(0.99, job.progress || 0)) * 100);
    $('progress-bar').style.width = `${percent}%`;
    $('progress-percent').textContent = `${percent}%`;
    $('progress-text').textContent = job.frames
      ? `已转换 ${job.frames} 帧`
      : job.status === 'queued' ? '等待 ffmpeg' : '正在解码并生成字符帧';
    setTerminalState(job.status === 'queued' ? '排队中' : '转换中', 'playing');
    $('terminal-help').textContent = '首次生成需要处理完整视频，时长取决于视频长度与分辨率。';
    $('terminal-actions').hidden = true;
  } else if (job.status === 'ready') {
    $('progress-bar').style.width = '100%';
    $('progress-percent').textContent = '100%';
    $('progress-text').textContent = `转换完成 · ${job.frames} 帧`;
    const terminal = job.terminal;
    $('terminal-actions').hidden = false;

    $('terminal-open').hidden = false;
    $('terminal-open').textContent = '打开终端';
    $('terminal-pause').disabled = !terminal;
    $('terminal-replay').disabled = !terminal;

    if (!terminal) {
      setTerminalState('待启动');
      $('terminal-help').textContent = 'ASCII 动画已生成，可以在独立系统终端中播放。';
      $('terminal-pause').textContent = '暂停';
    } else {
      const terminalState = terminal.state || 'playing';
      if (terminalState === 'paused') {
        setTerminalState('已暂停', '');
        $('terminal-pause').textContent = '继续';
        $('terminal-help').textContent = '终端播放已暂停。也可以在终端窗口按空格继续。';
      } else if (terminalState === 'ended') {
        setTerminalState('播放结束');
        $('terminal-pause').textContent = '暂停';
        $('terminal-pause').disabled = true;
        $('terminal-help').textContent = '播放结束，可点击重播或在终端按 R。';
      } else if (terminalState === 'closed') {
        setTerminalState('窗口已关闭');
        $('terminal-help').textContent = '终端窗口已关闭，可重新打开；已生成的动画无需再次转换。';
      } else {
        setTerminalState('播放中', 'playing');
        $('terminal-pause').textContent = '暂停';
        $('terminal-help').textContent = '独立终端窗口正在播放。点击终端后可用键盘控制。';
      }
    }

    if (job.warning) {
      setTerminalState('终端打开失败', 'error');
      $('terminal-help').textContent = job.warning;
    }
  } else if (job.status === 'error') {
    setTerminalState('生成失败', 'error');
    $('terminal-help').textContent = job.error || '请检查视频与 ffmpeg 后重试。';
    setError(job.error || '视频转换失败。');
    $('terminal-actions').hidden = true;
    $('progress-block').hidden = true;
  } else if (job.status === 'cancelled') {
    setTerminalState('已停止');
    $('terminal-help').textContent = '转换已取消。调整参数后可重新生成。';
    $('terminal-actions').hidden = true;
    $('progress-block').hidden = true;
  }
}

async function startGeneration() {
  if (!state.video) return;
  setError('');
  stopPolling();
  $('terminal-actions').hidden = true;
  $('progress-block').hidden = false;
  $('progress-bar').style.width = '0%';
  $('progress-percent').textContent = '0%';
  $('progress-text').textContent = '正在提交任务';
  setTerminalState('准备中', 'playing');

  try {
    const data = await api(`/api/videos/${state.video.id}/render`, {
      method: 'POST',
      body: JSON.stringify({ ...currentOptions(), autoplay: true }),
    });
    updateJob(data.job);
    startPolling(data.job.id);
  } catch (error) {
    setError(error.message);
    setTerminalState('启动失败', 'error');
    $('generate').disabled = false;
    $('generate-label').textContent = '重新生成并播放';
  }
}

function startPolling(jobId) {
  stopPolling();
  let failures = 0;

  const poll = async () => {
    try {
      const data = await api(`/api/jobs/${jobId}`);
      failures = 0;
      updateJob(data.job);
      if (['ready', 'error', 'cancelled'].includes(data.job.status)) {
        if (data.job.status === 'ready' && data.job.terminalError) {
          toast(`动画已生成，但终端未能打开：${data.job.terminalError}`, 6500);
        }
        if (data.job.status === 'ready' && data.job.terminal) {
          // 任务已完成，但继续低频同步窗口是否暂停或关闭。
          state.pollTimer = setTimeout(poll, 2500);
          return;
        }
        if (data.job.status === 'ready') {
          state.pollTimer = setTimeout(poll, 4000);
          return;
        }
        return;
      }
      state.pollTimer = setTimeout(poll, 650);
    } catch (error) {
      failures += 1;
      if (failures >= 4) {
        setTerminalState('状态更新中断', 'error');
        setError(`无法获取转换进度：${error.message}`);
        return;
      }
      state.pollTimer = setTimeout(poll, 1400);
    }
  };

  void poll();
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function jobAction(action) {
  if (!state.job) return;
  try {
    const data = await api(`/api/jobs/${state.job.id}/actions`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    updateJob(data.job);
    if (data.warning) toast(data.warning, 6000);

    if (action === 'stop') {
      toast('已发送关闭指令。');
    }
    if (action === 'start') {
      startPolling(state.job.id);
    }
  } catch (error) {
    setError(error.message);
    toast(error.message, 5000);
  }
}

function updatePlaybackUi() {
  const button = $('preview-play');
  const playing = state.view === 'source' ? !$('source-video').paused : state.playing;
  button.querySelector('.play-icon').hidden = playing;
  button.querySelector('.pause-icon').hidden = !playing;
  button.setAttribute('aria-label', playing ? '暂停预览' : '播放预览');
  button.title = playing ? '暂停预览' : '播放预览';
}

function stopAsciiPlayback() {
  state.playing = false;
  state.nextFrameAt = 0;
  if (state.animationTimer) clearTimeout(state.animationTimer);
  state.animationTimer = null;
  if (state.view === 'ascii') $('source-video').pause();
  updatePlaybackUi();
}

async function startWebAudio(seconds = 0) {
  const video = $('source-video');
  if (!state.options.sound) {
    video.pause();
    return;
  }

  try {
    video.currentTime = Math.max(0, seconds);
    syncAudioSettings();
    await video.play();
  } catch (error) {
    video.pause();
    if (error?.name === 'NotAllowedError') {
      toast('浏览器阻止了声音播放，请再点击一次播放按钮。', 4500);
    }
  }
}

async function ensureFrameFile() {
  if (state.frameStreamReader && state.frameJobId === state.job?.id && !state.frameEnded) {
    return;
  }
  if (state.frameStreamReader) await state.frameStreamReader.cancel().catch(() => {});
  state.frameStreamReader = null;
  if (!state.job?.id) throw new Error('尚未生成可播放的动画。');

  const response = await fetch(`/api/jobs/${state.job.id}/frames`);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || '无法读取动画帧。');
  }
  if (!response.body) throw new Error('当前浏览器不支持流式动画读取。');

  state.frameStreamReader = response.body.getReader();
  state.frameBuffer = new Uint8Array(0);
  state.frameJobId = state.job.id;
  state.frameEnded = false;
  state.frameOffset = 0;
  state.frameIndex = 0;
}

async function readMoreFrameBytes(required) {
  while (state.frameBuffer.length < required) {
    const { done, value } = await state.frameStreamReader.read();
    if (done) return false;
    const merged = new Uint8Array(state.frameBuffer.length + value.length);
    merged.set(state.frameBuffer);
    merged.set(value, state.frameBuffer.length);
    state.frameBuffer = merged;
  }
  return true;
}

async function readNextFrame() {
  if (!await readMoreFrameBytes(4)) return null;
  const view = new DataView(state.frameBuffer.buffer, state.frameBuffer.byteOffset, state.frameBuffer.byteLength);
  const length = view.getUint32(0);
  if (length > 1_000_000) throw new Error('动画帧数据损坏。');
  if (!await readMoreFrameBytes(4 + length)) return null;

  const bytes = state.frameBuffer.subarray(4, 4 + length);
  const visualLength = state.job.options.rows * (state.job.options.columns + 1) - 1;
  const text = new TextDecoder('ascii').decode(bytes.subarray(0, visualLength));
  let colors = null;
  if (length === visualLength + 1 + state.job.options.columns * state.job.options.rows * 3 && bytes[visualLength] === 1) {
    colors = bytes.slice(visualLength + 1);
  }
  state.frameBuffer = state.frameBuffer.slice(4 + length);
  state.frameIndex += 1;
  return { text, colors };
}

async function playAscii() {
  if (state.view !== 'ascii' || !state.preview) return;
  if (!state.job || state.job.status !== 'ready') {
    toast('请先生成完整 ASCII 动画。');
    return;
  }

  if (state.playing) {
    stopAsciiPlayback();
    return;
  }

  try {
    await ensureFrameFile();
    const restartAudio = state.frameIndex === 0 || state.frameEnded;
    await startWebAudio(restartAudio ? 0 : Math.max(0, state.frameIndex - 1) / state.job.options.fps);
    state.playing = true;
    state.nextFrameAt = performance.now();
    updatePlaybackUi();
    const fps = state.job.options.fps;
    const duration = state.video?.metadata?.duration || 0;

    const tick = async () => {
      if (!state.playing) return;
      const now = performance.now();
      if (now < state.nextFrameAt) {
        state.animationTimer = setTimeout(tick, Math.min(30, state.nextFrameAt - now));
        return;
      }

      let frameData = await readNextFrame();
      if (!frameData) {
        if (state.options.loop) {
          if (state.frameStreamReader) await state.frameStreamReader.cancel().catch(() => {});
          state.frameStreamReader = null;
          await ensureFrameFile();
          await startWebAudio(0);
          frameData = await readNextFrame();
        } else {
          state.frameEnded = true;
          stopAsciiPlayback();
          $('preview-state').textContent = '网页预览播放结束，点击播放可重播';
          return;
        }
      }

      if (frameData) {
        state.currentFrame = frameData.text;
        state.currentColors = frameData.colors;
        $('ascii-preview').textContent = frameData.text;
        if (state.options.color && frameData.colors) drawColorFrame(frameData.text, frameData.colors);
        else {
          $('color-preview').hidden = true;
          $('ascii-preview').hidden = false;
        }
        const elapsed = state.frameIndex / fps;
        $('timecode').textContent = `${formatTime(elapsed)} / ${formatTime(duration)}`;
        $('preview-state').textContent = `网页播放 · ${state.frameIndex} 帧`;
      }

      state.nextFrameAt += 1000 / fps;
      if (state.nextFrameAt < performance.now() - 400) state.nextFrameAt = performance.now();
      state.animationTimer = setTimeout(tick, Math.max(0, state.nextFrameAt - performance.now()));
    };

    void tick();
  } catch (error) {
    stopAsciiPlayback();
    toast(error.message, 5000);
  }
}

function togglePreviewPlayback() {
  if (state.view === 'source') {
    const video = $('source-video');
    if (!video.src) return;
    if (video.paused) void video.play().catch((error) => toast(`无法播放：${error.message}`));
    else video.pause();
  } else {
    void playAscii();
  }
}

function chooseFile() {
  $('file-input').click();
}

for (const input of [$('columns'), $('fps')]) {
  input.addEventListener('input', () => {
    const key = input.id;
    state.options[key] = Number(input.value);
    $(`${key}-value`).value = input.value;
    updateRangeFill(input);
    updateRowsHint();
    schedulePreview();
  });

  input.addEventListener('change', () => {
    const value = validateNumber(input, input.id === 'columns' ? { min: 40, max: 240 } : { min: 6, max: 30 });
    input.value = value;
    $(`${input.id}-value`).value = value;
    state.options[input.id] = value;
    updateRangeFill(input);
    schedulePreview();
  });
}

for (const key of ['columns', 'fps']) {
  $(`${key}-value`).addEventListener('change', () => {
    const range = key === 'columns' ? { min: 40, max: 240 } : { min: 6, max: 30 };
    const value = validateNumber($(`${key}-value`), range);
    $(key).value = value;
    state.options[key] = value;
    updateRangeFill($(key));
    updateRowsHint();
    schedulePreview();
  });
}

$('charset').addEventListener('change', () => {
  state.options.charset = $('charset').value;
  schedulePreview();
});

$('loop').addEventListener('change', () => {
  state.options.loop = $('loop').checked;
  $('source-video').loop = state.options.loop;
});

$('color').addEventListener('change', () => {
  state.options.color = $('color').checked;
  if (state.currentFrame) {
    if (state.options.color && state.currentColors) drawColorFrame(state.currentFrame, state.currentColors);
    else fitAscii();
  }
  if (state.job) void jobAction(state.options.color ? 'color' : 'monochrome');
});

$('sound').addEventListener('change', () => {
  state.options.sound = $('sound').checked;
  syncAudioSettings();
  if (state.job) void jobAction(state.options.sound ? 'unmute' : 'mute');
  toast(state.options.sound ? '声音已开启' : '已静音', 1400);
});

$('empty-import').addEventListener('click', chooseFile);
$('replace-video').addEventListener('click', chooseFile);
$('file-input').addEventListener('change', () => void uploadVideo($('file-input').files?.[0]));
$('generate').addEventListener('click', () => void startGeneration());
$('preview-play').addEventListener('click', togglePreviewPlayback);
$('tab-ascii').addEventListener('click', () => showView('ascii'));
$('tab-source').addEventListener('click', () => showView('source'));
$('fit-toggle').addEventListener('click', () => {
  state.fit = !state.fit;
  $('fit-toggle').textContent = state.fit ? '适应窗口' : '原始大小';
  $('fit-toggle').setAttribute('aria-pressed', String(state.fit));
  $('ascii-stage').style.overflow = state.fit ? 'hidden' : 'auto';
  fitAscii();
});

$('terminal-open').addEventListener('click', () => void jobAction('start'));
$('terminal-pause').addEventListener('click', () => {
  const paused = state.job?.terminal?.state === 'paused';
  void jobAction(paused ? 'resume' : 'pause');
});
$('terminal-replay').addEventListener('click', () => void jobAction('replay'));
$('terminal-stop').addEventListener('click', () => void jobAction('stop'));

$('source-video').addEventListener('play', updatePlaybackUi);
$('source-video').addEventListener('pause', updatePlaybackUi);
$('source-video').addEventListener('ended', () => {
  if (state.view === 'ascii' && state.playing && !state.options.loop) {
    // 视频音轨可能比最后一帧略长；画面结束时由 ASCII 播放循环统一停止。
    return;
  }
  updatePlaybackUi();
});
$('source-video').addEventListener('timeupdate', () => {
  if (state.view === 'source') {
    $('timecode').textContent = `${formatTime($('source-video').currentTime)} / ${formatTime($('source-video').duration || state.video?.metadata?.duration)}`;
  }
});

let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  event.preventDefault();
  if (!event.dataTransfer?.types.includes('Files')) return;
  dragDepth += 1;
  $('drop-overlay').hidden = false;
  document.body.classList.add('is-dragging');
});
window.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    $('drop-overlay').hidden = true;
    document.body.classList.remove('is-dragging');
  }
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  document.body.classList.remove('is-dragging');
  const file = event.dataTransfer?.files?.[0];
  if (file) void uploadVideo(file);
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(fitAscii, 100);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.job && ['ready'].includes(state.job.status)) {
    void api(`/api/jobs/${state.job.id}`).then((data) => updateJob(data.job)).catch(() => {});
  }
});

async function restoreLastSession(health) {
  if (!health) return;
  try {
    const data = await api('/api/videos');
    const video = data.videos?.[0];
    if (!video) return;

    state.video = video;
    state.sourceUrl = video.sourceUrl;
    $('source-video').src = video.sourceUrl;
    $('file-card').hidden = false;
    $('file-name').textContent = video.name;
    $('file-name').title = video.name;
    const meta = video.metadata;
    const resolution = `${meta.width}×${meta.height}`;
    $('file-info').textContent = `${formatBytes(video.size)} · ${resolution} · ${formatTime(meta.duration)}`;
    $('preview-meta').textContent = `${resolution} · ${formatTime(meta.duration)}`;
    $('controls').disabled = false;
    $('generate').disabled = false;
    syncControls();

    if (video.latestJobId) {
      const jobData = await api(`/api/jobs/${video.latestJobId}`);
      syncControls(jobData.job.options);
      updateJob(jobData.job);
      startPolling(jobData.job.id);
    }

    await requestPreview();
  } catch (error) {
    setError(`恢复上次视频失败：${error.message}`);
  }
}

async function initialize() {
  syncControls();
  updatePlaybackUi();
  let health = null;
  try {
    health = await api('/api/health');
    setServerOnline(true, '本地服务已连接');
    $('runtime-info').textContent = `${health.node} · ffmpeg · ${health.platform === 'win32' ? 'Windows Console' : 'Web Preview'}`;
  } catch (error) {
    setServerOnline(false, '本地服务未连接');
    setError(`无法连接本地后端：${error.message}。请运行 npm start 后刷新页面。`);
    $('generate').disabled = true;
  }
  await restoreLastSession(health);
}

void initialize();
