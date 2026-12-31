"""Local voice detection. ONNX weights and decoded samples never go to a search service."""
import math
import os
import subprocess
from pathlib import Path

import numpy as np
import onnxruntime as ort
import soundfile as sf
from scipy import fft, signal

from payload import container, decoder_input

# Essentia TensorflowInputMusiCNN, 16 kHz, power spectrum, Slaney triangle areas.
SR = 16_000
WINDOW = np.hanning(512).astype(np.float32)
HOP = 256
FRAMES = 187
SAMPLES = HOP * (FRAMES - 1) + len(WINDOW)


def mel_filters():
    points = np.linspace(0, 15 + np.log(8) * 27 / np.log(6.4), 98)
    hz = np.where(points < 15, points * 1000 / 15, 1000 * np.exp((points - 15) * np.log(6.4) / 27))
    slopes = hz[:, None] - np.fft.rfftfreq(512, d=1/SR)
    widths = np.diff(hz)[:, None]
    bank = np.maximum(0, np.minimum(-slopes[:-2] / widths[:-1], slopes[2:] / widths[1:]))
    return (bank * (2 / (widths[1:] + widths[:-1]))).T.copy().astype(np.float32)


BANK = mel_filters()


def patches(audio, count):
    if len(audio) < SAMPLES:
        raise ValueError('too short')
    n = min(count, len(audio) // SAMPLES)
    offsets = np.linspace(0, len(audio) - SAMPLES, n + 2, dtype=int)[1:-1]
    return np.stack([audio[i:i + SAMPLES] for i in offsets])


def samples(path, count):
    """Seek across the recording. Avoid decoding entire long files for short samples."""
    try:
        with sf.SoundFile(path) as f:
            rate = f.samplerate
            if not (8000 <= rate <= 192000 and 1 <= f.channels <= 8):
                raise ValueError('unsupported audio')
            block = math.ceil(rate * SAMPLES / SR)
            n = min(count, len(f) // block)
            if n < 1:
                raise ValueError('too short')
            data = []
            for offset in np.linspace(0, len(f) - block, n + 2, dtype=int)[1:-1]:
                f.seek(int(offset))
                pcm = f.read(block, dtype='float32', always_2d=True)
                if len(pcm) == block:
                    data.append(pcm.mean(axis=1))
            if len(data) < max(1, n//2):
                raise ValueError('incomplete decode')
            return signal.resample_poly(np.stack(data), SR, rate, axis=1)[:, :SAMPLES]
    except (ValueError, RuntimeError, OSError):
        # Some files have a FLAC or MP4 payload behind an .mp3 extension. Disable networking.
        exe = '/opt/homebrew/bin/ffmpeg' if Path('/opt/homebrew/bin/ffmpeg').exists() else 'ffmpeg'
        fmt, offset = container(path)
        cmd = [exe, '-v', 'error', '-nostdin', '-threads', '1', *decoder_input(path, fmt, offset),
               '-map', '0:a:0',
               '-t', '720', '-vn', '-ac', '1', '-ar', str(SR), '-f', 'f32le', 'pipe:1']
        out = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, timeout=25, check=True)
        return patches(np.frombuffer(out.stdout, dtype='<f4'), count)


def spectrogram(data):
    data = data[np.isfinite(data).all(axis=1) & (np.mean(data ** 2, axis=1) > 1e-8)]
    if not len(data):
        raise ValueError('silent')
    windows = np.lib.stride_tricks.sliding_window_view(data, len(WINDOW), axis=1)[:, ::HOP, :]
    power = abs(fft.rfft(windows * WINDOW, workers=1)) ** 2
    return np.log10(1 + 10000 * (power @ BANK))


class VoiceModels:
    def __init__(self, directory: Path):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.add_session_config_entry('session.intra_op.allow_spinning', '0')

        def load(name):
            return ort.InferenceSession(str(directory / (name + '.onnx')), sess_options=options,
                                        providers=['CPUExecutionProvider'])

        self.models = [
            (load('msd-musicnn-1'), load('voice_instrumental-msd-musicnn-1'), 187),
            (load('discogs-effnet-bsdynamic-1'), load('voice_instrumental-discogs-effnet-1'), 128)
        ]

    def infer(self, mel):
        result = []
        for encoder, head, size in self.models:
            start = (FRAMES - size) // 2
            embeddings, = encoder.run(['embeddings'], {'melspectrogram': mel[:, start:start + size]})
            scores, = head.run(['activations'], {'embeddings': embeddings})
            result.append([round(float(v), 4) for v in scores[:, 1]])
        return result



class EventModel:
    """Check voice disagreements against AudioSet. Keep only aggregate predictions."""
    def __init__(self, directory):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.add_session_config_entry('session.intra_op.allow_spinning', '0')
        self.model = ort.InferenceSession(str(directory / 'yamnet.onnx'), sess_options=options,
                                          providers=['CPUExecutionProvider'])

    def infer(self, data):
        waveform = np.clip(data.reshape(-1), -1, 1).astype('float32')
        events, = self.model.run(['output_0'], {'waveform': waveform})
        def summary(indices):
            x = events[:, indices].max(axis=1)
            return [round(float(v), 4) for v in (x.mean(), np.quantile(x, .9), x.max())]
        return {'sing': summary(range(24, 33)), 'talk': summary(range(0, 6)),
                'nature': summary([67, *range(106, 132), *range(277, 290)]),
                'music': summary([132]), 'instrument': summary(range(133, 208))}



def native_events(executable, clips):
    """Additional on-device evidence from Apple's offline SoundAnalysis classifier."""
    import json
    import struct
    if not executable.is_file():
        return None
    clips = clips[:, :3 * SR]
    if clips.shape[1] < SR * 3:
        clips = np.pad(clips, ((0, 0), (0, 3 * SR - clips.shape[1])))
    samples = np.nan_to_num(clips).astype('<f4').tobytes()
    data = subprocess.run([str(executable)], input=struct.pack('<I', len(samples)) + samples,
                          timeout=22, capture_output=True, check=True)
    rows = json.loads(data.stdout)
    if not rows:
        return None
    return {name: [round(r[name], 4) for r in rows] for name in rows[0]}
