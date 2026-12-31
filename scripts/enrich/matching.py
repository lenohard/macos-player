"""Deterministic decisions. A search hit alone never proves the identity of a recording."""
from functools import lru_cache
import re
from statistics import mean
import unicodedata
from urllib.parse import urlsplit

from rapidfuzz.fuzz import ratio
from tags import CJK, DASH, clean, file_title, hints, norm

# Only catalog pages. Never use download sites, video pages or a URL invented by a model.
SOURCES = frozenset(('musicbrainz.org', 'music.apple.com', 'www.deezer.com', 'music.163.com',
                     'open.spotify.com', 'www.shazam.com', 'music.amazon.com', 'y.qq.com',
                     'www.discogs.com', 'www.allmusic.com', 'music-tw.line.me', 'www.qobuz.com',
                     'music.douban.com', 'www.kugou.com', 'classical.music.apple.com',
                     'music.bugs.co.kr', 'www.joox.com', 's.awa.fm', 'www.kkbox.com', 'streetvoice.com'))
QUALIFIER = re.compile(r'\s*[\(（\[【][^\)）\]】]{1,120}[\)）\]】]\s*')
VARIANTS = (
    r'\blive\b|演唱会|现场版|現場版|ライブ版',
    r'\b(?:instrumental|karaoke|off vocal|backing track|minus one)\b|纯音乐|純音樂|伴奏|カラオケ',
    r'\b(?:re)?mix\b|\bremix\b|混音|リミックス',
    r'\b(?:acoustic|unplugged)\b|不插电|不插電',
    r'\b(?:demo|rehearsal)\b|样带',
    r'\b(?:sped up|slowed|nightcore|speed up)\b|加速版|降速版',
    r'\b(?:piano (?:ver|version|cover|solo)|music box|guitar cover)\b|钢琴版|八音盒|オルゴール',
    r'\b(?:cover|tribute to|originally performed by)\b|翻唱',
    r'\b(?:radio edit|extended|single edit)\b',
)
VARIANTS = [re.compile(p, re.I) for p in VARIANTS]
BAD_ALBUM = re.compile(r'(?:^\d{1,3}$|^(?:mp3|专辑|歌曲|single|album|music|网络歌曲|手机铃声|精选集|'
                       r'华语群星|未知唱片|untitled album|国外俱乐部歌曲|世界上最动听的歌超级天籁系列合集 [上下]|我的音乐|无|歌曲合集|默认|单曲|[a-z]:\\)$)', re.I)
COLLECTION = re.compile(r'\bbest of\b|greatest hits|playlist|compilation|(?:19|20)\d\d hits|essential '
                        r'collection|love songs|top \d+|精选|合辑|群星|试音碟', re.I)
NATURE = re.compile(r'自然声|自然聲|环境音|環境音|鸟鸣|鳥鳴|白噪|自然音|鸣虫|natural sounds|nature sounds|'
                    r'echoes of nature|field recording|ocean waves|rain sounds|birdsong', re.I)


@lru_cache(65000)
def key(text):
    # Remove Latin accents for comparison only. Preserve Japanese kana voicing.
    return ''.join(c for c in unicodedata.normalize('NFKD', norm(text))
                   if not 0x300 <= ord(c) <= 0x36f)


@lru_cache(32000)
def variations(text):
    return frozenset(i for i, regex in enumerate(VARIANTS) if regex.search(text))


@lru_cache(65000)
def basic(text):
    return key(QUALIFIER.sub(' ', re.sub(r'\s+(?:feat\.?|ft\.?|featuring)\s+.*$', '', text, flags=re.I)))


def similar(a, b):
    return bool(a and b and (a == b or min(len(a), len(b)) >= 7 and ratio(a, b) >= 92))


def performer_match(a, b):
    if similar(key(a), key(b)) or (basic(a) and basic(a) == basic(b)):
        return True
    parts = re.compile(r'\s*(?:[/、;&；，,]| feat\.? | ft\.? | featuring | and | × )\s*', re.I)
    return any(similar(key(x), key(y)) for x in parts.split(a)[:4] for y in parts.split(b)[:4]
               if len(key(x)) >= 2 or len(key(y)) >= 2)


