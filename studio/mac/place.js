/**
 * Gives a finished app its final name in one step, or changes nothing.
 *
 * `mv` is not safe here. If a folder took the name while the build ran, `mv` puts the app inside that
 * folder, and between two volumes it copies. This asks the system for a rename that refuses both.
 *
 *   bun place.js FROM TO
 */
import { dlopen, FFIType } from "bun:ffi"
import { lstatSync } from "node:fs"

// From <sys/stdio.h>. The rename fails if anything has the new name, even an empty folder or a broken link.
const RENAME_EXCL = 0x4

const [from, to] = process.argv.slice(2)
const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
  renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 }
})
const text = (path) => Buffer.from(`${path}\0`)

if (symbols.renamex_np(text(from), text(to), RENAME_EXCL) !== 0) {
  const taken = lstatSync(to, { throwIfNoEntry: false }) !== undefined
  process.stderr.write(taken
    ? `${to} appeared during the build, so nothing was moved. Remove it and build again.\n`
    : `The app cannot be moved to ${to}. That disk may not support a safe rename.\n`)
  process.exit(1)
}
