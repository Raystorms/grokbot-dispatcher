// Temp folders and homes for tests, removed when the test file's run ends. Importing this file registers one
// file-level `after` (each test file is its own process), so a test never has to track what it made.
import { after } from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Every folder made here, until the run's last hook removes them. */
const made = [];
after(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* a handle still open (Windows): the OS clears the temp folder */
    }
  }
});

/** A new temp folder named from `prefix` (`real: true`: its symlink-free path, as macOS's tmpdir needs). */
export function tempDir(prefix, { real = false } = {}) {
  const created = mkdtempSync(path.join(tmpdir(), prefix));
  const dir = real ? realpathSync(created) : created;
  made.push(dir);
  return dir;
}

/** A temp home with the dispatcher's data folder in it (`dataDir: false`: just the empty folder). */
export function tempHome(prefix, { dataDir = true, real = false } = {}) {
  const home = tempDir(prefix, { real });
  if (dataDir) mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
}

/** Also remove `dir` when the run ends (a folder this file made some other way). */
export function removeAtEnd(dir) {
  made.push(dir);
  return dir;
}
