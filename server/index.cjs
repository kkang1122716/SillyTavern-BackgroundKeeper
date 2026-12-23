/**
 * Paw Post (formerly Background Keeper) - server plugin
 *
 * SillyTavern stops a request to the AI when the browser connection closes. Here every request runs in a "job" that
 * belongs to the server: the job calls SillyTavern's own endpoint over a local connection, keeps the response in
 * memory, and the browser can attach to it again at any byte.
 *
 * Based on the idea of SillyTavern-ResumableGen by Sakura-Byte (AGPL-3.0).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { pathSource, hostSource, parseTarget } = require('./targets.cjs');
const { ReplyDetector } = require('./empty.cjs');
const { extractPreview } = require('./preview.cjs');
const { PushStore } = require('./push.cjs');
const { version } = require('../package.json');

/** Must match PROTOCOL in client/index.js. */
const PROTOCOL = 1;
/** Endpoints whose replies can be recognized as empty. */
const TEXT_PATHS = /^\/api\/(backends\/(chat-completions|text-completions|kobold)|novelai)\/generate$/;
/** Changes with every server start, so the client knows that its jobs are gone. */
const BOOT = crypto.randomUUID();

const MB = 1024 * 1024;
const MAX_BODY = 500 * MB; // Same as SillyTavern
/** Finished responses that wait for a page. Small rented servers have little memory: 1 GB of it means 51 MB here. */
const MAX_KEPT_BYTES = Math.min(256 * MB, Math.max(32 * MB, os.totalmem() * 0.05));
const FINISHED_TTL = 3 * 60 * 60 * 1000;
/** Answer before proxies and tunnels give up on a silent request; the client simply asks again. */
const HEAD_WAIT = 45 * 1000;
/** A page in the background gets a streamed reply in a few large pieces, so the phone can rest in between. */
const HOLD_INTERVAL = 25 * 1000;
/** Pause before an empty reply is asked for again. */
const RETRY_DELAY = 1000;
/** How long a page has to confirm a finished reply before it counts as asleep. */
const PUSH_DELAY = 5 * 1000;
/** A confirmed response stays a little longer, because the answer to the confirmation can get lost as well. */
const CONFIRMED_TTL = 60 * 1000;

const ID = /^[\w-]{8,64}$/;
/** Response headers that belong to the connection, or that must not be repeated. */
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie', 'etag', 'date', 'cache-control', 'www-authenticate', 'strict-transport-security']);
const DROP_REQUEST = new Set(['connection', 'content-length', 'transfer-encoding', 'host', 'cookie', 'accept-encoding', 'expect', 'upgrade']);

/** @type {Map<string, Job>} */
const jobs = new Map();
/** Cancelled job IDs and closed pages. A request that was still on its way must not start afterwards. */
const cancelled = new Set();
let cleanupTimer = null;
/** @type {PushStore} */
let push;

function remember(id) {
    cancelled.add(id);
    if (cancelled.size > 2000) cancelled.delete(cancelled.values().next().value);
}

/** Push messages are limited to 4 KB. An address that is cut off would be useless, so a long one is left out. */
const iconUrl = (icon) => (typeof icon === 'string' && icon.length <= 1200 ? icon : '');

const userOf = (req) => req.user?.profile?.handle ?? '';

class Job extends EventEmitter {
    constructor(id, user, target, meta) {
        super();
        this.setMaxListeners(0);
        this.id = id;
        this.user = user;
        this.target = target;
        this.page = String(meta.page ?? '');
        this.kind = String(meta.kind ?? 'other');
        this.info = meta.info ?? null;
        this.notify = meta.notify ?? null;
        this.orphanMs = Math.min(180, Math.max(1, Number(meta.orphanMinutes) || 30)) * 60 * 1000;
        /** How often an empty reply may be asked for again, and how often it was */
        this.maxRetries = !target.external && TEXT_PATHS.test(target.url.pathname) ? Math.min(5, Math.max(0, Math.floor(Number(meta.retries)) || 0)) : 0;
        this.retries = 0;
        this.empty = false;
        this.createdAt = Date.now();
        this.finishedAt = 0;
        this.status = 0;
        this.statusMessage = '';
        this.headers = {};
        /** @type {Buffer[]} */
        this.chunks = [];
        this.size = 0;
        this.done = false;
        this.cancelled = false;
        this.error = '';
        this.received = false;
        this.pushed = false;
        this.viewers = 0;
        this.request = null;
        this.orphanTimer = null;
        this.watch(0);
    }

    get contentType() {
        return String(this.headers['content-type'] ?? '');
    }

