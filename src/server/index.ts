import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { context, createServer, getServerPort, reddit, redis, settings } from '@devvit/web/server'
import type { TaskRequest, TaskResponse } from '@devvit/web/server'
import type { MenuItemRequest, UiResponse } from '@devvit/web/shared'

const PAYLOAD_URL = 'https://www.galaxymovies.app/api/reddit-payload'
const LAST_POST_KEY = 'galaxymovies:last-broadcast-key'
const LAST_DEPARTURES_KEY = 'galaxymovies:last-departures-key'
const LAST_ADHOC_KEY = 'galaxymovies:last-adhoc-key'

type BroadcastKind = 'weekly' | 'leaving'

interface BroadcastPayload {
  title: string
  text: string
  url: string
  key: string
}

interface BroadcastResult {
  status: 'posted' | 'skipped' | 'failed'
  detail?: string
}

interface SubSettings {
  providers?: string[] | string
  post_day?: string
}

async function runBroadcast(manual = false, kind: BroadcastKind = 'weekly'): Promise<BroadcastResult> {
  const sub = await settings.getAll<SubSettings>().catch(() => ({}) as SubSettings)
  const postDay = String(sub.post_day ?? '1')
  if (kind === 'weekly' && !manual && String(new Date().getUTCDay()) !== postDay) {
    return { status: 'skipped', detail: 'not the configured post day' }
  }

  const raw = sub.providers
  const providers = Array.isArray(raw) ? raw : typeof raw === 'string' && raw ? [raw] : []
  const params = new URLSearchParams()
  if (providers.length) params.set('providers', providers.join(','))
  if (kind !== 'weekly') params.set('kind', kind)
  const query = params.toString()
  const resp = await fetch(query ? `${PAYLOAD_URL}?${query}` : PAYLOAD_URL).catch(() => null)
  if (!resp?.ok) return { status: 'failed', detail: `payload fetch ${resp?.status ?? 'network'}` }

  const payload = (await resp.json().catch(() => null)) as BroadcastPayload | null
  if (!payload?.title || !payload.text || !payload.key) {
    return { status: 'failed', detail: 'malformed payload' }
  }

  const dedupeKey = kind === 'leaving' ? LAST_DEPARTURES_KEY : LAST_POST_KEY
  if ((await redis.get(dedupeKey).catch(() => null)) === payload.key) {
    return { status: 'skipped', detail: `already posted this ${kind === 'leaving' ? 'month' : 'week'}` }
  }

  const subredditName = context.subredditName ?? 'galaxymovies'
  try {
    await reddit.submitPost({ subredditName, title: payload.title, text: payload.text })
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : 'submit failed' }
  }

  await redis.set(dedupeKey, payload.key).catch(() => {})
  return { status: 'posted' }
}

// Ad-hoc posts stashed by galaxymovies.app/api/cron/social-post (engagement
// prompts + manual one-offs). The app exposes them at ?kind=adhoc; we poll
// hourly and post anything whose key we haven't seen.
async function runAdhocCheck(): Promise<BroadcastResult> {
  const resp = await fetch(`${PAYLOAD_URL}?kind=adhoc`).catch(() => null)
  if (resp?.status === 404) return { status: 'skipped', detail: 'nothing new' }
  if (!resp?.ok) return { status: 'failed', detail: `adhoc fetch ${resp?.status ?? 'network'}` }

  const payload = (await resp.json().catch(() => null)) as BroadcastPayload | null
  if (!payload?.title || !payload.text || !payload.key) {
    return { status: 'failed', detail: 'malformed adhoc payload' }
  }
  if ((await redis.get(LAST_ADHOC_KEY).catch(() => null)) === payload.key) {
    return { status: 'skipped', detail: 'already posted' }
  }

  const subredditName = context.subredditName ?? 'galaxymovies'
  try {
    await reddit.submitPost({ subredditName, title: payload.title, text: payload.text })
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : 'submit failed' }
  }

  await redis.set(LAST_ADHOC_KEY, payload.key).catch(() => {})
  return { status: 'posted' }
}

// Keep in sync with SEARCH_QUERIES in galaxy-movies
// src/features/social/bskyScout.ts — the worker owns the drafting pipeline,
// these queries are just what the scan searches for.
const SEARCH_QUERIES = [
  '"leaving netflix"',
  '"leaving hulu"',
  '"leaving max"',
  '"leaving prime video"',
  '"leaving disney"',
  '"what should i watch"',
  '"what to watch tonight"',
  '"what to watch today"',
  '"something to watch"',
  '"movie recommendations"',
  '"new on netflix"',
  '"where to watch"',
  '"where can i watch"'
]

