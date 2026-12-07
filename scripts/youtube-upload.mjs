// Uploads one video to the EarthyGlow YouTube channel, private and scheduled.
//
//   node scripts/youtube-upload.mjs <video.json>
//
// The JSON describes the video:
//   {
//     "file": "/Users/…/Youtube/Christmas/clip.mp4",
//     "title": "…",                 // max 100 characters
//     "description": "…",
//     "tags": ["candles", "…"],
//     "publishAt": "2026-12-07T18:00:00+01:00",  // omit to keep it private
//     "language": "en",             // optional, default en
//     "categoryId": "26",           // optional, default Howto & Style
//     "playlistId": "PL…"           // optional
//   }
//
// Uses the sign-in from scripts/youtube-auth.mjs. Prints the video id and the
// status YouTube reports afterwards, so a locked-private upload is visible.

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DIR = join(homedir(), '.config/earthyglow')
const spec = JSON.parse(await readFile(process.argv[2], 'utf8'))
if (!spec.file || !spec.title) throw new Error('file and title are required')
if (spec.title.length > 100) throw new Error(`Title is ${spec.title.length} characters; YouTube allows 100`)
if (/[<>]/.test(spec.title + (spec.description ?? ''))) throw new Error('YouTube rejects < and > in titles and descriptions')

const client = JSON.parse(await readFile(join(DIR, 'youtube-client.json'), 'utf8')).installed
const { refresh_token } = JSON.parse(await readFile(join(DIR, 'youtube-token.json'), 'utf8'))
const tokenRes = await fetch(client.token_uri, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token,
    grant_type: 'refresh_token',
  }),
})
if (!tokenRes.ok) throw new Error(`Token refresh failed: ${await tokenRes.text()}`)
const { access_token } = await tokenRes.json()
const auth = { authorization: `Bearer ${access_token}` }

const language = spec.language ?? 'en'
const metadata = {
  snippet: {
    title: spec.title,
    description: spec.description ?? '',
    tags: spec.tags ?? [],
    categoryId: spec.categoryId ?? '26',
    defaultLanguage: language,
    defaultAudioLanguage: language,
  },
  status: {
    privacyStatus: 'private',
    ...(spec.publishAt ? { publishAt: new Date(spec.publishAt).toISOString() } : {}),
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: false,
  },
}

const { size } = await stat(spec.file)
const start = await fetch(
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
  {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': 'video/mp4',
      'x-upload-content-length': String(size),
    },
    body: JSON.stringify(metadata),
  },
)
if (!start.ok) throw new Error(`Upload start failed: ${start.status} ${await start.text()}`)
const uploadUrl = start.headers.get('location')

const put = await fetch(uploadUrl, {
  method: 'PUT',
  headers: { ...auth, 'content-type': 'video/mp4', 'content-length': String(size) },
  body: await readFile(spec.file),
})
const video = await put.json()
if (!put.ok) throw new Error(`Upload failed: ${put.status} ${JSON.stringify(video)}`)
console.log(`Uploaded: https://youtube.com/shorts/${video.id}`)

if (spec.playlistId) {
  const pl = await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      snippet: { playlistId: spec.playlistId, resourceId: { kind: 'youtube#video', videoId: video.id } },
    }),
  })
  console.log(pl.ok ? 'Added to playlist' : `Playlist add failed: ${await pl.text()}`)
}

const check = await (
  await fetch(`https://www.googleapis.com/youtube/v3/videos?part=status&id=${video.id}`, { headers: auth })
).json()
console.log('Status:', JSON.stringify(check.items?.[0]?.status ?? check))