    /** Counts attached pages. A job nobody comes back for is stopped, so it can't run up costs forever. */
    watch(change) {
        this.viewers += change;
        clearTimeout(this.orphanTimer);
        if (this.viewers <= 0 && !this.done) {
            this.orphanTimer = setTimeout(() => this.stop('화면이 돌아오지 않아 중지했어요'), this.orphanMs);
            this.orphanTimer.unref?.();
        }
    }

    head(status, statusMessage, headers) {
        if (this.status) return;
        this.status = status;
        this.statusMessage = String(statusMessage ?? '').replace(/[^\x20-\x7e]/g, '');
        for (const [name, value] of Object.entries(headers)) {
            if (value !== undefined && !DROP_RESPONSE.has(name) && !name.startsWith('x-bgk-')) this.headers[name] = value;
        }
        this.emit('head');
    }

    push(chunk) {
        if (this.done) return;
        this.chunks.push(chunk);
        this.size += chunk.length;
        this.emit('data', chunk);
    }

    finish(error = '') {
        if (this.done) return;
        if (!this.status) {
            const body = Buffer.from(JSON.stringify({ error: { message: error || '응답 없이 끝났어요' } }));
            this.status = this.cancelled ? 499 : 502;
            this.headers = { 'content-type': 'application/json' };
            this.chunks = [body];
            this.size = body.length;
            // The whole answer describes the failure; it is not a broken body
            error = '';
            this.emit('head');
        }
        this.done = true;
        // A streamed reply is thousands of tiny pieces, each with its own overhead
        if (this.chunks.length > 1 && this.size < 8 * MB) this.chunks = [Buffer.concat(this.chunks)];
        this.error = error;
        this.finishedAt = Date.now();
        this.request = null;
        clearTimeout(this.orphanTimer);
        this.emit('end');
        if (this.notify && !this.cancelled) {
            setTimeout(() => this.sendPush().catch(error => console.warn('[bg-keeper] Notification failed:', error.message)), PUSH_DELAY).unref?.();
        }
        trim();
    }

    stop(reason) {
        if (this.done) return;
        this.cancelled = true;
        const request = this.request;
        this.finish(reason);
        request?.destroy();
    }

    /** Everything from a byte offset on, without copying. */
    from(offset) {
        const result = [];
        let position = 0;
        for (const chunk of this.chunks) {
            const end = position + chunk.length;
            if (end > offset) result.push(offset > position ? chunk.subarray(offset - position) : chunk);
            position = end;
        }
        return result;
    }

    outcome() {
        // Images are only checked for an error message, and those are short
        const skip = this.kind === 'image' && this.size > MB;
        const { text, error } = skip ? { text: '', error: '' } : extractPreview(this.chunks, this.contentType);
        const failure = error || this.error || (this.status >= 400 ? `HTTP ${this.status}` : '');
        return { text, failure };
    }

    /** Runs only if no page has confirmed the reply: the page is suspended or gone. */
    async sendPush() {
        if (this.received || this.cancelled || !jobs.has(this.id)) return;
        const { device, title, body, errorTitle, errorBody, icon, tag, mode, errors, single } = this.notify;
        // Extensions often ask in several parts. The last one speaks for all
        if (single && [...jobs.values()].some(x => x !== this && x.page === this.page && x.notify?.tag === tag && (!x.done || x.finishedAt > this.finishedAt))) return;
        if (!push.has(this.user, device)) return;
        const { text, failure } = this.outcome();
        if (failure && !errors) return;
        const time = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: this.notify.timeZone || undefined });
        const fill = (template, limit) => String(template ?? '')
            .replaceAll('{{preview}}', () => failure || text)
            .replaceAll('{{time}}', () => time)
            .slice(0, limit);
        this.pushed = true;
        const result = await push.send(this.user, device, {
            title: fill(failure ? errorTitle : title, 100),
            body: fill(failure ? errorBody : body, 400),
            icon: iconUrl(icon),
            tag: String(tag ?? '').slice(0, 100),
            mode,
        });
        if (!result.ok) {
            this.pushed = false;
            console.warn(`[bg-keeper] Notification was not accepted (${result.status}): ${result.message}`);
        }
    }

    toJSON() {
        return {
            id: this.id, page: this.page, kind: this.kind, info: this.info, target: this.target.url.pathname,
            createdAt: this.createdAt, finishedAt: this.finishedAt, done: this.done, status: this.status,
            size: this.size, error: this.error, cancelled: this.cancelled, retries: this.retries, received: this.received, attached: this.viewers > 0,
        };
    }
}

