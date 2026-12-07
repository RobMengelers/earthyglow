// One-time sign-in for the YouTube APIs (Data + Analytics).
//
// Needs an OAuth client of type "Desktop app" from the earthyglow-seo Google
// Cloud project, downloaded to ~/.config/earthyglow/youtube-client.json.
//   node scripts/youtube-auth.mjs
// Opens the Google sign-in in the browser, catches the answer on a local port
// and stores the refresh token in ~/.config/earthyglow/youtube-token.json
// (outside the repo, readable only by you). Then prints which channel it got.
//
// Env overrides: YOUTUBE_CLIENT_FILE, YOUTUBE_TOKEN_FILE.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DIR = join(homedir(), '.config/earthyglow')
const CLIENT_FILE = process.env.YOUTUBE_CLIENT_FILE ?? join(DIR, 'youtube-client.json')
const TOKEN_FILE = process.env.YOUTUBE_TOKEN_FILE ?? join(DIR, 'youtube-token.json')
const SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
]

const raw = JSON.parse(await readFile(CLIENT_FILE, 'utf8'))
const client = raw.installed ?? raw.web
if (!client?.client_id) throw new Error(`${CLIENT_FILE} is not an OAuth client file`)

const state = randomBytes(16).toString('hex')

const code = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/') {
      res.writeHead(404).end()
      return
    }
    const error = url.searchParams.get('error')
    const got = url.searchParams.get('code')
    const ok = !error && got && url.searchParams.get('state') === state
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' })
    res.end(ok ? '<p>Signed in. You can close this tab.</p>' : `<p>Sign-in failed: ${error ?? 'state mismatch'}</p>`)
    server.close()
    if (ok) resolve(got)
    else reject(new Error(`Sign-in failed: ${error ?? 'state mismatch'}`))
  })
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    const redirect = `http://127.0.0.1:${port}`
    server.redirectUri = redirect
    const auth = new URL(client.auth_uri ?? 'https://accounts.google.com/o/oauth2/v2/auth')
    auth.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
    }).toString()
    console.log(`Opening the Google sign-in. If no browser opens, visit:\n${auth}\n`)
    execFile('open', [auth.toString()], () => {})
  })
  globalThis.__server = server
})

const redirectUri = globalThis.__server.redirectUri
const tokenRes = await fetch(client.token_uri ?? 'https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    code,
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  }),
})
const token = await tokenRes.json()
if (!tokenRes.ok || !token.refresh_token) {
  throw new Error(`Token exchange failed: ${tokenRes.status} ${JSON.stringify(token)}`)
}

await writeFile(
  TOKEN_FILE,
  JSON.stringify({ refresh_token: token.refresh_token, scope: token.scope, created: new Date().toISOString() }, null, 2),
  { mode: 0o600 },
)

const channels = await (
  await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', {
    headers: { authorization: `Bearer ${token.access_token}` },
  })
).json()
for (const ch of channels.items ?? []) {
  console.log(`Signed in to channel: ${ch.snippet.title} (${ch.id}), ${ch.statistics.videoCount} videos, ${ch.statistics.subscriberCount ?? 'hidden'} subscribers`)
}
if (!channels.items?.length) console.log('Signed in, but this account has no YouTube channel. Pick the EarthyGlow channel at sign-in.')
console.log(`Token saved to ${TOKEN_FILE}`)
