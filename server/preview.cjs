/** Reads the start of the reply (or the error) out of a provider response, for the notification text. */

const MAX_PREVIEW = 160;
/** Replies with images inside can be huge; a preview isn't worth reading more than this. */
const MAX_BODY = 32 * 1024 * 1024;

const join = (value) => (typeof value === 'string' ? value : Array.isArray(value) ? value.map(x => (typeof x === 'string' ? x : x?.type === 'thinking' ? '' : x?.text ?? '')).join('') : '');

/** @param {any} data One parsed event or body */
function readText(data) {
    if (!data || typeof data !== 'object') return '';
    if (Array.isArray(data)) return data.map(readText).join('');
    const choice = data.choices?.[0];
    if (choice) return join(choice.delta?.content ?? choice.message?.content ?? choice.text);
    const parts = data.candidates?.[0]?.content?.parts ?? data.responseContent?.parts;
    if (Array.isArray(parts)) return parts.filter(p => !p?.thought).map(p => p?.text ?? '').join('');
    if (data.type === 'content_block_delta') return join(data.delta?.text);
    if (data.delta?.message?.content) return join(data.delta.message.content.text);
    if (Array.isArray(data.results)) return join(data.results[0]?.text);
    return join(data.content ?? data.token?.text ?? data.token ?? data.output ?? data.response);
}

/** @param {any} data */
function readError(data) {
    const error = data?.error ?? data?.detail?.error;
    if (!error) return '';
    return String(error.message ?? (typeof error === 'string' ? error : data.message ?? data.response ?? 'API error'));
}

function tidy(text) {
    const plain = text
        .replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '')
        .replace(/<[^>]*>/g, '')
        .replace(/[*_`#~]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const chars = Array.from(plain);
    return chars.length > MAX_PREVIEW ? `${chars.slice(0, MAX_PREVIEW - 1).join('')}…` : plain;
}

/**
 * @param {Buffer[]} chunks Response body
 * @param {string} contentType
 * @returns {{ text: string, error: string }}
 */
function extractPreview(chunks, contentType) {
    if (/^(image|audio|video)\/|octet-stream|zip/i.test(contentType)) return { text: '', error: '' };
    const parse = (json) => { try { return JSON.parse(json); } catch { return null; } };
    let text = '';
    let error = '';
    let buffer = '';
    let sse = false;
    let check = MAX_PREVIEW;
    const decoder = new TextDecoder();
    const line = (raw) => {
        if (!raw.startsWith('data:')) return;
        sse = true;
        const data = parse(raw.slice(5).trim());
        text += readText(data);
        error ||= readError(data);
    };
    const start = chunks.find(chunk => chunk.length)?.toString('utf8', 0, 64) ?? '';
    const isBody = /^\s*[{[]/.test(start);
    if (isBody && chunks.reduce((sum, chunk) => sum + chunk.length, 0) > MAX_BODY) return { text: '', error: '' };
    for (const chunk of isBody ? [Buffer.concat(chunks)] : chunks) {
        buffer += decoder.decode(chunk, { stream: true });
        if (isBody) break;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        lines.forEach(line);
        // Enough for a preview; leave room for the markup that tidy() removes
        if (text.length < check) continue;
        const preview = tidy(text);
        if (preview.length >= MAX_PREVIEW) return { text: preview, error: '' };
        check = text.length * 2;
    }
    if (sse) {
        line(buffer);
    } else {
        const data = parse(buffer);
        text = readText(data);
        error = readError(data);
    }
    return { text: tidy(text), error: text.trim() ? '' : tidy(error) };
}

module.exports = { extractPreview };
