/**
 * Finds out whether a response of a text endpoint holds a reply at all, or only a refusal, so that it can be asked for
 * again. Everything that isn't clearly one of these counts as a reply: asking again costs money.
 */

const filled = (value) => (typeof value === 'string' ? value
    : Array.isArray(value) ? value.map(x => (typeof x === 'string' ? x : x?.type === 'thinking' ? '' : x?.text ?? '')).join('') : '');
/** What SillyTavern sends (as an error with status 200) when Gemini or Vertex AI returned nothing or was filtered. */
const NOTHING = /returned no candidate|candidate text empty/i;

/**
 * @param {any} data One parsed event or body
 * @returns {{ text: string } | 'reply' | 'refusal' | 'empty' | 'unknown'} Text, something else worth keeping, a refusal in
 * a field of its own, nothing, or a format we don't know
 */
function look(data) {
    if (!data || typeof data !== 'object') return 'unknown';
    if (data.error) return NOTHING.test(String(data.error.message ?? data.error)) ? 'empty' : 'reply';
    const parts = data.candidates?.flatMap?.(x => x?.content?.parts ?? []) ?? data.responseContent?.parts ?? [];
    if (parts.some?.(x => x?.functionCall || x?.inlineData || x?.executableCode)) return 'reply';
    if (Array.isArray(data.choices)) {
        let text = '';
        for (const choice of data.choices) {
            const message = choice?.delta ?? choice?.message ?? {};
            if (message.tool_calls?.length || message.function_call || message.images?.length || message.audio) return 'reply';
            if (message.refusal) return 'refusal';
            text += filled(message.content) + filled(choice?.text);
        }
        // SillyTavern puts only the first block of Claude's answer there, which may be a thought or a call
        if (Array.isArray(data.content)) {
            if (data.content.some(x => !['text', 'thinking', 'redacted_thinking'].includes(x?.type))) return 'reply';
            text ||= filled(data.content);
        }
        return text ? { text } : 'empty';
    }
    if (Array.isArray(data.candidates) || data.promptFeedback || data.responseContent) {
        const text = parts.filter(x => !x?.thought).map(x => x?.text ?? '').join('');
        return text ? { text } : 'empty';
    }
    if (typeof data.type === 'string' && /^(message|content_block|ping)/.test(data.type)) {
        if (data.content_block && !['text', 'thinking', 'redacted_thinking'].includes(data.content_block.type)) return 'reply';
        if (Array.isArray(data.content) && data.content.some(x => x?.type === 'tool_use')) return 'reply';
        const text = filled(data.delta?.text) + filled(data.content);
        return text ? { text } : 'empty';
    }
    if (Array.isArray(data.results)) {
        const text = data.results.map(x => x?.text ?? '').join('');
        return text ? { text } : 'empty';
    }
    for (const key of ['token', 'output', 'response', 'content']) {
        const value = data[key]?.text ?? data[key];
        if (typeof value === 'string') return value ? { text: value } : 'empty';
    }
    return 'unknown';
}

/** How providers say that their filter has ended or prevented a reply. */
const FILTER_REASON = /^(content_?filter(ed)?|refusal|safety|prohibited_content|blocklist|spii|recitation|image_safety)$/i;
/** Not the names of settings, like safety_settings, that a provider doesn't accept */
const FILTER_ERROR = /prohibited.?content|content.?(policy|filter|management)|safety(?!.?(settings?|identifier|mode))|moderation|was flagged|blocked due to/i;

function isFiltered(data) {
    if (!data || typeof data !== 'object') return false;
    // An unstreamed answer of Gemini has lost its reason on the way through SillyTavern. It is nearly always the filter
    if (data.error) return FILTER_ERROR.test(JSON.stringify(data.error)) || NOTHING.test(String(data.error.message ?? data.error));
    if (data.promptFeedback?.blockReason) return true;
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    if (choices.some(x => (x?.delta ?? x?.message)?.refusal)) return true;
    return [...choices.flatMap(x => [x?.finish_reason, x?.native_finish_reason]), ...candidates.map(x => x?.finishReason), data.stop_reason, data.delta?.stop_reason]
        .some(x => typeof x === 'string' && FILTER_REASON.test(x));
}

