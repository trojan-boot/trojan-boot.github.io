/*
 * Tower's service worker: the sign-in header on media requests.
 *
 * The server authenticates a stream with an Authorization header and refuses
 * a token anywhere else — verified against a live deployment, where a
 * `<video src>` without one gets 403 and a `?token=` gets the same. A media
 * element sends its own requests and offers no way to add a header to them.
 * A service worker sits between the element and the network and can: every
 * request the page makes passes through `fetch` below, and the ones for a
 * stream go out again with the header on.
 *
 * It does nothing else. No caching, no offline page. Requests that are not
 * for a stream are not touched, and a stream request that already carries a
 * header (the music player's own fetches) is passed through as it is.
 *
 * The credentials are held in memory and sent by the page — on registration,
 * whenever the session changes, and on request when this worker has been
 * restarted and forgotten them, which browsers do without notice.
 */

const STREAM_PATH = /\/api\/media\/.+\/stream(\/|$|\?)/
/** A teaser clip's own file route — same auth requirement, same range-serving. */
const TEASER_FILE_PATH = /\/api\/media\/items\/[^/]+\/teasers\/[^/]+\/file(\/|$|\?)/
/** A `<track src>` fetches this itself with no way to add a header, same as `<video>`. */
const SUBTITLE_PATH = /\/api\/media\/items\/[^/]+\/subtitles\/\d+(\/|$|\?)/

let credentials = { token: null, profileId: null }

/*
 * Ad kill switch. Removing the ad tag from the DOM cannot unload the code it
 * already ran -- the MultiTag loader injects a SECOND-STAGE <script> (observed:
 * quge5.com -> e2ertt.com) that keeps running, carries its own MutationObserver,
 * and simply re-creates whatever the page-side guard sweeps away. Code already
 * in memory cannot be stopped, but it still has to reach the network for every
 * creative it wants to show -- and that it has to do through here.
 *
 * So while any player is on screen the page sets this flag and every request to
 * an ad host is answered with 204. Nothing to render, nothing to inject.
 */
const AD_HOSTS = /(^|\.)(quge5|e2ertt|uplcm|monetag|propellerads|profitableratecpm)\.com$/i
let adsBlocked = false

/*
 * PHASE 9.9A.2 ISOLATION (staging only). When the page tells us an isolated
 * origin, the worker attaches credentials ONLY to that origin and refuses to
 * let a credentialed media request follow a redirect -- so the Authorization /
 * X-Profile-Id header can never reach another origin. Null (production) leaves
 * every path below exactly as it was.
 */
let isolationOrigin = null
function sameIsoOrigin(u) {
  try {
    return new URL(u).origin === new URL(isolationOrigin).origin
  } catch (_e) {
    return false
  }
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  // Take over open pages straight away, so the first visit's video plays
  // without a reload.
  event.waitUntil(self.clients.claim())
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'tower:credentials') {
    credentials = event.data.credentials || { token: null, profileId: null }
  }
  if (event.data && event.data.type === 'tower:ads') {
    adsBlocked = Boolean(event.data.blocked)
  }
  if (event.data && event.data.type === 'tower:isolation') {
    isolationOrigin = event.data.allowedOrigin || null
  }
})

/** Ask an open page for the credentials; give up quietly after a moment. */
async function askAPage() {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if (pages.length === 0) return
  await new Promise((resolve) => {
    const channel = new MessageChannel()
    const timer = setTimeout(resolve, 1500)
    channel.port1.onmessage = (reply) => {
      if (reply.data && reply.data.type === 'tower:credentials') {
        credentials = reply.data.credentials || credentials
        if ('isolationOrigin' in reply.data) isolationOrigin = reply.data.isolationOrigin || null
      }
      clearTimeout(timer)
      resolve()
    }
    pages[0].postMessage({ type: 'tower:credentials?' }, [channel.port2])
  })
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  const adUrl = (() => {
    try {
      return AD_HOSTS.test(new URL(request.url).hostname)
    } catch (_e) {
      return false
    }
  })()
  // Checked before the GET filter on purpose: a tag's beacons and creative
  // fetches are not all GETs, and while a player is up none of them may pass.
  if (adsBlocked && adUrl) {
    event.respondWith(new Response(null, { status: 204, statusText: 'ad blocked during playback' }))
    return
  }
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  const path = url.pathname + url.search
  if (!STREAM_PATH.test(path) && !TEASER_FILE_PATH.test(path) && !SUBTITLE_PATH.test(path)) return
  if (request.headers.has('Authorization')) return

  // Under isolation, never attach credentials to anything but the pinned origin.
  if (isolationOrigin && !sameIsoOrigin(request.url)) {
    event.respondWith(new Response('blocked by isolation', { status: 502, statusText: 'isolation' }))
    return
  }

  event.respondWith(
    (async () => {
      if (!credentials.token) await askAPage()

      const headers = new Headers()
      // The Range header is the whole mechanism of seeking; it must survive.
      const range = request.headers.get('Range')
      if (range) headers.set('Range', range)
      headers.set('ngrok-skip-browser-warning', 'true')
      if (credentials.token) headers.set('Authorization', 'Bearer ' + credentials.token)
      if (credentials.profileId) headers.set('X-Profile-Id', credentials.profileId)

      try {
        const response = await fetch(
          new Request(request.url, {
            method: 'GET',
            headers,
            mode: 'cors',
            credentials: 'omit',
            cache: 'no-store',
            redirect: isolationOrigin ? 'manual' : 'follow',
          }),
        )
        if (
          isolationOrigin &&
          (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))
        ) {
          return new Response('redirect blocked by isolation', { status: 502, statusText: 'isolation' })
        }
        return response
      } catch (cause) {
        // A rejected promise here reaches the page as a bare network error
        // with no reason attached. A 502 with the reason in it can be read
        // in devtools, and the media element fails the same way either way.
        return new Response('Tower service worker could not reach the server: ' + (cause && cause.message), {
          status: 502,
          headers: { 'Content-Type': 'text/plain' },
        })
      }
    })(),
  )
})
