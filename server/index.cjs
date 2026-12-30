/**
 * Paw Post (formerly Background Keeper) - server plugin
 *
 * SillyTavern stops a request to the AI when the browser connection closes. Here every request runs in a "job" that
 * belongs to the server: the job calls SillyTavern's own endpoint over a local connection, keeps the response, and the
 * browser can attach to it again at any byte. What nobody has collected is put on disk (shelf.cjs).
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
const { pipeline } = require('node:stream');
const { pathSource, hostSource, parseTarget } = require('./targets.cjs');
const { ReplyDetector } = require('./empty.cjs');
const { extractPreview } = require('./preview.cjs');
const { PushStore } = require('./push.cjs');
const { Shelf } = require('./shelf.cjs');
const { version } = require('../package.json');

/** Must match PROTOCOL in client/index.js. */
const PROTOCOL = 1;
/** Endpoints whose replies can be recognized as empty. */
const TEXT_PATHS = /^\/api\/(backends\/(chat-completions|text-completions|kobold)|novelai)\/generate$/;
/** Endpoints that may lead to a relay which hands over a slow answer later. */
const RESUME_PATHS = /^\/api\/(backends\/chat-completions\/generate|provider-request\/send)$/;
/** Changes with every server start, so the client knows that its jobs are gone. */
const BOOT = crypto.randomUUID();

const MB = 1024 * 1024;
const MAX_BODY = 500 * MB; // Same as SillyTavern
/** Finished responses in memory. Small rented servers have little of it: 1 GB means 51 MB here. */
const MAX_KEPT_BYTES = Math.min(256 * MB, Math.max(32 * MB, os.totalmem() * 0.05));
/** Finished responses on disk */
const MAX_SHELF_BYTES = 256 * MB;
const DAY = 24 * 60 * 60 * 1000;
/** Only the page that asked can use an answer, unless it is a text that recovery.js can offer to another one. */
const FINISHED_TTL = DAY;
const OFFERED_TTL = 3 * DAY;
/** Answer before proxies and tunnels give up on a silent request; the client simply asks again. */
const HEAD_WAIT = 45 * 1000;
/** A page in the background gets a streamed reply in a few large pieces, so the phone can rest in between. */
const HOLD_INTERVAL = 25 * 1000;
/** Pause before an empty reply is asked for again. */
const RETRY_DELAY = 1000;
/** How long an answer that is still being made is asked for again */
const RESUME_LIMIT = DAY;
/** Relays hold a request for minutes. One that answers sooner is given more and more time in between */
const HASTY = 30 * 1000;
/**
 * A broken connection says nothing about the answer, which is still being made. Network trouble may last, but a connection
 * that is cut again and again although the relay can be reached is another matter
 */
