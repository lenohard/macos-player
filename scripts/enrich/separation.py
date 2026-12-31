"""Optional, CPU-only verification on uncertain recordings. Stems are never saved."""
import math
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly


class StemCheck:
    def __init__(self, directory):
        import torch
        from demucs.pretrained import get_model
        from audio import EventModel
        torch.set_num_threads(3)
        self.model = get_model('htdemucs').models[0].cpu().eval()
        self.events = EventModel(directory)

    def check(self, path, scores, count=3):
        try:
            return self.separate(path, scores, count)
        except (RuntimeError, OSError):
            # libsndfile sometimes cannot seek a damaged file. Fall back to a bounded local decode.
            import io
            import shutil
            import subprocess
            from payload import container, decoder_input
            fmt, prefix = container(path)
            command = [shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg', '-v', 'error', '-nostdin',
                       '-threads', '1', *decoder_input(path, fmt, prefix), '-map', '0:a:0',
                       '-t', '480', '-vn', '-ac', '2', '-ar', '44100', '-f', 'wav', 'pipe:1']
            raw = subprocess.run(command, capture_output=True, timeout=45)
            return self.separate(io.BytesIO(raw.stdout), scores, count) if len(raw.stdout) > 2000000 else {}

    def separate(self, path, scores, count):
        import torch
        means = np.mean(scores, axis=0)
        # Space out the strongest peaks to avoid drawing conclusions from a single phrase.
        picks = []
        for i in np.argsort(-means):
            if not any(abs(int(i)-j) < 3 for j in picks):
                picks.append(int(i))
            if len(picks) == count:
                break
        rate = self.model.samplerate
        samples = int(self.model.segment * rate)
        dbs, chunks = [], []
        with sf.SoundFile(path) as f, torch.inference_mode():
            hz = f.samplerate
            if not 8000 <= hz <= 192000 or not 1 <= f.channels <= 8:
                return {}
            size = math.ceil(samples * hz / rate)
            if len(f) < size:
                return {}
            for i in picks:
                offset = round(len(f) * (i + 1) / (len(means) + 1) - size / 2)
                f.seek(max(0, min(len(f)-size, offset)))
                data = f.read(size, dtype='float32', always_2d=True)[:, :2]
                if len(data) < size:
                    continue
                if hz != rate:
                    data = resample_poly(data, rate, hz, axis=0)[:samples]
                if data.shape[1] == 1:
                    data = np.repeat(data, 2, axis=1)
                x = torch.from_numpy(data.T.copy())
                x -= x.mean()
                level = x.mean(dim=0).std()
                if level < 1e-4:
                    continue
                # Single window per pass limits memory on 16 GB Macs.
                voice = self.model((x / level).unsqueeze(0))[0, self.model.sources.index('vocals')] * level
                center = slice(rate//2, -rate//2)
                gain = voice[:, center].square().mean() / x[:, center].square().mean().clamp_min(1e-9)
                dbs.append(round(float(10 * gain.clamp_min(1e-9).log10()), 2))
                chunks.append(voice[:, center].mean(dim=0).numpy())
        if not chunks:
            return {}
        pcm = resample_poly(np.concatenate(chunks), 16000, rate)
        pcm = pcm / max(.1, float(np.max(np.abs(pcm))))
        return {'db': dbs, 'events': self.events.infer(pcm)}


if __name__ == '__main__':
    import json
    import sys
    import os
    import hashlib
    # Never fetch a checkpoint during a batch. This is the published HTDemucs checkpoint.
    weights = Path.home() / '.cache' / 'torch' / 'hub' / 'checkpoints' / '955717e8-8726e21a.th'
    if (not weights.exists() or hashlib.sha256(weights.read_bytes()).hexdigest() !=
            '8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4'):
        sys.exit(1)
    doc = json.load(sys.stdin)
    t = doc['track']
    path = Path(t['path'])
    if (not path.resolve(strict=True).is_relative_to(Path(os.environ['CORNER_MUSIC_DIR']).resolve(strict=True))
            or path.is_symlink() or path.stat().st_size != t['size']):
        sys.exit(1)
    print(json.dumps(StemCheck(Path(os.environ['CORNER_ENRICH_DIR'])/'models').check(path, doc['scores'])))
