/** Answers that take hours. In a file of its own, because the clock is moved here. */
const test = require('node:test');
const assert = require('node:assert');

const WAITING = (minutes, words = '똑같이 물어보면 이어 받아요.', type = 'deferred_waiting') => ({ error: { message: `아직 답을 만들고 있어요 (접수한 지 ${minutes}분). ${words}`, type, code: 504 } });

test('an answer that is still being made is told from everything else', () => {
    const { ReplyDetector } = require('../server/empty.cjs');
    const sse = (...events) => ': queued\n\n: in_progress\n\n' + events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n';
    const delta = (content, more) => ({ choices: [{ delta: { content, ...more } }] });
    const judge = (body, options, refusals = null) => {
        const detector = new ReplyDetector(refusals, options);
        const bytes = Buffer.from(body);
        for (let i = 0; i < bytes.length; i += 11) detector.feed(bytes.subarray(i, i + 11));
        return { verdict: detector.end(), detector };
    };
    const refusals = { phrases: ['이어 받아요', 'blocked'], limit: 300 };
    for (const [options, list] of [[{ resume: true, judge: false }, null], [{ resume: true }, null], [{ resume: true }, refusals]]) {
        for (const body of [sse(WAITING(4)), JSON.stringify(WAITING(4)), `   ${JSON.stringify(WAITING(4))}`]) {
            const { verdict, detector } = judge(body, options, list);
            assert.equal(verdict, 'waiting', body);
            assert.deepEqual(detector.waiting, { minutes: 4 });
        }
        for (const other of [
            // It says not to send it again
            WAITING(4, '이어 받기가 안 되니 다시 보내지 말고 기다리세요.'),
            WAITING(4, '다시 보내지 말고 기다리면 이어 받아요.'), WAITING(4, ''), WAITING(4, undefined, 'deferred_error'),
            { error: { type: 'deferred_waiting' } }, { error: '이어 받아요' }, { error: { message: '이어 받아요' } },
        ]) for (const body of [sse(other), JSON.stringify(other)]) assert.equal(judge(body, options, list).verdict, '', body);
        assert.equal(judge(sse(delta('네')), options, list).verdict, '');
        // Something was there already
        assert.notEqual(judge(sse(delta('네'), WAITING(4)), options, list).verdict, 'waiting');
    }
    // Not asked for: as before
    assert.equal(judge(sse(WAITING(4))).verdict, '');
    // Without judging, thoughts and empty replies go through at once, as if nothing stood in between
    const only = { resume: true, judge: false };
    for (const body of [sse(delta('', { reasoning_content: 'hm' })), sse(delta('')), sse({ error: { message: 'quota' } }), '', ': a\n\n', 'data: [DONE]\n\n', '{"choices":[]}', '<html>']) assert.equal(judge(body, only).verdict, '', body);
    const early = new ReplyDetector(null, only);
    early.feed(Buffer.from(': queued\n\n'));
    assert.deepEqual([early.found, early.isSilent], [false, true]);
    early.feed(Buffer.from(`data: ${JSON.stringify(delta('', { reasoning_content: 'hm' }))}\n\n`));
    assert.deepEqual([early.found, early.isSilent], [true, false]);
    // A large body, an image for example, isn't collected
    const large = new ReplyDetector(null, only);
    large.feed(Buffer.from(`{"data":"${'x'.repeat(20000)}`));
    assert.equal(large.found, true);
    const line = new ReplyDetector(null, only);
    line.feed(Buffer.from(`data: {"data":"${'x'.repeat(20000)}`));
    assert.equal(line.found, true);
    // Neither is what comes in pieces of another kind
    for (const piece of ['{"text":"a"}\n', '{"e', '[', 'plain']) {
        const other = new ReplyDetector(null, only);
        other.feed(Buffer.from(piece));
        assert.equal(other.found, piece !== '{"e', piece);
    }
});

/** A small fetch: the timeouts of the real one get confused when the clock is moved. */
const ask = (url, { method = 'GET', body, signal } = {}) => new Promise((resolve, reject) => {
    const request = require('node:http').request(url, { method, signal }, (response) => {
        const chunks = [];
        const text = new Promise((done, fail) => {
            response.on('data', x => chunks.push(x)).on('end', () => done(Buffer.concat(chunks).toString())).on('error', fail);
        });
        text.catch(() => { });
        resolve({ status: response.statusCode, headers: new Headers(response.headers), text: () => text, json: async () => JSON.parse(await text) });
    });
    request.on('error', reject).end(body);
});