/** Forgets finished jobs that are too old, or too many to keep. Running jobs are never touched. */
function trim() {
    let bytes = 0;
    const finished = [...jobs.values()].filter(job => job.done).sort((a, b) => Number(a.received) - Number(b.received) || b.finishedAt - a.finishedAt);
    for (const job of finished) {
        bytes += job.size;
        const expired = Date.now() - job.finishedAt > FINISHED_TTL;
        // The newest one stays whatever its size: its page may only be asleep
        if (job.viewers <= 0 && (expired || (bytes > MAX_KEPT_BYTES && job !== finished[0]))) jobs.delete(job.id);
    }
}

const isLoopback = (address) => address === '::1' || address.startsWith('127.');

/** Stands between a response and its job, and keeps it back until there is a reply in it. */
class Trial {
    constructor(job, again) {
        this.job = job;
        this.again = again;
        this.detector = new ReplyDetector();
        this.head = (...head) => {
            this.saved = head;
            // Errors are passed on as they are
            if (head[0] !== 200) this.release();
        };
        this.chunks = [];
        this.released = false;
    }

    release() {
        if (this.released) return;
        this.released = true;
        if (this.saved) this.job.head(...this.saved);
        for (const chunk of this.chunks) this.job.push(chunk);
        this.chunks = [];
    }

    push(chunk) {
        if (this.released) return this.job.push(chunk);
        this.chunks.push(chunk);
        this.detector.feed(chunk);
        if (this.detector.found) this.release();
    }

    finish(error = '') {
        if (this.ended) return;
        this.ended = true;
        const { job } = this;
        const empty = !this.released && !error && !!this.saved && this.detector.end();
        if (empty && !job.done && job.retries < job.maxRetries) {
            job.retries++;
            console.log(`[bg-keeper] Empty reply, asking again (${job.retries}/${job.maxRetries})`);
            job.request = null;
            setTimeout(() => { if (!job.done) this.again(); }, RETRY_DELAY).unref?.();
            return;
        }
        job.empty = empty;
        this.release();
        job.finish(error);
    }
}

