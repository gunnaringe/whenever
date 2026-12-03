// API, plus the app's pages (/, /new, /find, /e/...), which get their link
// preview tags and their text for AI assistants and for people without
// JavaScript filled in (page(), preview.ts; the API is described for them
// in public/llms.txt). Other static files never reach
// this Worker (see run_worker_first in wrangler.jsonc). Admin and personal links travel as
// `Authorization: Bearer <token>`; the Poll object checks them (src/link.js).
//
//   POST   /api/events                       { event, emails? } -> { id, token, view }
//   GET    /api/events/:id                   -> { view }
//   PUT    /api/events/:id                   { event, emails? } (admin) -> { view } (a setting
//                                             left out keeps its value, see poll.ts)
//   DELETE /api/events/:id                   (admin) -> { ok }
//   POST   /api/events/:id/admin-link        (admin) new admin link -> { token }
//   GET    /api/events/:id/live              WebSocket: live views (poll.ts)
//   POST   /api/events/:id/invite            { names } (admin) list who is expected -> { view, added, skipped }
//   POST   /api/events/:id/decide            { decided: key | null } (admin, or anyone with
//                                             settings.decide) -> { view }; doesn't close
//   PUT    /api/events/:id/details           { name, description, location } (admin, or
//                                             anyone with settings.details) -> { view }
//   POST   /api/events/:id/people            { name, email?, comment?, answers, claim?, draft? } -> { pid, token, view }
//                                             (with the admin link: no email; claim: a listed
//                                             name's pid, to answer as them, see poll.ts)
//   PUT    /api/events/:id/people/:pid       entry, waiting?, draft? -> { view } (draft: kept, not
//                                             counted, see poll.ts; waiting: answering
//                                             for a listed name; 409 answered if they did meanwhile)
//   DELETE /api/events/:id/people/:pid       -> { view }
//   POST   /api/events/:id/people/:pid/link  { reset? } (self or admin) -> { token }
//   POST   /api/lookup                       { email, lang } -> { ok } (a code by email, see below)
//   POST   /api/lookup/code                  { email, code } -> { events: [{ id, name, admin?, me?, pid? }] }
//   POST   /api/lookup/link                  { token } (the mail's one-tap link) -> { events } as above
//
// Email codes: asking answers { ok } whether or not the address is on any
// event (only then is a code made and mailed, after the reply), or 429
// { error: 'wait.minute' | 'wait.hour' | 'wait.day' } when a limit is
// reached (codes.ts). Mail goes by SMTP (mail.ts) with the secrets SMTP_USER
// and SMTP_PASS. In `wrangler dev --var MAIL_ECHO:1`, from this machine, nothing is
// mailed: the reply carries the code as `echo` and the link's token as
// `echoLink`, and x-dev-ip stands in for the client's IP (here and in the
// API's rate limit), so the smoke test can run often. The link's token is never logged and never in a reply
// outside dev.

import { connect } from 'cloudflare:sockets';
import { Poll } from './poll.ts';
import type { Cred, Failure } from './poll.ts';
import { Lookup } from './lookup.ts';
import { parse, PID_RE } from './link.ts';
import { cleanCode, cleanLinkToken, dailyMax } from './codes.ts';
import { SMTP_HOST, SMTP_PORT, MAILABLE_RE, isMailLang, codeMail, linkHost, sendMail, SmtpError } from './mail.ts';
import type { Mail } from './mail.ts';
import { pageMeta, pageText } from './preview.ts';
import type { EventPreview, PageMeta, PageText } from './preview.ts';
import { sanitizeEvent, latestEnd, cleanEmail, cleanEmails, isOccasion } from '../shared/model.ts';
import { HSTS, plainHttp, readCapped } from './guard.ts';

export { Poll, Lookup };

// Secrets and dev vars, which `wrangler types` doesn't know about.
type Vars = { SMTP_USER?: string; SMTP_PASS?: string; MAIL_ECHO?: string };

const ID_RE = /^[A-Za-z0-9]{12}$/;
const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const MAX_BODY = 256 * 1024;
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'strict-transport-security': HSTS };

const json = (data: unknown, status = 200): Response => Response.json(data, { status, headers: HEADERS });

class HttpError extends Error {
  status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

// 12 characters of base62 (~71 bits); rejection sampling keeps it uniform.
function newId(): string {
  let out = '';
  while (out.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && out.length < 12) out += ID_ALPHABET[b % 62];
    }
  }
  return out;
}

