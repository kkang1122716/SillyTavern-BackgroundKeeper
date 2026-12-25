const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { encrypt } = require('../server/push.cjs');
const { extractPreview } = require('../server/preview.cjs');
const { parseTarget } = require('../server/targets.cjs');

test('push encryption matches the example of RFC 8291', () => {
    const result = encrypt(Buffer.from('When I grow up, I want to be a watermelon'), {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    }, {
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
        privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
    });
    assert.equal(result.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('preview of the common response formats', () => {
    const sse = (...events) => [Buffer.from(events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n')];
    const text = (chunks, type = 'text/event-stream') => extractPreview(chunks, type).text;
    assert.equal(text(sse({ choices: [{ delta: { reasoning_content: 'hm' } }] }, { choices: [{ delta: { content: '*안녕* ' } }] }, { choices: [{ delta: { content: '하세요' } }] })), '안녕 하세요');
    assert.equal(text(sse({ type: 'content_block_delta', delta: { thinking: 'x' } }, { type: 'content_block_delta', delta: { text: 'Hi' } })), 'Hi');
    assert.equal(text(sse({ candidates: [{ content: { parts: [{ text: 'secret', thought: true }, { text: 'ok' }] } }] })), 'ok');
    assert.equal(text([Buffer.from(JSON.stringify({ choices: [{ message: { content: 'plain' } }] }))], 'application/json'), 'plain');
    assert.equal(text([Buffer.from(JSON.stringify({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'claude' }] }))], 'application/json'), 'claude');
    // A character split between two chunks
    const whole = sse({ choices: [{ delta: { content: '가나다' } }] })[0];
    const cut = whole.indexOf(Buffer.from('나')) + 1;
    assert.equal(text([whole.subarray(0, cut), whole.subarray(cut)]), '가나다');
    assert.equal(extractPreview([Buffer.from('{"error":{"message":"quota"}}')], 'application/json').error, 'quota');
});

test('a long reply that hides its thoughts stays cheap to read', () => {
    const event = (text) => Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    const chunks = [event('<think>'), ...Array.from({ length: 60000 }, () => event('hmm hmm ')), event('</think>끝')];
    const start = Date.now();
    assert.equal(extractPreview(chunks, 'text/event-stream').text, '끝');
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
});

test('only replies that are clearly empty count as empty', () => {
    const { ReplyDetector } = require('../server/empty.cjs');
    const sse = (...events) => events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n';
    const isEmpty = (body) => {
        const detector = new ReplyDetector();
        // In small pieces, as they may arrive
        const bytes = Buffer.from(body);
        for (let i = 0; i < bytes.length; i += 7) detector.feed(bytes.subarray(i, i + 7));
        return detector.end() === 'empty';
    };
    const delta = (content, more) => ({ choices: [{ delta: { content, ...more } }] });
    for (const empty of [
        '',
        sse(delta(''), { choices: [{ delta: {}, finish_reason: 'content_filter' }] }),
        sse(delta(' \n'), delta(null, { reasoning_content: 'hm' }), delta('', { tool_calls: [] })),
        sse(delta('<thi'), delta('nk>a > b'), delta(' c</think>\n')),
        sse(delta('<think>never ends')),
        sse({ candidates: [{ content: { parts: [{ text: 'hm', thought: true }] }, finishReason: 'SAFETY' }] }),
        sse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }),
        sse({ type: 'message_start', message: { content: [] } }, { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'x' } }, { type: 'message_stop' }),
        '{"choices":[{"message":{"content":""}}]}',
        '{"error":{"message":"Google AI Studio Candidate text empty"}}',
        '{"error":{"message":"Vertex AI API returned no candidate\\nPrompt was blocked due to : OTHER"}}',
    ]) assert.equal(isEmpty(empty), true, empty);
    for (const reply of [
        sse(delta('네')), sse(delta('<think>x</think>'), delta('네')), sse(delta('<')), sse(delta('<b>')), sse(delta('3 < 5')),
        sse(delta(null, { tool_calls: [{ id: 'a' }] })), sse(delta('', { images: [{}] })),
        sse({ candidates: [{ content: { parts: [{ inlineData: { data: 'x' } }] } }] }),
        sse({ type: 'content_block_start', content_block: { type: 'tool_use' } }), sse({ type: 'content_block_delta', delta: { text: 'Hi' } }),
        sse({ token: 'Hi' }), sse({ type: 'some-new-format' }), sse({ error: { message: 'quota' } }),
        '{"error":{"message":"quota"}}', '{"choices":[{"message":{"content":"ok"}}]}', '{"responseContent":{"parts":[{"inlineData":{}}]},"choices":[{"message":{"content":""}}]}',
        'data without events', 'plain text', '<html>', 'data: not json\n\n',
    ]) assert.equal(isEmpty(reply), false, reply);
});

