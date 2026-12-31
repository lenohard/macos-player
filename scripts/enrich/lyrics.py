"""Single-recording Soniox worker. Credentials enter only through stdin."""
import json
import os
from pathlib import Path
import re
import sys

from soniox import SonioxStore, Fault, require, private_folder, atomic, load


def run(data, root, directory):
    # Receipt-only recovery is also safe if the external music volume is absent.
    resume = data.get('resume')
    store = SonioxStore(directory, directory if resume else root, data.get('key'))
    try:
        pending = private_folder(store.base / 'pending')
        tid = resume or data['track']['id']
        require(re.fullmatch('[a-f0-9-]{36}', tid))
        marker = pending / (tid + '.json')
        if resume:
            sha = load(marker)['sha']
            try:
                job = store.resume(sha)
            except Fault as exc:
                if str(exc) == 'paused':  # no outstanding remote work
                    marker.unlink(missing_ok=True)
                raise
        else:
            track = data['track']
            require(track.get('size') and track.get('path'))
            def remember(sha):
                if marker.exists():
                    require(load(marker)['sha'] == sha, 'pending')
                atomic(marker, {'sha': sha})
            job = store.transcribe(track, on_receipt=remember)
        if job.get('failed'):
            marker.unlink(missing_ok=True)
            raise Fault('remote_failed')
        # Main removes the marker after validating the file and committing the result.
        return {'sha': job['sha'], 'md5': job['md5']}
    finally:
        store.client.close()


if __name__ == '__main__':
    os.umask(0o077)
    os.nice(10)
    try:
        result = run(json.loads(sys.stdin.readline()), Path(os.environ['CORNER_MUSIC_DIR']),
                     Path(os.environ['CORNER_ENRICH_DIR']))
    except Fault as exc:
        result = {'error': str(exc)}
    except Exception:
        result = {'error': 'failed'}
    print(json.dumps(result))