// Per client IP; in dev, as for email codes, x-dev-ip stands in for it.
async function limited(req: Request, env: Env & Vars): Promise<boolean> {
  if (!env.LIMIT) return false;
  const { success } = await env.LIMIT.limit({ key: clientIp(req, echoing(req, env)) });
  return !success;
}

// JSON only: a cross-site form or simple fetch can't send it without a preflight.
async function readJson(req: Request): Promise<unknown> {
  if (!(req.headers.get('content-type') ?? '').startsWith('application/json')) throw new HttpError(415, 'type');
  const text = await readCapped(req, MAX_BODY);
  if (text === null) throw new HttpError(413, 'size');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'json');
  }
}

function credential(req: Request): Cred {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!m) return null;
  return parse(m[1]) ?? { bad: true };
}

const failed = (r: object): r is Failure => typeof (r as Partial<Failure>).error === 'string';
const send = (r: object): Response => (failed(r) ? json({ error: r.error }, r.status) : json(r));

// body.k, or undefined when the body isn't an object.
const field = (body: unknown, k: string): unknown => (body && typeof body === 'object' ? (body as Record<string, unknown>)[k] : undefined);

// An event about to be stored: its last day is at most two years ahead, so
// that every event is deleted one day (latestEnd).
function event(body: unknown) {
  const r = sanitizeEvent(field(body, 'event'), latestEnd());
  if (!r.ok) throw new HttpError(400, r.error);
  return r.event;
}

// The organisers' addresses, `emails`; undefined when the body has none.
// Creating also takes the one `email` that clients from before the list
// send. Changing never does: those clients send back the `adminEmail` that
// views no longer have, as '', which would wipe the list.
function adminEmails(body: unknown, legacy: boolean): string[] | undefined {
  const v = field(body, 'emails') ?? (legacy ? field(body, 'email') : undefined);
  if (v === undefined) return undefined;
  const e = cleanEmails(v);
  if (!e.ok) throw new HttpError(400, e.error);
  return e.emails;
}

const stub = (env: Env, id: string) => env.POLLS.get(env.POLLS.idFromName(id));
const lookup = (env: Env) => env.LOOKUP.getByName('lookup');

// --- Email codes ---------------------------------------------------------------------------

// Dev only: the var and a request from this machine. (wrangler dev rewrites
// the URL and Host to the route's host, but cf-connecting-ip stays loopback;
// in production Cloudflare sets it to the client's address.)
const echoing = (req: Request, env: Env & Vars): boolean => env.MAIL_ECHO === '1' && ['127.0.0.1', '::1'].includes(req.headers.get('cf-connecting-ip') ?? '');
const clientIp = (req: Request, echo: boolean): string => (echo && req.headers.get('x-dev-ip')) || req.headers.get('cf-connecting-ip') || 'local';

async function mailLimited(env: Env, ip: string): Promise<boolean> {
  if (!env.MAIL_LIMIT) return false;
  const { success } = await env.MAIL_LIMIT.limit({ key: ip });
  return !success;
}

function lookupEmail(body: unknown): string {
  const e = cleanEmail(field(body, 'email'));
  if (!e.ok || !e.email || !MAILABLE_RE.test(e.email)) throw new HttpError(400, 'email');
  return e.email;
}