/** Sends the request and fills the job with the response. */
function run(job, req, body, clientHeaders) {
    const headers = {};
    for (const [name, value] of Object.entries(clientHeaders ?? {})) {
        const key = name.toLowerCase();
        if (typeof value === 'string' && !DROP_REQUEST.has(key) && !/^(sec-|proxy-|x-bgk-)/.test(key)) headers[key] = value;
    }
    headers['accept-encoding'] = 'identity';
    headers['content-length'] = body.length;

    const receive = (request, onConnectionError) => {
        const sink = job.maxRetries ? new Trial(job, send) : job;
        job.request = request;
        request.on('response', (response) => {
            sink.head(response.statusCode ?? 502, response.statusMessage, response.headers);
            let stream = response;
            const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
            const decoder = { gzip: zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }[encoding];
            if (decoder) {
                stream = decoder();
                response.pipe(stream);
                stream.on('error', (error) => {
                    sink.finish(error.message);
                    response.destroy();
                });
            }
            stream.on('data', (chunk) => sink.push(chunk));
            stream.on('end', () => sink.finish(''));
            response.on('error', (error) => sink.finish(error.message));
            response.on('aborted', () => sink.finish('connection lost'));
        });
        request.on('error', (error) => {
            if (job.done || onConnectionError?.(error)) return;
            sink.finish(error.message);
        });
        request.end(body);
    };

    const { url, external } = job.target;
    // Also used to ask again, when the page's own connection may be long gone
    const send = () => (external ? receive(https.request(url, { method: 'POST', headers })) : attempt());
    if (external) {
        for (const name of ['origin', 'referer', 'user-agent']) {
            if (req.headers[name]) headers[name] ??= req.headers[name];
        }
        delete headers['x-csrf-token'];
        // Uses SillyTavern's global agent, and with it the configured proxy and private address filter
        return send();
    }

    // The session is always the one of this very request, never something the page passed along
    for (const name of ['cookie', 'authorization', 'x-csrf-token', 'host', 'user-agent']) {
        delete headers[name];
        if (req.headers[name]) headers[name] = req.headers[name];
    }
    const secure = !!req.socket.encrypted;
    const local = String(req.socket.localAddress ?? '').replace(/^::ffff:/, '');
    // Loopback is whitelisted by default. The address the browser used is the second choice.
    const hosts = isLoopback(local) ? [local] : [local.includes(':') ? '::1' : '127.0.0.1', local];
    const port = req.socket.localPort;
    const attempt = (index = 0) => {
        const transport = secure ? https : http;
        receive(transport.request({
            host: hosts[index], port, method: 'POST', path: url.pathname + url.search, headers,
            // A plain agent. With "agent: false" Node makes a second one of SillyTavern's private address filter, without
            // the addresses it allows, and this server itself would be blocked.
            agent: new transport.Agent(),
            // Only ever this same server, whose own certificate is usually self-signed
            rejectUnauthorized: false,
        }), (error) => {
            if (!['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.code) || index + 1 >= hosts.length) return false;
            attempt(index + 1);
            return true;
        });
    };
    send();
}

/** Relays a job to a page, starting at a byte offset. */
function attach(job, offset, res, hold = false) {
    let closed = false;
    let waiting = null;
    let holding = null;
    let held = [];
    const flush = () => {
        if (held.length) res.write(Buffer.concat(held));
        held = [];
    };
    const write = (chunk) => { if (holding) held.push(chunk); else res.write(chunk); };
    const end = () => {
        // A stopped response must not look like a complete one
        if (job.cancelled) {
            res.destroy();
        } else {
            flush();
            res.end();
        }
        leave();
    };
    const leave = () => {
        if (closed) return;
        closed = true;
        clearTimeout(waiting);
        clearInterval(holding);
        job.off('head', begin);
        job.off('data', write);
        job.off('end', end);
        job.watch(-1);
    };
    const begin = () => {
        if (closed) return;
        clearTimeout(waiting);
        for (const [name, value] of Object.entries(job.headers)) res.setHeader(name, value);
        // SillyTavern compresses unless told otherwise. That saves traffic on images inside JSON, but would hold back
        // the pieces of a streamed reply.
        const compress = /^application\/json/i.test(job.contentType);
        res.setHeader('Cache-Control', compress ? 'no-store' : 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-BGK-Job', job.id);
        if (job.cancelled) res.setHeader('X-BGK-Cancelled', '1');
        res.statusCode = job.status;
        if (job.statusMessage) res.statusMessage = job.statusMessage;
        res.flushHeaders();
        job.from(offset).forEach(write);
        if (job.done) {
            res.end();
            return leave();
        }
        if (hold) holding = setInterval(flush, HOLD_INTERVAL);
        job.on('data', write);
        job.on('end', end);
    };

    job.watch(1);
    // Leaving only stops the relay. The job goes on.
    res.on('close', leave);
    if (job.status) return begin();
    job.once('head', begin);
    waiting = setTimeout(() => {
        if (closed) return;
        res.set({ 'X-BGK-Pending': '1', 'Cache-Control': 'no-store' }).status(202).end();
        leave();
    }, HEAD_WAIT);
}

const missing = (res) => res.set('X-BGK-Missing', '1').status(404).json({ error: 'job not found' });
const gone = (res) => res.set('X-BGK-Cancelled', '1').status(410).json({ error: 'cancelled' });

function findJob(req, res) {
    const job = jobs.get(String(req.params.id));
    if (job && job.user === userOf(req)) return job;
    missing(res);
    return null;
}

/** Body: 4 bytes length of the description, the description as JSON, then the original body untouched. */
function readRun(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size <= MAX_BODY) return chunks.push(chunk);
            chunks.length = 0;
            reject(Object.assign(new Error('request is too large'), { status: 413 }));
        });
        req.on('end', () => {
            try {
                const all = Buffer.concat(chunks);
                const length = all.readUInt32BE(0);
                resolve({ meta: JSON.parse(all.toString('utf8', 4, 4 + length)), body: all.subarray(4 + length) });
            } catch {
                reject(Object.assign(new Error('invalid request'), { status: 400 }));
            }
        });
        req.on('error', reject);
        req.on('close', () => { if (!req.complete) reject(Object.assign(new Error('connection lost'), { status: 400 })); });
    });
}

async function startRun(req, res) {
    let input;
    try {
        input = await readRun(req);
    } catch (error) {
        if (!res.destroyed) res.status(error.status ?? 400).json({ error: error.message });
        return;
    }
    const { meta, body } = input;
    const user = userOf(req);
    const target = parseTarget(meta?.url);
    if (!target || !ID.test(meta?.id) || !ID.test(meta?.page)) return res.status(400).json({ error: 'invalid request' });
    if (cancelled.has(meta.id) || cancelled.has(meta.page)) return gone(res);

    // The page repeats the call when it can't tell whether it arrived. It must never reach the AI twice.
    let job = jobs.get(meta.id);
    if (job && job.user !== user) return missing(res);
    if (!job) {
        job = new Job(meta.id, user, target, meta);
        jobs.set(job.id, job);
        try {
            run(job, req, body, meta.headers);
        } catch (error) {
            job.finish(error.message);
        }
    }
    attach(job, 0, res);
}

