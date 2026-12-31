"""Read the user's own tags, artwork and matching sidecars. No file is retagged."""
from functools import lru_cache
import hashlib
import html
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import unicodedata

from mutagen import File, MutagenError
from mutagen.flac import FLAC
from payload import container
from mutagen.id3 import ID3, ID3NoHeaderError
from opencc import OpenCC
from rapidfuzz.fuzz import ratio

CC = OpenCC('t2s')
GENERIC = re.compile(r'(?:unknown( artist| title| album)?|untitled|various( artists)?|v\.?a\.?|'
                     r'未知(艺术家|曲目|标题|歌手|专辑|艺人)?|佚名|(?:华语|华人|欧美|日韩|日本|英文|韩国)?群星|原声带|'
                     r'纯音乐|\[unknown\]|kuwo|酷我音乐|<unknown>|n/a|none|null|\[non-album tracks\]|'
                     r'默认专辑|未命名|audio(?: track)? ?\d+|track[\s._-]*\d+)', re.I)
DASH = re.compile(r'\s+[-–—－]\s+')
CJK = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]')
GARBLED = re.compile(r'[\x80-\xff]{3,}')
JUNK = re.compile(r'(?:https?://|www\.|\.com(?:\b|/)|\ufffd|[<>]|\x00)', re.I)


@lru_cache(50000)
def norm(value):
    return ''.join(c for c in CC.convert(unicodedata.normalize('NFKC', value or '')).casefold() if c.isalnum())


def file_title(path):
    value = unicodedata.normalize('NFC', Path(path).stem).replace('\xa0', ' ').strip()
    value = re.sub(r'[-_ ]PC[-_ ]\d{8}\w*$', '', value, flags=re.I)
    value = re.sub(r'^(?:\d{1,2}[-.])?\d{1,2}(?:\.\s+|_|\s*-\s+)', '', value)
    value = re.sub(r'\s+(?:https?://)?www\.[a-zA-Z0-9.-]+/?$', '', value, flags=re.I)
    return (value.strip() or Path(path).stem).replace('_', ' ').strip()


def clean(raw, filename='', field='title'):
    text = unicodedata.normalize('NFC', str(raw or '')).strip('\ufeff\x00 ')
    # Decode complete entities only. A band name such as R&B or literal
    # "&copy" must not be changed by HTML's optional semicolon rules.
    text = re.sub(r'&(?:amp|apos|quot|nbsp|#0*(?:34|38|39|160|8217|8226)|#x0*(?:22|26|27|a0|2019|2022));',
                  lambda entity: html.unescape(entity[0]), text, flags=re.I)
    if field in ('artist', 'album'):
        text = re.sub(r'\s*\([?.\s]{2,}\)$', '', text).strip()
        text = re.sub(r'^\?{2,}\(([^?]+)\)$', r'\1', text)
    if ';' in text and GARBLED.search(text) and CJK.search(text):
        # Some exporters concatenate broken ID3v1 and correct ID3v2 values.
        candidates = [t for t in text.split(';') if not GARBLED.search(t)]
        if field != 'title' or any(norm(t) == norm(filename) for t in candidates):
            text = ';'.join(candidates)
    if not text or len(text) > 500 or JUNK.search(text) or re.search(r'\?{4,}', text):
        return ''
    # ID3v1 / early ID3v2 writers frequently stored GBK, Big5 or Shift-JIS as ISO-8859-1.
    if GARBLED.search(text) and all(ord(c) < 256 for c in text):
        options = []
        for codec in ('utf-8', 'gbk', 'cp932', 'big5'):
            try:
                value = text.encode('latin1').decode(codec)
            except UnicodeError:
                continue
            if CJK.search(value) and not re.search(r'[\uff61-\uff9f]{2,}', value):
                relevant = bool(norm(value) and norm(value) in norm(filename))
                options.append((relevant, codec in ('utf-8', 'gbk'), value))
        if not options:
            return ''
        text = max(options)[2]
    if re.search(r'¨[¦¨]', text):
        try:
            repaired = text.encode('latin1').decode('gbk')
            if not CJK.search(repaired):
                text = repaired
        except UnicodeError:
            pass
    if re.search(r'[A-Za-z]\+[A-Za-z]', text) and (' ' not in text or text.count('+') > 1):
        if field == 'artist' or '+' not in filename and norm(text) in norm(filename):
            text = re.sub(r'(?<=[A-Za-z])\+(?=[A-Za-z])', ' ', text)
    text = ' '.join(text.split())
    if GENERIC.fullmatch(text) or not norm(text) or re.search(r'[\x00-\x1f\x7f-\x9f]', text):
        return ''
    if field in ('artist', 'album') and re.fullmatch(r'[A-Z]{2}-?[A-Z0-9]{3}-?[0-9]{2}-?[0-9]{5}', text):
        return ''
    if field == 'artist' and re.search(r'^(?:.+整理|演奏[：:].+作曲[：:])', text):
        return ''
    if field == 'artist' and (text.isdigit() and len(text) >= 8 or text.casefold() in ('soundtrack', 'ost', '动漫歌曲', '足球音乐大合集', '网络歌手', '音乐', '影视原声', '外文歌曲', '日本原声带', '韩国原声带', '动漫原声', '轻音乐', '原声大碟', '车载高端无损音乐', '群星合辑', '清晨英文经典歌曲欧美怀旧金曲', '韩国 - 街舞 快歌 嘻哈')):
        return ''
    return text


