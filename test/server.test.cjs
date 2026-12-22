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
