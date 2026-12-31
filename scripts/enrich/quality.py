"""Read through the audio once, discarding decoded samples. No media is rewritten."""
from pathlib import Path
import re
import shutil
import subprocess

from payload import check_length, container, decoder_input


def has_interior_tag(path):
    """Confirm an ID3 frame inside a broken FLAC. A random ID3 string is insufficient."""
    import io
    import mmap
    from mutagen.id3 import ID3
    try:
        with Path(path).open('rb') as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            start = data.find(b'fLaC')
            if start < 0:
                return False
            for hit in re.compile(rb'ID3[\x02-\x04]\x00[\x00-\x7f]{5}').finditer(data, start + 4):
                p = hit.start()
                length = 10 + sum(data[p + 6 + j] << (7 * (3 - j)) for j in range(4))
                if not 20 <= length <= min(len(data) - p, 262144):
                    continue
                try:
                    tags = ID3(io.BytesIO(data[p:p+length]))
                except Exception:
                    continue
                if tags.getall('POPM') or any(frame.desc.startswith('FMPS_') for frame in tags.getall('TXXX')):
                    return True
    except (OSError, ValueError):
        pass
    return False


def first_decode_error(path):
    """Locate the first rejected audio packet using a second, strict decode.

    Measure samples, not wall time. Emit only a checksum every 100 ms, never audio.
    A successful strict decode means the decoder recovered from a benign warning.
    """
    fmt, prefix = container(path)
    command = [shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg', '-nostdin', '-hide_banner',
               '-nostats', '-v', 'error', '-xerror', '-threads', '1', '-filter_threads', '1',
               *decoder_input(path, fmt, prefix), '-map', '0:a:0', '-vn', '-sn', '-dn',
               '-af', 'asetpts=N/SR/TB,aresample=8000,asetnsamples=n=800:p=0', '-ac', '1',
               '-t', '7200', '-c:a', 'pcm_s16le', '-f', 'framecrc', 'pipe:1']
    job = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, timeout=120)
    if job.returncode <= 0 or b'#tb 0: 1/8000' not in job.stdout:
        return None
    frames = re.findall(rb'(?m)^0,\s*\d+,\s*(\d+),\s*(\d+),', job.stdout)
    if not frames:
        return 0.
    return round((int(frames[-1][0]) + int(frames[-1][1])) / 8000, 1)


def decode_report(path):
    """Use decoded sample time. A file's Xing duration and packet timeline can both be wrong."""
    fmt, prefix = container(path)
    cmd = [shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg', '-nostdin', '-hide_banner', '-nostats',
           '-loglevel', 'level+info', '-progress', 'pipe:1', '-filter_threads', '1',
           '-threads', '1', *decoder_input(path, fmt, prefix)]
    cmd.extend(['-map', '0:a:0', '-vn', '-sn', '-dn',
                '-af', 'asetpts=N/SR/TB,volumedetect,silencedetect=noise=-58dB:d=6',
                '-threads', '1', '-f', 'null', '-'])
    job = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
    msg = job.stderr.decode(errors='replace')
    value = re.findall(rb'(?m)^out_time_us=(\d+)', job.stdout)
    seconds = int(value[-1]) / 1_000_000 if value else 0
    errors = len(re.findall(r'\[(?:error|fatal|panic)\]', msg))
    def level(field):
        hit = re.search(r'\] ' + field + r': (-?[\d.]+) dB', msg)
        return float(hit[1]) if hit else None
    silences = [float(v) for v in re.findall(r'silence_duration: ([\d.]+)', msg)]
    # Explorer estimates VBR lengths badly when a FLAC was named *.mp3.
    # STREAMINFO counts samples in the real container.
    declared = None
    if fmt == 'flac':
        try:
            from mutagen.flac import FLAC
            declared = round(FLAC(path).info.length, 4) or None
        except Exception:
            pass
    first_error = None
    if errors and 0 < seconds <= 7200:
        try:
            first_error = first_decode_error(path)
        except (OSError, subprocess.SubprocessError):
            pass
    return {'format': fmt, 'declared': declared, 'seconds': round(seconds, 4), 'status': job.returncode, 'errors': errors,
            'firstErrorSec': first_error,
            'interiorTag': fmt == 'flac' and first_error is not None and first_error + 1 < seconds and has_interior_tag(path),
            'peak': level('max_volume'), 'mean': level('mean_volume'),
            'silence': round(max(silences, default=0), 2), 'complete': b'progress=end' in job.stdout,
            'shortStream': bool(re.search(r'filesize and duration do not match|file size smaller than expected|'
                                          r'Xing stream size off|invalid concatenated file', msg, re.I))}