const MAX_BREAKS = 20;
const MAX_CUTS = 3;
/** Longer than any relay, or SillyTavern, holds a request: nothing will come any more */
const DEAD_AFTER = 10 * 60 * 1000;
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN']);
const CUT = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']);
/** Pages with many waiting requests only look in from time to time, which must not count as asleep */
const BRIEF_PAUSE = 10 * 1000;
/** How long a page has to confirm a finished reply before it counts as asleep. */
const PUSH_DELAY = 5 * 1000;
/** A confirmed chat reply is usually forgotten within seconds, once the chat is saved. */
const SAVED_DELAY = 20 * 1000;
/** After a restart pages need a moment to come back, and old news is not announced any more. */
const LATE_PUSH_DELAY = 20 * 1000;
const LATE_PUSH_AGE = 10 * 60 * 1000;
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
/** @type {Shelf|null} Null if the disk can't be used. Then everything stays in memory */
let shelf = null;
/** The server is about to end */
let closing = false;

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
        this.retryEmpty = meta.retryEmpty !== false;
        /** What counts as a refusal, which is asked for again as well. Null: nothing */
        this.refusals = meta.refusals ? {
            phrases: (Array.isArray(meta.refusals.phrases) ? meta.refusals.phrases : []).filter(x => typeof x === 'string').slice(0, 100).map(x => x.slice(0, 200)),
            limit: Math.min(2000, Math.max(50, Number(meta.refusals.limit) || 300)),
        } : null;
        /** Whether an answer that is still being made is asked for again until it is there, and how often it was */
        this.resumes = meta.resume === true && !target.external && RESUME_PATHS.test(target.url.pathname);
        this.resumed = 0;
        this.hasty = 0;
        /** What the relay said, and when @type {{ minutes: number, at: number }|null} */
        this.waiting = null;
        /** The relay has begun anew instead of going on */
        this.startedOver = false;
        /** Between two questions */
        this.paused = false;
        /** What was asked, to find another request for the very same answer. Never written to disk */
        this.asked = '';
        /** ID of the key it was asked with. Empty: not known, or none of SillyTavern's */
        this.keyId = '';
        /** Another request has already brought its page the very same answer */
        this.delivered = false;
        /** It has brought an answer, and not a failure or nothing */
        this.good = false;
        /** Broken connections since the relay was last heard of, and how many of them it had accepted */
        this.breaks = 0;
        this.cuts = 0;
        /** Its notification was left to another one that was still on its way */
        this.heldBack = false;
        this.polledAt = 0;
        /** @type {''|'empty'|'refused'} Why it was asked for again the last time */
        this.reason = '';
        this.empty = false;
        this.refused = false;
        /** Holds back the beginning of a reply @type {Trial|null} */
        this.trial = null;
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
        /** Cut off by the end of the server */
        this.interrupted = false;
        /** Whether it was decided if this is announced */
        this.announced = false;
        /** Where the response begins in its file. While it is 0, the response is in memory */
        this.shelved = 0;
        this.shelving = false;
        /** The disk is full, for example */
        this.unwritable = false;
        this.result = null;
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
            // An answer that is being made elsewhere is made, and paid for, whether somebody waits or not
            // A little longer than resume() goes on, so that it ends with what the relay says
            const patience = this.resumed ? Math.max(1000, this.createdAt + RESUME_LIMIT + 10 * 60 * 1000 - Date.now()) : this.orphanMs;
            this.orphanTimer = setTimeout(() => this.stop('화면이 돌아오지 않아 중지했어요'), patience);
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
        // With the trial goes the whole request
        this.request = null;
        this.trial = null;
        clearTimeout(this.orphanTimer);
        this.emit('end');
        if (closing) return;
        // Most answers are collected before this, and never touch the disk. What the user has stopped is gone by then
        setTimeout(() => {
            this.announce();
            if (!this.received) this.shelve();
        }, PUSH_DELAY + (Date.now() - this.polledAt < 2 * BRIEF_PAUSE ? BRIEF_PAUSE : 0)).unref?.();
        trim();
    }

    /** It is asked for once more. Pages that wait are told, and if none is awake, the phone is. */
    retry(reason) {
        this.retries++;
        this.reason = reason;
        this.request = null;
        this.trial = null;
        // It begins anew, and so does the clock of the relay
        this.waiting = null;
        this.hasty = 0;
        console.log(`[bg-keeper] ${reason === 'empty' ? 'Empty reply' : 'Refusal'}, asking again (${this.retries}/${this.maxRetries})`);
        this.emit('retry');
        const { retries } = this;
        if (this.notify?.retryBody) setTimeout(() => {
            if (this.done || this.viewers > 0 || this.retries !== retries || !push.has(this.user, this.notify.device)) return;
            const { device, title, retryBody, icon, tag } = this.notify;
            push.send(this.user, device, {
                title: String(title).replaceAll('{{preview}}', '').replaceAll('{{time}}', '').trim().slice(0, 100) || 'SillyTavern',
                body: String(retryBody?.[reason] ?? '').replace('{{count}}', `${retries}/${this.maxRetries}`).slice(0, 400),
                icon: iconUrl(icon), tag: String(tag ?? '').slice(0, 100),
                // Without a sound: what matters is still to come
                mode: 'popup',
            }).catch(() => { });
        }, PUSH_DELAY).unref?.();
    }

    /**
     * The relay is still working on it, and hands it over when the same request comes again. That doesn't count as a retry.
     * @param {{ minutes: number }} waiting
     * @param {number} lasted How long it took to say so
     * @returns {number} After how many milliseconds to ask, 0: not again
     */
    resume({ minutes }, lasted) {
        const now = Date.now();
        if (now - this.createdAt > RESUME_LIMIT) return 0;
        this.waiting ??= { minutes, at: now };
        const passed = now - this.waiting.at;
        // It rounds, so a shorter time proves nothing
        if (passed > 3 * 60 * 1000) {
            // Its clock has begun anew: it had forgotten the first one and has started another, and the next would be one more
            if (minutes < this.waiting.minutes + passed / 60000 / 2 && minutes <= this.waiting.minutes + 1) {
                console.warn('[bg-keeper] The relay has started over instead of going on, so it is not asked again');
                this.startedOver = true;
                return 0;
            }
            this.waiting = { minutes, at: now };
        }
        this.hasty = lasted < HASTY ? this.hasty + 1 : 0;
        this.breaks = 0;
        this.cuts = 0;
        this.resumed++;
        this.paused = true;
        this.request = null;
        this.trial = null;
        console.log(`[bg-keeper] The answer is still being made, asking again (${this.resumed})`);
        this.watch(0);
        this.emit('retry');
        // It may take hours, so it doesn't speak for the others any more
        for (const job of this.resumed === 1 && this.notify ? jobs.values() : []) {
            if (!job.heldBack || job.page !== this.page || job.notify.tag !== this.notify.tag) continue;
            job.heldBack = false;
            job.sendPush().catch(error => console.warn('[bg-keeper] Notification failed:', error.message));
        }
        return RETRY_DELAY * 2 ** Math.min(this.hasty, 5);
    }

    /**
     * The connection broke while the relay was working on it.
     * @param {'cut'|'unreachable'} how
     * @returns {number} After how many milliseconds to ask, 0: not again
     */
    reconnect(how) {
        this.breaks++;
        this.cuts = how === 'cut' ? this.cuts + 1 : 0;
        if (this.breaks > MAX_BREAKS || this.cuts > MAX_CUTS || Date.now() - this.createdAt > RESUME_LIMIT) return 0;
        this.paused = true;
        this.request = null;
        this.trial = null;
        console.log(`[bg-keeper] The connection to the relay broke, asking again (${this.breaks})`);
        return Math.min(5 * 60 * 1000, 2500 * 2 ** this.breaks);
    }

    /** Whether both have asked for the very same. With another key it was another one */
    isSameAs(twin) {
        return twin !== this && !!this.asked && twin.asked === this.asked && twin.user === this.user && !(twin.keyId && this.keyId && twin.keyId !== this.keyId);
    }

    /**
     * The relay has handed the answer over and forgotten it. Another request for the same one, left behind by a page that
     * is gone for example, would start and charge a new one with its next question. So it gets this one.
     */
    share() {
        for (const twin of this.asked ? jobs.values() : []) {
            // One that has only seen signs of life may hang on a dead connection, and would ask, and be charged, once more later
            const isHeld = this.good && twin.waiting && twin.trial && !twin.trial.released && twin.trial.detector.isSilent;
            if (twin.done || !(twin.paused || isHeld) || !this.isSameAs(twin)) continue;
            const { request } = twin;
            twin.head(this.status, this.statusMessage, this.headers);
            for (const chunk of this.chunks) twin.push(chunk);
            twin.good = this.good;
            twin.finish();
            request?.destroy();
        }
    }

    announce() {
        if (!this.notify || this.cancelled || this.announced) return;
        this.announced = true;
        this.sendPush().catch(error => console.warn('[bg-keeper] Notification failed:', error.message)).finally(() => {
            // Not once more after the next restart
            this.updateShelf();
        });
    }

    /** What has changed since it was written. The file may be gone meanwhile. */
    updateShelf() {
        if (this.shelved) shelf?.update(this.id, this.describe(), this.shelved).catch(() => { });
    }

    /** Whether it would be missed after a restart. 499: stopped before there was anything */
    get isWorthKeeping() {
        return this.done && this.status !== 499 && !this.shelved && (!this.received || this.kind === 'chat') && jobs.get(this.id) === this;
    }

    /** Moves the response from memory to disk. */
    async shelve() {
        if (!shelf || this.shelving || !this.isWorthKeeping) return;
        this.shelving = true;
        try {
            const { received } = this;
            const start = await shelf.write(this.id, this.describe(), this.chunks);
            // exit() has written it as well
            if (closing) return;
            // Collected or stopped while it was being written
            if (jobs.get(this.id) !== this) return shelf.remove(this.id);
            this.shelved = start;
            this.chunks = [];
            if (this.received !== received) this.updateShelf();
        } catch (error) {
            this.unwritable = true;
            console.warn('[bg-keeper] An answer could not be written to disk and stays in memory:', error.message);
        } finally {
            this.shelving = false;
        }
    }

    /** The same, without waiting. */
    shelveNow() {
        if (!shelf || !this.isWorthKeeping) return;
        try {
            shelf.writeNow(this.id, this.describe(), this.chunks);
        } catch (error) {
            console.warn('[bg-keeper] An answer could not be written to disk:', error.message);
        }
    }

    /** Everything that is needed after a restart. The request itself, with its headers and keys, is never written. */
    describe() {
        const { id, user, page, kind, info, notify, createdAt, finishedAt, status, statusMessage, headers, size, error, retries, resumes, resumed, empty, refused, reason, received, delivered, pushed, announced, interrupted, cancelled } = this;
        return {
            id, user, page, kind, info, notify, createdAt, finishedAt, status, statusMessage, headers, size, error, retries, resumes, resumed, empty, refused, reason, received, delivered, pushed, announced, interrupted, cancelled,
            url: this.target.external ? this.target.url.origin + this.target.url.pathname : this.target.url.pathname,
            result: notify ? this.outcome() : null,
        };
    }

    /** @returns {Job|null} */
    static restore(description, start) {
        const target = parseTarget(description.url);
        if (!target || !ID.test(description.id)) return null;
        const job = new Job(description.id, String(description.user), target, description);
        clearTimeout(job.orphanTimer);
        for (const key of ['createdAt', 'finishedAt', 'status', 'statusMessage', 'headers', 'size', 'error', 'retries', 'resumes', 'resumed', 'empty', 'refused', 'reason', 'received', 'delivered', 'pushed', 'announced', 'interrupted', 'cancelled', 'result']) job[key] = description[key];
        job.done = true;
        job.shelved = start;
        return job;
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
        if (this.result) return this.result;
        // Images are only checked for an error message, and those are short
        const skip = this.kind === 'image' && this.size > MB;
        const { text, error } = skip ? { text: '', error: '' } : extractPreview(this.chunks, this.contentType);
        const failure = error || this.error || (this.status >= 400 ? `HTTP ${this.status}` : '');
        const result = { text, failure };
        if (this.done) this.result = result;
        return result;
    }

    /** Runs only if no page has confirmed the reply: the page is suspended or gone. */
    async sendPush() {
        if (this.received || this.cancelled || !jobs.has(this.id)) return;
        const { device, title, body, errorTitle, errorBody, icon, tag, mode, errors, single } = this.notify;
        // Extensions often ask in several parts. The last one speaks for all
        if (single && [...jobs.values()].some(x => x !== this && x.page === this.page && x.notify?.tag === tag && ((!x.done && !x.resumed) || x.finishedAt > this.finishedAt || (x.finishedAt === this.finishedAt && x.id > this.id)))) {
            this.heldBack = true;
            return;
        }
        if (!push.has(this.user, device)) return;
        const { text, failure } = this.outcome();
        // Whoever was told that it is asked for again has to hear how that ended
        const isQuiet = !!failure && !errors;
        if (isQuiet && !(this.retries && this.notify.retryBody)) return;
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
            mode: isQuiet ? 'popup' : mode,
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
            size: this.size, error: this.error, cancelled: this.cancelled, retries: this.retries, received: this.received, delivered: this.delivered,
            attached: this.viewers > 0 || Date.now() - this.polledAt < 2 * BRIEF_PAUSE, resumes: this.resumes, resumed: this.resumed,
        };
    }
}