/** The plugin, a page, and a relay that says what it is told to. Time only passes when the test says so. */
async function withRelay(t, answers, { keys = [{ id: 'key-1', active: true }] } = {}) {
    const http = require('node:http');
    const fs = require('node:fs');
    globalThis.DATA_ROOT = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bgk-'));
    const plugin = require('../server/index.cjs');
    const routes = {};
    await plugin.init({ get: (route, handler) => { routes[`GET ${route}`] = handler; }, post: (route, handler) => { routes[`POST ${route}`] = handler; } });
    const asked = [];
    const closed = [];
    const vault = { keys };
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        res.status = (code) => { res.statusCode = code; return res; };
        res.set = (name, value) => { for (const [key, x] of Object.entries(typeof name === 'string' ? { [name]: value } : name)) res.setHeader(key, x); return res; };
        res.json = (data) => res.end(JSON.stringify(data));
        Object.assign(req, { query: Object.fromEntries(url.searchParams) });
        const [, id, action] = /^\/jobs\/([^/]+)\/(stream|received)$/.exec(url.pathname) ?? [];
        Object.assign(req, { params: { id } });
        if (action === 'stream') return routes['GET /jobs/:id/stream'](req, res);
        if (url.pathname === '/run') return routes['POST /run'](req, res);
        let body = '';
        for await (const chunk of req) body += chunk;
        if (url.pathname === '/cancel') return routes['POST /cancel'](Object.assign(req, { body: JSON.parse(body) }), res);
        if (action) return routes['POST /jobs/:id/received'](Object.assign(req, { body: JSON.parse(body) }), res);
        if (url.pathname === '/jobs') return routes['GET /jobs'](req, res);
        if (url.pathname === '/api/secrets/read') return vault.keys ? res.json({ api_key_custom: vault.keys }) : res.status(500).end();
        asked.push(body);
        res.on('close', () => { if (!res.writableEnded) closed.push(asked.length); });
        const answer = typeof answers === 'function' ? answers() : answers[asked.length - 1] ?? answers.at(-1);
        // Nothing: it never ends
        if (answer === undefined) return res.write(': queued\n\n');
        if (typeof answer === 'function') return answer(res);
        const { status = 200, stream = true, data } = answer;
        res.statusCode = status;
        res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
        res.end(stream ? `: queued\n\ndata: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n` : JSON.stringify(data));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    t.after(async () => { t.mock.timers.reset(); await plugin.exit(); server.closeAllConnections(); server.close(); });
    const settle = () => new Promise(resolve => { let n = 0; const next = () => (++n > 40 ? resolve() : setImmediate(() => http.get(`${base}/jobs`, r => r.resume().on('end', next)))); next(); });
    const jobs = async () => (await ask(`${base}/jobs`)).json();
    return {
        base, asked, closed, settle, jobs, vault, exit: () => plugin.exit(),
        pass: async (ms) => { t.mock.timers.tick(ms); await settle(); },
        run: (id, { body = BODY, ...meta } = {}, signal) => {
            const description = Buffer.from(JSON.stringify({ id, page: 'page-12345678', url: '/api/backends/chat-completions/generate', headers: {}, kind: 'chat', resume: true, ...meta }));
            const length = Buffer.alloc(4);
            length.writeUInt32BE(description.length);
            return ask(`${base}/run`, { method: 'POST', body: Buffer.concat([length, description, Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), signal });
        },
        stream: (id, more = '') => ask(`${base}/jobs/${id}/stream?offset=0${more}`),
        receive: async (id) => {
            const { length } = Buffer.from(await (await ask(`${base}/jobs/${id}/stream?offset=0`)).text());
            return (await ask(`${base}/jobs/${id}/received`, { method: 'POST', body: JSON.stringify({ bytes: length }) })).json();
        },
        cancel: (ids) => ask(`${base}/cancel`, { method: 'POST', body: JSON.stringify({ ids }) }),
    };
}
const BODY = { chat_completion_source: 'custom', custom_url: 'http://relay/v1', messages: [{ role: 'user', content: '안녕 ☕' }] };
const HOLD = 272 * 1000;
const ANSWER = { data: { choices: [{ delta: { content: '기다리던 답' } }] } };

test('an answer that is still being made is asked for until it is there', async (t) => {
    for (const stream of [true, false]) {
        await t.test(stream ? 'streamed' : 'whole', async (t) => {
            const relay = await withRelay(t, [{ stream, data: WAITING(4) }, { stream, data: WAITING(9) }, { stream, status: 504, data: WAITING(13) }, { ...ANSWER, stream }]);
            const first = await relay.run('job-resumes-1');
            assert.equal(first.headers.get('x-bgk-resumed'), '1');
            assert.equal(first.headers.get('x-bgk-retries'), '0/0');
            // Answers that come this fast get more and more time in between
            for (const [ms, count] of [[1900, 1], [200, 2], [3700, 2], [400, 3], [7700, 3], [400, 4]]) {
                await relay.pass(ms);
                assert.equal(relay.asked.length, count, `after ${ms}`);
            }
            const text = await (await relay.stream('job-resumes-1')).text();
            assert.match(text, /기다리던 답/);
            assert.doesNotMatch(text, /이어 받아요/);
            assert.deepEqual(relay.asked.map(x => JSON.parse(x)), [BODY, ...Array(3).fill({ secret_id: 'key-1', ...BODY })]);
            const [job] = await relay.jobs();
            assert.deepEqual([job.done, job.resumed, job.retries, job.status], [true, 3, 0, 200]);
        });
    }
});

test('it is only asked for again where that was chosen, and where it helps', async (t) => {
    const no = '이어 받기가 안 되니 다시 보내지 말고 기다리세요.';
    for (const [name, meta, data] of [
        ['switched off', { resume: false }, WAITING(4)], ['older page', { resume: undefined }, WAITING(4)], ['switched off, with retries', { resume: false, retries: 3 }, WAITING(4)],
        ['another endpoint', { url: '/api/sd/generate' }, WAITING(4)], ['no address of their own', { body: { ...BODY, chat_completion_source: 'claude' } }, WAITING(4)], ['no JSON', { body: 'x' }, WAITING(4)], ['not to be sent again', {}, WAITING(4, no)], ['not to be sent again, with retries', { retries: 3, refusals: { phrases: [], limit: 300 } }, WAITING(4, no)], ['another error', {}, { error: { message: 'quota', type: 'deferred_error' } }],
    ]) {
        await t.test(name, async (t) => {
            const relay = await withRelay(t, [{ data }]);
            assert.match(await (await relay.run('job-only-once', meta)).text(), new RegExp(data.error.type));
            await relay.pass(60 * 60 * 1000);
            assert.equal(relay.asked.length, 1);
        });
    }
});

test('retries for empty replies are counted on their own', async (t) => {
    const empty = { data: { choices: [{ delta: { content: '' }, finish_reason: 'stop' }] } };
    const relay = await withRelay(t, [{ data: WAITING(4) }, empty, { data: WAITING(4) }, { data: WAITING(5) }, empty, ANSWER]);
    await relay.run('job-both-kinds', { retries: 2 });
    for (let i = 0; i < 6; i++) await relay.pass(33 * 1000);
    assert.match(await (await relay.stream('job-both-kinds')).text(), /기다리던 답/);
    const [job] = await relay.jobs();
    assert.deepEqual([relay.asked.length, job.resumed, job.retries], [6, 3, 2]);
});

test('a retry begins anew, and so does the clock of the relay', async (t) => {
    const empty = { data: { choices: [{ delta: { content: '' }, finish_reason: 'stop' }] } };
    const relay = await withRelay(t, [{ data: WAITING(5) }, { data: WAITING(9) }, { data: WAITING(14) }, empty, { data: WAITING(5) }, { data: WAITING(9) }, ANSWER]);
    await relay.run('job-retried-1', { retries: 2 });
    for (let i = 0; i < 7; i++) await relay.pass(HOLD);
    assert.match(await (await relay.stream('job-retried-1')).text(), /기다리던 답/);
    assert.equal(relay.asked.length, 7);
});

test('only the key of the first request is used', async (t) => {
    const three = [{ data: WAITING(4) }, { data: WAITING(9) }, ANSWER];
    const switchTo = async (t, options, body, change) => {
        const relay = await withRelay(t, three, options);
        await relay.run('job-with-a-key', { body });
        await relay.settle();
        relay.vault.keys = change;
        await relay.pass(HOLD);
        await relay.pass(HOLD);
        return { asked: relay.asked.map(x => JSON.parse(x)), text: await (await relay.stream('job-with-a-key')).text() };
    };
    const other = [{ id: 'key-1', active: false }, { id: 'key-2', active: true }];
    await t.test('the user has changed the connection', async (t) => {
        const { asked, text } = await switchTo(t, {}, BODY, other);
        assert.deepEqual(asked.map(x => x.secret_id), [undefined, 'key-1', 'key-1']);
        assert.match(text, /기다리던 답/);
    });
    for (const nothing of ['', null]) {
        await t.test(`the extension says ${JSON.stringify(nothing)}`, async (t) => {
            const { asked } = await switchTo(t, {}, { ...BODY, secret_id: nothing, model: '}' }, other);
            assert.deepEqual(asked.map(x => [x.secret_id, x.model]), [[nothing, '}'], ['key-1', '}'], ['key-1', '}']]);
        });
    }
    await t.test('there was none', async (t) => {
        const { asked } = await switchTo(t, { keys: [] }, BODY, other);
        assert.deepEqual(asked.map(x => x.secret_id), [undefined, 'none', 'none']);
    });
    for (const [name, body] of [['by its ID', { ...BODY, secret_id: 'key-9' }], ['by the connection', { ...BODY, custom_auth: { version: 1 } }], ['in the request', { ...BODY, chat_completion_source: 'openai', reverse_proxy: 'http://relay/v1', proxy_password: 'x' }]]) {
        await t.test(`it is given ${name}`, async (t) => assert.deepEqual((await switchTo(t, {}, body, other)).asked, [body, body, body]));
    }
    await t.test("it can't be told", async (t) => {
        const { asked, text } = await switchTo(t, { keys: null }, BODY, other);
        assert.equal(asked.length, 1);
        assert.match(text, /API 키를 확인하지 못해서/);
    });
});

test('two requests for the same answer do not end in a second one', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER]);
    await relay.run('job-left-behind');
    // The user has asked the same again meanwhile
    assert.match(await (await relay.run('job-the-other')).text(), /기다리던 답/);
    await relay.pass(HOLD);
    assert.equal(relay.asked.length, 2);
    assert.match(await (await relay.stream('job-left-behind')).text(), /기다리던 답/);
    // Another question is none of its business
    await relay.run('job-third-one', { body: { ...BODY, model: 'x' } });
    assert.equal(relay.asked.length, 3);
});

