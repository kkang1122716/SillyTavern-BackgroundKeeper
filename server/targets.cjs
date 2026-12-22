/**
 * Which requests are kept alive. The client downloads these lists from /info, so this file is the only place
 * that has to change when SillyTavern gets a new endpoint.
 */

/** SillyTavern endpoints that wait for an AI provider (POST only). */
const PATHS = [
    // Chat and text: Claude, OpenAI, Gemini, Vertex AI, DeepSeek, OpenRouter, custom, local backends, NovelAI
    '/api/backends/(?:chat-completions|text-completions|kobold)/generate',
    '/api/novelai/generate(?:-image|-voice)?',
    // Images, video, speech and captions (Nano Banana / Imagen / Veo, GPT Image, OpenRouter, Stable Diffusion...)
    '/api/google/(?:generate-(?:image|video|voice|native-tts)|caption-image)',
    '/api/openai/(?:[\\w-]+/)?(?:generate-(?:image|video|voice)|caption-image|transcribe-audio)',
    '/api/anthropic/caption-image',
    '/api/openrouter/image/generate',
    '/api/sd/(?:[\\w-]+/)?generate(?:-image|-video)?',
    '/api/horde/(?:generate-(?:text|image)|caption-image|task-status)',
    '/api/azure/generate',
    '/api/(?:minimax|volcengine)/generate-voice',
    '/api/speech/(?:synthesize|(?:elevenlabs|fish-audio)/synthesize|pollinations/generate)',
    '/api/backends/kobold/(?:transcribe-audio|embed)',
    // Steps that run right before or after a reply, and would fail it when interrupted
    '/api/vector/(?:query|query-multi|insert)',
    '/api/extra/(?:caption|classify)',
    '/api/translate/[\\w-]+',
    // Requests of extensions through SillyTavern's keyed provider API (1.20+)
    '/api/provider-request/send',
    // Other server plugins that ask an AI themselves
    '/api/plugins/(?!bg-keeper/)[\\w-]+/(?:generate(?:-image|-video|-voice)?|vertex)',
];

/** Providers that some extensions call straight from the browser. Nothing else is ever contacted. */
const HOSTS = [
    'generativelanguage\\.googleapis\\.com',
    '(?:[a-z0-9-]+-)?aiplatform\\.googleapis\\.com',
    'aiplatform\\.[a-z]+\\.rep\\.googleapis\\.com',
    'api\\.openai\\.com',
    'api\\.anthropic\\.com',
    'api\\.deepseek\\.com',
    'openrouter\\.ai',
    '(?:api|text|image)\\.novelai\\.net',
    'api\\.x\\.ai',
    'api\\.mistral\\.ai',
    'api\\.groq\\.com',
    'api\\.cohere\\.(?:ai|com)',
    'api\\.moonshot\\.(?:ai|cn)',
    'api\\.z\\.ai',
    'api\\.siliconflow\\.(?:com|cn)',
    'nano-gpt\\.com',
    'api\\.fireworks\\.ai',
    'api\\.together\\.xyz',
    'api\\.electronhub\\.ai',
];

const pathPattern = new RegExp(`^(?:${PATHS.join('|')})$`);
const hostPattern = new RegExp(`^(?:${HOSTS.join('|')})$`);

/**
 * Checks a target sent by the client.
 * @param {unknown} raw Path on this server, or a full https address of a known provider
 * @returns {{ external: boolean, url: URL } | null}
 */
function parseTarget(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    const local = raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\');
    let url;
    try {
        url = local ? new URL(raw, 'http://localhost') : new URL(raw);
    } catch {
        return null;
    }
    if (local) {
        return url.host === 'localhost' && pathPattern.test(url.pathname) ? { external: false, url } : null;
    }
    const allowed = url.protocol === 'https:' && !url.port && !url.username && !url.password && hostPattern.test(url.hostname);
    return allowed ? { external: true, url } : null;
}

module.exports = { pathSource: pathPattern.source, hostSource: hostPattern.source, parseTarget };
