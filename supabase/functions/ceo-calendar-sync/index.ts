// Reads Daniel's Exercise, Social, Aimee and Booked Gigs calendars straight from the Google
// Calendar API and writes workouts, relationship_events and timed_gigs. Replaces the Apps Script
// sync (scripts/apps-script-calendar-sync.gs) and produces the same rows.
//
// Google access comes from the connection Daniel made in TutorTally (tutoring_google_calendar_auth,
// danielbowermagic@gmail.com), whose events.readonly grant covers every calendar that account sees.
//
// Called by: the dashboard's Refresh button (a signed-in session on the two-id allowlist), and
// pg_cron every 2 hours (the cron_sync_secret, checked by verify_cron_secret).
// POST {"dry_run": true} returns the rows without writing them.
// deno-lint-ignore-file no-explicit-any
import { createClient } from 'jsr:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID')!
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET')!
const supabase = createClient(SUPABASE_URL, SERVICE_KEY)

// Same two ids as ALLOWED_USER_IDS in index.html.
const ALLOWED_USER_IDS = ['babb06b5-b5e0-4436-8b72-bc5556814956', '80ee6bad-92f7-4536-8db2-9c645d24f4b1']
// Whose TutorTally Google connection to read with (danielbowermagic@gmail.com).
const GOOGLE_OWNER_ID = 'babb06b5-b5e0-4436-8b72-bc5556814956'
const TZ = 'Europe/London'

const CALENDARS = {
  EXERCISE: 'e29a920cea47dd69a4b033d18485ecaa82ade6d76f321b439a60e6325b5d7dc7@group.calendar.google.com',
  SOCIAL: 'family09528587924791813696@group.calendar.google.com',
  AIMEE: 'c3b2f36de2a14219f9494e244fefca3b95e1e20584e6d613d290b061edb3ebbf@group.calendar.google.com',
  BOOKED_GIGS: '9a7292c0f070e07b6d88fbb5b498fc603c0f02261905097a5f39dbf6d94d8a6d@group.calendar.google.com',
}
const WORKOUT_LOOKBACK_DAYS = 90
const WORKOUT_SKIP_TITLE_CONTAINS = ['security volunteer', 'hhd security']
const GIG_HORIZON_DAYS = 180
const DAY = 86400000

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// London calendar date of an instant, as yyyy-MM-dd.
function dateKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}
// Midnight in London on the given London calendar date (month may overflow, like new Date(y, m, d)).
function londonMidnight(y: number, m: number, d: number): Date {
  const utc = new Date(Date.UTC(y, m, d))
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(utc)
  return new Date(utc.getTime() - Number(parts) * 3600000) // London is UTC+0 or UTC+1
}
function londonToday(now: Date) {
  const [y, m, d] = dateKey(now).split('-').map(Number)
  return { y, m: m - 1, d, dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay() }
}

async function accessToken(): Promise<string> {
  const { data: row, error } = await supabase.from('tutoring_google_calendar_auth')
    .select('*').eq('owner_id', GOOGLE_OWNER_ID).maybeSingle()
  if (error) throw new Error('google_connection_read_failed: ' + error.message)
  if (!row?.refresh_token) throw new Error('Google Calendar is not connected in TutorTally for danielbowermagic@gmail.com')
  const expiresAt = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : 0
  if (row.access_token && expiresAt > Date.now() + 5 * 60 * 1000) return row.access_token

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: row.refresh_token, grant_type: 'refresh_token',
    }),
  })
  if (!res.ok) throw new Error('Google sign-in refresh failed (reconnect Google in TutorTally): ' + (await res.text()).slice(0, 200))
  const t = await res.json()
  // Shared with TutorTally's sync, so saving the new access token saves it a refresh too.
  await supabase.from('tutoring_google_calendar_auth').update({
    access_token: t.access_token,
    access_token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
  }).eq('owner_id', GOOGLE_OWNER_ID)
  return t.access_token
}