def album_name(raw, name):
    value = clean(raw, name, 'album')
    if re.search(r'的单曲列表$|^最新热歌慢摇\d|^未知唱片集|新歌速递|^Sharemusikk Pack Vol\.', value, re.I):
        return ''
    return '' if BAD_ALBUM.search(value) or len(value) == 1 and '\x80' <= value <= '\xff' else value


def catalog_page(provider, row):
    if provider == 'luna':
        try:
            url = urlsplit(row['url'])
            if (url.scheme == 'https' and url.netloc in SOURCES and len(url.path) > 1
                    and not re.search(r'/search[/?]|/search$', url.path)):
                return row['url']
        except (TypeError, ValueError, KeyError):
            pass
        return ''
    root = {'fingerprint': 'https://musicbrainz.org/recording/', 'deezer': 'https://www.deezer.com/track/',
            'netease': 'https://music.163.com/song?id=', 'ncm': 'https://music.163.com/song?id=', 'apple': 'https://music.apple.com/'
            + row.get('country', 'us').lower() + '/song/'}
    return root[provider] + str(row['id'])


def catalog_origin(match):
    if match['provider'] == 'luna':
        # Search can lead to a catalog already queried directly.
        host = urlsplit(match['row'].get('url', '')).hostname
        return {'music.apple.com': 'apple', 'classical.music.apple.com': 'apple',
                'music.163.com': 'ncm', 'www.deezer.com': 'deezer'}.get(host, 'luna')
    return 'ncm' if match['provider'] == 'netease' else match['provider']


def from_luna(data):
    if not data or not data.get('ok') or not catalog_page('luna', data):
        return []
    return [dict(data, artists=[data.get('artist') or ''], duration=data.get('seconds'))]


def split_names(name):
    parts = DASH.split(name)
    if len(parts) == 1 and name.count('-') == 1:
        parts = [v.strip() for v in name.split('-')]
    return [s for s in parts if s]


def baseline(track, tags, known_artists=None):
    name = file_title(track['path'])
    title, artist, _ = hints(name, tags)
    album = album_name(tags.get('album'), name)
    parts = split_names(name)
    # Numeric download IDs supply no evidence against a readable embedded title.
    if re.fullmatch(r'\d{7,}', name) and title and not title.isdecimal():
        return name, title, artist, album
    # A tag copied from a different file or a damaged ID3 frame is weak evidence.
    agrees = bool(title and (key(title) in key(name) or key(name) in key(title) or
                             any(similar(basic(title), basic(p)) for p in parts)))
    if not agrees:
        title = ''
        if artist and key(artist) not in key(name) and tags.get('title') and clean(tags['title'], name):
            artist = album = ''
    if len(parts) > 2 and known_artists and not artist and key(parts[-1]) in known_artists:
        artist = clean(parts[-1], name, 'artist')
        title = title or clean(' - '.join(parts[:-1]), name)
    if len(parts) == 2:
        for song, performer in (parts, parts[::-1]):
            if (artist and key(performer) == key(artist) or
                    not artist and known_artists and key(performer) in known_artists
                    and key(song) not in known_artists and len(key(performer)) >= 2):
                if not re.match(r'^[（(\[【]', song):
                    title = clean(song, name) or title
                    artist = artist or clean(performer, name, 'artist')
                    break
    if len(parts) == 2 and re.fullmatch(r'[（(【\[].+[）)】\]]', parts[1]) and not variations(parts[1]):
        # Trailing translation or soundtrack note is not a performer credit.
        title = title or clean(parts[0], name)
    if not title and len(parts) == 1:
        title = clean(name)
    if title and key(title) == key(artist) and len(parts) == 2 and key(title) != key(name):
        title = ''
    return name, title, artist, album