function drop(job) {
    jobs.delete(job.id);
    if (job.shelved) shelf?.remove(job.id);
}

/** Forgets finished jobs that are too old, or too many to keep. Running jobs are never touched. */
function trim() {
    let inMemory = 0;
    let onDisk = 0;
    const finished = [...jobs.values()].filter(job => job.done).sort((a, b) => Number(a.received) - Number(b.received) || b.finishedAt - a.finishedAt);
    for (const job of finished) {
        if (job.shelved) onDisk += job.size; else inMemory += job.size;
        if (job.viewers > 0) continue;
        const expired = Date.now() - job.finishedAt > (job.info ? OFFERED_TTL : FINISHED_TTL);
        // The newest one stays whatever its size: its page may only be asleep
        const tooMany = job !== finished[0] && (job.shelved ? onDisk > MAX_SHELF_BYTES : inMemory > MAX_KEPT_BYTES);
        if (expired) drop(job);
        else if (tooMany && shelf && job.isWorthKeeping && !job.unwritable) job.shelve();
        else if (tooMany) drop(job);
    }
}

const isLoopback = (address) => address === '::1' || address.startsWith('127.');

/** Stands between a response and its job, and keeps it back until there is a reply in it. */
class Trial {
    constructor(job, again) {
        this.job = job;
        this.again = again;
        this.startedAt = Date.now();
        this.detector = new ReplyDetector(job.refusals, { resume: job.resumes, judge: job.maxRetries > 0 });
        this.head = (...head) => {
            this.saved = head;
            // Errors are passed on as they are. Only some filters report themselves as one
            if (head[0] !== 200 && !job.refusals && !job.resumes) this.release();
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
        // Stopped, or served by another one
        if (job.done) return;
        const broken = this.howBroken(error);
        if (broken && job.waiting) {
            const pause = job.reconnect(broken);
            if (!pause) return job.finish('중계 서버와 연결이 자꾸 끊겨서 이어 받기를 멈췄어요. 똑같이 다시 요청하면(재생성) 만들던 답을 이어 받을 수 있어요');
            setTimeout(() => { if (!job.done) this.again(); }, pause).unref?.();
            return;
        }
        const verdict = this.released || error || !this.saved ? '' : this.detector.end();
        if (verdict === 'waiting') {
            const pause = job.resume(this.detector.waiting, Date.now() - this.startedAt);
            if (pause) {
                setTimeout(() => { if (!job.done) this.again(); }, pause).unref?.();
                return;
            }
            // What the relay says, that it costs nothing to ask again, is not true then
            if (job.startedOver) return job.finish('중계 서버가 앞의 요청을 잊고 새로 만들기 시작한 것 같아서 이어 받기를 멈췄어요. 다시 보내면 요금이 또 나갈 수 있으니, 중계 서버에 답이 와 있는지 먼저 확인하세요');
        }
        const empty = verdict === 'empty' && this.saved[0] === 200;
        const refused = verdict === 'refused';
        if (((empty && job.retryEmpty) || refused) && job.retries < job.maxRetries) {
            job.retry(verdict);
            setTimeout(() => { if (!job.done) this.again(); }, RETRY_DELAY).unref?.();
            return;
        }
        job.empty = empty;
        job.refused = refused;
        this.release();
        job.finish(error);
        const isOver = verdict !== 'waiting' && !error && !broken && !job.cancelled;
        // Looked at now, because later it may be on disk
        job.good = isOver && !!job.asked && job.status === 200 && !empty && !refused && !job.outcome().failure;
        if (isOver) job.share();
    }

    /**
     * Whether the connection ended before anything but signs of life had come. SillyTavern ends its own response as if
     * nothing had happened, or reports it as an error of its own.
     * @returns {''|'cut'|'unreachable'}
     */
    howBroken(error) {
        if (this.released) return '';
        if (error || !this.saved || this.saved[0] === 200) return this.detector.isSilent ? 'cut' : '';
        if (this.saved[0] !== 502) return '';
        try {
            const { error: reason } = JSON.parse(Buffer.concat(this.chunks).toString());
            return UNREACHABLE.has(reason?.code) || reason === 'The provider could not be reached.' ? 'unreachable' : CUT.has(reason?.code) ? 'cut' : '';
        } catch {
            return '';
        }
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
        const sink = job.maxRetries || job.resumes ? new Trial(job, again) : job;
        if (sink instanceof Trial) job.trial = sink;
        job.request = request;
        if (sink instanceof Trial && job.waiting) {
            const timer = setTimeout(() => {
                if (sink.released || job.request !== request) return;
                sink.finish('connection lost');
                request.destroy();
            }, DEAD_AFTER);
            timer.unref?.();
            request.on('close', () => clearTimeout(timer));
        }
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
            if (job.done || sink.ended || onConnectionError?.(error)) return;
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

    /** @type {any} What is asked, as far as it matters for asking again hours later */
    let question = null;
    if (job.resumes && url.pathname.endsWith('/generate')) {
        try { question = body[0] === 0x7b ? JSON.parse(body.toString()) : null; } catch { /* SillyTavern says what is wrong with it */ }
        // Only an address of the user's own can lead to a relay
        job.resumes = question?.chat_completion_source === 'custom' || !!question?.reverse_proxy;
    }
    if (job.resumes) job.asked = crypto.createHash('sha256').update(`${url.pathname}\n`).update(body).digest('hex');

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
    /**
     * SillyTavern looks for the key that is in use at the moment of each request. After hours that may be the one of
     * another connection, which this address must never see. So the first one is noted, by its ID, and asked for from then on.
     * @returns {Promise<string>} Empty if it can't be told
     */
    const findKey = (index = 0) => new Promise((resolve) => {
        const transport = secure ? https : http;
        const { 'x-csrf-token': token = '', cookie = '', authorization = '', host = '', 'user-agent': agent = '' } = headers;
        const session = Object.fromEntries(Object.entries({ 'x-csrf-token': token, cookie, authorization, host, 'user-agent': agent }).filter(x => x[1]));
        const request = transport.request({
            host: hosts[index], port, method: 'POST', path: '/api/secrets/read', agent: new transport.Agent(), rejectUnauthorized: false,
            headers: { ...session, 'content-type': 'application/json', 'content-length': 2, 'accept-encoding': 'identity' },
        }, (response) => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', () => resolve(''));
            response.on('end', () => {
                try {
                    const keys = JSON.parse(Buffer.concat(chunks).toString()).api_key_custom;
                    // Without a key it must stay without one: no key has this ID
                    resolve(response.statusCode === 200 ? String(keys?.find(x => x.active)?.id ?? 'none') : '');
                } catch {
                    resolve('');
                }
            });
        });
        request.setTimeout(30 * 1000, () => request.destroy());
        request.on('error', () => resolve(index + 1 < hosts.length ? findKey(index + 1) : ''));
        request.end('{}');
    });
    let key = job.resumes && question?.chat_completion_source === 'custom' && !question.custom_auth && !question.secret_id ? findKey() : null;
    question = null;
    key?.then(id => { job.keyId = id; });
    const again = async () => {
        if (key) {
            const id = await key;
            if (job.done) return;
            if (id) {
                key = null;
                // At the end, where it wins over an empty one that is there already
                body = Buffer.concat([body.subarray(0, body.lastIndexOf('}')), Buffer.from(`,"secret_id":${JSON.stringify(id)}}`)]);
                headers['content-length'] = body.length;
            } else if (job.waiting) {
                return job.finish('쓰던 API 키를 확인하지 못해서 이어 받기를 멈췄어요. 똑같이 다시 요청하면(재생성) 만들던 답을 이어 받을 수 있어요');
            }
        }
        job.paused = false;
        send();
    };
    send();
}

/** Relays a job to a page, starting at a byte offset. */
function attach(job, offset, res, { hold = false, brief = false } = {}) {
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
        // A stopped response must not look like a complete one. If the server ends, the page asks the next one
        if (job.cancelled || closing) {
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
        job.off('retry', askBack);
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
        if (job.shelved && offset >= job.size) {
            res.end();
            return leave();
        }
        if (job.shelved) {
            pipeline(shelf.read(job.id, job.shelved + offset), res, (error) => {
                // Somebody has deleted the file
                if (error?.code === 'ENOENT') drop(job);
                leave();
            });
            return;
        }
        job.from(offset).forEach(write);
        if (job.done) {
            res.end();
            return leave();
        }
        if (hold) holding = setInterval(flush, HOLD_INTERVAL);
        job.on('data', write);
        job.on('end', end);
    };

    /** Nothing yet. The page asks again at once, and hears what has happened meanwhile. */
    const askBack = () => {
        if (closed) return;
        res.set({ 'X-BGK-Pending': '1', 'X-BGK-Retries': `${job.retries}/${job.maxRetries}`, 'X-BGK-Reason': job.reason, 'X-BGK-Resumed': String(job.resumed), 'Cache-Control': 'no-store' }).status(202).end();
        leave();
    };

    job.watch(1);
    // Leaving only stops the relay. The job goes on.
    res.on('close', leave);
    if (job.status) return begin();
    if (brief) {
        job.polledAt = Date.now();
        return askBack();
    }
    job.once('head', begin);
    job.once('retry', askBack);
    waiting = setTimeout(askBack, HEAD_WAIT);
}

const missing = (res) => res.set('X-BGK-Missing', '1').status(404).json({ error: 'job not found' });
const gone = (res) => res.set('X-BGK-Cancelled', '1').status(410).json({ error: 'cancelled' });

/** The process may live a little longer than this plugin. The next one has the answers, so the page must try again. */
function isOver(req) {
    if (closing) req.socket.destroy();
    return closing;
}

function findJob(req, res) {
    if (isOver(req)) return null;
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
    // Not before the request has been read completely, which takes time
    if (isOver(req)) return;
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
        drop(job);
    }
    return count;
}

