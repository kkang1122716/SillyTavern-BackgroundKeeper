/**
 * Web Push without dependencies (RFC 8030, 8188, 8291, 8292).
 * This is the only way to notify a phone whose browser has suspended the page: page scripts do not run then.
 * The text is encrypted for the browser; the push service (Google, Apple, Mozilla, Microsoft) cannot read it.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

/** Only real push services are contacted, whatever address a client registers. */
const PUSH_HOSTS = /^(?:fcm\.googleapis\.com|jmt17\.google\.com|(?:[\w-]+\.)*push\.apple\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)*notify\.windows\.com)$/;
const MAX_DEVICES = 20;

const b64 = (buffer) => Buffer.from(buffer).toString('base64url');
const unb64 = (text) => Buffer.from(text, 'base64url');
const hmac = (key, ...data) => crypto.createHmac('sha256', key).update(Buffer.concat(data)).digest();

/**
 * Encrypts a payload for a subscription (aes128gcm).
 * @param {Buffer} payload
 * @param {{ p256dh: string, auth: string }} keys
 * @param {{ salt?: Buffer, privateKey?: Buffer }} [fixed] Only for checking against the RFC example
 */
function encrypt(payload, keys, fixed = {}) {
    const receiver = unb64(keys.p256dh);
    const ecdh = crypto.createECDH('prime256v1');
    if (fixed.privateKey) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys();
    const sender = ecdh.getPublicKey();
    const salt = fixed.salt ?? crypto.randomBytes(16);
    const one = Buffer.from([1]);
    const ikm = hmac(hmac(unb64(keys.auth), ecdh.computeSecret(receiver)), Buffer.from('WebPush: info\0'), receiver, sender, one);
    const prk = hmac(salt, ikm);
    const key = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0'), one).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0'), one).subarray(0, 12);
    const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
    const body = Buffer.concat([cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
    const recordSize = Buffer.alloc(4);
    recordSize.writeUInt32BE(4096);
    return Buffer.concat([salt, recordSize, Buffer.from([sender.length]), sender, body]);
}

class PushStore {
    /** @param {string} directory */
    constructor(directory) {
        this.file = path.join(directory, 'push.json');
        this.data = null;
    }

    load() {
        if (this.data) return this.data;
        try {
            this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[bg-keeper] push.json could not be read, starting over:', error.message);
        }
        if (!this.data?.publicKey || !this.data?.privateKey) {
            const ecdh = crypto.createECDH('prime256v1');
            ecdh.generateKeys();
            // Left-pad: Node drops leading zero bytes of the private key
            const privateKey = Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32);
            this.data = { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(privateKey), users: {} };
            this.save();
        }
        this.data.users ??= {};
        return this.data;
    }

    save() {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const temporary = `${this.file}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
        fs.renameSync(temporary, this.file);
    }

    get publicKey() {
        return this.load().publicKey;
    }

    #devices(user) {
        const users = this.load().users;
        return Object.hasOwn(users, user) ? users[user] : null;
    }

    /** @returns {boolean} False if the subscription is not acceptable */
    subscribe(user, device, subscription) {
        const { endpoint, keys } = subscription ?? {};
        let url;
        try { url = new URL(endpoint); } catch { return false; }
        const valid = url.protocol === 'https:' && !url.port && PUSH_HOSTS.test(url.hostname)
            && typeof keys?.p256dh === 'string' && unb64(keys.p256dh).length === 65
            && typeof keys?.auth === 'string' && unb64(keys.auth).length === 16;
        if (!valid) return false;
        const devices = this.#devices(user) ?? {};
        if (devices[device]?.endpoint === endpoint && devices[device].keys.auth === keys.auth) return true;
        delete devices[device];
        devices[device] = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
        for (const old of Object.keys(devices).slice(0, -MAX_DEVICES)) delete devices[old];
        this.load().users[user] = devices;
        this.save();
        return true;
    }

    unsubscribe(user, device) {
        const devices = this.#devices(user);
        if (!devices || !Object.hasOwn(devices, device)) return;
        delete devices[device];
        this.save();
    }

    has(user, device) {
        return !!device && Object.hasOwn(this.#devices(user) ?? {}, device);
    }

    /** @returns {Promise<{ ok: boolean, status: number, message?: string }>} */
    send(user, device, message) {
        if (!this.has(user, device)) return Promise.resolve({ ok: false, status: 0, message: 'not subscribed' });
        const { publicKey, privateKey } = this.load();
        const { endpoint, keys } = this.#devices(user)[device];
        const url = new URL(endpoint);
        const point = unb64(publicKey);
        const signingKey = crypto.createPrivateKey({
            format: 'jwk',
            key: { kty: 'EC', crv: 'P-256', x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)), d: privateKey },
        });
        const claims = { aud: url.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:bg-keeper@example.com' };
        const unsigned = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify(claims))}`;
        const signature = crypto.sign('sha256', Buffer.from(unsigned), { key: signingKey, dsaEncoding: 'ieee-p1363' });
        const body = encrypt(Buffer.from(JSON.stringify(message)), keys);

        return new Promise((resolve) => {
            const request = https.request(url, {
                method: 'POST',
                timeout: 15000,
                headers: {
                    'Authorization': `vapid t=${unsigned}.${b64(signature)}, k=${publicKey}`,
                    'Content-Encoding': 'aes128gcm',
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': body.length,
                    'TTL': '3600',
                    'Urgency': 'high',
                },
            }, (response) => {
                const status = response.statusCode ?? 0;
                let text = '';
                response.on('data', (chunk) => { if (text.length < 300) text += chunk; });
                response.on('error', () => { });
                response.on('close', () => {
                    // The browser has dropped this subscription
                    if (status === 404 || status === 410) this.unsubscribe(user, device);
                    resolve({ ok: status >= 200 && status < 300, status, message: text.slice(0, 300) });
                });
            });
            request.on('timeout', () => request.destroy(new Error('timeout')));
            request.on('error', (error) => resolve({ ok: false, status: 0, message: error.message }));
            request.end(body);
        });
    }
}

module.exports = { PushStore, encrypt };