/** Thoughts that some models write into the reply don't count. */
const withoutThoughts = (text) => text.replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '').trim();
/** Quotation marks, emphasis and line breaks vary */
const simplify = (text) => text.normalize('NFC').toLowerCase().replace(/[\u2018\u2019\u02bc]/g, '\'').replace(/[*_~`]+/g, '').replace(/\s+/g, ' ').trim();

/**
 * Some models take minutes to hours, and the relays in front of them can't hold a connection that long. They end it with
 * an error of this type, and hand over the same answer when the very same request comes again. Both the type and the words
 * have to fit: a relay that has lost track says not to send it again, and that would start, and charge, a new one.
 * @returns {{ minutes: number }|null} How long they have been working on it, NaN if they don't say
 */
function readWaiting(data) {
    const { type, message } = data?.error ?? {};
    if (type !== 'deferred_waiting' || typeof message !== 'string') return null;
    if (!/이어 받아요/.test(message) || /다시 보내지 말/.test(message)) return null;
    return { minutes: Number(/접수한 지 (\d+)분/.exec(message)?.[1] ?? NaN) };
}
/** Such an error is short. A longer body is not kept back for it */
const MAX_WAITING = 16 * 1024;
const FIELDS = ['data:', 'event:', 'id:', 'retry:'];
/** Whether a line, or the beginning of one, belongs to an event stream */
const isField = (line) => !line || line.startsWith(':') || FIELDS.some(x => x.startsWith(line.slice(0, x.length)));

class ReplyDetector {
    #decoder = new TextDecoder();
    #rest = '';
    #body = null;
    #text = '';
    #events = 0;
    #filtered = false;
    #refusals = null;
    #resume;
    #judge;
    /** Something that is worth keeping has arrived. */
    found = false;
    /** The answer is still being made @type {{ minutes: number }|null} */
    waiting = null;

    /**
     * @param {{ phrases: string[], limit: number }|null} refusals A longer reply than the limit is never a refusal
     * @param {{ resume?: boolean, judge?: boolean }} options `resume`: look for "still being made". Without `judge` for
     * nothing else, and everything else is let through at once
     */
    constructor(refusals = null, { resume = false, judge = true } = {}) {
        this.#resume = resume;
        this.#judge = judge;
        if (refusals) this.#refusals = { limit: refusals.limit, phrases: refusals.phrases.map(simplify).filter(x => x.length > 1) };
    }

    /** Nothing but signs of life so far */
    get isSilent() {
        return !this.#events && !this.#body;
    }

    #see(data) {
        const waiting = this.#resume ? readWaiting(data) : null;
        if (waiting) {
            this.waiting = waiting;
            return;
        }
        if (!this.#judge) {
            this.found = true;
            return;
        }
        const seen = look(data);
        const filtered = !!this.#refusals && isFiltered(data);
        if (filtered) this.#filtered = true;
        if (['reply', 'refusal', 'unknown'].includes(/** @type {string} */ (seen))) {
            // A filter may also end something that is worth keeping
            this.found = !filtered || (!data.error && seen !== 'refusal');
        }
        if (typeof seen !== 'object') return;
        const thinking = this.#text.lastIndexOf('<think') > this.#text.lastIndexOf('</think');
        this.#text += seen.text;
        // While a model thinks, nothing new can be found
        if (thinking && !seen.text.includes('>')) return;
        const reply = withoutThoughts(this.#text);
        this.found = this.#refusals ? reply.length > this.#refusals.limit : !!reply && !/^\s*<[a-z]{0,8}$/i.test(this.#text);
    }

    #line(line) {
        if (!line.startsWith('data:')) return;
        this.#events++;
        const json = line.slice(5).trim();
        if (!json || json === '[DONE]') return;
        try { this.#see(JSON.parse(json)); } catch { this.found = true; }
    }

    /** @param {Buffer} chunk */
    feed(chunk) {
        if (this.found) return;
        this.#rest += this.#decoder.decode(chunk, { stream: true });
        if (this.#body === null && this.#rest.trim()) this.#body = !/^\s*(d|e|i|r|:)/.test(this.#rest);
        // A plain body can only be judged as a whole
        if (this.#body !== false) {
            if (!this.#judge && !this.#mayBeWaiting) this.found = true;
            return;
        }
        const lines = this.#rest.split('\n');
        this.#rest = lines.pop() ?? '';
        for (const line of lines) if (!this.found) this.#line(line);
        // Plain text may begin like one, and an image, for example, is one line of many megabytes
        if (!this.#judge && (this.#rest.length > MAX_WAITING || ![...lines, this.#rest].every(x => isField(x.trim())))) this.found = true;
    }

    /** Whether a plain body can still turn out to be that error. Relays and SillyTavern write nothing in front of it but spaces */
    get #mayBeWaiting() {
        return this.#rest.length <= MAX_WAITING && '{"error"'.startsWith(this.#rest.trimStart().slice(0, 8));
    }

    /** @returns {''|'empty'|'refused'|'waiting'} What is wrong with the complete response */
    end() {
        if (this.found) return '';
        const rest = this.#rest.trim();
        if (this.#body === false) {
            this.#line(rest);
            // Without any event it isn't the kind of response we took it for
            if (!this.#events) return '';
        } else if (rest) {
            try { this.#see(JSON.parse(rest)); } catch { this.found = true; }
        }
        if (this.found) return '';
        // Not if there was something before it
        if (this.waiting) return this.#text ? '' : 'waiting';
        if (!this.#judge) return '';
        if (this.#filtered) return 'refused';
        // A reply that breaks off in its first tag is still a reply
        const reply = withoutThoughts(this.#text);
        if (!reply) return 'empty';
        const words = simplify(reply);
        return this.#refusals?.phrases.some(x => words.includes(x)) ? 'refused' : '';
    }
}

module.exports = { ReplyDetector };