class Matcher:
    def __init__(self, track, tags, words=(), known_artists=None):
        self.name, self.title, self.artist, self.album = baseline(track, tags, known_artists)
        self.title_key = key(self.title)
        self.name_key = key(self.name)
        self.parts = split_names(self.name)
        self.options = list(dict.fromkeys(s for s in [self.title, self.name, *self.parts] if s))
        self.duration = tags.get('durationSec') or track.get('durationSec') or 0
        self.size = track.get('size') or 0
        self.words = [key(w) for w in words if len(w) <= 90 and len(key(w)) >= 2]
        self.existing_artist = track.get('artist')
        self.artist = self.existing_artist or self.artist
        self.album = track.get('album') or self.album
        self.tags = tags
        embedded = clean(tags.get('title'), self.name)
        self.inconsistent_tags = bool(embedded and key(embedded) and self.name_key and
                                      key(embedded) not in self.name_key and self.name_key not in key(embedded)
                                      and not any(similar(basic(embedded), basic(p)) for p in self.parts))
        self.variant = variations(self.title or self.name)
        self.matches = []

    def printed(self, text):
        k = key(text)
        if len(k) < (2 if CJK.search(text) else 4):
            return False
        return any(k == w or (len(k) >= 5 and k in w) or similar(k, w) for w in self.words)

    def consider(self, provider, records):
        for row in records:
            title = clean(row.get('title'), self.name)
            artists = [clean(a, self.name, 'artist') for a in row.get('artists', [])]
            artist = ' / '.join(a for a in artists if a)
            if not artist or not title or not key(title) or not key(artist):
                continue
            # Compare whole titles or exact components, not a substring like Love in Love Story.
            tk = key(title)
            ak = key(artist)
            title_options = [title, *(row.get('alias') or [])]
            exact = any(key(t) == key(s) for s in self.options for t in title_options)
            paired = (tk + ak == self.name_key or ak + tk == self.name_key or
                      len(self.parts) > 1 and any(key(p) == ak for p in self.parts) and
                      any(similar(tk, key(p)) for p in self.parts if key(p) != ak))
            # Extra guest credits need not appear in the local filename.
            if not paired and len(self.parts) > 1 and basic(title):
                paired = any(performer_match(p, artist) and any(
                    basic(s) == basic(title) for s in self.parts if s != p) for p in self.parts)
            direct = any(similar(tk, key(s)) for s in self.options)
            same_base = bool(basic(title)) and any(basic(title) == basic(s) for s in self.options)
            if not (exact or direct or paired or same_base or any(similar(basic(title), basic(s)) for s in self.options)):
                continue
            if self.artist and self.title and self.title_key != self.name_key and tk == key(self.artist) and not paired:
                continue
            if self.variant != variations(title):
                continue
            delta = abs(row['duration'] - self.duration) if row.get('duration') and self.duration else None
            if delta is not None and delta > (6 if provider == 'fingerprint' else 4.5):
                continue
            named = bool(self.artist and performer_match(self.artist, artist))
            if provider == 'luna' and not self.artist:
                # A separately validated fingerprint can anchor a missing release, too.
                named = any(m['provider'] == 'fingerprint' and m['row']['score'] >= .90
                            and m['exact'] and performer_match(m['artist'], artist)
                            and basic(title) == basic(m['title']) for m in self.matches)
            artwork = row.get('artworkMatch') is True
            # Public catalogs sometimes include the byte count for each encoding.
            # Equal size alone is weak on constant-bitrate tracks.
            sized = (provider == 'ncm' and exact and len(tk) >= 2 and self.size >= 131072
                     and delta is not None and delta <= .04 and self.size in (row.get('sizes') or {}).values())
            credit = artwork or paired or named or self.printed(artist) or any(self.printed(a) for a in artists)
            if self.artist and not named and not paired:
                continue
            album = album_name(row.get('album'), self.name)
            albums = [album_name(x, self.name) for x in row.get('albums', [])]
            if albums and not album:
                printed = [val for val in albums if val and self.printed(val)]
                originals = {g['title'] for g in row.get('groups', [])
                             if g['type'] == 'Album' and not COLLECTION.search(g['title'])
                             and (g['soundtrack'] or any(performer_match(artist, a) for a in g['artists']))}
                if printed:
                    album = printed[0]
                elif len(originals) == 1 and row.get('score', 0) >= .9 and (credit or exact):
                    album = album_name(next(iter(originals)), self.name)
                elif len(albums) == 1 and not COLLECTION.search(albums[0]):
                    album = albums[0]
            album_agrees = bool(album and self.album and similar(key(album), key(self.album)))
            album_printed = bool(album and self.printed(album))
            if not (exact or paired or credit or (same_base and provider == 'fingerprint')):
                continue
            if provider == 'fingerprint':
                # AcoustID has erroneous associations, even when a score is above 0.99.
                if row['score'] < .82 or (delta is None and not (exact and credit)):
                    continue
                if not credit:
                    if row['score'] < .9 or delta is None or delta > 4:
                        continue
                    if not exact and not (same_base and len(basic(title)) >= 3 and row['score'] >= .95 and delta <= 2):
                        continue
                if len(tk) < 2 and not credit:
                    continue
            elif provider == 'luna':
                if not credit and not album_printed and not album_agrees:
                    # Retain this only for independent catalog corroboration in choose().
                    if not (exact and len(tk) >= 4 and delta is not None and delta <= 1.5):
                        continue
                if not exact and not paired and (delta is None or delta > 3):
                    continue
                if delta is None and (not paired and not named or self.duration < 60 or self.duration > 600):
                    continue
            else:
                if delta is None:
                    continue
                if not credit and not (album_agrees or album_printed):
                    # Needs another independent source. Resolve this in choose().
                    if delta > 1.65 or not exact or len(tk) < 2:
                        continue
                if not exact and not paired and delta > 2.5:
                    continue
            points = (60 if provider == 'fingerprint' else 0) + 30 * named + 35 * paired + 25 * credit
            points += 80 * artwork + 40 * album_agrees + 40 * album_printed + 10 * exact + (6 - delta if delta is not None else 0)
            points += 36 * sized
            points += 3 * bool(album) - 9 * bool(COLLECTION.search(album))
            self.matches.append(dict(provider=provider, title=title, artist=artist, album=album,
                                     delta=delta, points=points, credit=credit or album_agrees or album_printed,
                                     paired=paired, exact=exact, sized=sized, row=row))

    def choose(self):
        ordered = sorted(self.matches, key=lambda r: -r['points'])
        for match in ordered:
            others = [r for r in ordered if catalog_origin(r) != catalog_origin(match)
                      and performer_match(r['artist'], match['artist']) and similar(key(r['title']), key(match['title']))]
            unique_size = match['sized'] and not any(r['sized'] and
                not performer_match(r['artist'], match['artist']) for r in ordered)
            if not match['credit'] and match['provider'] != 'fingerprint' and not others and not unique_size:
                continue
            rivals = [r for r in ordered if not performer_match(r['artist'], match['artist'])
                      and r['points'] >= match['points'] - 8]
            if rivals and not match['credit'] and (not others or any(r['credit'] for r in rivals)):
                continue
            return match
        return None

    def result(self):
        result = {k: value for k, value in (('title', self.title), ('artist', self.artist), ('album', self.album),
                  ('durationSec', self.duration), ('coverKey', self.tags.get('coverKey')),
                  ('lyrics', self.tags.get('lyrics'))) if value}
        if self.artist or self.album or self.tags.get('coverKey') or self.tags.get('lyrics'):
            result['source'] = 'tags'
        match = self.choose()
        if not match:
            return result
        provider = match['provider']
        alternatives = sorted((r for r in self.matches if performer_match(r['artist'], match['artist'])
                               and similar(basic(r['title']), basic(match['title']))
                               and variations(r['title']) == variations(match['title'])), key=lambda x: -x['points'])
        if (match['paired'] or not self.title or (self.title_key == self.name_key and len(self.parts) > 1)
                or re.fullmatch(r'\d{7,}', self.title) and not match['title'].isdecimal()):
            result['title'] = match['title']
        # Some exporters swapped TIT2 and TPE1. When a catalog and the
        # two filename components agree, avoid copying the title into both
        # fields. Preserve deliberate, already saved credits and real eponyms.
        reversed_credit = (match['paired'] and not self.existing_artist and
                           key(self.artist) == key(match['title']) != key(match['artist']))
        result['artist'] = match['artist'] if reversed_credit else self.artist or match['artist']
        if reversed_credit:
            # Keep featured performers when the source credits only the lead.
            for part in self.parts:
                if key(part) != key(match['title']) and performer_match(part, match['artist']):
                    result['artist'] = clean(part, self.name, 'artist') or match['artist']
                    break
        result['source'] = provider if provider in ('fingerprint', 'luna') else 'catalog'
        result['url'] = catalog_page(provider, match['row'])
        if self.inconsistent_tags and self.tags.get('artist') and not performer_match(
                clean(self.tags['artist'], self.name, 'artist'), match['artist']) and match['album'] and (
                self.tags.get('album') and not same_album(match['album'], self.tags['album'])):
            # A copied block of tags can include another artist's artwork and lyrics.
            if not match['row'].get('artworkMatch'):
                result.pop('coverKey', None)
                result.pop('lyrics', None)
        if not self.album:
            for r in alternatives:
                if r['album'] and not COLLECTION.search(r['album']):
                    result['album'] = r['album']
                    break
        for r in alternatives:
            if not r['album'] or not result.get('album') or not same_album(result['album'], r['album']):
                continue
            if r['row'].get('cover'):
                result['coverUrl'] = r['row']['cover']
                break
        if not result.get('coverUrl') and not result.get('coverKey') and result.get('album'):
            groups = {g['id'] for r in alternatives if r['provider'] == 'fingerprint'
                      for g in r['row'].get('groups', []) if same_album(result['album'], g['title'])}
            if len(groups) == 1:
                result['coverUrl'] = 'https://coverartarchive.org/release-group/' + groups.pop() + '/front-500'
        result['evidence'] = {'catalog': provider, 'durationDelta': round(match['delta'], 2) if match['delta'] is not None else None,
                              'artistMatch': match['credit'], 'titleMatch': match['exact'],
                              'paired': match['paired'], 'fingerprintScore': match['row'].get('score')}
        if match['row'].get('artworkMatch'):
            result['evidence']['artworkMatch'] = True
        if match['sized']:
            result['evidence']['catalogSize'] = True
        return result


