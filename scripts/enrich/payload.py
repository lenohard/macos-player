"""Recognize the local container without letting FFmpeg auto-open playlists or references."""
import os
from pathlib import Path

FORMATS = {'.mp3': 'mp3', '.flac': 'flac', '.m4a': 'mov', '.aac': 'aac',
           '.ogg': 'ogg', '.opus': 'ogg', '.wav': 'wav', '.wma': 'asf'}


def container(path):
    path = Path(path)
    fmt = FORMATS[path.suffix.lower()]
    if fmt != 'mp3':
        return fmt, 0
    with path.open('rb') as f:
        buf = f.read(10)
        offset = 0
        if buf.startswith(b'ID3') and len(buf) == 10 and max(buf[6:]) < 128:
            offset = 10 + sum(v << (7 * (9-i)) for i, v in enumerate(buf[6:], 6))
            if offset > min(32 << 20, os.fstat(f.fileno()).st_size):
                return fmt, 0
            f.seek(offset)
            buf = f.read(10)
        if buf.startswith(b'fLaC'):
            return 'flac', offset
        if buf[4:8] == b'ftyp':
            return 'mov', offset
    return fmt, 0


def decoder_input(path, fmt, prefix):
    # MOV indexes samples from its own first byte. Both stdin and merely skipping
    # the ID3 header break seeking. A subfile rebases offsets without copying.
    source = f'subfile,,start,{prefix},,:{path}' if prefix and fmt == 'mov' else str(path)
    return ['-protocol_whitelist', 'file,pipe,subfile', '-f', fmt,
            *(['-enable_drefs', '0'] if fmt == 'mov' else []), '-i', source]


def measured_duration(path, expected):
    """Sum packet durations. A truncated MP3 can still claim the original Xing header length."""
    if not expected or expected > 7200:
        return None
    import av
    fmt, prefix = container(path)
    if fmt == 'mov' and prefix:
        return None
    with av.open(str(path), format=fmt, options={'protocol_whitelist': 'file', 'enable_drefs': '0'}) as media:
        stream = media.streams.audio[0]
        ticks = sum(packet.duration or 0 for packet in media.demux(stream))
        seconds = float(ticks * stream.time_base)
        return round(seconds, 4) if 0 < seconds < 24*3600 else None


def check_length(result, seconds, expected):
    if not expected or not seconds or seconds >= min(expected - 4, .95 * expected):
        return
    result['audioIssue'] = 'shortened'
    result['durationSec'] = seconds
    result.setdefault('evidence', {})['headerDuration'] = round(expected, 2)
    # A surviving introduction cannot rule out singing later in the recording.
    if result.get('kind') == 'instrumental' and seconds < expected * .65:
        result['kind'] = 'unknown'
        result['evidence']['classification'] = 'short'