test('pages may only look in from time to time', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, undefined]);
    await relay.run('job-looked-at');
    await relay.pass(3000);
    // Without waiting: the clock stands still here
    const answer = await relay.stream('job-looked-at', '&brief=1');
    assert.deepEqual([answer.status, answer.headers.get('x-bgk-resumed')], [202, '1']);
    // Nobody else takes it for abandoned in between, but not for ever
    assert.equal((await relay.jobs())[0].attached, true);
    await relay.pass(21 * 1000);
    assert.equal((await relay.jobs())[0].attached, false);
});

test('stopping ends it, during a request and in between', async (t) => {
    await t.test('in between', async (t) => {
        const relay = await withRelay(t, [{ data: WAITING(4) }]);
        await relay.run('job-stopped-1');
        await relay.cancel(['job-stopped-1']);
        await relay.pass(60 * 60 * 1000);
        assert.equal(relay.asked.length, 1);
        assert.deepEqual(await relay.jobs(), []);
    });
    await t.test('during a request', async (t) => {
        const relay = await withRelay(t, []);
        const running = relay.run('job-stopped-2').then(x => x.headers.has('x-bgk-cancelled'), () => true);
        await relay.settle();
        assert.equal(relay.asked.length, 1);
        await relay.cancel(['job-stopped-2']);
        assert.equal(await running, true);
        await relay.settle();
        assert.deepEqual(relay.closed, [1]);
        await relay.pass(60 * 60 * 1000);
        assert.equal(relay.asked.length, 1);
    });
});