def analyze_kind(scores, result, events=None, stems=None, phrases=0, web_kind=None, native=None):
    """Treat narration, field recordings and conflicting evidence as unresolved."""
    result['kind'] = 'unknown'
    result.setdefault('evidence', {}).pop('classification', None)
    result['sampleCount'] = 0
    evidence = result.setdefault('evidence', {})
    if not scores or len(scores) != 2 or not all(scores) or len(scores[0]) != len(scores[1]):
        evidence['classification'] = 'unreadable'
        return
    count = len(scores[0])
    result['sampleCount'] = count
    a, b = map(mean, scores)
    avg = (a+b)/2
    both = sum(x > .75 and y > .75 for x, y in zip(*scores))
    peak = max(min(x, y) for x, y in zip(*scores))
    evidence.update(audio=[round(a, 3), round(b, 3)], jointVoice=both, phrases=min(phrases, 10))
    result['kindSource'] = 'audio'
    if count < 3:
        evidence['classification'] = 'short'
        return
    label = ' '.join(result.get(k, '') for k in ('title', 'artist', 'album'))
    title_variants = variations(result.get('title', ''))
    # A piano version can retain the lead singer. Only explicit backing tracks get a veto.
    instrumental_name = 1 in title_variants
    nature_name = bool(NATURE.search(label))
    native_song = native_instrumental = False
    if native:
        singing, talking, music, nature, instruments = [mean(native[k]) for k in
                                                        ('sing', 'speech', 'music', 'nature', 'instrument')]
        strong = sum(x > .35 for x in native['sing'])
        peak_singing = max(native['sing'])
        evidence['soundAnalysis'] = [round(x, 3) for x in
                                     (singing, talking, music, nature, instruments, peak_singing)]
        if nature > .38 and music < .32 and singing < .09:
            evidence['classification'] = 'nature'
            return
        if talking > .5 and music < .38 and singing < .12:
            evidence['classification'] = 'speech'
            return
        native_song = singing >= .23 and strong >= 3 and music > .43
        native_instrumental = (singing < .055 and peak_singing < .24 and talking < .055
                               and music > .62 and instruments > .22)
    if events:
        speech = events['talk'][0]
        music = events['music'][0]
        nature = events['nature'][0]
        evidence['event'] = [round(v, 3) for v in (speech, music, nature)]
        # Spoken books and movie dialogue can have nearly continuous background
        # music. Require both detectors and little singing before holding a long
        # recording for review. Duration alone also describes live sets.
        narrated = (native and (result.get('durationSec') or 0) >= 15 * 60
                    and talking > .44 and singing < .115 and speech > .30)
        if (speech > .45 and music < .3) or narrated:
            evidence['classification'] = 'speech'
            return
        if (nature > .26 and music < .36) or (nature_name and music < .26 and nature > .05):
            evidence['classification'] = 'nature'
            return
    if nature_name and not events:
        evidence['classification'] = 'conflict'
        return
    levels = (stems or {}).get('db', [])
    active = sum(g > -13 for g in levels)
    silent = len(levels) >= 2 and max(levels) < -19
    absent = len(levels) >= 2 and max(levels) < -14 and mean(levels) < -29
    sung = spoken = 0
    if levels:
        sung = stems['events']['sing'][0]
        spoken = stems['events']['talk'][0]
        evidence['separation'] = [active, len(levels), round(max(levels), 1), round(sung, 2), round(spoken, 2)]
    if result.get('lyrics') and not instrumental_name and (avg >= .35 or both >= 2) and not silent:
        result.update(kind='song', kindSource='audio-lyrics')
    elif (instrumental_name or web_kind == 'instrumental' or 6 in title_variants) and (
            avg < .50 and both <= 2 and phrases < 2 and not native_song):
        result.update(kind='instrumental', kindSource='audio-web' if web_kind == 'instrumental' else 'audio')
    elif instrumental_name and (both > 2 or phrases >= 2 or native_song):
        evidence['classification'] = 'conflict'
    elif silent or absent:
        if (avg < .59 and both <= 4 or native_instrumental and avg < .69 and both <= 2) and (
                phrases < 2 and not native_song):
            result['kind'] = 'instrumental'
    elif native_song and avg >= .27 and (both >= 2 or active >= 2 or talking > .05 or phrases >= 2):
        result['kind'] = 'song'
    elif native_instrumental and avg < .48 and both <= 1 and active < 2 and not phrases:
        result['kind'] = 'instrumental'
    elif native_instrumental and avg < .66 and both <= 4 and active < 2 and not phrases:
        evidence['classification'] = 'conflict'
    elif avg >= .48 and both >= 3 or avg >= .62 and both >= 2:
        result['kind'] = 'song'
    elif phrases >= 2 and (avg >= .31 or both >= 2 or active >= 2):
        result.update(kind='song', kindSource='audio-transcript')
    elif web_kind == 'song' and (both >= 1 or avg > .39 or active >= 2) and not absent:
        result.update(kind='song', kindSource='audio-web')
    elif active >= 2 and (spoken > .05 or phrases > 0 or both >= 2) and sung + spoken > .055 and avg > .29:
        result['kind'] = 'song'
    elif active >= 2 and sung > .09 and avg > .40 and both >= 1 and min(a, b) > .25:
        result['kind'] = 'song'
    elif avg < .235 and both == 0 and peak < .65 and max(a, b) <= .39 and not active and not phrases and not native_song:
        result['kind'] = 'instrumental'
    elif levels and active == 0 and avg < .34 and both == 0 and sung + spoken < .065 and not phrases and not native_song:
        result['kind'] = 'instrumental'
    if result['kind'] == 'unknown':
        evidence.setdefault('classification', 'conflict')