// Keep this on the approved fetch domain: Devvit refuses undeclared outbound
// domains before the request leaves Reddit. Bot Fight Mode is uneven for API
// POSTs, but this host is the only one Reddit has already approved here.
const SCOUT_INGEST_URL = 'https://www.galaxymovies.app/api/reddit-scout-ingest'

const RULE_GATE = /self[- ]?promo|self[- ]?promotion|promotional|advertis|affiliate|referral|no(?: outside)? links?|links? (?:are|is) not allowed/i
const COMMENT_INTENT = /what\s+(?:should|do|can|shall)\s+(?:i|we)\s+watch|what\s+to\s+watch|something\s+to\s+watch|where\s+(?:to|can\s+i)\s+watch|leav(?:e|es|ing)\s+(?:netflix|hulu|max|prime|disney)|recommend/i

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += limit) {
    out.push(...await Promise.all(items.slice(i, i + limit).map(fn)))
  }
  return out
}

async function ruleGatedSubreddits(subreddits: string[]): Promise<Set<string>> {
  const gated = new Set<string>()
  await mapLimit(subreddits, 5, async (subreddit) => {
    try {
      const rules = await reddit.getRules(subreddit)
      if (RULE_GATE.test(rules.map((r) => `${r.shortName || ''} ${r.description || ''}`).join('\n'))) gated.add(subreddit)
    } catch {
      // Rules are sometimes unavailable to the app. Leave the candidate in
      // rather than silently dropping an otherwise useful conversation.
    }
  })
  return gated
}

// Twice-weekly scout scan — the worker's half of this pipeline used to search
// via the legacy oauth API, but Reddit closed self-serve app creation so
// those creds can't exist. Devvit searches site-wide with first-party
// access: we collect candidates here and POST them to the worker's ingest
// endpoint, which classifies, drafts replies, and emails them for manual
// posting. The shared secret authorizes the ingest.
async function runScoutScan(): Promise<BroadcastResult> {
  const secret = await settings.get<string>('scout_secret').catch(() => undefined)
  if (!secret) return { status: 'failed', detail: 'scout_secret not set — run: devvit settings set scout_secret' }

  const byName = new Map<string, Record<string, unknown>>()
  const searchResults = await mapLimit(SEARCH_QUERIES, 4, async (query) => {
    try {
      return await reddit.searchPosts({ query, sort: 'new', timeframe: 'week', limit: 25 }).all()
    } catch {
      return null
    }
  })
  const failed = searchResults.filter((r) => r === null).length
  for (const found of searchResults) {
    for (const p of found || []) {
      if (byName.has(p.id)) continue
      byName.set(p.id, {
        name: p.id,
        author: p.authorName,
        subreddit: p.subredditName,
        title: p.title,
        selftext: p.body || '',
        score: p.score,
        numComments: p.numberOfComments,
        over18: p.nsfw,
        locked: p.locked,
        stickied: p.stickied,
        createdUtc: Math.floor(p.createdAt.getTime() / 1000),
        permalink: p.permalink.startsWith('http') ? p.permalink : `https://www.reddit.com${p.permalink}`
      })
    }
  }
  if (failed === SEARCH_QUERIES.length) return { status: 'failed', detail: 'all searches failed' }

  const ranked = [...byName.values()]
    .sort((a, b) => Number(b.score || 0) + 3 * Number(b.numComments || 0) - (Number(a.score || 0) + 3 * Number(a.numComments || 0)))
    .slice(0, 30)
  const gated = await ruleGatedSubreddits([...new Set(ranked.map((p) => String(p.subreddit || '')).filter(Boolean))].slice(0, 20))
  const posts = ranked.filter((p) => !gated.has(String(p.subreddit || '')))

  // Devvit has no sitewide comment search, but it can read comments on known
  // threads. Scan the newest comments under the strongest matching threads;
  // recommendation threads are exactly where high-intent follow-up asks sit.
  const comments: Record<string, unknown>[] = []
  const threads = posts.filter((p) => Number(p.numComments || 0) > 0).slice(0, 5)
  await mapLimit(threads, 5, async (thread) => {
    try {
      const found = await reddit.getComments({
        postId: String(thread.name) as Parameters<typeof reddit.getComments>[0]['postId'],
        sort: 'new',
        limit: 25,
        pageSize: 25
      }).all()
      for (const c of found) {
        if (!COMMENT_INTENT.test(c.body || '')) continue
        comments.push({
          kind: 'comment',
          name: c.id,
          author: c.authorName,
          subreddit: c.subredditName,
          title: thread.title,
          selftext: c.body || '',
          score: c.score,
          numComments: thread.numComments,
          over18: thread.over18,
          locked: Boolean(thread.locked) || c.locked,
          stickied: c.stickied,
          createdUtc: Math.floor(c.createdAt.getTime() / 1000),
          permalink: c.permalink.startsWith('http') ? c.permalink : `https://www.reddit.com${c.permalink}`
        })
      }
    } catch {
      // A locked/deleted thread shouldn't fail the whole scan.
    }
  })
  const candidates = [...posts, ...comments]

  let fetchError = ''
  const resp = await fetch(SCOUT_INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify({ posts: candidates })
  }).catch((err) => {
    fetchError = err instanceof Error ? err.message : String(err)
    return null
  })
  if (!resp?.ok) {
    const networkDetail = fetchError ? `network: ${fetchError}` : 'network'
    return { status: 'failed', detail: `ingest ${resp?.status ?? networkDetail}` }
  }
  const result = (await resp.json().catch(() => null)) as Record<string, unknown> | null
  return { status: 'posted', detail: `${posts.length} posts + ${comments.length} comments ingested (${gated.size} gated subs excluded): ${JSON.stringify(result)}` }
}