def hints(name, tags):
    """Do not infer which side of a dash is the performer unless a tag agrees."""
    title, artist, album = (clean(tags.get(k), name, k) for k in ('title', 'artist', 'album'))
    if norm(title) == norm(artist) and norm(title) not in norm(name):
        title = artist = ''
    parts = DASH.split(name)
    # Some exports wrote "title - live - artist" and stored "live - artist" in TPE1.
    if (len(parts) >= 3 and title and norm(title) == norm(parts[0]) and
            (not artist or norm(artist) in (norm(' '.join(parts[1:])), norm(parts[-1]))) and
            not re.match(r'^[（(\[【]', parts[-1])):
        last = clean(parts[-1], name, 'artist')
        middle = ' - '.join(parts[1:-1])
        if last and norm(last) != norm(title) and not re.match(r'^(?:live|remix|album version|instrumental)$', last, re.I):
            if norm(middle) not in norm(title) and not re.fullmatch(r'(?:album version|original mix)', middle, re.I):
                title = clean(' - '.join(parts[:-1]), name) or title
            artist = last
    if len(parts) == 1 and name.count('-') == 1:
        parts = [v.strip() for v in name.split('-')]
    if len(parts) == 2:
        a, b = parts
        for song, performer in ((a,b), (b,a)):
            if artist and norm(artist) == norm(performer):
                if not title or norm(title) == norm(name):
                    title = clean(song, name)
                break
            if title and norm(title) == norm(song) and not artist and DASH.search(name):
                if not re.match(r'^[（(\[【]', performer):
                    artist = clean(performer, name, 'artist')
                break
    if not title and len(parts) == 1:
        title = clean(name)
    return title, artist, album


def search_term(name, tags):
    title, artist, _ = hints(name, tags)
    if title and artist and norm(title) != norm(artist) and norm(title) in norm(name):
        return (title + ' ' + artist).strip()
    if artist and norm(artist) not in norm(name) and title and ratio(norm(title), norm(name)) >= 80:
        return title + ' ' + artist
    return ' '.join(DASH.sub(' ', name).split())


def validate(track, root):
    path = Path(track['path'])
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_relative_to(root):
        raise ValueError('outside library')
    stat = path.stat()
    if (not path.is_file() or stat.st_size == 0 or stat.st_size != track['size']
            or abs(stat.st_mtime * 1000 - track['modifiedAt']) >= 1.1):
        raise ValueError('changed file')
    return path


def sidecar_key(stem):
    return ''.join(c for c in unicodedata.normalize('NFKD', norm(stem)) if not 0x300 <= ord(c) <= 0x36f)