async function events(token: string, calendarId: string, from: Date, to: Date): Promise<any[]> {
  const items: any[] = []
  let pageToken: string | undefined
  do {
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`)
    url.searchParams.set('timeMin', from.toISOString())
    url.searchParams.set('timeMax', to.toISOString())
    url.searchParams.set('singleEvents', 'true')
    url.searchParams.set('maxResults', '2500')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`Reading calendar ${calendarId.slice(0, 12)}… failed: ` + (await res.text()).slice(0, 200))
    const body = await res.json()
    items.push(...(body.items ?? []))
    pageToken = body.nextPageToken
  } while (pageToken)
  return items.filter((e) => e.status !== 'cancelled')
}

const isAllDay = (e: any) => !e.start?.dateTime
const startKey = (e: any) => e.start?.date ?? dateKey(new Date(e.start.dateTime))
const byDateThen = (field: string) => (a: any, b: any) =>
  a.date !== b.date ? (a.date < b.date ? -1 : 1) : String(a[field]).localeCompare(String(b[field]))

async function buildRows(now: Date) {
  const token = await accessToken()
  const t = londonToday(now)

  // Workouts: the last 90 days, plus the rest of this Sunday-to-Saturday week as "scheduled".
  const workoutFrom = new Date(now.getTime() - WORKOUT_LOOKBACK_DAYS * DAY)
  const nextSunday = londonMidnight(t.y, t.m, t.d - t.dow + 7)
  const weekEndKey = dateKey(new Date(nextSunday.getTime() - DAY))
  // Social/Aimee: from the 1st of last month to the end of next month.
  const relFrom = londonMidnight(t.y, t.m - 1, 1), relTo = londonMidnight(t.y, t.m + 2, 1)
  // Gigs: from the 1st of this month (the Shabbat audit needs the whole month) for 180 days.
  const gigFrom = londonMidnight(t.y, t.m, 1), gigTo = new Date(now.getTime() + GIG_HORIZON_DAYS * DAY)

  const [exercise, social, aimee, gigs] = await Promise.all([
    events(token, CALENDARS.EXERCISE, workoutFrom, nextSunday),
    events(token, CALENDARS.SOCIAL, relFrom, relTo),
    events(token, CALENDARS.AIMEE, relFrom, relTo),
    events(token, CALENDARS.BOOKED_GIGS, gigFrom, gigTo),
  ])

  const seen = new Set<string>()
  const workouts: any[] = []
  for (const e of exercise) {
    if (isAllDay(e)) continue
    const title = String(e.summary ?? '').trim()
    if (WORKOUT_SKIP_TITLE_CONTAINS.some((s) => title.toLowerCase().includes(s))) continue
    const start = new Date(e.start.dateTime)
    const row = { date: dateKey(start), type: title, status: start <= now ? 'completed' : 'scheduled' }
    const key = row.date + '|' + row.type
    if (!seen.has(key)) { seen.add(key); workouts.push(row) }
  }
  workouts.sort(byDateThen('type'))

  const relationship_events = [
    ...social.map((e) => ({ date: startKey(e), title: e.summary ?? '', source: 'social' })),
    ...aimee.map((e) => ({ date: startKey(e), title: e.summary ?? '', source: 'aimee' })),
  ].sort(byDateThen('title'))

  const timed_gigs = gigs.filter((e) => !isAllDay(e)).map((e) => ({
    date: dateKey(new Date(e.start.dateTime)),
    event: String(e.summary ?? '').split(' • ')[0].trim(),
    starts_at: new Date(e.start.dateTime).toISOString(),
    ends_at: new Date(e.end.dateTime).toISOString(),
  })).sort(byDateThen('event'))

  return { workouts, workoutFrom: dateKey(workoutFrom), workoutTo: weekEndKey, relationship_events, timed_gigs }
}

async function authorised(req: Request): Promise<boolean> {
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer /i, '')
  if (!bearer) return false
  if (bearer === SERVICE_KEY) return true
  const { data: isCron } = await supabase.rpc('verify_cron_secret', { candidate: bearer })
  if (isCron === true) return true
  const { data, error } = await supabase.auth.getUser(bearer)
  return !error && !!data.user && ALLOWED_USER_IDS.includes(data.user.id)
}

Deno.serve(async (req) => {
  const json = (b: any, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (!(await authorised(req))) return json({ ok: false, error: 'not authorised' }, 401)

  const body = await req.json().catch(() => ({}))
  const started = Date.now()
  try {
    const r = await buildRows(new Date())
    if (body?.dry_run) return json({ ok: true, dry_run: true, ms: Date.now() - started, ...r })
    const { data, error } = await supabase.rpc('ceo_replace_calendar_rows', {
      p_workouts: r.workouts, p_workout_from: r.workoutFrom, p_workout_to: r.workoutTo,
      p_relationship_events: r.relationship_events, p_timed_gigs: r.timed_gigs,
    })
    if (error) throw new Error('Saving failed: ' + error.message)
    return json({ ok: true, synced_at: new Date().toISOString(), ms: Date.now() - started, counts: data })
  } catch (e) {
    console.error(e)
    return json({ ok: false, error: String((e as Error).message ?? e) }, 500)
  }
})