test('nobody has to watch while it is being made, but not for ever', async (t) => {
    await t.test('longer than an ordinary request', async (t) => {
        let start;
        const relay = await withRelay(t, () => ({ data: WAITING(Math.round((Date.now() - (start ??= Date.now())) / 60000)) }));
        await relay.run('job-long-wait', { orphanMinutes: 30 });
        for (let hours = 0; hours < 23.5; hours += 1 / 12) await relay.pass(5 * 60 * 1000);
        assert.equal((await relay.jobs())[0].done, false);
        assert.ok(relay.asked.length > 250, String(relay.asked.length));
        for (let hours = 0; hours < 1; hours += 1 / 12) await relay.pass(5 * 60 * 1000);
        // With what the relay says, and not as if it had been stopped
        const [job] = await relay.jobs();
        assert.deepEqual([job.done, job.cancelled, job.status], [true, false, 200]);
        const count = relay.asked.length;
        await relay.pass(60 * 60 * 1000);
        assert.equal(relay.asked.length, count);
    });
    await t.test('an ordinary one ends as before', async (t) => {
        const relay = await withRelay(t, []);
        const page = new AbortController();
        relay.run('job-no-viewer', { orphanMinutes: 30 }, page.signal).catch(() => { });
        await relay.settle();
        page.abort();
        // Until the server has noticed
        while ((await relay.jobs())[0].attached) await relay.settle();
        await relay.pass(29 * 60 * 1000);
        assert.equal((await relay.jobs())[0].done, false);
        await relay.pass(2 * 60 * 1000);
        assert.equal((await relay.jobs())[0].cancelled, true);
    });
});