@lru_cache(8)
def sidecar_index(base, suffixes, modified_ns):
    del modified_ns  # Rebuild when a user adds, moves or removes a sidecar.
    files = {}
    for candidate in base.iterdir():
        if candidate.name.startswith('.'):
            continue
        for suffix in suffixes:
            if candidate.name.lower().endswith(suffix.lower()):
                name = candidate.name[:-len(suffix)]
                k = sidecar_key(name)
                if k:
                    files[k] = candidate if k not in files else None
                break
    return files


def sidecar(path, root, folder, suffixes, max_bytes, extra=()):
    for base in (path.parent, root / folder):
        for suffix in suffixes:
            candidate = base / (path.stem + suffix)
            try:
                if (candidate.is_file() and candidate.resolve(strict=True) == candidate and
                        candidate.is_relative_to(root) and 3 < candidate.stat().st_size <= max_bytes):
                    return candidate.read_bytes()
            except OSError:
                continue
    base = root / folder
    try:
        if not base.is_dir() or base.resolve(strict=True) != base:
            return b''
        by_name = sidecar_index(base, tuple(suffixes), base.stat().st_mtime_ns)
        options = [file_title(path), *extra]
        parts = DASH.split(options[0])
        if len(parts) == 2:
            options.append(' - '.join(parts[::-1]))
        candidates = {by_name.get(sidecar_key(s)) for s in options} - {None}
        if len(candidates) == 1:
            candidate = candidates.pop()
            if (candidate.is_file() and candidate.resolve(strict=True) == candidate
                    and 3 < candidate.stat().st_size <= max_bytes):
                return candidate.read_bytes()
    except OSError:
        pass
    return b''


def credits(title, artist):
    if title and artist and norm(artist) and norm(title) and norm(artist) != norm(title):
        return [title + ' - ' + artist, artist + ' - ' + title]
    return []


def local_lyrics(raw, path, root, extra=(), seconds=None):
    # Lyrics come exclusively from this recording or a user-provided sidecar.
    data = sidecar(path, root, 'lyric', ['.lrc', '.LRC'], 64000, extra)
    if data:
        for encoding in ('utf-8-sig', 'utf-16' if data[:2] in (b'\xff\xfe', b'\xfe\xff') else 'gb18030'):
            try:
                candidate = data.decode(encoding)
                if len(candidate.strip()) > 25:
                    times = [int(m) * 60 + int(s) for m, s in re.findall(r'\[(\d{1,3}):(\d\d)[.:\]]', candidate)]
                    if seconds and len(times) >= 4:
                        # A stray end marker is common. Many lines after EOF indicate a different edit.
                        late = sum(t > seconds + 5 for t in times)
                        if late > max(2, .08 * len(times)) or (seconds > 90 and max(times) < seconds * .25):
                            break
                    raw = candidate
                    break
            except UnicodeError:
                pass
    if not raw or len(raw) > 32000:
        return ''
    lines = [re.sub(r'^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+', '', line.strip()).strip()
             for line in raw.replace('\x00', '').splitlines()]
    lines = [line for line in lines if line and not re.match(r'^\[(?:ti|ar|al|by|offset|length|re|ve):', line, re.I)]
    if len(lines) < 3 or len(set(lines)) < 3 or '纯音乐，请欣赏' in raw or '纯音乐，请您欣赏' in raw:
        return ''
    text = '\n'.join(lines)
    return text if 35 < len(text) <= 16000 else ''


def thumbnail(image, directory):
    if not image or len(image) > 25 * 1024 * 1024:
        return ''
    if not image.startswith((b'\xff\xd8\xff', b'\x89PNG\r\n\x1a\n', b'RIFF')):
        return ''
    key = hashlib.sha256(image).hexdigest()
    target = directory / (key + '.jpg')
    if target.is_file():
        return key
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Re-encode to a bounded raster. Never serve arbitrary bytes from an audio tag.
    exe = shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg'
    result = subprocess.run([exe, '-v', 'error', '-protocol_whitelist', 'pipe', '-f', 'image2pipe',
                             '-threads', '1', '-max_pixels', '35000000', '-i', 'pipe:0', '-frames:v', '1',
                             '-vf', 'scale=600:600:force_original_aspect_ratio=decrease',
                             '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1'],
                            input=image, capture_output=True, timeout=12)
    if result.returncode or not result.stdout.startswith(b'\xff\xd8\xff') or len(result.stdout) > 800000:
        return ''
    temp = target.with_suffix(f'.{os.getpid()}-{threading.get_ident()}.tmp')
    temp.write_bytes(result.stdout)
    temp.replace(target)
    return key