/** Stops jobs and forgets them. */
function stopJobs(user, filter) {
    let count = 0;
    for (const job of [...jobs.values()]) {
        if (job.user !== user || !filter(job)) continue;
        if (!job.done) count++;
        remember(job.id);
        job.stop('중지했어요');
        jobs.delete(job.id);
    }
    return count;
}

async function init(router) {
    push = new PushStore(path.join(globalThis.DATA_ROOT ?? path.join(process.cwd(), 'data'), '_bg-keeper'));
    const worker = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');

    router.get('/info', (_req, res) => res.set('Cache-Control', 'no-store').json({ version, protocol: PROTOCOL, boot: BOOT, paths: pathSource, hosts: hostSource }));
    router.get('/sw.js', (_req, res) => res.set('Cache-Control', 'no-cache').type('application/javascript').send(worker));

    router.post('/run', startRun);
    router.get('/jobs', (req, res) => {
        const user = userOf(req);
        res.set('Cache-Control', 'no-store').json([...jobs.values()].filter(job => job.user === user));
    });
    router.get('/jobs/:id/stream', (req, res) => {
        if (cancelled.has(String(req.params.id))) return gone(res);
        const job = findJob(req, res);
        if (job) attach(job, Math.max(0, Number.parseInt(String(req.query.offset), 10) || 0), res, req.query.hold === '1');
    });
    // The page says how much it has. The answer tells it whether that is everything.
    router.post('/jobs/:id/received', (req, res) => {
        if (cancelled.has(String(req.params.id))) return gone(res);
        const job = findJob(req, res);
        if (!job) return;
        if (!job.done || !(Number(req.body?.bytes) >= job.size)) return res.json({ complete: false });
        job.received = true;
        const { text, failure } = job.notify ? job.outcome() : { text: '', failure: '' };
        res.json({ complete: true, error: job.error, pushed: job.pushed, preview: text, failure, retries: job.retries, empty: job.empty });
        // Chat replies stay until the chat is saved, in case the page dies before that
        if (job.kind !== 'chat') setTimeout(() => jobs.delete(job.id), CONFIRMED_TTL).unref?.();
    });
    router.post('/forget', (req, res) => {
        const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
        for (const id of ids) {
            const job = jobs.get(id);
            if (job?.done && job.user === userOf(req)) jobs.delete(id);
        }
        res.json({ ok: true });
    });
    router.post('/cancel', (req, res) => {
        const { ids, page, all } = req.body ?? {};
        const wanted = new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && ID.test(id)).slice(0, 200) : []);
        // Someone else's job is left alone, and so is its ID
        for (const id of wanted) if (!jobs.has(id)) remember(id);
        if (typeof page === 'string' && ID.test(page)) remember(page);
        const stopped = stopJobs(userOf(req), job => all === true || wanted.has(job.id) || (!!page && job.page === page));
        res.json({ stopped });
    });

    router.get('/push/key', (_req, res) => res.json({ key: push.publicKey }));
    router.post('/push/subscribe', (req, res) => {
        const { device, subscription } = req.body ?? {};
        if (!ID.test(device) || !push.subscribe(userOf(req), device, subscription)) return res.status(400).json({ error: 'invalid subscription' });
        res.json({ ok: true });
    });
    router.post('/push/unsubscribe', (req, res) => {
        push.unsubscribe(userOf(req), String(req.body?.device ?? ''));
        res.json({ ok: true });
    });
    router.post('/push/test', async (req, res) => {
        const { device, message } = req.body ?? {};
        const { title = '', body = '', icon = '', mode = 'both' } = message ?? {};
        res.json(await push.send(userOf(req), String(device ?? ''), {
            title: String(title).slice(0, 100), body: String(body).slice(0, 400), icon: iconUrl(icon), tag: 'bg-keeper-test', mode,
        }));
    });

    cleanupTimer = setInterval(trim, 5 * 60 * 1000);
    cleanupTimer.unref?.();
    console.log(`[bg-keeper] Paw Post v${version} loaded`);
}

async function exit() {
    clearInterval(cleanupTimer);
    for (const job of jobs.values()) job.stop('서버가 종료됐어요');
    jobs.clear();
}

module.exports = {
    init,
    exit,
    info: {
        id: 'bg-keeper',
        name: 'Paw Post',
        description: 'Keeps API requests running while the browser is in the background, and notifies when they are done.',
    },
};