test('a relay that starts over each time is not asked again and again', async (t) => {
    for (const [seconds, limit] of [[272, 2], [130, 3], [100, 3], [62, 5], [32, 8]]) {
        await t.test(`it holds for ${seconds} seconds`, async (t) => {
            // It says the same every time, although time has passed
            const relay = await withRelay(t, [{ data: WAITING(Math.max(1, Math.round(seconds / 60))) }]);
            await relay.run('job-starts-over');
            for (let i = 0; i < 20; i++) await relay.pass(seconds * 1000);
            assert.ok(relay.asked.length <= limit, String(relay.asked.length));
            // Not what the relay says, that asking again costs nothing
            const text = await (await relay.stream('job-starts-over')).text();
            assert.match(text, /요금이 또 나갈 수/);
            assert.doesNotMatch(text, /이어 받아요/);
        });
    }
});

test('one that goes on is not taken for that', async (t) => {
    for (const seconds of [32, 62, 100, 118, 130, 150, 200, 272]) {
        for (const start of [0, 20, 29, 31, 50]) {
            const relay = await withRelay(t, () => ({ data: WAITING(Math.max(1, Math.round((Date.now() - began + start * 1000) / 60000))) }));
            const began = Date.now();
            await relay.run('job-goes-on');
            for (let i = 0; i < 12; i++) await relay.pass(seconds * 1000);
            assert.deepEqual([(await relay.jobs())[0].done, relay.asked.length], [false, 13], `${seconds} ${start}`);
            await relay.exit();
            t.mock.timers.reset();
        }
    }
});

test('the end of the server leaves no half reply behind', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, undefined]);
    await relay.run('job-restarted');
    await relay.pass(3000);
    assert.equal(relay.asked.length, 2);
    await relay.exit();
    const folder = require('node:path').join(globalThis.DATA_ROOT, '_bg-keeper', 'kept');
    const kept = require('node:fs').readFileSync(require('node:path').join(folder, 'job-restarted.kept'), 'utf8');
    assert.match(kept, /"status":502/);
    assert.match(kept, /이어 받기가 멈췄어요/);
    assert.doesNotMatch(kept, /queued|안녕/);
    assert.match(kept, /"resumes":true,"resumed":1/);
});