test('only generation endpoints and known providers are accepted', () => {
    for (const good of ['/api/backends/chat-completions/generate', '/api/novelai/generate-image', '/api/google/generate-image', '/api/sd/comfy/generate',
        '/api/openrouter/image/generate', '/api/openai/chutes/generate-voice', '/api/provider-request/send',
        '/api/plugins/some-plugin/generate', '/api/plugins/some-plugin/vertex', '/api/plugins/other_plugin/generate-image',
        'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent', 'https://us-central1-aiplatform.googleapis.com/v1/x', 'https://api.openai.com/v1/responses']) {
        assert.ok(parseTarget(good), good);
    }
    for (const bad of ['/api/secrets/read', '/api/chats/save', '/api/sd/models', '/api/plugins/bg-keeper/generate', '/api/plugins/some-plugin/shutdown', '/api/plugins/some-plugin/files/delete', '/api/plugins/x/../../secrets/generate', '/api/sd/../secrets/read', '//evil.com/api/sd/generate', '/\\evil.com/api/sd/generate',
        'http://api.openai.com/v1', 'https://api.openai.com.evil.com/', 'https://evil.com/api.openai.com', 'https://api.openai.com:8443/', 'https://a:b@api.openai.com/',
        'http://127.0.0.1/api/sd/generate', '', null]) {
        assert.equal(parseTarget(bad), null, String(bad));
    }
});

