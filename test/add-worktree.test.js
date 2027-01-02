// A new worktree made of copy-on-write clones (lib/worktree/add-worktree.js) is the one `git worktree add` makes: real git,
// on macOS the real clonefile too. Elsewhere, and where a clone isn't certain to be right, it is the plain command.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addWorktree } from "../lib/worktree/add-worktree.js";
import { removeAtEnd } from "./helpers/temp.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";

describe("a new worktree from clones", () => {
  let r;
  let to;
  let cloned;
  beforeEach(() => {
    r = makeRepos();
    removeAtEnd(r.root);
    to = path.join(r.root, "app-wt-CoreBot-2");
    cloned = [];
    mkdirSync(path.join(r.app, "src", "deep dir"), { recursive: true });
    for (const [file, text] of [["src/deep dir/ü.txt", "one\n"], ["src/run.sh", "#!/bin/sh\n"], ["edited.txt", "committed\n"]]) writeFileSync(path.join(r.app, file), text);
    chmodSync(path.join(r.app, "src/run.sh"), 0o755);
    gitIn(r.app, "add", ".");
    gitIn(r.app, "commit", "-q", "-m", "files");
  });

  /** The one file tried first, to see whether the disk clones. */
  const isProbe = (files) => files[0] === ".git/HEAD";
  /** Clones by copying, noting which files: what the disk of any system can do. */
  const copy = ({ from, to: dest, files }) => {
    for (const f of files) copyFileSync(path.join(from, f), path.join(dest, f));
    if (!isProbe(files)) cloned.push(...files);
    return files.length;
  };
  const add = (ref = "main", opts = {}) => addWorktree(["add", "-b", "fresh", to, ref], r.app, { platform: "darwin", clone: copy, ...opts });
  const clean = () => assert.equal(gitIn(to, "status", "--porcelain"), "");

  it("has the commit's files, clean, whatever is edited or extra in the main checkout", () => {
    writeFileSync(path.join(r.app, "edited.txt"), "edited\n");
    writeFileSync(path.join(r.app, "extra.txt"), "extra\n");
    assert.equal(add().status, 0);
    clean();
    assert.equal(readFileSync(path.join(to, "edited.txt"), "utf8"), "committed\n");
    assert.equal(existsSync(path.join(to, "extra.txt")), false);
    if (process.platform !== "win32") assert.ok(statSync(path.join(to, "src/run.sh")).mode & 0o100);
    assert.equal(cloned.includes("edited.txt"), false);
    assert.ok(cloned.includes("src/deep dir/ü.txt"));
    assert.equal(gitIn(to, "branch", "--show-current"), "fresh");
  });

  it("takes the files another branch changed from git", () => {
    assert.equal(add("feature").status, 0);
    clean();
    assert.equal(readFileSync(path.join(to, "feature.txt"), "utf8"), "feature\n");
    assert.equal(existsSync(path.join(to, "edited.txt")), false);
  });

  it("is right however a clone goes wrong: cut short, or with other content", () => {
    const bad = (job) => {
      const n = copy({ ...job, files: job.files.slice(0, Math.max(1, job.files.length - 1)) });
      if (!isProbe(job.files)) writeFileSync(path.join(job.to, job.files[0]), "garbage\n");
      return n;
    };
    assert.equal(add("main", { clone: bad }).status, 0);
    clean();
  });

  it("clones nothing when the branch's .gitattributes are others, and leaves LFS pointers to git", () => {
    writeFileSync(path.join(r.app, "art.bin"), `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 3\n`);
    gitIn(r.app, "add", ".");
    gitIn(r.app, "commit", "-q", "-m", "a pointer");
    assert.equal(add().status, 0);
    assert.ok(cloned.length && !cloned.includes("art.bin"));
    gitIn(r.app, "checkout", "-q", "-b", "attrs");
    commitFile(r.app, ".gitattributes", "*.txt eol=crlf\n");
    cloned.length = 0;
    to = path.join(r.root, "app-wt-CoreBot-3");
    assert.equal(addWorktree(["add", "-b", "other", to, "main"], r.app, { platform: "darwin", clone: copy }).status, 0);
    clean();
    assert.deepEqual(cloned, []);
  });

  it("runs the post-checkout hook, and one that fails takes the worktree back", () => {
    const hook = path.join(r.app, ".git", "hooks", "post-checkout");
    writeFileSync(hook, '#!/bin/sh\necho "$1 $3" > hook-ran.txt\n', { mode: 0o755 });
    assert.equal(add().status, 0);
    assert.match(readFileSync(path.join(to, "hook-ran.txt"), "utf8"), /^0+ 1$/m);
    writeFileSync(hook, "#!/bin/sh\necho no >&2\nexit 3\n", { mode: 0o755 });
    to = path.join(r.root, "app-wt-CoreBot-3");
    const failed = addWorktree(["add", "-b", "other", to, "main"], r.app, { platform: "darwin", clone: copy });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /no/);
    assert.equal(existsSync(to), false);
  });

  it("is the plain command on Windows, Linux, a disk that can't clone, and without LFS content", () => {
    for (const [i, opts] of [{ platform: "win32" }, { platform: "linux" }, { clone: () => 0 }, { env: { GIT_LFS_SKIP_SMUDGE: "1" } }].entries()) {
      to = path.join(r.root, `plain-${i}`);
      assert.equal(addWorktree(["add", "-b", `plain-${i}`, to, "main"], r.app, { platform: "darwin", clone: copy, ...opts }).status, 0);
      clean();
      assert.deepEqual(cloned, []);
    }
  });

  it("says what git says when the branch exists", () => {
    const failed = addWorktree(["add", "-b", "feature", to, "main"], r.app, { platform: "darwin", clone: copy });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /already exists/);
    assert.equal(existsSync(to), false);
  });

  it("clones for real on macOS: a file keeps its date", { skip: process.platform !== "darwin" && "clonefile is macOS's" }, () => {
    assert.equal(addWorktree(["add", "-b", "fresh", to, "main"], r.app).status, 0);
    clean();
    const at = (dir) => statSync(path.join(dir, "src/deep dir/ü.txt"), { bigint: true }).mtimeNs;
    assert.equal(at(to), at(r.app));
  });
});