test('a quick one is announced as soon as the other turns out to take long', async (t) => {
    const { PushStore } = require('../server/push.cjs');
    const sent = [];
    t.mock.method(PushStore.prototype, 'has', () => true);
    t.mock.method(PushStore.prototype, 'send', async (_user, _device, message) => { sent.push(message.title); return { ok: true }; });
    let tell;
    const relay = await withRelay(t, [(res) => { tell = () => res.end(`data: ${JSON.stringify(WAITING(4))}\n\n`); }, ANSWER, ANSWER]);
    const notify = (title) => ({ device: 'device-12345678', title, body: '', tag: 'extension', single: true, mode: 'both' });
    const page = new AbortController();
    const slow = relay.run('job-still-made', { kind: 'other', notify: notify('slow') }, page.signal).catch(() => { });
    await relay.settle();
    await (await relay.run('job-ordinary-1', { kind: 'other', notify: notify('quick'), body: { ...BODY, model: 'x' } })).text();
    await relay.pass(HOLD);
    // It may still speak for both
    assert.deepEqual(sent, []);
    tell();
    await slow;
    await relay.settle();
    assert.deepEqual(sent, ['quick']);
    await relay.pass(5000);
    await relay.pass(18 * 1000);
    assert.deepEqual(sent, ['quick', 'slow']);
});

test('answers are announced although another one is still being made', async (t) => {
    const { PushStore } = require('../server/push.cjs');
    const sent = [];
    t.mock.method(PushStore.prototype, 'has', () => true);
    t.mock.method(PushStore.prototype, 'send', async (_user, _device, message) => { sent.push(message.title); return { ok: true }; });
    const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER, undefined]);
    const notify = (title) => ({ device: 'device-12345678', title, body: '', tag: 'extension', single: true, mode: 'both' });
    await relay.run('job-still-made', { kind: 'other', notify: notify('slow') });
    await (await relay.run('job-ordinary-1', { kind: 'other', notify: notify('quick'), body: { ...BODY, model: 'x' } })).text();
    await relay.pass(5100);
    assert.deepEqual(sent, ['quick']);
});

test('a page that looks in from time to time is not taken for asleep', async (t) => {
    const { PushStore } = require('../server/push.cjs');
    const sent = [];
    t.mock.method(PushStore.prototype, 'has', () => true);
    t.mock.method(PushStore.prototype, 'send', async (_user, _device, message) => { sent.push(message.title); return { ok: true }; });
    const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER]);
    await relay.run('job-looked-at', { kind: 'other', notify: { device: 'device-12345678', title: 'x', body: '', tag: 'extension', mode: 'both' } });
    await relay.stream('job-looked-at', '&brief=1');
    await relay.pass(2100);
    assert.equal((await relay.jobs())[0].done, true);
    await relay.pass(9000);
    assert.deepEqual(sent, []);
    await relay.pass(7000);
    assert.deepEqual(sent, ['x']);
});

const silent = (res) => res.end(': queued\n\n');
const cut = (res) => { res.write(': queued\n\n'); setImmediate(() => res.destroy()); };
const failed = (code) => ({ status: 502, stream: false, data: { error: { message: 'x', code } } });

test('a broken connection does not end the wait', async (t) => {
    const ways = [
        ['cut, streamed', silent], ['cut, whole', failed('ECONNRESET')], ['cut before SillyTavern', cut], ['unreachable', failed('ECONNREFUSED')],
        ['cut, asked for by the address', { status: 502, stream: false, data: { error: 'The provider could not be reached.' } }],
    ];
    for (const [name, way] of ways) {
        for (const retries of [0, 2]) {
            await t.test(`${name}${retries ? ', with retries' : ''}`, async (t) => {
                const relay = await withRelay(t, [{ data: WAITING(4) }, way, way, { data: WAITING(14) }, way, way, ANSWER]);
                await relay.run('job-broken-1', { retries });
                for (let i = 0; i < 8; i++) await relay.pass(HOLD);
                assert.match(await (await relay.stream('job-broken-1')).text(), /기다리던 답/);
                assert.deepEqual([relay.asked.length, new Set(relay.asked.slice(1)).size], [7, 1]);
            });
        }
    }
    await t.test('no internet for half an hour', async (t) => {
        const relay = await withRelay(t, [{ data: WAITING(4) }, ...Array(10).fill(failed('ENOTFOUND')), ANSWER]);
        await relay.run('job-broken-1');
        for (let i = 0; i < 70; i++) await relay.pass(30 * 1000);
        assert.match(await (await relay.stream('job-broken-1')).text(), /기다리던 답/);
    });
    // SillyTavern doesn't tell the reason there
    const noProvider = { status: 502, stream: false, data: { error: 'The provider could not be reached.' } };
    for (const [name, way, count] of [['cut each time', silent, 5], ['no internet for hours', failed('ENOTFOUND'), 22], ['no internet for hours, address of their own', noProvider, 22]]) {
        await t.test(name, async (t) => {
            const relay = await withRelay(t, [{ data: WAITING(4) }, way]);
            await relay.run('job-broken-1');
            for (let i = 0; i < 60; i++) await relay.pass(HOLD);
            assert.equal(relay.asked.length, count);
            const end = await relay.stream('job-broken-1');
            assert.match(await end.text(), /연결이 자꾸 끊겨서.*이어 받을 수 있어요/);
            assert.notEqual(end.status, 200);
        });
    }
    await t.test('nothing comes any more', async (t) => {
        const relay = await withRelay(t, [{ data: WAITING(4) }, res => res.write(': queued\n\n'), ANSWER]);
        await relay.run('job-broken-1');
        await relay.pass(HOLD);
        await relay.pass(9 * 60 * 1000);
        assert.equal(relay.asked.length, 2);
        await relay.pass(62 * 1000);
        assert.deepEqual(relay.closed, [2]);
        await relay.pass(6000);
        assert.match(await (await relay.stream('job-broken-1')).text(), /기다리던 답/);
    });
    // Nobody knows then whether it was asked at all
    await t.test('at the first request it is as ever', async (t) => {
        const relay = await withRelay(t, [silent]);
        const answer = await relay.run('job-broken-1');
        assert.deepEqual([answer.status, await answer.text()], [200, ': queued\n\n']);
        await relay.pass(HOLD);
        assert.equal(relay.asked.length, 1);
    });
});