def asf_picture(data):
    """WM/Picture has two UTF-16LE terminated strings before the image."""
    if len(data) < 9 or data[0] not in (0, 3):
        return None
    size = int.from_bytes(data[1:5], 'little')
    if not 0 < size <= 25_000_000:
        return None
    pos = 5
    for _ in range(2):
        while pos + 1 < len(data) and data[pos:pos + 2] != b'\x00\x00':
            pos += 2
        pos += 2
    return data[pos:] if len(data) - pos == size else None


def read_local(path, root, covers, seconds=None):
    fields, lyrics, pic = {}, '', b''
    try:
        fmt, offset = container(path)
        tags = ID3(path) if fmt == 'mp3' else None
        if tags is not None:
            for key, frame in (('title', 'TIT2'), ('artist', 'TPE1'), ('album', 'TALB')):
                if tags.get(frame):
                    fields[key] = str(tags[frame])[:500]
            lyrics = max((f.text for f in tags.getall('USLT')), key=len, default='')
            images = sorted(tags.getall('APIC'), key=lambda f: f.type != 3)
            if images:
                pic = images[0].data
        else:
            if fmt == 'flac':
                audio = FLAC(path)
            elif fmt == 'mov' and offset:
                from io import BytesIO
                if path.stat().st_size > 32 * 1024 * 1024:
                    raise ValueError('too large')
                with path.open('rb') as f:
                    f.seek(offset)
                    audio = File(BytesIO(f.read()))
            else:
                audio = File(path)
            if audio and getattr(audio.info, 'length', 0):
                fields['durationSec'] = audio.info.length
            tags = audio.tags if audio else {}
            for key, frame in (('title', '©nam'), ('artist', '©ART'), ('album', '©alb'), ('lyrics', '©lyr')):
                value = (tags or {}).get(key) or (tags or {}).get(frame)
                if value:
                    fields[key] = str(value[0])
            if fmt == 'asf' and tags:
                for key, frame in (('title', 'Title'), ('artist', 'Author'), ('album', 'WM/AlbumTitle'),
                                   ('lyrics', 'WM/Lyrics')):
                    value = tags.get(frame)
                    if value:
                        fields[key] = str(value[0])
                for picture in tags.get('WM/Picture', [])[:4]:
                    pic = asf_picture(bytes(picture))
                    if pic:
                        break
            lyrics = fields.pop('lyrics', '')
            if getattr(audio, 'pictures', None):
                pic = audio.pictures[0].data
            elif tags and tags.get('covr'):
                pic = bytes(tags['covr'][0])
    except (ID3NoHeaderError, MutagenError, OSError, ValueError, KeyError):
        pass
    names = credits(fields.get('title'), fields.get('artist'))
    if not pic:
        pic = sidecar(path, root, 'pic', ['.jpg', '.png', '.jpeg', '.jpg@1e_1c_100q_300h_300w'], 25000000, names)
    fields['lyrics'] = local_lyrics(lyrics, path, root, names, seconds or fields.get('durationSec'))
    fields['coverKey'] = thumbnail(pic, covers)
    return fields


@lru_cache(1)
def traditional():
    return OpenCC('s2t')


def search_aliases(result, filename):
    """Let simplified/traditional searches find the same display text without rewriting spelling."""
    text = ' '.join([filename, *(result.get(k) or '' for k in ('title', 'artist', 'album'))])
    if not CJK.search(text):
        return ''
    variants = [CC.convert(text), traditional().convert(text)]
    return ' '.join(dict.fromkeys(v for v in variants if v != text))[:3200]
