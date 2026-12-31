"""Offline checks. Only synthetic data and isolated temporary directories are used."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

import httpx
from mutagen.id3 import ID3, TALB, TIT2, TPE1, USLT

from catalog import Catalog, GATEWAY, LUNA
from cover_match import comparable, same_image
from matching import Matcher, add_album_cover, analyze_kind, from_luna, key, same_album
from payload import check_length, container, decoder_input
from quality import assess, decode_report, has_interior_tag
from tags import asf_picture, clean, credits, file_title, hints, local_lyrics, read_local, search_aliases, validate
from worker import Analyzer, grounded_kind, identity, lookup_input, save, snapshot, stored


def track(path='North Sea.mp3', duration=204):
    return {'id': 'acda90d3-c39c-48f5-b8fa-c8e71624cc99', 'size': 4, 'modifiedAt': 1000,
            'path': str(path), 'durationSec': duration}


def hit(**extra):
    return {**{'title': 'North Sea', 'artists': ['Small Islands'], 'album': 'Maps',
               'score': .99, 'duration': 204, 'id': 49}, **extra}


def scores(x, y=None, n=18):
    return [[x] * n, [x if y is None else y] * n]


def native(sing, speech, music, nature, instruments):
    return {k: [x] * 18 for k, x in zip(('sing', 'speech', 'music', 'nature', 'instrument'),
                                         (sing, speech, music, nature, instruments))}


class Files(unittest.TestCase):
    def test_wma_metadata_and_cover_bounds(self):
        image = b'cover-bytes'
        header = bytes([3]) + len(image).to_bytes(4, 'little') + 'image/jpeg\0front\0'.encode('utf-16-le')
        self.assertEqual(asf_picture(header + image), image)
        self.assertIsNone(asf_picture(header + image[:-1]))
        self.assertIsNone(asf_picture(header + image + b'\0'))
        self.assertIsNone(asf_picture(bytes([4]) + header[1:] + image))
        self.assertEqual(container(Path('Music.WMA')), ('asf', 0))
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            path = root / 'Music.WMA'
            path.write_bytes(b'test')
            sample = type('Asf', (), {'info': None, 'tags': {'Title': ['Local title'], 'Author': ['Local artist'],
                                               'WM/AlbumTitle': ['Album name']}})()
            with patch('tags.File', return_value=sample):
                tags = read_local(path, root, root)
            self.assertEqual((tags['title'], tags['artist'], tags['album']),
                             ('Local title', 'Local artist', 'Album name'))

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.base = self.home / 'library'
        self.base.mkdir()
        self.path = self.base / '島嶼 - 音樂家.mp3'
        self.path.write_bytes(b'test')
        self.now = track(self.path)
        self.now['modifiedAt'] = self.path.stat().st_mtime_ns // 1000000

    def test_mislabeled_containers(self):
        prefix = b'ID3\x04\x00\x00\x00\x00\x08\x52' + bytes(1106)
        for data, expected in ((b'fLaC', ('flac', 0)), (prefix + b'fLaC', ('flac', 1116)),
                               (prefix + b'\0\0\0\x1cftyp', ('mov', 1116)), (b'ID3\0\0\0\0\1\2\3', ('mp3', 0))):
            self.path.write_bytes(data)
            self.assertEqual(container(self.path), expected)
        args = decoder_input(self.path, 'mov', len(prefix))
        self.assertEqual(args[-1], 'subfile,,start,1116,,:{}'.format(self.path))
        self.assertEqual(args[args.index('-enable_drefs') + 1], '0')
        self.assertEqual(decoder_input(self.path, 'mp3', 14)[-1], str(self.path))

    def test_only_valid_player_tags_inside_audio_are_reported(self):
        import io
        from mutagen.id3 import TXXX
        start = b'fLaC' + bytes(4096)
        self.path.write_bytes(start + b'ID3' + bytes(4000))
        self.assertFalse(has_interior_tag(self.path))
        stream = io.BytesIO()
        tag = ID3()
        tag.add(TXXX(encoding=3, desc='FMPS_PlayCount', text='2'))
        tag.save(stream)
        self.path.write_bytes(stream.getvalue() + start)
        self.assertFalse(has_interior_tag(self.path))
        self.path.write_bytes(start + stream.getvalue() + bytes(50))
        self.assertTrue(has_interior_tag(self.path))

    def test_private_files_do_not_escape_music_root(self):
        self.assertEqual(validate(self.now, self.base), self.path)
        with self.assertRaises(ValueError):
            validate(dict(self.now, size=20), self.base)
        outside = self.home / 'private.txt'
        self.path.rename(outside)
        self.path.symlink_to(outside)
        with self.assertRaises(ValueError):
            validate(self.now, self.base)
        with self.assertRaises(ValueError):
            validate(dict(self.now, path=str(outside)), self.base)

    def test_embedded_fields_are_read_only(self):
        tag = ID3()
        tag.add(TIT2(encoding=3, text=['島嶼']))
        tag.add(TPE1(encoding=3, text=['音樂家']))
        tag.add(TALB(encoding=3, text=['地圖']))
        sample = 'Synthetic test sample A\nSynthetic test sample B\nSynthetic test sample C'
        tag.add(USLT(encoding=3, text=sample))
        tag.save(self.path)
        before = self.path.read_bytes()
        result = read_local(self.path, self.base, self.home / 'covers')
        self.assertEqual(result['artist'], '音樂家')
        self.assertEqual(result['lyrics'], sample)
        self.assertEqual(before, self.path.read_bytes())

    def test_sidecar_reversed_credits_mixed_scripts_and_wrong_timing(self):
        folder = self.base / 'lyric'
        folder.mkdir()
        file = folder / '音乐家 - 岛屿.LRC'
        names = credits('島嶼', '音樂家')
        content = '\n'.join(f'[{m:02}:01.50]Test fixture number {m}' for m in range(1, 6))
        file.write_bytes(content.encode('gb18030'))
        self.assertIn('fixture number 4', local_lyrics('', self.path, self.base, names, 360))
        self.assertFalse(local_lyrics('', self.path, self.base, names, 70))
        file.unlink()
        outside = self.home / 'private-test.txt'
        outside.write_text(content)
        file.symlink_to(outside)
        self.assertEqual(local_lyrics('', self.path, self.base, names, 360), '')

    def test_cached_work_is_bound_to_identity_file_and_age(self):
        dest = self.home / 'verified' / 'temp.json'
        save(dest, dict(**snapshot(self.now), identity=identity(self.now), result={'kind': 'unknown'}))
        self.assertEqual(stored(dest, self.now, 'result'), {'kind': 'unknown'})
        for field, value in (('size', 9), ('modifiedAt', 2), ('artist', 'updated'),
                             ('album', 'other'), ('mbRecordingId', 'other-id'), ('identifiedAt', 9999)):
            self.assertIsNone(stored(dest, {**self.now, field: value}, 'result'))
        os.utime(dest, (0, 0))
        self.assertIsNone(stored(dest, self.now, 'result', 86400))

    def test_unreadable_and_untrusted_preflight(self):
        with patch('worker.Catalog'):
            agent = Analyzer(self.base, self.home, {})
        agent.api.retry = False
        staged = self.home / 'verified' / (self.now['id']+'.json')
        row = {'sampleCount': 0, 'kind': 'unknown'}
        save(staged, {**snapshot(self.now), 'identity': identity(self.now), 'result': row})
        self.assertEqual(list(agent.batch([self.now])), [(self.now['id'], row)])
        changed = dict(self.now, size=9)
        self.assertEqual(list(agent.batch([changed])), [(changed['id'], None)])
        with patch.object(agent, 'analyze', side_effect=ValueError('fixture')):
            agent.api.retry = True
            self.assertEqual(list(agent.batch([self.now])), [(self.now['id'], None)])


class Matching(unittest.TestCase):
    def test_legacy_encoding_placeholders_and_aliases(self):
        self.assertEqual(clean('湖畔音乐'.encode('gbk').decode('latin1'), '湖畔音乐'), '湖畔音乐')
        self.assertFalse(clean('Various Artists', '', 'artist'))
        self.assertFalse(clean('www.example.com'))
        self.assertEqual(key('島嶼'), key('岛屿'))
        self.assertEqual(key('Été'), key('ete'))
        self.assertIn('岛屿', search_aliases({'title': '島嶼'}, 'test'))
        self.assertEqual(file_title('/private/Test/01. Rain.mp3'), 'Rain')
        self.assertEqual(hints('Band - Rain', {'artist': 'Band'})[:2], ('Rain', 'Band'))
        self.assertEqual(hints('Rain - Band', {'artist': 'Band'})[:2], ('Rain', 'Band'))

    def test_download_ids_and_duplicate_legacy_tag(self):
        numeric = Matcher(track('123456789.mp3'), {'title': 'North Sea', 'artist': 'Small Islands'})
        self.assertEqual(numeric.result()['title'], 'North Sea')
        self.assertEqual(Matcher(track('1984.mp3'), {'title': 'Other'}).result()['title'], '1984')
        self.assertEqual(clean('湖畔'.encode('gbk').decode('latin1') + ';湖畔', '湖畔'), '湖畔')

    def test_no_credit_from_one_unverified_track_search(self):
        m = Matcher(track(), {})
        m.consider('ncm', [hit()])
        # Two APIs for one catalog cannot corroborate each other.
        m.consider('netease', [hit()])
        m.consider('luna', [hit(url='https://music.163.com/song?id=49')])
        self.assertNotIn('artist', m.result())
        m.consider('apple', [hit()])
        self.assertEqual(m.result()['artist'], 'Small Islands')

    def test_real_container_duration_takes_precedence(self):
        m = Matcher(track(duration=4519), {'durationSec': 204})
        m.consider('fingerprint', [hit()])
        self.assertEqual(m.result()['artist'], 'Small Islands')

    def test_size_requires_exact_title_tight_duration_and_unambiguous_credit(self):
        m = Matcher(dict(track(), size=3457890), {})
        sizes = {'h': 3457890}
        m.consider('ncm', [hit(sizes=sizes, duration=204.3), hit(sizes=sizes, title='North Star'),
                           hit(sizes={'h': 3457889})])
        self.assertNotIn('artist', m.result())
        m.consider('ncm', [hit(sizes=sizes, duration=204.013)])
        self.assertTrue(m.result()['evidence']['catalogSize'])
        m.consider('ncm', [hit(sizes=sizes, artists=['Other Islands'])])
        self.assertNotIn('artist', m.result())

    def test_unrelated_high_scoring_fingerprint_and_variant_are_rejected(self):
        m = Matcher(track(), {})
        m.consider('fingerprint', [hit(score=1, title='Another Title'), hit(title='North Sea (Live)'),
                                   hit(title='North Sea (Instrumental)'), hit(duration=227)])
        self.assertNotIn('source', m.result())
        m.consider('fingerprint', [hit()])
        self.assertEqual(m.result()['source'], 'fingerprint')

    def test_swapped_artist_is_corrected_only_with_corroboration(self):
        swapped = {'title': 'Small Islands', 'artist': 'North Sea'}
        for order in ['Small Islands - North Sea', 'North Sea - Small Islands']:
            for source in ('apple', 'fingerprint'):
                m = Matcher(track(order + '.mp3'), swapped)
                m.consider(source, [hit()])
                self.assertEqual((m.result()['title'], m.result()['artist']), ('North Sea', 'Small Islands'))
        m = Matcher({**track('North Sea - Small Islands.mp3'), 'artist': 'North Sea'}, swapped)
        m.consider('apple', [hit()])
        self.assertEqual(m.result()['artist'], 'North Sea')
        m = Matcher(track('North Sea - North Sea.mp3'), {'title': 'North Sea', 'artist': 'North Sea'})
        m.consider('apple', [hit(artists=['North Sea'])])
        self.assertEqual(m.result()['artist'], 'North Sea')

    def test_metadata_entities_and_soundtrack_suffix(self):
        self.assertEqual(clean('Rock &amp; Roll'), 'Rock & Roll')
        self.assertEqual(clean('O&#039;Keefe', field='artist'), "O'Keefe")
        self.assertEqual(clean('R&B &copy'), 'R&B &copy')
        release = {'artist': 'Small Islands', 'album': 'Coastline'}
        add_album_cover(release, [
            {'artist': 'Mainland', 'album': 'Coastline (Original Score)', 'cover': 'wrong'},
            {'artist': 'Small Islands', 'album': 'Coastline (Live)', 'cover': 'wrong'},
            {'artist': 'Small Islands', 'album': 'Coastline (Original Motion Picture Soundtrack)', 'cover': 'right'}])
        self.assertEqual(release['coverUrl'], 'right')

    def test_variant_and_artist_consistency(self):
        for name in ['North Sea - Small Islands', 'Small Islands - North Sea']:
            m = Matcher(track(name + '.mp3'), {'artist': 'Small Islands'})
            m.consider('deezer', [hit(artists=['Mainland']), hit(title='North Sea (Demo)')])
            self.assertNotIn('album', m.result())
            m.consider('apple', [hit()])
            self.assertEqual(m.result()['title'], 'North Sea')
            self.assertEqual(m.result()['album'], 'Maps')
            self.assertTrue(m.result()['url'].startswith('https://music.apple.com/'))

    def test_ambiguous_collection_and_wrong_album_art_are_not_assumed(self):
        m = Matcher(track(), {'artist': 'Small Islands'})
        m.consider('fingerprint', [hit(album='', albums=['Greatest Hits', 'Album One', 'Album Two'])])
        self.assertNotIn('album', m.result())
        result = {'artist': 'Small Islands', 'album': 'Maps'}
        add_album_cover(result, [{'artist': 'Mainland', 'album': 'Maps', 'cover': 'wrong'}])
        self.assertNotIn('coverUrl', result)
        self.assertFalse(same_album('Maps', 'Maps (Live)'))
        add_album_cover(result, [{'artist': 'Small Islands', 'album': 'Maps - EP', 'cover': 'right'}])
        self.assertEqual(result['coverUrl'], 'right')

    def test_fingerprint_release_group(self):
        group = dict(id='88888888-1111-2222-3333-444444444444', title='Maps', type='Album',
                     soundtrack=False, artists=['Small Islands'])
        m = Matcher(track(), {})
        m.consider('fingerprint', [hit(album='', albums=['Maps', 'Greatest Hits'], groups=[group])])
        self.assertEqual(m.result()['album'], 'Maps')
        self.assertIn('release-group/' + group['id'], m.result()['coverUrl'])

    def test_art_only_compares_plausible_recordings(self):
        m = Matcher(track(), {'coverKey': 'a'*64})
        same = hit(cover='abc')
        self.assertEqual(comparable(m, [hit(title='Other', cover='a'), hit(duration=600, cover='b'),
                                        hit(title='North Sea (Live)', cover='c'), same]), [same])
        self.assertFalse(same_image(Path('/'), '../file', 'a'*64))

    def test_web_prompt_and_result_use_only_public_credits(self):
        t = track('/private/folder/North Sea.mp3')
        m = Matcher(t, {'lyrics': 'private test text'})
        query = lookup_input(t, m, {'album': 'Maps', 'lyrics': 'private text'}, ['Address@example.org', '123456789', 'Maps'])
        self.assertEqual(query, {'name': 'North Sea', 'duration': 204, 'album': 'Maps', 'cover': ['Maps']})
        result = dict(ok=True, artist='Small Islands', title='North Sea', kind='song',
                      url='https://music.apple.com/us/song/test/1')
        self.assertEqual(grounded_kind(result, {'artist': 'Other', 'title': 'North Sea'}), None)
        self.assertEqual(grounded_kind(result, result), 'song')
        for url in ('http://music.apple.com/us/x', 'https://music.apple.com.fake.invalid/record',
                    'https://open.spotify.com/search/track', 'https://fake@music.apple.com/us/song/1'):
            self.assertEqual(from_luna(dict(result, url=url)), [])


class Analysis(unittest.TestCase):
    def test_voice_without_lyrics_and_clear_instrumental(self):
        for samples, expected in [(scores(.92), 'song'), (scores(.03), 'instrumental'),
                                  (scores(.18, .71), 'unknown'), (scores(.92, n=1), 'unknown'),
                                  (None, 'unknown')]:
            row = {}
            analyze_kind(samples, row)
            self.assertEqual(row['kind'], expected)
        row = {'title': 'North Sea (Instrumental)'}
        analyze_kind(scores(.95), row)
        self.assertEqual((row['kind'], row['evidence']['classification']), ('unknown', 'conflict'))

    def test_nature_and_speech_override_confident_vocal_models(self):
        for args, note in [((.01, .07, .04, .60, .01), 'nature'), ((.02, .9, .07, .0, .03), 'speech')]:
            row = {}
            analyze_kind(scores(.87), row, native=native(*args))
            self.assertEqual((row['kind'], row['evidence']['classification']), ('unknown', note))
        row = {}
        analyze_kind(scores(.99), row, events={'nature': [.75], 'music': [.07], 'talk': [.4]})
        self.assertEqual(row['evidence']['classification'], 'nature')

    def test_spoken_books_with_music_are_not_sent_for_lyrics(self):
        for duration, talk, song, music, speech, backing in [
                (3600, .61, .03, .71, .46, .59), (8400, .49, .095, .48, .38, .22)]:
            row = Matcher(track(duration=duration), {}).result()
            analyze_kind(scores(.95), row, events={'talk': [speech], 'music': [backing], 'nature': [0]},
                         native=native(song, talk, music, 0, .3), web_kind='song')
            self.assertEqual((row['kind'], row['evidence']['classification']), ('unknown', 'speech'))

    def test_speech_with_music_requires_duration_and_corroboration(self):
        for duration, song, talk, speech in [(1800, .4, .5, .47), (1800, .08, .24, .6),
                                             (1800, .08, .52, .16), (220, .08, .52, .42)]:
            row = Matcher(track(duration=4200), {'durationSec': duration}).result()
            self.assertEqual(row['durationSec'], duration)
            analyze_kind(scores(.93), row, events={'talk': [speech], 'music': [.69], 'nature': [0]},
                         native=native(song, talk, .73, 0, .2))
            self.assertEqual(row['kind'], 'song')

    def test_transcript_and_separation_are_supporting_evidence(self):
        row = {}
        analyze_kind(scores(.4), row, phrases=3)
        self.assertEqual((row['kind'], row['kindSource']), ('song', 'audio-transcript'))
        row = {}
        analyze_kind(scores(.45), row, stems={'db': [-36, -31], 'events': {'sing': [.01], 'talk': [.001]}})
        self.assertEqual(row['kind'], 'instrumental')
        row = {}
        analyze_kind(scores(.04), row, phrases=4)
        self.assertEqual(row['kind'], 'unknown')

    def test_an_intro_does_not_prove_a_full_track_is_instrumental(self):
        row = {'kind': 'instrumental'}
        check_length(row, 201, 204)
        self.assertNotIn('audioIssue', row)
        check_length(row, 24, 204)
        self.assertEqual(row['audioIssue'], 'shortened')
        self.assertEqual(row['kind'], 'unknown')
        self.assertEqual(row['evidence']['headerDuration'], 204)

    def test_audio_diagnoses_require_more_than_a_short_duration(self):
        def check(seconds, duration=None, size=400000, fmt='mp3', **extras):
            row = {'kind': 'song'}
            t = dict(track(duration=duration), size=size)
            assess(row, t, dict(seconds=seconds, format=fmt, **extras))
            return row
        self.assertNotIn('audioIssue', check(7.1, 7.15))
        self.assertNotIn('audioIssue', check(30.09, 30.1))
        self.assertNotIn('audioIssue', check(32, 32, 1450000))
        self.assertNotIn('audioIssue', check(245.6, 4519, fmt='flac', declared=245.6, errors=3))
        self.assertNotIn('audioIssue', check(245.6, 4519, fmt='flac'))
        self.assertEqual(check(245.6, 4519, fmt='flac')['durationSec'], 245.6)
        self.assertEqual(check(30.0002, 30)['audioIssue'], 'preview')
        self.assertEqual(check(32.09, 295, size=514300, shortStream=True)['audioIssue'], 'preview')
        self.assertEqual(check(27, 300, shortStream=True)['audioIssue'], 'shortened')
        self.assertEqual(check(23, None, fmt='flac', declared=301.5)['audioIssue'], 'shortened')
        self.assertEqual(check(170, 178, errors=220)['audioIssue'], 'damaged')
        self.assertNotIn('audioIssue', check(170, 170, errors=3))
        self.assertNotIn('audioIssue', check(170, 170, errors=3, firstErrorSec=169.9))
        mid = check(170, 170, errors=2, firstErrorSec=44.8)
        self.assertEqual(mid['audioIssue'], 'damaged')
        self.assertEqual(mid['evidence']['firstErrorSec'], 44.8)
        self.assertEqual(check(170, 170, peak=-91, silence=170)['evidence']['issueReason'], 'silent')
        self.assertEqual(check(0, 170, status=1, errors=2)['audioIssue'], 'unplayable')
        self.assertNotIn('audioIssue', check(0, 170, status=-9, errors=0))

    def test_alternative_and_bad_artist(self):
        row = {'kind': 'instrumental'}
        assess(row, track(duration=35), {'seconds': 35}, {'id': 'other', 'seconds': 176, 'reason': 'waveform'})
        self.assertEqual(row['kind'], 'unknown')
        self.assertEqual(row['audioIssue'], 'shortened')
        self.assertEqual(row['evidence']['longerDuration'], 176)
        self.assertEqual(clean('CNYX22104515', field='artist'), '')
        self.assertEqual(clean('AC/DC', field='artist'), 'AC/DC')

    def test_decoder_distinguishes_empty_and_silent_audio(self):
        import wave
        with TemporaryDirectory() as tmp:
            empty = Path(tmp) / 'empty.mp3'
            empty.write_bytes(b'not an audio stream')
            invalid = decode_report(empty)
            self.assertEqual(invalid['seconds'], 0)
            self.assertGreater(invalid['errors'], 0)
            sound = Path(tmp) / 'silence.wav'
            with wave.open(str(sound), 'wb') as f:
                f.setparams((1, 2, 16000, 0, 'NONE', ''))
                f.writeframes(bytes(32000 * 10))
            report = decode_report(sound)
            self.assertAlmostEqual(report['seconds'], 10, places=2)
            self.assertGreaterEqual(report['silence'], 9.99)


class CatalogBoundaries(unittest.TestCase):
    link = 'https://music.apple.com/us/song/small-islands/1'
    art = 'https://coverartarchive.org/release/12345678-1234-1234-1234-1234567890ab/front-500'

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        with patch.dict(os.environ, PROXY_PORT='12345'):
            self.api = Catalog(self.base / 'cache')
        self.api.client.close()
        self.api.gateway.close()
        self.api.limits['art'].interval = 0

    def server(self, fn):
        self.api.client = httpx.Client(transport=httpx.MockTransport(fn))
        self.addCleanup(self.api.client.close)

    def response(self):
        entries = [{'i': 1, 'artist': 'Small Islands', 'title': 'North Sea', 'url': self.link,
                    'seconds': 204, 'ok': True},
                   {'i': 2, 'title': 'Other', 'url': self.link + '99', 'seconds': 204, 'ok': True}]
        return {'status': 'completed', 'model': LUNA, 'output': [
            {'type': 'web_search_call', 'status': 'completed', 'action': {'type': 'search',
             'queries': ['North Sea'], 'sources': [{'url': self.link}]}},
            {'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(entries)}]}]}

    def test_luna_must_search_and_return_an_actual_source(self):
        with patch.object(self.api, 'request', return_value=self.response()) as request:
            results, trace = self.api.luna([{'i': 1}, {'i': 2}])
            self.assertEqual(request.call_args.args, ('luna', GATEWAY))
            data = request.call_args.kwargs['json']
            self.assertFalse(data['store'])
            self.assertEqual(data['tools'], [{'type': 'web_search'}])
            self.assertEqual(data['tool_choice'], 'required')
            self.assertEqual(data['model'], 'codex/gpt-6-luna')
            self.assertEqual(trace, {'calls': 1, 'queries': 1, 'sources': 1})
            self.assertTrue(results[1]['ok'])
            self.assertFalse(results[2]['ok'])
            self.assertFalse(results[2]['url'])

    def test_no_silent_model_fallback_or_evidence_free_completion(self):
        for mutation in ({'model': 'other'}, {'status': 'incomplete'}, {'output': self.response()['output'][1:]}):
            with patch.object(self.api, 'request', return_value={**self.response(), **mutation}):
                with self.assertRaises(ValueError):
                    self.api.luna([{'i': 1}])

    def test_untrusted_artwork_never_reaches_the_network(self):
        self.server(lambda _: self.fail('outbound request'))
        for url in ['file:///tmp/a', 'http://127.0.0.1', 'https://is1.mzstatic.com.example.org/img',
                    'https://coverartarchive.org/other', 'https://user@p1.music.126.net/image',
                    'https://p1.music.126.net:8443/image']:
            self.assertEqual(self.api.artwork(url), '')
            self.assertFalse(self.api.unavailable_artwork(url))

    def test_archive_redirect_rejects_non_archive_targets(self):
        calls = []
        def reply(request):
            calls.append(request.url)
            return httpx.Response(302, headers={'location': 'https://127.0.0.1/admin'})
        self.server(reply)
        with self.assertRaisesRegex(ValueError, 'unexpected archive redirect'):
            self.api.artwork(self.art)
        self.assertEqual(len(calls), 1)
        self.assertFalse(self.api.unavailable_artwork(self.art))

    def test_archive_group_redirects_remain_bound_to_the_representative_release(self):
        mbid = 'mbid-77777777-2222-3333-4444-555555555555'
        suffix = f'{mbid}/{mbid}-100_thumb500.jpg'
        urls = [self.art.replace('/release/', '/release-group/'), 'https://archive.org/download/' + suffix,
                'https://ia999999.us.archive.org/2/items/' + suffix]
        calls = []
        def reply(request):
            calls.append(str(request.url))
            if len(calls) < 3:
                return httpx.Response(307, headers={'location': urls[len(calls)]})
            return httpx.Response(200, content=b'image test', headers={'content-type': 'image/jpeg'})
        self.server(reply)
        with patch('tags.thumbnail', return_value='e'*64):
            self.assertEqual(self.api.artwork(urls[0]), 'e'*64)
        self.assertEqual(calls, urls)

    def test_hard_missing_is_distinct_from_transient_failure(self):
        responses = iter([httpx.Response(500), httpx.Response(404)])
        self.server(lambda _: next(responses))
        with self.assertRaises(httpx.HTTPStatusError):
            self.api.artwork(self.art)
        self.assertFalse(self.api.unavailable_artwork(self.art))
        self.assertFalse(self.api.artwork(self.art))
        self.assertTrue(self.api.unavailable_artwork(self.art))
        self.assertFalse(self.api.artwork(self.art))  # cached, no third call
        with patch('catalog.time.time', return_value=time.time()+8*86400):
            self.assertFalse(self.api.unavailable_artwork(self.art))


if __name__ == '__main__':
    unittest.main()
