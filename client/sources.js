/** Finds out which extension a request comes from, so that notifications can be chosen for each of them. */
import { getSettings, originalFetch, saveSettings } from './core.js';

const FILE = /\/scripts\/extensions\/third-party\/([^/?#:]+)\//;
const OWN = FILE.exec(import.meta.url)?.[1];
/** Requests SillyTavern makes by itself or for a built-in extension */
export const BUILT_IN = 'SillyTavern';
/** The user's own command, /gen or /genraw, typed or in a quick reply. Not a possible name of a folder */
export const COMMAND = '/gen';
const MAX_SOURCES = 40;

/**
 * Must be called before anything is awaited. Closest to us are extensions that merely wrap fetch, so what counts is
 * who called SillyTavern's own code; without any of that in between, it is the outermost extension of the first group.
 * A command that an extension runs belongs to that extension.
 * @returns {string} Folder of the extension, BUILT_IN or COMMAND
 */
export function whoAsks() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 60;
    const stack = new Error().stack ?? '';
    Error.stackTraceLimit = limit;
    let direct = '';
    let passedCore = false;
    let isCommand = false;
    let isUser = false;
    for (const line of stack.split('\n')) {
        const folder = FILE.exec(line)?.[1];
        if (folder === OWN && folder) continue;
        if (folder && passedCore) return decodeURIComponent(folder);
        if (folder) direct = folder;
        else if (/\/scripts\/(custom-request|extensions\/shared|openai|textgen-settings)\.js|\/script\.js/.test(line)) passedCore = true;
        // Only the commands that hand a text on. Others, like /trigger, write an ordinary reply
        else if (passedCore && /\/scripts\/slash-commands\.js/.test(line) && /\bgenerate(Raw)?Callback\b/.test(line)) isCommand = true;
        // Extensions run commands too, and aren't always in the trace
        else if (/\bexecuteSlashCommandsOnChatInput\b|\/scripts\/extensions\/quick-reply\//.test(line)) isUser = true;
    }
    if (isCommand && isUser) return COMMAND;
    return passedCore || !direct ? BUILT_IN : decodeURIComponent(direct);
}

/**
 * Whether an extension is waiting for this request, directly or through a function of SillyTavern. What SillyTavern does
 * by itself, or for the user, ends in its own files. Must be called before anything is awaited.
 */
export function isForExtension() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 60;
    const lines = (new Error().stack ?? '').split('\n');
    Error.stackTraceLimit = limit;
    let isExtension = false;
    for (const line of lines) {
        // An extension that was told about something. What comes before that is not its own
        if (/\/lib\/eventemitter\.js/.test(line)) break;
        if (!/\/(?:script\.js|scripts\/)/.test(line) || FILE.exec(line)?.[1] === OWN) continue;
        isExtension = /\/scripts\/extensions\/[^/]+\//.test(line);
    }
    return isExtension;
}

/** @returns {{ name: string, on: boolean }} What the user chose for it; new ones are added switched on */
export function getSource(folder) {
    const { sources } = getSettings().notify;
    if (Object.hasOwn(sources, folder)) return sources[folder];
    if (Object.keys(sources).length >= MAX_SOURCES) return { name: folder, on: true };
    const source = sources[folder] = { name: folder === BUILT_IN ? '실리태번 기본 기능' : folder, on: true };
    saveSettings();
    if (folder !== BUILT_IN) {
        originalFetch(`/scripts/extensions/third-party/${encodeURIComponent(folder)}/manifest.json`).then(x => x.json()).then(({ display_name }) => {
            if (typeof display_name !== 'string' || !display_name) return;
            source.name = display_name.slice(0, 60);
            saveSettings();
        }).catch(() => { });
    }
    return source;
}
