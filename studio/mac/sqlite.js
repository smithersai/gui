/**
 * Makes this process use the SQLite inside the app, because the one in macOS 26 can lose data.
 *
 * `bundle.sh --sqlite` puts this file beside the host. The place of the library is fixed, so no setting,
 * environment variable or working folder selects another one. A library that does not load ends the
 * process. The system's SQLite never stands in for it. `store.ts` still checks the version it gets.
 *
 *   bun sqlite.js     prints the version that really loaded
 */
import { Database } from "bun:sqlite"
import { fileURLToPath } from "node:url"

// Its name is its own, so a search path for some other libsqlite3.dylib never matches it.
const LIBRARY = fileURLToPath(new URL("../../../../Frameworks/libstudio-sqlite3.dylib", import.meta.url))

try {
  // This works once and only before the first database opens.
  Database.setCustomSQLite(LIBRARY)
} catch (error) {
  // The app shows the first line to the person. The second one is for whoever repairs it.
  process.stderr.write(`Studio cannot load its own database library. Install the app again.\n${String(error)}\n`)
  process.exit(1)
}

if (import.meta.main) {
  const db = new Database(":memory:")
  process.stdout.write(`${db.query("SELECT sqlite_version() AS version").get().version}\n`)
  db.close()
}