test('a broken connection is not handed on to another request for the same', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, failed('ECONNRESET'), ANSWER]);
    await relay.run('job-goes-on');
    assert.equal((await relay.run('job-the-other')).status, 502);
    await relay.pass(HOLD);
    assert.match(await (await relay.stream('job-goes-on')).text(), /기다리던 답/);
});

test('with another key it is another request', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER, undefined]);
    await relay.run('job-goes-on');
    relay.vault.keys = [{ id: 'key-2', active: true }];
    await (await relay.run('job-the-other')).text();
    await relay.settle();
    assert.deepEqual((await relay.jobs()).map(x => [x.id, x.done]).sort(), [['job-goes-on', false], ['job-the-other', true]]);
});

test('what has been delivered is not offered again', async (t) => {
    const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER, ANSWER]);
    await relay.run('job-left-behind');
    await (await relay.run('job-the-other')).text();
    await relay.run('job-another-one', { body: { ...BODY, model: 'x' } });
    assert.equal((await relay.receive('job-the-other')).complete, true);
    assert.deepEqual((await relay.jobs()).map(x => [x.id, x.delivered]).sort(), [['job-another-one', false], ['job-left-behind', true], ['job-the-other', false]]);
    // Its own page still gets it
    assert.match(await (await relay.stream('job-left-behind')).text(), /기다리던 답/);
});

test('an answer is only taken for delivered if it was', async (t) => {
    const delivered = async (relay) => Object.fromEntries((await relay.jobs()).map(x => [x.id, x.delivered]));
    // The relay has given up on it then, so both get to know
    const error = { error: { message: 'gave up' } };
    for (const [name, other, end] of [
        ['cut off', silent, /기다리던 답/], ['not reached', failed('ENOTFOUND'), /기다리던 답/],
        ['an error', { stream: false, data: error }, /gave up/], ['an error, streamed', { data: error }, /gave up/],
    ]) {
        await t.test(name, async (t) => {
            const relay = await withRelay(t, [{ data: WAITING(4) }, other, ANSWER]);
            await relay.run('job-left-behind');
            await (await relay.run('job-the-other')).text();
            await relay.receive('job-the-other');
            await relay.pass(HOLD);
            assert.deepEqual(await delivered(relay), { 'job-left-behind': false, 'job-the-other': false });
            assert.match(await (await relay.stream('job-left-behind')).text(), end);
        });
    }
    await t.test('another key', async (t) => {
        const relay = await withRelay(t, [{ data: WAITING(4) }, ANSWER, res => res.write(': queued\n\n')]);
        await relay.run('job-left-behind');
        relay.vault.keys = [{ id: 'key-2', active: true }];
        await (await relay.run('job-the-other')).text();
        await relay.receive('job-the-other');
        assert.equal((await delivered(relay))['job-left-behind'], false);
    });
    await t.test('two of their own', async (t) => {
        let end;
        const relay = await withRelay(t, [(res) => { res.write(': queued\n\n'); end = () => res.end(`data: ${JSON.stringify(ANSWER.data)}\n\n`); }, ANSWER]);
        const page = new AbortController();
        const gone = relay.run('job-left-behind', {}, page.signal).catch(() => { });
        await relay.settle();
        page.abort();
        await gone;
        await (await relay.run('job-the-other')).text();
        await relay.receive('job-the-other');
        end();
        await relay.settle();
        assert.deepEqual(await delivered(relay), { 'job-left-behind': false, 'job-the-other': false });
    });
});

