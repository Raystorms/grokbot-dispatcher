import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { secureSecretFile } from "../lib/backend/t3/auth.js";
import { writeAtomic } from "../lib/json-store.js";
import { SESSION_TOKEN as TOKEN } from "./fixtures.js";

const IS_WIN = process.platform === "win32";

describe("secureSecretFile via writeAtomic (beforeRename)", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-sec-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("icacls receives the temp path (not the final path) before rename (Windows)", { skip: !IS_WIN }, () => {
    const finalPath = path.join(dir, "t3-shared.token");
    const icaclsPaths = [];
    const fakeSpawnSync = (cmd, args) => {
      if (cmd === "icacls") {
        icaclsPaths.push(args[0]);
        assert.ok(!existsSync(finalPath), "final file must not exist when icacls runs");
        assert.ok(existsSync(args[0]), "temp file must exist when icacls runs");
      }
      return { status: 0 };
    };
    writeAtomic(finalPath, `${TOKEN}\n`, {
      mode: 0o600,
      beforeRename: (tmp) => secureSecretFile(tmp, { spawnSync: fakeSpawnSync }),
    });
    assert.equal(icaclsPaths.length, 2, "icacls resets the ACL, then grants the user");
    for (const p of icaclsPaths) {
      assert.ok(p.endsWith(".tmp"), `icacls path should be a .tmp file, got: ${p}`);
      assert.notEqual(p, finalPath, "icacls path must differ from the final path");
    }
    assert.ok(existsSync(finalPath), "final file written after icacls");
  });

  it("failing icacls throws a clear error with no secret, and removes the temp file", { skip: !IS_WIN }, () => {
    const finalPath = path.join(dir, "t3-shared.token");
    const fakeSpawnSync = (cmd) => (cmd === "icacls" ? { status: 1 } : { status: 0 });
    assert.throws(
      () =>
        writeAtomic(finalPath, `${TOKEN}\n`, {
          mode: 0o600,
          beforeRename: (tmp) => secureSecretFile(tmp, { spawnSync: fakeSpawnSync }),
        }),
      (err) => {
        assert.ok(/icacls/.test(err.message), `expected icacls mention: ${err.message}`);
        assert.ok(/ACL/.test(err.message), `expected ACL mention: ${err.message}`);
        assert.ok(!err.message.includes(TOKEN), "error must not contain the token");
        return true;
      },
    );
    const leftover = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftover, [], `temp files left behind: ${leftover.join(", ")}`);
    assert.ok(!existsSync(finalPath), "final file must not exist after failed icacls");
  });

  it("file ends up mode 0600 on POSIX", { skip: IS_WIN }, () => {
    const finalPath = path.join(dir, "t3-shared.token");
    writeAtomic(finalPath, `${TOKEN}\n`, {
      mode: 0o600,
      beforeRename: (tmp) => secureSecretFile(tmp, {}),
    });
    const mode = statSync(finalPath).mode & 0o777;
    assert.equal(mode, 0o600, `expected mode 0600, got ${mode.toString(8)}`);
  });

  it("real icacls: ACL shows only current user, no inherited entries (Windows CI)", {
    skip: !IS_WIN || !process.env.CI,
  }, () => {
    const finalPath = path.join(dir, "secret.token");
    writeFileSync(finalPath, `${TOKEN}\n`);
    secureSecretFile(finalPath, {});
    const result = spawnSync("icacls", [finalPath], { encoding: "utf8" });
    assert.equal(result.status, 0, `icacls query failed:\n${result.stderr}`);
    const out = result.stdout;
    assert.ok(!out.includes("(I)"), `inherited ACEs present in ACL:\n${out}`);
    assert.ok(!out.toLowerCase().includes("everyone"), `'Everyone' in ACL:\n${out}`);
    assert.ok(!out.toLowerCase().includes("builtin"), `'BUILTIN' in ACL:\n${out}`);
    const username = process.env.USERNAME ?? "";
    assert.ok(username && out.includes(username), `current user '${username}' not in ACL:\n${out}`);
  });
});
