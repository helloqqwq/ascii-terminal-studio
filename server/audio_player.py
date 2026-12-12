"""本地视频音轨播放器：由 terminal-player.cjs 按需启动和停止。"""

import argparse
import sys

import av
import sounddevice as sd


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--seek", type=float, default=0.0)
    return parser.parse_args()


def main():
    args = parse_args()
    seek = max(0.0, args.seek)

    output = sd.query_devices(kind="output")
    channels = min(2, int(output["max_output_channels"]))
    if channels < 1:
        raise RuntimeError("没有可用的音频输出设备")
    sample_rate = int(output["default_samplerate"])

    container = av.open(args.input)
    try:
        stream = next((item for item in container.streams if item.type == "audio"), None)
        if stream is None:
            return 0

        if seek > 0 and stream.time_base:
            timestamp = int(seek / float(stream.time_base))
            container.seek(timestamp, any_frame=False, backward=True, stream=stream)

        layout = "stereo" if channels == 2 else "mono"
        resampler = av.AudioResampler(format="s16", layout=layout, rate=sample_rate)

        with sd.RawOutputStream(
            samplerate=sample_rate,
            channels=channels,
            dtype="int16",
            latency="high",
        ) as output_stream:
            for frame in container.decode(stream):
                if frame.time is not None and frame.time < seek - 0.08:
                    continue

                frames = resampler.resample(frame)
                for converted in frames:
                    data = converted.to_ndarray().tobytes()
                    if data:
                        output_stream.write(data)

            for converted in resampler.flush():
                data = converted.to_ndarray().tobytes()
                if data:
                    output_stream.write(data)
    finally:
        container.close()

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(0)
    except Exception as error:
        print(f"audio playback failed: {error}", file=sys.stderr)
        raise SystemExit(1)
