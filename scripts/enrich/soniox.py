"""Receipt-backed Soniox transcription. Never retry an ambiguous billable POST.

Only neutral 16 kHz mono FLAC and a random identifier leave the machine.
Store original tokens locally before deleting our two remote resources.
"""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import zlib

import httpx
import soundfile as sf

from payload import container, decoder_input

MODEL = 'stt-async-v6'
ENDPOINT = 'https://api.soniox.com/v1/'
MAX_SECONDS = 18000
MAX_RESULT = 32 * 1024 * 1024
IDENTIFIER = re.compile(r'[a-zA-Z0-9_-]{1,120}')


class Fault(Exception):
    """Public error codes never include URLs, credentials, media or provider text."""


def require(condition, code='invalid'):
    if not condition:
        raise Fault(code)


def resource(value):
    require(isinstance(value, str) and IDENTIFIER.fullmatch(value), 'bad_id')
    return value


def private_folder(path):
    path.mkdir(mode=0o700, exist_ok=True)
    require(path.resolve(strict=True) == path and path.is_dir() and
            not (path.stat().st_mode & 0o077), 'unsafe_storage')
    return path


def atomic(path, data, compressed=False):
    body = json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
    require(len(body) <= MAX_RESULT, 'response_size')
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(zlib.compress(body, 4) if compressed else body)
            out.flush()
            os.fsync(out.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def load(path, compressed=False):
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= MAX_RESULT, 'cache')
    data = path.read_bytes()
    if compressed:
        inflater = zlib.decompressobj()
        data = inflater.decompress(data, MAX_RESULT + 1)
        require(inflater.eof and not inflater.unused_data and len(data) <= MAX_RESULT, 'cache')
    return json.loads(data)


def same_version(track, st):
    return (stat.S_ISREG(st.st_mode) and 0 < st.st_size == track['size'] and
            abs(st.st_mtime * 1000 - track['modifiedAt']) < 1.1)


def check_track(track, root):
    path = Path(track['path'])
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_relative_to(root)
            and same_version(track, path.stat()), 'changed')
    return path


@contextlib.contextmanager
def opened(track, root):
    path = check_track(track, root)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as media:
        st = os.fstat(media.fileno())
        require(same_version(track, st) and os.path.samestat(st, path.stat()), 'changed')
        h = hashlib.sha256()
        md5 = hashlib.md5()
        while block := media.read(1 << 20):
            h.update(block)
            md5.update(block)
        media.seek(0)
        require(not track.get('md5') or track['md5'].lower() == md5.hexdigest(), 'changed')
        yield media, h.hexdigest(), md5.hexdigest()


def trailing_tag_only(report, expected):
    first = report.get('firstErrorSec')
    return bool(expected and report.get('format') == 'mp3' and not report.get('status') and
                report.get('complete') and 0 < report['errors'] < 10 and first is not None and
                abs(report['seconds'] - expected) < 3 and first >= report['seconds'] - 1)


