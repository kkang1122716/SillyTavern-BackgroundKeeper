/**
 * Finds out whether a response of a text endpoint holds a reply at all, so that an empty one can be asked for again.
 * Everything that isn't clearly empty counts as a reply: asking again costs money.
 */

const filled = (value) => (typeof value === 'string' ? value
    : Array.isArray(value) ? value.map(x => (typeof x === 'string' ? x : x?.type === 'thinking' ? '' : x?.text ?? '')).join('') : '');
/** What SillyTavern sends (as an error with status 200) when Gemini or Vertex AI returned nothing or was filtered. */
const NOTHING = /returned no candidate|candidate text empty/i;

/**
 * @param {any} data One parsed event or body
 * @returns {{ text: string } | 'reply' | 'empty' | 'unknown'} Text, something else worth keeping, nothing, or a format we don't know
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
            if (message.tool_calls?.length || message.function_call || message.images?.length || message.audio || message.refusal) return 'reply';
            text += filled(message.content) + filled(choice?.text);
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

class ReplyDetector {
    #decoder = new TextDecoder();
    #rest = '';
    #body = null;
    #text = '';
    #events = 0;
    /** Something that is worth keeping has arrived. */
    found = false;

    #see(data) {
        const seen = look(data);
        if (seen === 'reply' || seen === 'unknown') this.found = true;
        if (typeof seen !== 'object') return;
        const thinking = this.#text.lastIndexOf('<think') > this.#text.lastIndexOf('</think');
        this.#text += seen.text;
        // Some models write their thoughts into the reply. While they do, nothing new can be found
        if (thinking && !seen.text.includes('>')) return;
        this.found = !!this.#text.replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '').trim() && !/^\s*<[a-z]{0,8}$/i.test(this.#text);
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
        if (this.#body !== false) return;
        const lines = this.#rest.split('\n');
        this.#rest = lines.pop() ?? '';
        for (const line of lines) if (!this.found) this.#line(line);
    }

    /** @returns {boolean} Whether the complete response is empty */
    end() {
        if (this.found) return false;
        const rest = this.#rest.trim();
        if (this.#body === false) {
            this.#line(rest);
            // A reply that breaks off in its first tag is still a reply
            // Without any event it isn't the kind of response we took it for
            return !this.found && this.#events > 0 && !this.#text.replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '').trim();
        }
        if (rest) {
            try { this.#see(JSON.parse(rest)); } catch { this.found = true; }
        }
        return !this.found;
    }
}

module.exports = { ReplyDetector };
