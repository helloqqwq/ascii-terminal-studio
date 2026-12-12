# ASCII Terminal Studio

本地视频转 ASCII 字符动画，并在真实的 Windows Terminal / 控制台窗口中播放。带原视频声音、RGB 真彩色、网页实时预览和参数调节。

## 功能

- 导入 MP4、WebM、MOV、AVI、MKV 等常见视频，本机 ffmpeg 解码
- 40–240 列字符宽度、6–30 FPS、三种字符集
- 原视频 RGB 颜色，终端 ANSI 真彩色与网页 Canvas 彩色预览
- 原声音轨播放，支持静音、暂停、继续、重播和循环
- 独立系统终端窗口，关闭网页后仍可继续播放
- 刷新网页后恢复最近视频与已生成任务
- 服务默认只监听 `127.0.0.1`，视频和帧数据保存在本机

## 环境要求

- Windows 10/11，Windows Terminal 或系统控制台
- Node.js 20+
- ffmpeg / ffprobe。若系统 PATH 中的 ffmpeg 过旧，程序会尝试使用 Python `imageio-ffmpeg` 提供的新版本
- 终端声音需要 Python 3、PyAV 和 sounddevice；网页声音直接由浏览器播放，不依赖这些 Python 包

## 启动

```powershell
npm start
```

也可以直接双击 `start.cmd`。启动后访问 <http://127.0.0.1:4173>。

无需执行 `npm install`，Node 端没有第三方 npm 依赖。

如需终端声音：

```powershell
python -m pip install -r requirements.txt
```

## 使用

1. 点击“导入视频”或拖入文件。
2. 调整字符宽度、帧率、字符集、颜色、声音和循环选项。
3. 点击“生成并在终端播放”。
4. 在终端窗口中使用快捷键：

| 按键 | 功能 |
| --- | --- |
| `Space` | 暂停 / 继续 |
| `C` | 彩色 / 单色 |
| `R` | 从头重播 |
| `Q` / `Esc` | 退出 |

网页中的“暂停”“重播”“关闭终端”和颜色、声音开关也可以控制当前播放窗口。

## 配置

通过环境变量覆盖默认值：

| 变量 | 说明 |
| --- | --- |
| `ASCII_PORT` | 服务端口，默认 `4173` |
| `ASCII_HOST` | 监听地址，默认 `127.0.0.1` |
| `FFMPEG_PATH` | ffmpeg 可执行文件路径 |
| `FFPROBE_PATH` | ffprobe 可执行文件路径 |
| `FFPLAY_PATH` | 无 Python 音频后端时的 ffplay 路径 |
| `PYTHON_PATH` | Python 解释器路径 |
| `ASCII_MAX_UPLOAD_BYTES` | 上传大小上限，默认 4 GB |
| `ASCII_NO_OPEN` | 设为 `1` 时不自动打开浏览器 |

除非明确需要局域网访问，否则不要把监听地址改为 `0.0.0.0`。本工具没有身份认证，也不应直接暴露到公网。

## 数据目录

运行时数据保存在 `.data/`：

- `uploads/`：导入的原视频
- `jobs/`：ASCII 帧、终端状态和控制文件
- `videos.json`：视频记录
- `current-options.json`：最近一次生成参数

`.data/` 已加入 `.gitignore`，不会随源码提交。删除该目录会清除本机视频、任务和恢复记录。

## 技术结构

```text
public/                 单页界面与 Canvas 彩色预览
server/index.mjs        HTTP API、上传、任务与静态文件服务
server/ascii.mjs        视频探测、RGB 转换与二进制帧写入
server/terminal-player.cjs  真实终端播放器与键盘控制
server/audio_player.py  PyAV + sounddevice 音轨播放
server/player.mjs       Windows Terminal 进程启动
```

每帧由 ASCII 文本、版本字节和按字符位置排列的 RGB 数据组成。旧版单色帧仍可播放，重新生成后获得完整颜色。

## 已知边界

- 独立终端播放与终端音频目前针对 Windows；网页预览可在其他平台使用。
- 终端字体、窗口大小和系统性能会影响实际帧率；输出过慢时会跳帧以避免延迟堆积。
- 部分格式可能受本机 ffmpeg 解码能力限制。
- 导入受版权保护的视频时，请确保你拥有相应使用权限。
