"""Receipt and privacy regression tests. All provider responses are in-process fixtures."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import wave

import httpx

import lyrics
from soniox import (ENDPOINT, MODEL, Fault, SonioxClient, SonioxStore, load,
                    trailing_tag_only)


class Remote:
    def __init__(self):
        self.calls = []
        self.lose = None
        self.reject = False
        self.file = None
        self.tx = None
        self.upload = None
        self.submission = None
        self.fail_cleanup = False
        self.failed = False

    def request(self, req):
        route = req.url.path.removeprefix('/v1/')
        op = (req.method, route)
        self.calls.append(op)
        if op == ('POST', 'files'):
            self.upload = req.read()
            self.file = dict(id='file_1', filename=self.upload.split(b'filename="')[1].split(b'"')[0].decode())
            result = self.file
        elif op == ('POST', 'transcriptions'):
            if self.reject:
                return httpx.Response(402, json={'message': 'balance depleted'})
            self.submission = json.loads(req.read())
            self.tx = dict(id='task_1', status='failed' if self.failed else 'completed', **self.submission)
            result = self.tx
        elif op == ('GET', 'transcriptions/task_1'):
            result = self.tx
        elif op == ('GET', 'transcriptions/task_1/transcript'):
            result = {'text': 'unit test', 'tokens': [{'text': 'unit test', 'start_ms': 0, 'end_ms': 1000}]}
        elif op == ('GET', 'transcriptions'):
            result = {'transcriptions': [self.tx] if self.tx else []}
        elif op == ('GET', 'files'):
            result = {'files': [self.file] if self.file else []}
        elif op == ('DELETE', 'transcriptions/task_1'):
            self.tx = None
            return httpx.Response(204)
        elif op == ('DELETE', 'files/file_1'):
            if self.fail_cleanup:
                return httpx.Response(503)
            self.file = None
            return httpx.Response(204)
        else:
            raise AssertionError(op)
        if self.lose == op:
            self.lose = None
            raise httpx.ReadTimeout('response lost')
        return httpx.Response(200, json=result)


class SonioxTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name).resolve()
        self.root = self.directory / 'audio'
        self.root.mkdir()
        self.audio = self.root / 'Private title and album.wav'
        with wave.open(str(self.audio), 'wb') as out:
            out.setparams((2, 2, 24000, 0, 'NONE', ''))
            out.writeframes(bytes(24000 * 4 * 3))
        self.track = dict(id='abcd' * 9, path=str(self.audio), size=self.audio.stat().st_size,
                          modifiedAt=int(self.audio.stat().st_mtime * 1000), durationSec=3)
        self.sha = hashlib.sha256(self.audio.read_bytes()).hexdigest()
        self.remote = Remote()
        self.client = SonioxClient(None, client=httpx.Client(base_url=ENDPOINT,
                                   transport=httpx.MockTransport(self.remote.request), trust_env=False))
        self.addCleanup(self.client.close)
        self.store = SonioxStore(self.directory, self.root, None, client=self.client)
        self.enterContext(patch('soniox.time.sleep', return_value=None))

    def test_transmits_only_anonymous_audio_and_reuses_local_cache(self):
        job = self.store.transcribe(self.track)
        self.assertEqual((job['stage'], job['ms'], job['n']), ('clean', 3000, 1))
        self.assertIsNone(self.remote.file)
        self.assertIsNone(self.remote.tx)
        self.assertEqual(self.remote.calls[-2:], [('DELETE', 'transcriptions/task_1'), ('DELETE', 'files/file_1')])
        self.assertRegex(self.remote.upload, rb'filename="c-[0-9a-f]{40}\.flac"')
        self.assertIn(b'fLaC', self.remote.upload)
        self.assertNotIn(b'Private', self.remote.upload)
        self.assertNotIn(self.track['id'].encode(), self.remote.upload)
        self.assertEqual(self.remote.submission, dict(file_id='file_1', model=MODEL,
                         client_reference_id=job['ref'], enable_language_identification=True))
        self.assertFalse(self.store.raw(self.sha).stat().st_mode & 0o077)
        self.assertFalse(self.store.receipt(self.sha).stat().st_mode & 0o077)
        calls = list(self.remote.calls)
        self.assertEqual(self.store.transcribe({**self.track, 'id': 'a' * 36}), job)
        self.assertEqual(self.remote.calls, calls)
        self.assertFalse(list(self.store.base.glob('audio-*')))

    def test_ambiguous_post_is_reconciled_before_any_retry(self):
        self.remote.lose = ('POST', 'transcriptions')
        with self.assertRaisesRegex(Fault, 'ambiguous'):
            self.store.transcribe(self.track)
        self.assertEqual(load(self.store.receipt(self.sha))['stage'], 'submitting')
        self.assertEqual(self.store.resume(self.sha)['stage'], 'clean')
        self.assertIn(('GET', 'transcriptions'), self.remote.calls)
        self.assertEqual(self.remote.calls.count(('POST', 'transcriptions')), 1)
        self.assertEqual(self.remote.calls.count(('POST', 'files')), 1)

    def test_lost_upload_response_is_resolved_even_after_rename(self):
        self.remote.lose = ('POST', 'files')
        with self.assertRaisesRegex(Fault, 'ambiguous'):
            self.store.transcribe(self.track)
        self.audio.rename(self.root / 'Other.wav')
        with self.assertRaisesRegex(Fault, 'paused'):
            self.store.resume(self.sha)
        self.assertIsNone(self.remote.file)
        self.assertNotIn(('POST', 'transcriptions'), self.remote.calls)

    def test_orphaned_cleanup_resumes_without_another_charge(self):
        self.remote.fail_cleanup = True
        with self.assertRaisesRegex(Fault, 'network'):
            self.store.transcribe(self.track)
        self.assertEqual(load(self.store.receipt(self.sha))['stage'], 'tx_deleted')
        self.assertTrue(self.store.raw(self.sha).is_file())
        self.remote.fail_cleanup = False
        self.assertEqual(self.store.resume(self.sha)['stage'], 'clean')
        self.assertEqual(self.remote.calls.count(('POST', 'transcriptions')), 1)

    def test_credit_rejection_no_second_submission(self):
        self.remote.reject = True
        with self.assertRaisesRegex(Fault, 'billing'):
            self.store.transcribe(self.track)
        self.assertEqual(self.remote.calls.count(('POST', 'transcriptions')), 1)
        with self.assertRaisesRegex(Fault, 'paused'):
            self.store.resume(self.sha)
        self.assertIsNone(self.remote.file)

    def test_failure_prevents_repeat_charges(self):
        self.remote.failed = True
        self.assertTrue(self.store.transcribe(self.track)['failed'])
        self.assertTrue(self.store.transcribe(self.track)['failed'])
        self.assertEqual(self.remote.calls.count(('POST', 'transcriptions')), 1)
        self.assertIsNone(self.remote.file)
        self.assertIsNone(self.remote.tx)

    def test_changed_outside_symlink_and_duration_mismatch_are_rejected_before_post(self):
        outside = self.directory / 'outside.wav'
        outside.write_bytes(self.audio.read_bytes())
        link = self.root / 'link.wav'
        link.symlink_to(self.audio)
        for change in [dict(size=3), dict(modifiedAt=1), dict(md5='1' * 32),
                       dict(path=str(outside)), dict(path=str(link)), dict(durationSec=65)]:
            with self.subTest(change=change), self.assertRaisesRegex(Fault, 'changed|duration_mismatch'):
                self.store.transcribe({**self.track, **change})
        self.assertEqual(self.remote.calls, [])

    def test_receipt_lock_and_permission_recheck(self):
        with self.store.lock(self.sha), self.assertRaisesRegex(Fault, 'busy'):
            self.store.transcribe(self.track)
        checks = iter([True, True, False])
        with self.assertRaisesRegex(Fault, 'paused'):
            self.store.transcribe(self.track, lambda: next(checks))
        self.assertEqual(self.remote.calls, [])

    def test_mp3_tail_warning_must_be_isolated_and_complete(self):
        report = {'seconds': 200, 'errors': 1, 'firstErrorSec': 199.91, 'format': 'mp3', 'complete': True}
        self.assertTrue(trailing_tag_only(report, 200))
        for extra in [dict(errors=10), dict(firstErrorSec=100), dict(format='flac'),
                      dict(complete=False), dict(status='damaged'), dict(seconds=185)]:
            self.assertFalse(trailing_tag_only({**report, **extra}, 200))

    def test_recovery_marker_contains_no_artist_or_credentials(self):
        with patch('lyrics.SonioxStore', return_value=self.store):
            result = lyrics.run({'key': 'synthetic', 'track': self.track}, self.root, self.directory)
            self.assertEqual(set(result), {'sha', 'md5'})
            marker = self.store.base / 'pending' / (self.track['id'] + '.json')
            self.assertEqual(load(marker), {'sha': self.sha})
            self.assertEqual(lyrics.run({'resume': self.track['id']}, self.root, self.directory), result)


if __name__ == '__main__':
    unittest.main()
