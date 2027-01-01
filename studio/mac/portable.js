/**
 * Starts the host of an app that carries its own SQLite.
 *
 * `bundle.sh --sqlite` installs this file as `main.js` and the original program beside it as `host.js`. The
 * app, the command line and every printed command keep naming `main.js`, and both files share one folder
 * with `cli.js` and `surfaces.js`, so the program finds its files and its arguments exactly as before.
 */
import "./sqlite.js"

// Loaded only now, so nothing in the program can open a database before the library is in place.
await import("./host.js")