// After the reply (so known and unknown addresses answer alike). Failures go
// to the log with the step and the server's reply, never the address or code.
async function deliver(auth: { user: string; pass: string }, mail: Mail): Promise<void> {
  let socket: ReturnType<typeof connect> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    socket = connect({ hostname: SMTP_HOST, port: SMTP_PORT }, { secureTransport: 'on', allowHalfOpen: false });
    await Promise.race([
      sendMail(socket, auth, mail),
      new Promise((_, no) => {
        timer = setTimeout(() => no(new SmtpError('timeout', 0, '')), 20_000);
      }),
    ]);
    console.log('code mail sent');
  } catch (e) {
    console.error(e instanceof SmtpError ? e.message : `smtp: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
  } finally {
    if (timer !== null) clearTimeout(timer);
    socket?.close().catch(() => {});
  }
}

async function askCode(req: Request, env: Env & Vars, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson(req);
  const email = lookupEmail(body);
  const lang = isMailLang(field(body, 'lang')) ? (field(body, 'lang') as Parameters<typeof codeMail>[0]) : 'en';
  const echo = echoing(req, env);
  const auth = env.SMTP_USER && env.SMTP_PASS ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : null;
  if (!echo && !auth) throw new HttpError(503, 'mail');
  const ip = clientIp(req, echo);
  if (await mailLimited(env, ip)) throw new HttpError(429, 'rate');
  const r = await lookup(env).ask(email, ip, dailyMax(env.MAIL_DAILY_MAX));
  if ('wait' in r) throw new HttpError(429, `wait.${r.wait}`);
  if (!r.code) return json({ ok: true });
  if (echo) return json({ ok: true, echo: r.code, echoLink: r.link });
  const link = `https://${linkHost(lang, new URL(req.url).host)}/find#t=${r.link}`;
  if (auth) ctx.waitUntil(deliver(auth, codeMail(lang, r.code, link, auth.user, email)));
  return json({ ok: true });
}

// The links each event has for the address (gone events drop out).
async function eventsFor(env: Env, email: string, ids: string[]): Promise<Response> {
  const found = await Promise.all(
    ids.map(async (id) => {
      const links = await stub(env, id).linksFor(email);
      return links ? { id, ...links } : null;
    }),
  );
  return json({ events: found.filter((x) => x !== null) });
}

async function useCode(req: Request, env: Env & Vars): Promise<Response> {
  const body = await readJson(req);
  const email = lookupEmail(body);
  const code = cleanCode(field(body, 'code'));
  if (!code) throw new HttpError(400, 'code');
  if (await mailLimited(env, clientIp(req, echoing(req, env)))) throw new HttpError(429, 'rate');
  const r = await lookup(env).check(email, code);
  if (!r) throw new HttpError(400, 'code');
  return eventsFor(env, email, r.events);
}

async function useLink(req: Request, env: Env & Vars): Promise<Response> {
  const token = cleanLinkToken(field(await readJson(req), 'token'));
  if (!token) throw new HttpError(400, 'link');
  if (await mailLimited(env, clientIp(req, echoing(req, env)))) throw new HttpError(429, 'rate');
  const r = await lookup(env).redeem(token);
  if (!r) throw new HttpError(400, 'link');
  return eventsFor(env, r.email, r.events);
}

// --- Routes --------------------------------------------------------------------------------

async function route(req: Request, env: Env & Vars, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(req.url);
  const method = req.method;

  if (pathname === '/api/lookup' || pathname === '/api/lookup/code' || pathname === '/api/lookup/link') {
    if (method !== 'POST') throw new HttpError(405, 'method');
    if (pathname === '/api/lookup') return askCode(req, env, ctx);
    return pathname === '/api/lookup/code' ? useCode(req, env) : useLink(req, env);
  }

  if (pathname === '/api/events') {
    if (method !== 'POST') throw new HttpError(405, 'method');
    const body = await readJson(req);
    const ev = event(body);
    const emails = adminEmails(body, true) ?? [];
    for (let i = 0; i < 5; i++) {
      const id = newId();
      const made = await stub(env, id).create(ev, emails);
      if (made) return json({ id, ...made });
    }
    throw new HttpError(503, 'busy');
  }

  const m = pathname.match(/^\/api\/events\/([^/]+)(?:\/(admin-link|decide|details|invite|live|people)(?:\/([^/]+)(\/link)?)?)?$/);
  if (!m || !ID_RE.test(m[1])) throw new HttpError(404, 'notFound');
  const [, id, sub, pid, linkPath] = m;
  if (pid !== undefined && !PID_RE.test(pid)) throw new HttpError(404, 'person');
  const cred = credential(req);
  const poll = stub(env, id);

  if (!sub) {
    if (method === 'GET') return send(await poll.get(cred));
    if (method === 'PUT') {
      const body = await readJson(req);
      const sent = field(body, 'event');
      // An app or API client from before occasions leaves it out: keep it.
      return send(await poll.update(cred, event(body), adminEmails(body, false), field(sent, 'settings') ?? {}, field(sent, 'occasion') === undefined));
    }
    if (method === 'DELETE') return send(await poll.destroy(cred));
    throw new HttpError(405, 'method');
  }

  if (sub === 'live') {
    if (method !== 'GET' || pid) throw new HttpError(405, 'method');
    return poll.fetch(req);
  }

  if (sub === 'admin-link') {
    if (method !== 'POST' || pid) throw new HttpError(405, 'method');
    return send(await poll.resetAdmin(cred));
  }

  if (sub === 'decide') {
    if (method !== 'POST' || pid) throw new HttpError(405, 'method');
    // Only an explicit null unpicks: a body without it is a mistake.
    const decided = field(await readJson(req), 'decided');
    if (decided === undefined) throw new HttpError(400, 'decided');
    return send(await poll.decide(cred, decided));
  }

  if (sub === 'details') {
    if (method !== 'PUT' || pid) throw new HttpError(405, 'method');
    return send(await poll.details(cred, await readJson(req)));
  }

  if (sub === 'invite') {
    if (method !== 'POST' || pid) throw new HttpError(405, 'method');
    return send(await poll.invite(cred, field(await readJson(req), 'names')));
  }

  // people
  if (!pid) {
    if (method !== 'POST') throw new HttpError(405, 'method');
    return send(await poll.add(cred, await readJson(req)));
  }
  if (linkPath) {
    if (method !== 'POST') throw new HttpError(405, 'method');
    const body = await readJson(req);
    return send(await poll.link(cred, pid, field(body, 'reset') === true));
  }
  if (method === 'PUT') return send(await poll.edit(cred, pid, await readJson(req)));
  if (method === 'DELETE') return send(await poll.drop(cred, pid));
  throw new HttpError(405, 'method');
}

// The app's pages: index.html (the assets' single-page fallback) with the
// link preview tags and the page's text filled in. An event link gets the
// event's name (and in the text where its JSON is), unless
// this IP is over the rate limit. Never fails because of the preview: a
// failed lookup just gives the plain tags. Nothing here logs the URL: links
// keep their token after the # (never sent), but links from before carry it
// in the path, /e/<id>/<token>, and still come here.
async function page(req: Request, env: Env): Promise<Response> {
  // Always the whole page: a 304 against an older copy would keep its tags.
  const headers = new Headers(req.headers);
  headers.delete('if-none-match');
  headers.delete('if-modified-since');
  const res = await env.ASSETS.fetch(new Request(req.url, { method: req.method, headers }));
  if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('text/html')) return res;
  const url = new URL(req.url);
  let ev: EventPreview | null = null;
  const m = url.pathname.match(/^\/e\/([^/]+)(?:\/[^/]*)?$/);
  const id = m && ID_RE.test(m[1]) ? m[1] : '';
  if (id) {
    try {
      if (!(await limited(req, env))) ev = await stub(env, id).preview();
    } catch (e) {
      console.error('preview', e instanceof Error ? e.message : 'failed');
    }
  }
  // https always: Signal drops an http image, and a plain-http request
  // shouldn't make one.
  const origin = `https://${url.host}`;
  return withMeta(res, pageMeta(url.host, origin, ev), pageText(url.host, origin, id, ev), isOccasion(ev?.occasion) ? ev.occasion : '');
}

