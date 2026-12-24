/**
 * Finished responses on disk, so that they outlive a restart of the server.
 *
 * One file per job, framed like the requests that pages send: 4 bytes length, a description as JSON, then the response
 * untouched. A file is complete or not there at all: it gets its name when everything has been written.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const EXTENSION = '.kept';
/** Descriptions are small. Anything beyond this is not one of our files. */
const MAX_DESCRIPTION = 1024 * 1024;
/** Spare room, so that a description can be replaced by one that is a little longer */
const SPARE = 32;

class Shelf {
    constructor(folder) {
        this.folder = folder;
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    }

    /** @param {string} id Checked by the caller; it becomes a file name */
    path(id) {
        return path.join(this.folder, id + EXTENSION);
    }

    /** @returns {Promise<number>} Where the response begins in the file */
    async write(id, description, chunks) {
        const head = frame(description);
        const temporary = `${this.path(id)}.${process.pid}.part`;
        try {
            await pipeline(Readable.from([head, ...chunks]), fs.createWriteStream(temporary, { mode: 0o600 }));
            await fs.promises.rename(temporary, this.path(id));
        } catch (error) {
            await fs.promises.rm(temporary, { force: true }).catch(() => { });
            throw error;
        }
        return head.length;
    }

    /** For the last moment before the server ends. */
    writeNow(id, description, chunks) {
        const temporary = `${this.path(id)}.last.part`;
        try {
            const file = fs.openSync(temporary, 'w', 0o600);
            try {
                for (const chunk of [frame(description), ...chunks]) fs.writeFileSync(file, chunk);
            } finally {
                fs.closeSync(file);
            }
            fs.renameSync(temporary, this.path(id));
        } catch (error) {
            // The rest of a full disk is needed for smaller ones
            fs.rmSync(temporary, { force: true });
            throw error;
        }
    }

    /**
     * Replaces the description where it stands, if there is room.
     * @param {number} start Where the response begins
     */
    async update(id, description, start) {
        const json = Buffer.from(JSON.stringify(description));
        if (json.length > start - 4) return;
        const file = await fs.promises.open(this.path(id), 'r+');
        try {
            await file.write(Buffer.concat([json, Buffer.alloc(start - 4 - json.length, ' ')]), 0, start - 4, 4);
        } finally {
            await file.close();
        }
    }

    read(id, position) {
        return fs.createReadStream(this.path(id), { start: position });
    }

    remove(id) {
        fs.promises.rm(this.path(id), { force: true }).catch(() => { });
    }

    /** What an earlier run of the server has left. Files that are of no use are deleted. */
    async open() {
        const found = [];
        for (const name of await fs.promises.readdir(this.folder)) {
            const file = path.join(this.folder, name);
            const entry = name.endsWith(EXTENSION) ? await describe(file).catch(() => null) : null;
            if (entry && `${entry.description.id}${EXTENSION}` === name) found.push(entry);
            else if (name.endsWith(EXTENSION) || name.endsWith('.part')) await fs.promises.rm(file, { force: true }).catch(() => { });
        }
        return found;
    }
}

function frame(description) {
    // JSON doesn't mind spaces at its end
    const json = Buffer.from(JSON.stringify(description) + ' '.repeat(SPARE));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    return Buffer.concat([length, json]);
}

/** @returns {Promise<{ description: any, start: number }|null>} */
async function describe(file) {
    const handle = await fs.promises.open(file, 'r');
    try {
        const { size } = await handle.stat();
        const length = Buffer.alloc(4);
        await handle.read(length, 0, 4, 0);
        const bytes = length.readUInt32BE(0);
        if (size < 4 + bytes || bytes > MAX_DESCRIPTION) return null;
        const json = Buffer.alloc(bytes);
        await handle.read(json, 0, bytes, 4);
        const description = JSON.parse(json.toString());
        // Cut off, for example when the machine lost power
        return description.size === size - 4 - bytes ? { description, start: 4 + bytes } : null;
    } finally {
        await handle.close();
    }
}

module.exports = { Shelf };