def encode(media, track, dest):
    path = Path(track['path'])
    fmt, prefix = container(path)
    fd = media.fileno()
    before = os.fstat(fd)
    require(same_version(track, before) and os.path.samestat(before, path.stat()), 'changed')
    command = [shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg',
               '-nostdin', '-v', 'error', '-threads', '1', '-xerror',
               *decoder_input(Path('/dev/fd') / str(fd), fmt, prefix),
               '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1',
               '-map_chapters', '-1', '-ac', '1', '-ar', '16000', '-sample_fmt', 's16',
               '-t', str(MAX_SECONDS + 1), '-threads', '1', '-bitexact',
               '-compression_level', '3', '-codec:a', 'flac', '-f', 'flac', str(dest)]
    res = subprocess.run(command, pass_fds=[fd], timeout=360, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if res.returncode and fmt == 'mp3':
        # Some MP3s append a tag after their last audio packet. Only tolerate a warning
        # after an independent full pass locates it at the very end of the recording.
        from quality import decode_report
        report = decode_report(path)
        if trailing_tag_only(report, track.get('durationSec')):
            dest.unlink(missing_ok=True)
            command.remove('-xerror')
            media.seek(0)
            res = subprocess.run(command, pass_fds=[fd], timeout=360, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
    require(res.returncode == 0, 'decode')
    after = os.fstat(fd)
    require(same_version(track, after) and os.path.samestat(after, path.stat()) and
            after.st_mtime_ns == before.st_mtime_ns and after.st_ctime_ns == before.st_ctime_ns, 'changed')
    with sf.SoundFile(dest) as sound:
        require(sound.format == 'FLAC' and sound.samplerate == 16000 and sound.channels == 1, 'decode')
        seconds = len(sound) / 16000
    require(2 <= seconds <= MAX_SECONDS, 'duration')
    expected = track.get('durationSec')
    if expected:
        require(abs(seconds - expected) <= max(3, .015 * expected), 'duration_mismatch')
    return round(seconds * 1000)


class SonioxClient:
    def __init__(self, key, client=None):
        self.http = client
        if client is None and key:
            require(re.fullmatch(r'[A-Za-z0-9._:/+=-]{10,400}', key), 'auth')
            self.http = httpx.Client(base_url=ENDPOINT, trust_env=False, follow_redirects=False,
                                     headers={'Authorization': 'Bearer ' + key},
                                     timeout=httpx.Timeout(90, connect=18, write=240),
                                     limits=httpx.Limits(max_connections=48, max_keepalive_connections=32))

    def close(self):
        if self.http:
            self.http.close()

    def request(self, method, route, **options):
        require(self.http is not None, 'auth')
        require(method in ('GET', 'POST', 'DELETE') and re.fullmatch(
            r'(files|transcriptions)(/[a-zA-Z0-9_-]{1,120}(/transcript)?)?', route))
        for attempt in range(1 if method == 'POST' else 5):
            if attempt:
                time.sleep(min(20, 2 ** attempt))
            try:
                with self.http.stream(method, route, **options) as r:
                    status = r.status_code
                    if method == 'DELETE' and status == 404:
                        return {}
                    if 300 <= status:
                        reason = next(r.iter_bytes(chunk_size=3000), b'')[:3000].lower()
                        if status in (401, 402, 403) or any(v in reason for v in (
                                b'balance', b'credit', b'payment', b'billing', b'usage limit', b'spending limit')):
                            raise Fault('billing' if status == 402 or b'credit' in reason or b'balance' in reason else 'auth')
                        if status == 429:
                            if method == 'POST':
                                raise Fault('rate')
                            continue
                        if status in (408, 500, 502, 503, 504) and method != 'POST':
                            continue
                        raise Fault('http_' + str(status))
                    if method == 'DELETE':
                        return {}
                    doc = bytearray()
                    for chunk in r.iter_bytes():
                        doc.extend(chunk)
                        require(len(doc) <= MAX_RESULT, 'response_size')
                    data = json.loads(doc)
                    require(isinstance(data, dict), 'invalid_response')
                    return data
            except (httpx.HTTPError, ValueError) as exc:
                if method == 'POST':
                    raise Fault('ambiguous') from exc
        raise Fault('network')

    def reconcile(self, receipt, kind):
        for delay in (0, 4, 12):
            if delay:
                time.sleep(delay)
            cursor = None
            found = set()
            for _ in range(12):
                doc = self.request('GET', kind, params={'cursor': cursor} if cursor else {})
                for row in doc[kind]:
                    match = (row.get('filename') == receipt['ref'] + '.flac' if kind == 'files' else
                             row.get('client_reference_id') == receipt['ref'] and row.get('file_id') == receipt['file'])
                    if match:
                        found.add(resource(row['id']))
                cursor = doc.get('next_page_cursor') or doc.get('next_cursor')
                if not cursor:
                    break
            require(not cursor, 'reconcile')
            if found:
                break
        require(len(found) == 1, 'reconcile')
        return found.pop()


def validate(document, ms):
    tokens = document.get('tokens')
    require(isinstance(tokens, list) and isinstance(document.get('text'), str), 'invalid_result')
    for tok in tokens:
        require(isinstance(tok, dict) and isinstance(tok.get('text'), str), 'invalid_token')
        start, end = tok.get('start_ms'), tok.get('end_ms')
        if start is not None and end is not None:
            require(isinstance(start, (int, float)) and isinstance(end, (int, float)) and
                    -500 <= start <= end <= ms + 3000, 'invalid_time')
    return len(tokens)


class SonioxStore:
    def __init__(self, directory, music_root, key, client=None, uploads=2, encoders=2):
        self.base = private_folder(directory / 'soniox-v1')
        self.root = music_root.resolve(strict=True)
        require(music_root == self.root and self.root.is_dir(), 'changed')
        self.client = client or SonioxClient(key)
        self.encoders = threading.BoundedSemaphore(encoders)
        self.uploads = threading.BoundedSemaphore(uploads)

    def folder(self, sha):
        require(isinstance(sha, str) and re.fullmatch(r'[0-9a-f]{64}', sha))
        return private_folder(self.base / sha[:2])

    def receipt(self, sha):
        return self.folder(sha) / (sha + '.json')

    def raw(self, sha):
        return self.folder(sha) / (sha + '.json.z')

    @contextlib.contextmanager
    def lock(self, sha):
        with os.fdopen(os.open(self.folder(sha) / (sha + '.lock'),
                               os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600), 'a+') as f:
            try:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise Fault('busy') from exc
            yield

    def transcribe(self, track, allowed=lambda: True, on_receipt=None):
        with opened(track, self.root) as (media, sha, md5), self.lock(sha):
            rp = self.receipt(sha)
            if not rp.exists():
                require(allowed(), 'paused')
                atomic(rp, dict(stage='new', model=MODEL, sha=sha, md5=md5, size=track['size'],
                                ref='c-' + secrets.token_hex(20), created=time.time()))
            if on_receipt:
                on_receipt(sha)
            job = self.advance(sha, track, media, allowed)
            check_track(track, self.root)
            return job

    def resume(self, sha):
        """Collect submitted work and clean up even when the music volume has detached."""
        with self.lock(sha):
            return self.advance(sha, None, None, lambda: False)

    def advance(self, sha, track, media, allowed):
        path = self.receipt(sha)
        raw = self.raw(sha)
        job = load(path)
        require(job['sha'] == sha and job['model'] == MODEL and
                re.fullmatch(r'c-[0-9a-f]{40}', job['ref']), 'cache')
        def advance(stage, **kw):
            job.update(stage=stage, **kw)
            atomic(path, job)

        def post(route, rollback, **kwargs):
            try:
                return self.client.request('POST', route, **kwargs)
            except Fault as exc:
                # A definite rejection can be retried. A lost response must be reconciled.
                if str(exc) in ('auth', 'billing', 'rate', 'http_400', 'http_413', 'http_422'):
                    advance(rollback)
                raise

        if job['stage'] == 'clean':
            require(raw.exists() or job.get('failed'), 'cache')
            return job
        if job['stage'] == 'uploading':
            advance('uploaded', file=self.client.reconcile(job, 'files'))
        if job['stage'] == 'submitting':
            advance('submitted', tx=self.client.reconcile(job, 'transcriptions'))
        if job['stage'] == 'new':
            require(allowed() and media is not None, 'paused')
            require(self.client.http is not None, 'auth')
            with tempfile.TemporaryDirectory(dir=self.base, prefix='audio-') as temp:
                audio = Path(temp) / 'clip.flac'
                with self.encoders:
                    ms = encode(media, track, audio)
                with self.uploads, audio.open('rb') as f:
                    require(allowed(), 'paused')
                    check_track(track, self.root)
                    advance('uploading', ms=ms, uploadStart=time.time())
                    response = post('files', 'new', files={'file': (job['ref'] + '.flac', f, 'audio/flac')})
                    advance('uploaded', file=resource(response['id']), uploadDone=time.time())
        if job['stage'] == 'uploaded':
            if not allowed():
                self.client.request('DELETE', 'files/' + resource(job['file']))
                advance('new', ref='c-' + secrets.token_hex(20), file=None)
                raise Fault('paused')
            check_track(track, self.root)
            advance('submitting', submitted=time.time())
            result = post('transcriptions', 'uploaded', json=dict(
                file_id=resource(job['file']), client_reference_id=job['ref'], model=MODEL,
                enable_language_identification=True))
            advance('submitted', tx=resource(result['id']))
        if job['stage'] == 'submitted':
            route = 'transcriptions/' + resource(job['tx'])
            if not raw.exists():
                for i in range(120):
                    time.sleep(min(10, i + 2))
                    result = self.client.request('GET', route)
                    if result.get('status') in ('error', 'failed'):
                        advance('stored', failed=True)
                        break
                    if result.get('status') == 'completed':
                        require(result.get('file_id') == job['file'] and
                                result.get('client_reference_id') == job['ref'] and
                                result.get('model') == MODEL, 'remote_mismatch')
                        doc = self.client.request('GET', route + '/transcript')
                        atomic(raw, doc, True)
                        break
                else:
                    raise Fault('poll')
            if raw.exists():
                doc = load(raw, True)
                count = validate(doc, job['ms'])
                advance('stored', n=count, completed=time.time())
        if job['stage'] == 'stored':
            self.client.request('DELETE', 'transcriptions/' + resource(job['tx']))
            advance('tx_deleted')
        if job['stage'] == 'tx_deleted':
            self.client.request('DELETE', 'files/' + resource(job['file']))
            advance('clean', cleaned=time.time())
        require(job['stage'] == 'clean', 'cache')
        return job
