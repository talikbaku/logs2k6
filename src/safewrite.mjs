// @ts-check
// Write a file without following a symlink planted at the target: refuse anything that is not a regular file,
// write to a temp file and rename over it.

import { lstat, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, basename, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

/** @param {string} file @param {string} data */
export async function writeSafe(file, data) {
  const full = resolve(file);
  try {
    const st = await lstat(full);
    if (st.isDirectory()) throw new Error(`${full} is a directory — give a file name, e.g. ${join(full, 'load.js')}`);
    if (st.isSymbolicLink()) throw new Error(`${full} is a symlink — refusing to write through it; remove it or choose another path`);
    if (!st.isFile()) throw new Error(`${full} exists and is not a regular file — refusing to write`);
  } catch (e) {
    if (/** @type {any} */ (e).code !== 'ENOENT') throw e;
  }
  const tmp = join(dirname(full), `.${basename(full)}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, data, { flag: 'wx' });
  try { await rename(tmp, full); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}
