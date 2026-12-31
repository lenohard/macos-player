"""Line protocol for Corner Web. Input is a bounded set of local snapshots, never SQL or shell."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from time import time

from catalog import Catalog
from cover_match import comparable, same_image
from matching import album_query, add_album_cover, Matcher, analyze_kind, from_luna, key, performer_match
from payload import check_length, measured_duration
from quality import assess, decode_report
from tags import credits, local_lyrics, search_aliases, CJK, JUNK, file_title, norm, read_local, search_term, validate


def snapshot(track):
    return {'size': track['size'], 'mtime': track['modifiedAt']}


def identity(track):
    data = [track.get(k) for k in ('title', 'artist', 'album', 'mbRecordingId', 'identifiedAt')]
    return hashlib.sha256(json.dumps(data, ensure_ascii=False).encode()).hexdigest()


def stored(path, track, field, ttl=None):
    try:
        if ttl and time() - path.stat().st_mtime > ttl:
            return None
        data = json.loads(path.read_text())
        if any(data.get(k) != v for k, v in snapshot(track).items()):
            return None
        if 'identity' in data and data['identity'] != identity(track):
            return None
        return data.get(field)
    except (OSError, ValueError, AttributeError):
        return None


def save(path, data):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
    temp.replace(path)


def lookup_input(track, matcher, info, words):
    # Do not share absolute paths, audio, fingerprints, lyrics or transcripts with a language model.
    d = {'name': file_title(track['path'])[:140], 'duration': round(matcher.duration)}
    for k in ('artist', 'album'):
        if info.get(k):
            d[k] = info[k][:90]
    readable = [w for w in words[:7] if 2 <= len(norm(w)) and len(w) < 65 and not JUNK.search(w)
                and not re.search(r'@|[/\\]|[0-9]{7}', w)]
    if readable:
        d['cover'] = readable
    return d


def country_for(text):
    if re.search(r'[\u3040-\u30ff]', text):
        return 'JP'
    if re.search(r'[\uac00-\ud7af]', text):
        return 'KR'
    return 'HK' if CJK.search(text) else 'US'


class Analyzer:
    def __init__(self, root, directory, config):
        self.root = root.resolve(strict=True)
        self.w = directory
        self.api = Catalog(self.w / 'cache')
        self.api.retry = config.get('retry') is True
        self.api_key = config.get('key', '')
        self.automatic = config.get('automatic') is True
        self.voice = self.event = None
        self.no_luna = False
        self.warnings = set()

    def optional(self, component, fn, default=None):
        try:
            return fn()
        except Exception:
            # Keep other evidence usable and send only component names (no credentials, paths or text).
            self.warnings.add(component)
            return default

    def read_cover(self, cover):
        tool = self.w / 'cover-text'
        if not cover or not tool.is_file():
            return []
        data = subprocess.run([str(tool)], input=str(self.w / 'covers' / (cover+'.jpg'))+'\n', text=True,
                              capture_output=True, timeout=15, check=True)
        return [x['text'] for x in json.loads(data.stdout)]

    def audio(self, path, track):
        from audio import VoiceModels, EventModel, native_events, samples, spectrogram
        f = self.w / 'analysis' / (track['id']+'.json')
        previous = stored(f, track, 'audio')
        if previous and previous.get('scores'):
            return previous
        if self.voice is None:
            self.voice = VoiceModels(self.w / 'models')
        pcm = samples(path, 18)
        scores = self.voice.infer(spectrogram(pcm))
        if self.event is None:
            self.event = EventModel(self.w / 'models')
        events = self.optional('events', lambda: self.event.infer(pcm))
        native = self.optional('sound-analysis', lambda: native_events(self.w / 'sound-check', pcm))
        result = {'scores': scores, 'events': events, 'native': native}
        save(f, {**snapshot(track), 'audio': result})
        return result

    def check_stems(self, track, scores):
        exe = self.w / 'voice-check' / 'bin' / 'python'
        if not exe.exists():
            return None
        doc = json.dumps({'track': track, 'scores': scores})
        proc = subprocess.run([str(exe), '-s', '-B', str(Path(__file__).with_name('separation.py'))],
                              input=doc, text=True, timeout=90, capture_output=True, check=True)
        return json.loads(proc.stdout)

    def analyze(self, path, t):
        data = self.optional('audio', lambda: self.audio(path, t), {})
        tags = self.optional('tags', lambda: read_local(path, self.root, self.w / 'covers', t.get('durationSec')), {})
        tags.update({k: v for k, v in data.get('tags', {}).items() if v and not tags.get(k)})
        words = data.get('words') or self.optional('ocr', lambda: self.read_cover(tags.get('coverKey')), [])
        m = Matcher(t, tags, words)
        if self.api_key and (self.automatic or not m.album or not m.artist or not tags.get('coverKey')):
            hits = self.optional('fingerprint', lambda: self.api.fingerprint(dict(t, durationSec=m.duration), self.api_key), [])
            m.consider('fingerprint', hits)
        info = m.result()
        term = search_term(m.name, tags)
        if info.get('title') and info.get('artist') and key(info['artist']) not in key(info['title']):
            term = info['title'] + ' ' + info['artist']
        allow_search = bool(term and not JUNK.search(term) and not JUNK.search(m.name)
                            and len(term) <= 165 and 12 <= m.duration <= 1800)
        if allow_search:
            providers = ['deezer', 'apple']
            if CJK.search(term):
                providers = ['apple', 'deezer']
                if (self.w / 'ncm-origin').is_file():
                    providers.insert(0, 'ncm')
            for provider in providers:
                if info.get('artist') and info.get('album') and (info.get('coverKey') or info.get('coverUrl')):
                    break
                hits = self.optional(provider, lambda: self.api.search(provider, term, country_for(term)), [])
                m.consider(provider, hits)
                info = m.result()
                if tags.get('coverKey') and (not info.get('artist') or not info.get('album')):
                    for row in comparable(m, hits):
                        key_on_disk = self.optional('artwork', lambda: self.api.artwork(row['cover']))
                        if same_image(self.w / 'covers', tags['coverKey'], key_on_disk):
                            m.consider(provider, [dict(row, artworkMatch=True)])
                            info = m.result()
                            break
        scores = data.get('scores')
        events = data.get('events')
        stems = data.get('stems')
        phrases = data.get('phrases', 0)
        analyze_kind(scores, info, events, stems, phrases, native=data.get('native'))
        if info['evidence'].get('classification') == 'conflict':
            # Old, non-text voice evidence stays valid. New checks use audio classifiers and stems only.
            if not stems and phrases < 2:
                stems = self.optional('stems', lambda: self.check_stems(t, scores))
                data['stems'] = stems
            if scores:
                save(self.w / 'analysis' / (t['id']+'.json'), {**snapshot(t), 'audio': data})
            analyze_kind(scores, info, events, stems, phrases, native=data.get('native'))
        web_file = self.w / 'luna' / (t['id']+'.json')
        web = stored(web_file, t, 'result', ttl=30*86400)
        if from_luna(web):
            m.consider('luna', from_luna(web))
            info = m.result()
            analyze_kind(scores, info, events, stems, phrases, grounded_kind(web, info), data.get('native'))
        needs = (not info.get('artist') or not info.get('album')
                 or info.get('evidence', {}).get('classification') == 'conflict')
        wants_web = needs and web is None and allow_search and not self.no_luna
        return m, info, lookup_input(t, m, info, words) if wants_web else None, data

    def batch(self, tracks):
        pending = []
        for t in tracks:
            self.warnings = set()
            try:
                if not re.fullmatch(r'[a-f0-9-]{36}', t['id']):
                    raise ValueError('bad id')
                path = validate(t, self.root)
                # A preflight run can stage verified results. Same file, same library identity only.
                staged = self.w / 'verified' / (t['id']+'.json')
                preflight = stored(staged, t, 'result', ttl=7*86400) if not self.api.retry else None
                if preflight:
                    yield t['id'], preflight
                    continue
                m, info, query, data = self.analyze(path, t)
                if query:
                    pending.append((t, m, info, query, data, self.warnings))
                else:
                    yield t['id'], self.finish(t, info)
            except Exception:
                yield t.get('id'), None
        for start in range(0, len(pending), 3):
            group = pending[start:start+3]
            try:
                results, trace = self.api.luna([dict(i=i, **r[3]) for i, r in enumerate(group, 1)])
            except Exception:
                self.no_luna = True
                results, trace = {}, {}
            for i, (t, m, info, _, data, warnings) in enumerate(group, 1):
                self.warnings = warnings
                try:
                    web = results.get(i)
                    if web:
                        save(self.w / 'luna' / (t['id']+'.json'), {**snapshot(t), 'web': trace, 'result': web})
                        m.consider('luna', from_luna(web))
                        info = m.result()
                        analyze_kind(data.get('scores'), info, data.get('events'), data.get('stems'),
                                     data.get('phrases', 0), grounded_kind(web, info), data.get('native'))
                    else:
                        self.warnings.add('luna')
                    yield t['id'], self.finish(t, info)
                except Exception:
                    yield t['id'], None

    def finish(self, track, result):
        if track['size'] <= 512 * 1024 * 1024:
            with validate(track, self.root).open('rb') as stream:
                result['contentMd5'] = hashlib.file_digest(stream, 'md5').hexdigest()
        expected = track.get('durationSec') or result.get('durationSec')
        evidence = self.w / 'quality' / (track['id']+'.json')
        report = stored(evidence, track, 'report')
        if report is None and track['size'] <= 512 * 1024 * 1024:
            report = self.optional('decode', lambda: decode_report(validate(track, self.root)))
            if report:
                save(evidence, {**snapshot(track), 'report': report})
        if report:
            assess(result, track, report, stored(evidence, track, 'longer'))
        else:
            actual = self.optional('length', lambda: measured_duration(track['path'], expected))
            check_length(result, actual, expected)
        result['searchAliases'] = search_aliases(result, file_title(track['path']))
        if not result.get('lyrics') and result['kind'] == 'song':
            names = credits(result.get('title'), result.get('artist'))
            words = local_lyrics('', validate(track, self.root), self.root, names, expected)
            if words:
                result['lyrics'] = words
        text = album_query(result)
        if text and not result.get('coverKey') and not result.get('coverUrl') and not JUNK.search(text):
            provider = 'apple' if CJK.search(text) else 'deezer'
            albums = self.optional(provider, lambda: self.api.albums(provider, text, country_for(text)), [])
            add_album_cover(result, albums)
        if track.get('coverUrl'):
            original = self.optional('artwork', lambda: self.api.artwork(track['coverUrl']))
            if original:
                result.update(coverUrl=track['coverUrl'], coverKey=original)
            elif original == '' and self.api.unavailable_artwork(track['coverUrl']):
                result['unavailableCoverUrl'] = track['coverUrl']
                if result.get('coverUrl') == track['coverUrl']:
                    result.pop('coverUrl')
        if result.get('coverUrl') and not result.get('coverKey'):
            cover = self.optional('artwork', lambda: self.api.artwork(result['coverUrl']))
            if cover:
                result['coverKey'] = cover
            elif cover == '':
                result.pop('coverUrl', None)
        if self.warnings:
            result['evidence']['skipped'] = sorted(self.warnings)
        if result.get('audioIssue') == 'unplayable':
            result['retry'] = False
            return result
        if not result.get('sampleCount') and not result.get('source') and 'audio' in self.warnings:
            return None
        result['retry'] = bool('audio' in self.warnings or 'tags' in self.warnings)
        return result


def grounded_kind(web, info):
    if not from_luna(web):
        return None
    if info.get('source') == 'luna' or (performer_match(info.get('artist', ''), web.get('artist', ''))
                                       and key(web.get('title', '')) == key(info.get('title', ''))):
        return web.get('kind')
    return None


if __name__ == '__main__':
    os.umask(0o077)
    os.nice(10)
    analyzer = Analyzer(Path(os.environ['CORNER_MUSIC_DIR']), Path(os.environ['CORNER_ENRICH_DIR']),
                        json.loads(sys.stdin.readline()))
    for line in sys.stdin:
        for track_id, result in analyzer.batch(json.loads(line)['tracks']):
            print(json.dumps({'id': track_id, 'result': result}, ensure_ascii=False, allow_nan=False), flush=True)
