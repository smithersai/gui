/** Where the host's own files are: beside the program when it ships as one file, in the source tree while we develop. */
import { dirname, join } from "node:path"

/** `build.sh` puts everything into one program. Its modules have no place on the disk. */
export const packed = import.meta.dir.startsWith("/$bunfs")
export const beside = (name: string, source: string): string => packed ? join(dirname(process.execPath), name) : join(import.meta.dir, source)