test('push only goes to real push services', () => {
    const { PushStore } = require('../server/push.cjs');
    const store = new PushStore(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bgk-')));
    const ecdh = crypto.createECDH('prime256v1');
    const keys = { p256dh: ecdh.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
    assert.equal(store.subscribe('u', 'device-1', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys }), true);
    assert.equal(store.has('u', 'device-1'), true);
    assert.equal(store.has('other', 'device-1'), false);
    assert.equal(store.subscribe('u', 'device-2', { endpoint: 'https://127.0.0.1/x', keys }), false);
    assert.equal(store.subscribe('u', 'device-2', { endpoint: 'https://push.apple.com.evil.com/x', keys }), false);
    assert.equal(store.subscribe('u', 'device-2', { endpoint: 'https://web.push.apple.com/x', keys: {} }), false);
});

test("SillyTavern's private address filter does not block the server itself", async (t) => {
    const http = require('node:http');
    // Like SillyTavern's PrivateRequestAgent: one made without its options allows nothing
    class Filter extends http.Agent {
        constructor(options) { super(options); this.allowed = options?.allowed ?? false; }
        createConnection(...args) {
            if (!this.allowed) throw new Error('Blocked request to private IP address');
            return super.createConnection(...args);
        }
    }
    const original = http.globalAgent;
    http.globalAgent = new Filter({ allowed: true });
    globalThis.DATA_ROOT = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bgk-'));
    const plugin = require('../server/index.cjs');
    const routes = {};
    await plugin.init({ get() { }, post: (path, handler) => { routes[path] = handler; } });
    const server = http.createServer((req, res) => {
        if (req.url === '/run') return routes['/run'](req, res);
        req.resume().on('end', () => res.end('the reply'));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { http.globalAgent = original; await plugin.exit(); server.close(); });

    const meta = Buffer.from(JSON.stringify({ id: 'job-12345678', page: 'page-12345678', url: '/api/backends/chat-completions/generate', headers: {}, kind: 'other' }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(meta.length);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/run`, { method: 'POST', body: Buffer.concat([length, meta, Buffer.from('{}')]) });
    assert.equal(await response.text(), 'the reply');
});

test('answers on disk are complete or not there', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { Shelf } = require('../server/shelf.cjs');
    const folder = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bgk-')), 'kept');
    const shelf = new Shelf(folder);
    const body = [Buffer.from('답장의 '), Buffer.from('전체')];
    const size = Buffer.concat(body).length;
    const start = await shelf.write('job-one-1', { id: 'job-one-1', size }, body);
    shelf.writeNow('job-two-2', { id: 'job-two-2', size }, body);
    // In place, and only if it fits
    await shelf.update('job-one-1', { id: 'job-one-1', size, n: 'x'.repeat(40) }, start);
    await shelf.write('job-six-6', { id: 'job-six-6', size, announced: false }, body).then(x => shelf.update('job-six-6', { id: 'job-six-6', size, announced: true }, x));
    await shelf.write('job-three', { id: 'job-three', size: size + 1 }, body); // Cut off
    fs.writeFileSync(path.join(folder, 'job-four-4.kept'), 'x');
    fs.writeFileSync(path.join(folder, 'job-five-5.kept.1.part'), 'x');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'not ours');
    const found = await new Shelf(folder).open();
    assert.deepEqual(found.map(x => x.description.id).sort(), ['job-one-1', 'job-six-6', 'job-two-2']);
    assert.equal(found.find(x => x.description.id === 'job-six-6').description.announced, true);
    assert.equal(found.find(x => x.description.id === 'job-one-1').description.n, undefined);
    assert.deepEqual(fs.readdirSync(folder).sort(), ['job-one-1.kept', 'job-six-6.kept', 'job-two-2.kept', 'notes.txt']);
    const read = [];
    for await (const chunk of shelf.read('job-one-1', start + 10)) read.push(chunk);
    assert.equal(Buffer.concat(read).toString(), Buffer.concat(body).subarray(10).toString());
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(folder, 'job-one-1.kept')).mode & 0o077, 0);
});

test('a restart loses nothing that was waiting, and tells nothing to others', async (t) => {
    const http = require('node:http');
    const fs = require('node:fs');
    const path = require('node:path');
    globalThis.DATA_ROOT = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bgk-'));
    const plugin = require('../server/index.cjs');
    const express = {};
    const router = { get: (route, handler) => { express[`GET ${route}`] = handler; }, post: (route, handler) => { express[`POST ${route}`] = handler; } };
    await plugin.init(router);
    let release;
    const asked = [];
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const user = req.headers.user ?? 'me';
        Object.assign(req, { user: { profile: { handle: user } }, query: Object.fromEntries(url.searchParams) });
        res.status = (code) => { res.statusCode = code; return res; };
        res.set = (name, value) => { for (const [key, x] of Object.entries(typeof name === 'string' ? { [name]: value } : name)) res.setHeader(key, x); return res; };
        res.json = (data) => res.end(JSON.stringify(data));
        const [, id] = /^\/jobs\/([^/]+)\/stream$/.exec(url.pathname) ?? [];
        if (id) return express['GET /jobs/:id/stream'](Object.assign(req, { params: { id } }), res);
        if (express[`${req.method} ${url.pathname}`]) return express[`${req.method} ${url.pathname}`](req, res);
        let body = '';
        for await (const chunk of req) body += chunk;
        asked.push(body);
        res.setHeader('content-type', 'text/event-stream');
        res.write('first ');
        if (body === 'slow') await new Promise(resolve => { release = resolve; });
        res.end('second');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await plugin.exit(); server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const run = (id, body) => {
        const meta = Buffer.from(JSON.stringify({ id, page: 'page-12345678', url: '/api/backends/chat-completions/generate', headers: { 'x-api-key': 'SECRET' }, kind: 'chat', info: { chatId: 'c' } }));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(meta.length);
        return fetch(`${base}/run`, { method: 'POST', body: Buffer.concat([length, meta, Buffer.from(body)]) });
    };
    assert.equal(await (await run('job-finished', 'fast')).text(), 'first second');
    const slow = await run('job-running-', 'slow');
    await slow.body.getReader().read();
    await plugin.exit();
    // Another plugin may need longer to end. Until then pages must not hear that their answers are gone
    await assert.rejects(fetch(`${base}/jobs/job-finished/stream?offset=0`));
    await assert.rejects(run('job-too-late', 'late'));
    release();
    const folder = path.join(globalThis.DATA_ROOT, '_bg-keeper', 'kept');
    assert.deepEqual(fs.readdirSync(folder).sort(), ['job-finished.kept', 'job-running-.kept']);
    for (const file of fs.readdirSync(folder)) assert.ok(!fs.readFileSync(path.join(folder, file), 'utf8').includes('SECRET'));

    await plugin.init(router);
    const get = async (id, offset = 0, user = 'me') => (await fetch(`${base}/jobs/${id}/stream?offset=${offset}`, { headers: { user } })).text();
    assert.equal(await get('job-finished'), 'first second');
    assert.equal(await get('job-finished', 6), 'second');
    assert.equal(await get('job-finished', 12), '');
    assert.equal(await get('job-running-'), 'first ');
    assert.match(await get('job-finished', 0, 'somebody'), /not found/);
    const list = await (await fetch(`${base}/jobs`)).json();
    assert.deepEqual(list.map(x => [x.id, x.done, !!x.error, x.info.chatId]).sort(), [['job-finished', true, false, 'c'], ['job-running-', true, true, 'c']]);
    assert.deepEqual(await (await fetch(`${base}/jobs`, { headers: { user: 'somebody' } })).json(), []);
    assert.deepEqual(asked, ['fast', 'slow']);
});

test('the versions fit together', () => {
    const read = (file) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', file), 'utf8');
    const { version } = JSON.parse(read('package.json'));
    assert.equal(JSON.parse(read('manifest.json')).version, version);
    // Asking for a server that doesn't exist yet would never end
    const needed = /NEEDED_SERVER = '([\d.]+)'/.exec(read('client/core.js'))[1];
    const number = (text) => text.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);
    assert.ok(number(needed) <= number(version), `${needed} > ${version}`);
});

test('refusals are told from replies', () => {
    const { ReplyDetector } = require('../server/empty.cjs');
    const refusals = { phrases: ["I can't help", '도와드릴 수 없'], limit: 100 };
    const judge = (body, options = refusals) => {
        const detector = new ReplyDetector(options);
        const bytes = Buffer.from(body);
        for (let i = 0; i < bytes.length; i += 9) detector.feed(bytes.subarray(i, i + 9));
        return detector.end();
    };
    const sse = (...events) => events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n';
    const delta = (content, more) => ({ choices: [{ delta: { content }, ...more }] });
    for (const refused of [
        sse(delta('I’m sorry, but I **can’t** '), delta('help with that.')), sse(delta('I can’t  help with that.')), '{"choices":[{"message":{"content":"죄송하지만 도와드릴 수 없습니다."}}]}',
        sse(delta('<think>they said I may</think>I can\'t help.')), sse(delta('그'), delta('', { finish_reason: 'content_filter' })), sse(delta(null), { choices: [{ delta: { refusal: 'No.' } }] }),
        sse({ candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] }), sse({ promptFeedback: { blockReason: 'OTHER' } }), sse({ type: 'message_delta', delta: { stop_reason: 'refusal' } }),
        '{"error":{"message":"Vertex AI API returned no candidate\\nPrompt was blocked due to : PROHIBITED_CONTENT"}}', '{"error":{"message":"x","code":"content_policy_violation"}}',
        '{"error":{"message":"Google AI Studio Candidate text empty"}}', '{"error":{"message":"Rejected by our safety system"}}',
        JSON.stringify({ choices: [{ message: { content: '' } }], content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'I can\'t help.' }] }),
    ]) assert.equal(judge(refused), 'refused', refused);
    for (const fine of [
        sse(delta('네, 알겠어요.'), delta('', { finish_reason: 'stop' })), sse(delta(`I can't help but smile. ${'x'.repeat(120)}`)), sse(delta('<think>I can\'t help</think>안녕')),
        '{"error":{"message":"quota exceeded"}}', '{"error":{"message":"Blocked request to private IP address"}}', '<html>safety</html>', sse(delta(null, { delta: { tool_calls: [{ id: 'a' }] } })),
        // Broken off by a filter, but too much to throw away
        JSON.stringify({ choices: [{ message: { content: 'x'.repeat(300) }, finish_reason: 'content_filter' }] }),
        sse({ candidates: [{ content: { parts: [{ text: 'x'.repeat(60) }] } }] }, { candidates: [{ content: { parts: [{ text: 'x'.repeat(60) }] }, finishReason: 'SAFETY' }] }),
        JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'a' }] }, finish_reason: 'content_filter' }] }),
        '{"error":{"code":400,"message":"GenerateContentRequest.safety_settings[4].category: element predicate failed","status":"INVALID_ARGUMENT"}}',
        '{"error":{"message":"Unsupported parameter: \'safety_identifier\'"}}',
    ]) assert.equal(judge(fine), '', fine);
    // Claude without streaming, as SillyTavern passes it on
    const claude = (...content) => JSON.stringify({ choices: [{ message: { content: content[0].text ?? '' } }], content });
    for (const options of [refusals, null]) {
        assert.equal(judge(claude({ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '안녕' }), options), '');
        assert.equal(judge(claude({ type: 'tool_use', name: 'x', input: {} }), options), '');
        assert.equal(judge(claude({ type: 'thinking', thinking: 'hm' }), options), 'empty');
    }
    assert.equal(judge(sse(delta(''))), 'empty');
    // Not asked for: as before
    assert.equal(judge(sse(delta('I can\'t help.')), null), '');
});
