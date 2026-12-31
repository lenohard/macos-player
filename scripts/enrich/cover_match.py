"""Corroborate an ambiguous catalog hit with the user's own cover, entirely on device."""
from functools import lru_cache
from pathlib import Path
import re

from matching import basic, key, variations


@lru_cache(10000)
def signature(path):
    # Only the bounded JPEG derivatives produced by tags.thumbnail are inspected.
    from PIL import Image
    import numpy as np
    from scipy.fft import dctn
    with Image.open(path) as image:
        if image.width > 600 or image.height > 600 or image.format != 'JPEG':
            return None
        image = image.convert('RGB').resize((32, 32), Image.Resampling.LANCZOS)
        gray = np.asarray(image.convert('L'), dtype='float32')
        if gray.std() < 12:
            return None  # Empty/placeholder artwork cannot prove identity.
        low = dctn(gray, norm='ortho')[:8, :8].ravel()[1:]
        fingerprint = low > np.median(low)
        colors = np.asarray(image.resize((8, 8), Image.Resampling.BOX), dtype='float32')
        return fingerprint, colors


def same_image(directory: Path, a, b):
    import numpy as np
    if not all(isinstance(k, str) and re.fullmatch('[a-f0-9]{64}', k) for k in (a, b)):
        return False
    try:
        first, second = [signature(directory / (k + '.jpg')) for k in (a, b)]
    except (OSError, ValueError):
        return False
    return bool(first and second and np.count_nonzero(first[0] ^ second[0]) <= 7
                and np.abs(first[1] - second[1]).mean() < 16)


def comparable(matcher, rows, limit=2):
    """Only inspect close, same-version tracks. A shared cover alone is never a match."""
    if not matcher.duration or not matcher.tags.get('coverKey'):
        return []
    names = {key(x) for x in matcher.options} - {''}
    short = {basic(x) for x in matcher.options} - {''}
    ranked = {}
    for r in rows:
        if not r.get('cover') or not r.get('duration') or not r.get('title'):
            continue
        delta = abs(matcher.duration - r['duration'])
        if delta > 3 or variations(r['title']) != matcher.variant:
            continue
        if key(r['title']) not in names and basic(r['title']) not in short:
            continue
        ranked.setdefault(r['cover'], (delta, r))
    return [v[1] for v in sorted(ranked.values(), key=lambda v: v[0])[:limit]]