def album_query(info):
    name, performer = info.get('album') or '', info.get('artist') or ''
    if not (name and performer and len(name) <= 130 and len(performer) < 90):
        return ''
    return ' '.join((name + ' ' + re.split(r'[/、;；]', performer)[0]).split())[:160]


def same_album(a, b):
    # Allow equivalent store suffixes, never collapse a live or remastered release into another.
    strip = lambda s: key(re.sub(r'\s*[-–] (?:single|EP)$', '', s, flags=re.I))
    return bool(a and b and (key(a) == key(b) or strip(a) == strip(b)))


def add_album_cover(info, albums):
    if info.get('coverKey') or info.get('coverUrl') or not info.get('artist') or not info.get('album'):
        return
    def soundtrack_name(s):
        return key(re.sub(r'\s*[（(](?:Original (?:Motion Picture |Film |Television )?'
                          r'(?:Soundtrack|Score)|电影原声带|電影原聲帶)[)）]\s*$', '', s, flags=re.I))
    wanted = soundtrack_name(info['album'])
    for a in albums:
        if (a.get('cover') and (same_album(a['album'], info['album']) or
                (len(wanted) >= 5 and wanted == soundtrack_name(a['album']))) and
                performer_match(info['artist'], a['artist'])):
            info['coverUrl'] = a['cover']
            info.setdefault('evidence', {})['albumArtwork'] = True
            return