test('one on a dead connection gets the answer of the other', async (t) => {
    const dead = (res) => res.write(': queued\n\n');
    const relay = await withRelay(t, [{ data: WAITING(4) }, dead, { data: WAITING(6) }, dead, ANSWER, { data: WAITING(1) }]);
    await relay.run('job-the-first');
    await relay.pass(100 * 1000);
    await relay.run('job-the-second');
    await relay.pass(HOLD);
    for (let i = 0; i < 12; i++) await relay.pass(60 * 1000);
    for (const id of ['job-the-first', 'job-the-second']) assert.match(await (await relay.stream(id)).text(), /기다리던 답/);
    assert.equal(relay.asked.length, 5);
});

test('a failure does not end one that is still being held', async (t) => {
    let end;
    const relay = await withRelay(t, [{ data: WAITING(4) }, (res) => { res.write(': queued\n\n'); end = () => res.end(`data: ${JSON.stringify(ANSWER.data)}\n\n`); }, { status: 504, stream: false, data: { error: { message: 'TIMEOUT' } } }]);
    await relay.run('job-goes-on');
    await relay.pass(HOLD);
    assert.equal((await relay.run('job-the-other')).status, 504);
    end();
    await relay.settle();
    assert.match(await (await relay.stream('job-goes-on')).text(), /기다리던 답/);
});

test('requests that extensions send to an address of their own', async (t) => {
    const relay = await withRelay(t, [{ stream: false, data: WAITING(4) }, { ...ANSWER, stream: false }]);
    const body = { url: 'http://relay/v1/chat/completions', body: { messages: [] } };
    await relay.run('job-of-its-own', { kind: 'other', url: '/api/provider-request/send', body });
    await relay.pass(HOLD);
    assert.match(await (await relay.stream('job-of-its-own')).text(), /기다리던 답/);
    assert.deepEqual(relay.asked.map(x => JSON.parse(x)), [body, body]);
});

test('ordinary replies are passed on as they come', async (t) => {
    const http = require('node:http');
    for (const [name, url, parts] of [
        ['events', undefined, ['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"b"}}]}\n\n']],
        ['text that begins like events', '/api/provider-request/send', ['dear ', 'reader']], ['a line', '/api/provider-request/send', ['end\n', 'x']],
        ['lines', '/api/provider-request/send', ['{"a":1}\n', '{"a":2}\n']],
    ]) {
        await t.test(name, async (t) => {
            let end;
            const relay = await withRelay(t, [(res) => { res.write(parts[0]); end = () => res.end(parts[1]); }]);
            await relay.run('job-ordinary-1', { url: url ?? '/api/backends/chat-completions/generate' });
            const first = await new Promise((resolve) => { http.get(`${relay.base}/jobs/job-ordinary-1/stream?offset=0`, r => r.once('data', x => { resolve(String(x)); end(); }).resume()); });
            assert.equal(first, parts[0]);
        });
    }
});

test('a page that has gone before it was known how long it takes', async (t) => {
    let tell;
    const relay = await withRelay(t, [(res) => { tell = () => res.end(`data: ${JSON.stringify(WAITING(4))}\n\n`); }, { data: WAITING(60) }, ANSWER]);
    const page = new AbortController();
    const gone = relay.run('job-of-a-phone', { orphanMinutes: 30 }, page.signal).catch(() => { });
    await relay.settle();
    page.abort();
    await gone;
    await relay.pass(HOLD);
    tell();
    await relay.settle();
    await relay.pass(56 * 60 * 1000);
    await relay.pass(HOLD);
    assert.match(await (await relay.stream('job-of-a-phone')).text(), /기다리던 답/);
});
