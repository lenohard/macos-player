import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

// Exercise the exported lookup paths with local provider responses, no services or files.
// Run: node --experimental-transform-types --test src/main/musicbrainz-ranking.test.mjs

test('fingerprint uses score; text uses score or provider relevance order when unscored', async t => {
  const original = https.get
  t.after(() => { https.get = original; syncBuiltinESMExports() })
  const makeResult = (id, score, length) => ({ id, title: id, score, length })
  https.get = (input, _options, callback) => {
    const request = new EventEmitter()
    request.destroy = () => {}
    const url = new URL(input)
    const recorded = url.pathname.split('/').at(-1)
    let body
    if (recorded) body = makeResult(recorded, null, 200000)
    else if (url.searchParams.get('query').includes('Unscored')) {
      body = { recordings: [makeResult('relevant', null, 560000), makeResult('same-length', null, 200000)] }
    } else {
      body = { recordings: [makeResult('same-length', 97, 200000), makeResult('higher-score', 98, 560000)] }
    }
    queueMicrotask(() => {
      const response = new EventEmitter()
      response.statusCode = 200
      callback(response)
      response.emit('data', Buffer.from(JSON.stringify(body)))
      response.emit('end')
    })
    return request
  }
  syncBuiltinESMExports()
  const { lookupMatchingRecordings, lookupMusicBrainz } = await import('./musicbrainz.ts')
  const ids = result => result.candidates.map(candidate => candidate.id)
  assert.deepEqual(ids(await lookupMatchingRecordings([{ id: 'weaker', score: 63 }, { id: 'stronger', score: 92 }])), ['stronger', 'weaker'])
  assert.deepEqual(ids(await lookupMusicBrainz('Scored', null, 200)), ['higher-score', 'same-length'])
  assert.deepEqual(ids(await lookupMusicBrainz('Unscored', null, 200)), ['relevant', 'same-length'])
})