// HTMLRewriter escapes the text it writes, but in an attribute only `"`, so
// `&` is escaped here (else a name with "&amp;" would show as "&"). The
// page's text is HTML that pageText() escaped. User text can't add markup
// either way; the smoke test reads it all back with an HTML parser.
// `occasion` goes on <html> as data-occasion, so an event's decorations are
// there on first paint (the app sets it again from the view).
function withMeta(res: Response, meta: PageMeta, text: PageText, occasion = ''): Response {
  let rw = new HTMLRewriter()
    .on('html', {
      element: (el) => {
        el.setAttribute('lang', meta.lang);
        if (occasion) el.setAttribute('data-occasion', occasion);
      },
    })
    .on('title', { element: (el) => void el.setInnerContent(meta.title) })
    .on('#for-agents', { element: (el) => void el.setInnerContent(text.agents, { html: true }) })
    .on('noscript', { element: (el) => void el.setInnerContent(text.noscript, { html: true }) });
  for (const [key, content] of Object.entries(meta.tags)) {
    const sel = key.startsWith('og:') ? `meta[property="${key}"]` : `meta[name="${key}"]`;
    rw = rw.on(sel, { element: (el) => void el.setAttribute('content', content.replaceAll('&', '&amp;')) });
  }
  const out = rw.transform(res);
  const headers = new Headers(out.headers);
  headers.delete('etag');
  headers.delete('last-modified');
  headers.set('cache-control', 'no-cache');
  return new Response(out.body, { status: 200, headers });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const api = url.pathname.startsWith('/api/');
    // Never in the clear: a page goes to its https address, and the API
    // (which gets link tokens) refuses. Nothing here logs the URL.
    if (plainHttp(url, req.headers.get('cf-connecting-ip'))) {
      if (api) return json({ error: 'https' }, 403);
      url.protocol = 'https:';
      return new Response(null, { status: 301, headers: { location: url.href } });
    }
    if (!api) return page(req, env);
    try {
      if (await limited(req, env)) return json({ error: 'rate' }, 429);
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'server' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