def assess(result, track, report, longer=None):
    """An intro is evidence of a clip, never proof of an instrumental track.

    A short runtime alone is insufficient. Preserve one main diagnosis and the
    measured length so the UI can distinguish a preview from a decode failure.
    """
    if not report:
        return
    seconds = report['seconds']
    expected = track.get('durationSec') or result.get('durationSec')
    evidence = result.setdefault('evidence', {})
    errors = report.get('errors', 0)
    evidence['decoded'] = True
    if not seconds:
        if report.get('status') and errors:
            result.update(audioIssue='unplayable', kind='unknown')
            evidence.update(issueReason='decode', classification='unreadable')
        return
    if seconds >= 86400:
        return
    if not expected or abs(expected - seconds) > max(3, expected * .02):
        result['durationSec'] = seconds
        evidence['measured'] = True
    declared = report.get('declared')
    if report.get('format') == 'flac' and not declared:
        expected = None  # estimate from the wrong container is not a reliable reference
    reference = declared or expected
    short = reference and seconds < min(reference - 4, reference * .95)
    suspect = bool(short and (declared or report.get('shortStream') or errors >= 6))
    if suspect:
        check_length(result, seconds, reference)
        evidence['issueReason'] = 'header'
    if longer and seconds + 12 < longer['seconds'] and seconds < longer['seconds'] * .92:
        check_length(result, seconds, longer['seconds'])
        evidence['issueReason'] = longer['reason']
        if longer.get('id'):
            evidence['longerId'] = longer['id']
            evidence['longerMd5'] = longer.get('md5')
    path = Path(track['path'])
    explicit = re.search(r'试听(?:版|片段)?|試聽版|試聴版|\bpreview(?: edit)?\b', path.stem, re.I)
    # Two real preview patterns in this library. Do not flag every short cue,
    # ringtone, silence between tracks, or track whose rounded time is 0:30.
    fixed = (abs(seconds - 30) <= .002 and report.get('format') == 'mp3'
             or 31.62 <= seconds <= 32.16 and 500000 <= track['size'] <= 520000
             and report.get('format') == 'mp3')
    if 0 < seconds <= 120 and (explicit or fixed):
        result.update(audioIssue='preview', durationSec=seconds)
        evidence['issueReason'] = 'named' if explicit else 'fixed'
    elif path.parent.name.casefold() == 'short' and seconds < 55 and not result.get('audioIssue'):
        result.update(audioIssue='shortened', durationSec=seconds)
        evidence['issueReason'] = 'folder'
    first = report.get('firstErrorSec')
    # Trailing junk after the last sample and recoverable reservoir warnings
    # are common on otherwise intact MP3s. Count errors in the middle separately.
    interrupted = first is not None and 0 <= first < seconds - 1
    if report.get('status') or errors >= 10 or interrupted:
        result.update(audioIssue='damaged', durationSec=seconds)
        evidence['issueReason'] = 'embeddedTag' if report.get('interiorTag') else 'decode'
        evidence['decodeErrors'] = min(errors, 999999)
        if interrupted:
            evidence['firstErrorSec'] = first
        if longer and longer.get('reason') == 'intact' and longer.get('id') and longer.get('md5'):
            evidence.update(longerId=longer['id'], longerMd5=longer['md5'])
    elif seconds >= 8 and (report.get('peak') or 0) <= -70 and report.get('silence', 0) >= .98 * seconds:
        result.update(audioIssue='damaged', durationSec=seconds)
        evidence['issueReason'] = 'silent'
    if result.get('audioIssue') in ('preview', 'shortened') and result.get('kind') == 'instrumental' and seconds < 45:
        result['kind'] = 'unknown'
        evidence['classification'] = 'short'
    if longer and evidence.get('longerId'):
        evidence['longerDuration'] = round(longer['seconds'], 2)