/** Finds what the server had kept before it was restarted. */
async function openShelf(folder) {
    try {
        shelf = new Shelf(folder);
        const late = [];
        for (const { description, start } of await shelf.open()) {
            const job = Job.restore(description, start);
            if (!job) {
                shelf.remove(description.id);
                continue;
            }
            jobs.set(job.id, job);
            if (!job.received && Date.now() - job.finishedAt < LATE_PUSH_AGE) late.push(job);
        }
        const announce = () => { for (const job of late) setTimeout(() => job.announce(), LATE_PUSH_DELAY).unref?.(); };
        // SillyTavern may have a lot to do before pages can reach it
        if (late.length && process.serverEvents) process.serverEvents.once('server-started', announce); else announce();
        trim();
    } catch (error) {
        shelf = null;
        console.warn('[bg-keeper] The data folder cannot be used. Answers will not survive a restart:', error.message);
    }
}

async function init(router) {
    const folder = path.join(globalThis.DATA_ROOT ?? path.join(process.cwd(), 'data'), '_bg-keeper');
    push = new PushStore(folder);
    closing = false;
    await openShelf(path.join(folder, 'kept'));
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
        if (job) attach(job, Math.max(0, Number.parseInt(String(req.query.offset), 10) || 0), res, { hold: req.query.hold === '1', brief: req.query.brief === '1' });
    });
    // The page says how much it has. The answer tells it whether that is everything.
    router.post('/jobs/:id/received', (req, res) => {
        if (cancelled.has(String(req.params.id))) return gone(res);
        const job = findJob(req, res);
        if (!job) return;
        if (!job.done || !(Number(req.body?.bytes) >= job.size)) return res.json({ complete: false });
        job.received = true;
        // Those that wait for the same get the same. Nobody needs it twice, unless their own page is still there
        for (const twin of job.good ? jobs.values() : []) {
            if (twin.delivered || !job.isSameAs(twin)) continue;
            // Only what a relay has kept is the same for both. Everything else was made, and paid for, on its own
            if (!(job.resumed || twin.resumed) || (twin.done && twin.finishedAt < job.createdAt)) continue;
            twin.delivered = true;
            twin.updateShelf();
        }
        const { text, failure } = job.notify ? job.outcome() : { text: '', failure: '' };
        res.json({ complete: true, error: job.error, pushed: job.pushed, preview: text, failure, retries: job.retries, empty: job.empty, refused: job.refused, reason: job.reason, interrupted: job.interrupted });
        // Chat replies stay until the chat is saved, in case the page dies before that
        if (job.kind === 'chat') {
            job.updateShelf();
            setTimeout(() => job.shelve(), SAVED_DELAY).unref?.();
            return;
        }
        // Must not be offered again after a restart
        if (job.shelved) shelf?.remove(job.id);
        setTimeout(() => drop(job), CONFIRMED_TTL).unref?.();
    });
    router.post('/forget', (req, res) => {
        if (isOver(req)) return;
        const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
        for (const id of ids) {
            const job = jobs.get(id);
            if (job?.done && job.user === userOf(req)) drop(job);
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
    closing = true;
    for (const job of jobs.values()) {
        // What has arrived so far is kept as well
        const { request } = job;
        if (job.trial?.chunks.length && !job.trial.detector.isSilent) job.trial.release();
        job.interrupted = !job.done;
        job.finish(job.resumed ? 'SillyTavern 서버가 꺼져서 이어 받기가 멈췄어요. 똑같이 다시 요청하면(재생성) 만들던 답을 이어 받을 수 있어요' : 'SillyTavern 서버가 꺼져서 답장이 중간에 끊겼어요');
        job.shelveNow();
        request?.destroy();
    }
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
