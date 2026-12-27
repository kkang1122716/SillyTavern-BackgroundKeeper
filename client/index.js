/**
 * Paw Post - UI extension. Entry point.
 *
 * SillyTavern starts extensions one after another, and this one comes first. Every file it waits for here delays all the
 * others, so this one imports nothing. The rest is loaded while SillyTavern goes on.
 */

/** The browser's own fetch, or whatever was there before this extension. */
export const originalFetch = window.fetch.bind(window);

/** @type {typeof fetch|null} */
let hook = null;
/** From now on every request goes through this one. */
export const hookWith = (/** @type {typeof fetch} */ next) => { hook = next; };

/** All of them are asked for at once, instead of one finding the next */
const FILES = ['core', 'saves', 'repeat', 'sources', 'notify', 'keeper', 'backguard', 'main'];

let activated = false;

export function onActivate() {
    if (activated) return;
    activated = true;
    // Has to be there before the other extensions: they wrap fetch around it, and keep seeing the original addresses and
    // responses.
    window.fetch = function fetch(input, init) {
        return (hook ?? originalFetch)(input, init);
    };
    Promise.all(FILES.map(name => import(`./${name}.js`)))
        .then(modules => modules.at(-1).start())
        .catch(error => console.error('[bg-keeper] Paw Post could not be started', error));
}

/** "Clean extension data" in SillyTavern's extension manager. */
export const onClean = () => import('./main.js').then(x => x.onClean());
