#!/usr/bin/env python3
"""Install or verify the Mac's private Corner Web tools. No access to the music database."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys

SOURCE = Path(__file__).resolve().parent / 'enrich'
DEFAULT = Path.home() / 'Library/Application Support/corner/enrichment'
ESSENTIA = 'https://essentia.upf.edu/models/'
HF = 'https://huggingface.co/'

YAMNET = HF + 'mydubber-org/yamnet-onnx/resolve/fc1697c7001385c7aead5a7411cf0474a4812a5d/'
WEIGHTS = [
    ('discogs-effnet-bsdynamic-1.onnx', ESSENTIA + 'feature-extractors/discogs-effnet/discogs-effnet-bsdynamic-1.onnx',
     'a280825b334797cf677939db8cd5762c0392aedd0ca6415dbc1cd083f045e43c'),
    ('msd-musicnn-1.onnx', ESSENTIA + 'feature-extractors/musicnn/msd-musicnn-1.onnx',
     '49668ffec47e52e94b96f45930bb46a28a1368d4bdfb5c05378fa834aca616e1'),
    ('voice_instrumental-discogs-effnet-1.onnx', ESSENTIA + 'classification-heads/voice_instrumental/voice_instrumental-discogs-effnet-1.onnx',
     '20155e4c439714b0c45c08644b73c8e12d9dccb173bd4ab9934bf1e5aee837ca'),
    ('voice_instrumental-msd-musicnn-1.onnx', ESSENTIA + 'classification-heads/voice_instrumental/voice_instrumental-msd-musicnn-1.onnx',
     'dd054410fa4f9fcb0086b4223a9a5c66dd098c5d4cef485c03af0b0500443b73'),
    ('yamnet.onnx', YAMNET + 'yamnet.onnx', '844ee869ca5426d12c6aa1876280c40099487bda74827da1ccbeeaffbe7143dd'),

]


def verify(path, sha):
    if not path.is_file() or path.is_symlink():
        raise SystemExit(f'Missing or unsafe file: {path}')
    with path.open('rb') as source:
        if hashlib.file_digest(source, 'sha256').hexdigest() != sha:
            raise SystemExit(f'Checksum mismatch: {path}')


def weight(path, remote, sha, check):
    if check or path.exists():
        verify(path, sha)
        return
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    tmp = path.with_suffix(f'.{os.getpid()}.part')
    try:
        subprocess.run(['curl', '--proto', '=https', '--proto-redir', '=https', '--max-time', '900',
                        '--retry', '2', '--fail', '--location', '--output', str(tmp), remote], check=True)
        verify(tmp, sha)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def environment(root, name, filename, check):
    folder = root / name
    py = folder / 'bin' / 'python'
    if not check:
        if not py.is_file():
            subprocess.run(['uv', 'venv', '--python', '3.12', str(folder)], check=True)
        subprocess.run(['uv', 'pip', 'install', '--python', str(py), '-r', str(SOURCE / filename)], check=True)
    validation = """
import sys, importlib.metadata as md
from pathlib import Path
for line in Path(sys.argv[1]).read_text().splitlines():
    package, version = line.split('==')
    if md.version(package) != version:
        raise SystemExit(f'Unexpected version of {package}')
"""
    subprocess.run([str(py), '-I', '-B', '-c', validation, str(SOURCE / filename)], check=True)
    return py


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true', help='Read-only offline verification')
    parser.add_argument('--with-stems', action='store_true', help='Also install the optional isolated Demucs environment')
    args = parser.parse_args()
    if sys.version_info < (3, 11) or sys.platform != 'darwin' or os.uname().machine != 'arm64':
        raise SystemExit('Requires Apple Silicon macOS and Python 3.11+')
    os.umask(0o077)
    root = Path(os.environ.get('CORNER_ENRICH_DIR', DEFAULT)).expanduser().resolve()
    if not args.check:
        root.mkdir(exist_ok=True, mode=0o700, parents=True)
        if os.getenv('PROXY_PORT', '').isdigit():
            os.environ['HTTPS_PROXY'] = 'http://127.0.0.1:' + os.environ['PROXY_PORT']
    for binary in ('ffmpeg', 'ffprobe', 'fpcalc'):
        if not shutil.which(binary):
            raise SystemExit(f'Not found: {binary}')
    py = environment(root, 'venv', 'requirements.txt', args.check)
    for name, url, sha in WEIGHTS:
        weight(root / 'models' / name, url, sha, args.check)
    if not args.check:
        for tool in ('cover-text', 'sound-check'):
            tmp = root / (tool + '.new')
            subprocess.run(['swiftc', '-O', str(SOURCE / (tool + '.swift')), '-o', str(tmp)], check=True)
            tmp.replace(root / tool)
    for tool in ('cover-text', 'sound-check'):
        if not os.access(root / tool, os.X_OK):
            raise SystemExit('Missing ' + tool)
    subprocess.run([str(py), '-E', '-s', '-B', '-c',
                    'import worker, lyrics, audio, soniox'],
                   cwd=SOURCE, env={**os.environ, 'HF_HUB_OFFLINE': '1'}, check=True)
    if args.with_stems:
        env = environment(root, 'voice-check', 'requirements-stems.txt', args.check)
        checkpoint = '955717e8-8726e21a.th'
        weight(Path.home() / '.cache/torch/hub/checkpoints' / checkpoint,
               'https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/' + checkpoint,
               '8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4', args.check)
        subprocess.run([str(env), '-I', '-B', '-c', 'import demucs, torch, soundfile, onnxruntime'], check=True)
    print('Corner Web enrichment verified.')


if __name__ == '__main__':
    main()