const app = new Hono()

app.post('/internal/scheduler/scout-scan', async (c) => {
  await c.req.json<TaskRequest>().catch(() => null)
  const result = await runScoutScan()
  console.log('scout-scan:', JSON.stringify(result))
  return c.json<TaskResponse>({ status: 'ok' }, 200)
})

// External manual trigger for the same scan. The scheduler silently failing
// is otherwise indistinguishable from a quiet no-candidate run, so this stays
// behind the same bearer secret as the worker ingest it feeds.
app.post('/external/scout-scan', async (c) => {
  const secret = await settings.get<string>('scout_secret').catch(() => undefined)
  if (!secret || c.req.header('authorization') !== `Bearer ${secret}`) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  const result = await runScoutScan()
  console.log('scout-scan external:', JSON.stringify(result))
  return c.json(result, result.status === 'failed' ? 500 : 200)
})

app.post('/internal/menu/scout-scan', async (c) => {
  await c.req.json<MenuItemRequest>().catch(() => null)
  const result = await runScoutScan()
  return c.json<UiResponse>(
    { showToast: `Scout scan ${result.status}${result.detail ? `: ${result.detail}` : ''}` },
    200
  )
})

app.post('/internal/scheduler/adhoc-check', async (c) => {
  await c.req.json<TaskRequest>().catch(() => null)
  const result = await runAdhocCheck()
  console.log('adhoc-check:', JSON.stringify(result))
  return c.json<TaskResponse>({ status: 'ok' }, 200)
})

app.post('/internal/scheduler/weekly-broadcast', async (c) => {
  await c.req.json<TaskRequest>().catch(() => null)
  const result = await runBroadcast()
  console.log('weekly-broadcast:', JSON.stringify(result))
  return c.json<TaskResponse>({ status: 'ok' }, 200)
})

const postNow = async (c: { json: (body: unknown, status: number) => Response }) => {
  const result = await runBroadcast(true)
  return c.json(result, result.status === 'failed' ? 500 : 200)
}

app.post('/external/post-now', postNow)
app.get('/external/post-now', postNow)

app.post('/internal/menu/post-now', async (c) => {
  await c.req.json<MenuItemRequest>().catch(() => null)
  const result = await runBroadcast(true)
  return c.json<UiResponse>(
    { showToast: `Broadcast ${result.status}${result.detail ? `: ${result.detail}` : ''}` },
    200
  )
})

app.post('/internal/scheduler/monthly-departures', async (c) => {
  await c.req.json<TaskRequest>().catch(() => null)
  const result = await runBroadcast(false, 'leaving')
  console.log('monthly-departures:', JSON.stringify(result))
  return c.json<TaskResponse>({ status: 'ok' }, 200)
})

app.post('/internal/menu/post-departures', async (c) => {
  await c.req.json<MenuItemRequest>().catch(() => null)
  const result = await runBroadcast(true, 'leaving')
  return c.json<UiResponse>(
    { showToast: `Departures ${result.status}${result.detail ? `: ${result.detail}` : ''}` },
    200
  )
})

serve({ fetch: app.fetch, createServer, port: getServerPort() })
