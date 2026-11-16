// A multi-line prompt on Windows: cmd.exe (grokbot-dispatcher.cmd) cuts an argument at its first line break, so a
// prompt can come on stdin (`--prompt -`) or in a file, grokbot-dispatcher.ps1 passes arguments straight to node, and a
// cut the .cmd let through is refused (lib/cli/prompt-input.js). cmd.exe's cut is simulated here, so this runs on any
// OS; the last tests run the real wrappers on Windows only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  argsCutByCmd,
  CMDLINE_ENV,
  decodePrompt,
  promptWarning,
  readStdinPrompt,
  resolvePromptInput,
  SHIM_ENV,
  takeShimEnv,
} from "../lib/cli/prompt-input.js";
import { readPromptForCommand } from "../lib/cli/flag-values.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { BOT_ID } from "./fixtures.js";
import { cliEnv } from "./cli-env.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "grokbot-dispatcher.mjs");
const PROMPT = 'Fix the "login" bug.\r\nThen run the tests: 100% must pass.\r\nReport back.';

/** A Windows command line for `args`, quoted as PowerShell and .NET quote one for a program. */
const quote = (a) => (a && !/[\s"]/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`);
const commandLine = (args) => args.map(quote).join(" ");

/** Windows' argument split (CommandLineToArgvW, as node's runtime does it) of a command line's arguments. */
function splitWindows(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (i >= line.length) break;
    let arg = "";
    let quoted = false;
    for (; i < line.length && (quoted || (line[i] !== " " && line[i] !== "\t")); i++) {
      let slashes = 0;
      while (line[i] === "\\") (slashes++, i++);
      if (line[i] === '"') {
        arg += "\\".repeat(slashes >> 1);
        if (slashes % 2) arg += '"';
        else quoted = !quoted;
      } else {
        arg += "\\".repeat(slashes);
        if (i < line.length) arg += line[i];
        else break;
      }
    }
    out.push(arg);
  }
  return out;
}

/**
 * What grokbot-dispatcher.cmd hands node for `args` run from PowerShell: cmd.exe is started as
 * `cmd.exe /c ""<the .cmd>" <args>"`, reads that up to its first line break (CR dropped), and `%*` is what is left.
 * The env is what the .cmd sets (GROKBOT_DISPATCHER_SHIM, and GROKBOT_DISPATCHER_CMDLINE from %CMDCMDLINE%).
 */
function throughCmd(args) {
  const cmdline = `C:\\WINDOWS\\system32\\cmd.exe /c ""C:\\Users\\me\\grokbot-dispatcher\\grokbot-dispatcher.cmd" ${commandLine(args)}"`;
  const firstLine = commandLine(args).split("\n")[0].replace(/\r$/, "");
  return { argv: splitWindows(firstLine), env: { [SHIM_ENV]: "cmd", [CMDLINE_ENV]: cmdline } };
}

function cli(args, { input, env = {} } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-prompt-"));
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...cliEnv(home), ...env }, input, encoding: "utf8", timeout: 30_000 });
  return { code: r.status, json: JSON.parse(r.stdout), stderr: r.stderr };
}

describe("a multi-line prompt through grokbot-dispatcher.cmd", () => {
  it("is cut by cmd.exe to its first line, with every argument after it dropped (the simulation)", () => {
    const args = ["launch", "--bot", BOT_ID, "--prompt", PROMPT, "--model", "m"];
    assert.deepEqual(splitWindows(commandLine(args)), args, "whole, the quoting round-trips");
    const { argv } = throughCmd(args);
    assert.deepEqual(argv, ["launch", "--bot", BOT_ID, "--prompt", 'Fix the "login" bug.']);
  });

  it("is caught and refused before anything runs, with how to pass it instead", () => {
    const { argv, env } = throughCmd(["launch", "--bot", BOT_ID, "--title", "t", "--prompt", PROMPT, "--model", "m"]);
    const shim = takeShimEnv({ ...env });
    assert.equal(argsCutByCmd(shim, argv), true);
    const out = cli(argv, { env });
    assert.equal(out.code, 1);
    assert.equal(out.json.ok, false);
    assert.equal(out.json.code, "args-cut-by-cmd");
    assert.match(out.json.error, /cut at a line break.*Nothing was run/);
    assert.match(out.json.hint, /--prompt -.*\$OutputEncoding.*--prompt-file/);
    assert.ok(!out.json.error.includes("login"), "the prompt is not echoed back");
  });

  it("goes through when nothing was cut: one-line arguments, or a line break that reached node", () => {
    const one = throughCmd(["send", "--bot", BOT_ID, "--prompt", "one line"]);
    assert.equal(argsCutByCmd(takeShimEnv({ ...one.env }), one.argv), false);
    const whole = { shim: "cmd", cmdline: `cmd.exe /c "x.cmd --prompt "a\nb""` };
    assert.equal(argsCutByCmd(whole, ["--prompt", "a\nb"]), false);
    // Only the .cmd's own command line counts: another wrapper's, or none, is never taken for a cut.
    assert.equal(argsCutByCmd(takeShimEnv({ [CMDLINE_ENV]: "a\nb" }), ["--prompt", "a"]), false);
    assert.equal(argsCutByCmd(takeShimEnv({ [SHIM_ENV]: "ps1", [CMDLINE_ENV]: "a\nb" }), ["--prompt", "a"]), false);
  });

  it("the wrapper's variables are taken out of the environment, so nothing the CLI starts inherits them", () => {
    const env = { [SHIM_ENV]: "cmd", [CMDLINE_ENV]: "cmd.exe /c x", PATH: "p" };
    assert.deepEqual(takeShimEnv(env), { shim: "cmd", cmdline: "cmd.exe /c x" });
    assert.deepEqual(env, { PATH: "p" });
    assert.deepEqual(takeShimEnv({ [SHIM_ENV]: "other" }), { shim: null, cmdline: null });
  });
});

describe("--prompt - (stdin) and --prompt-file", () => {
  const stdinOf = (bytes) => ({ stdin: { isTTY: false, fd: 0 }, readFileSync: () => Buffer.from(bytes) });

  it("reads the prompt whole from stdin before the command runs, as Windows PowerShell pipes it", () => {
    const parsed = parseArgv(["launch", "--bot", BOT_ID, "--prompt", "-", "--model", "m"]);
    // Windows PowerShell 5.1 with $OutputEncoding UTF-8 writes a byte-order mark and ends with a line break.
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${PROMPT} — é\r\n`, "utf8")]);
    assert.equal(resolvePromptInput(parsed, stdinOf(bytes)), "stdin");
    assert.equal(parsed.values.prompt, `${PROMPT} — é`);
    assert.equal(readPromptForCommand(parsed.values, "launch"), `${PROMPT} — é`);
    assert.equal(parsed.values.model, "m", "the arguments after it are all there");
  });

  it("refuses stdin that is a terminal, empty, or not UTF-8", () => {
    assert.throws(() => readStdinPrompt({ stdin: { isTTY: true } }), (e) => e.code === "prompt-empty");
    assert.throws(() => readStdinPrompt(stdinOf("\r\n  \r\n")), (e) => e.code === "prompt-empty");
    assert.throws(() => readStdinPrompt(stdinOf([0x63, 0x61, 0x66, 0xe9])), (e) => e.code === "prompt-not-utf8" && /\$OutputEncoding/.test(e.message));
  });

  it("the CLI fails an empty stdin before the command runs, and reads one piped in", () => {
    const empty = cli(["send", "--bot", BOT_ID, "--thread", "th_1", "--prompt", "-"], { input: "" });
    assert.equal(empty.json.code, "prompt-empty");
    const piped = cli(["send", "--bot", BOT_ID, "--thread", "th_1", "--prompt", "-"], { input: `${PROMPT}\r\n` });
    assert.equal(piped.json.ok, false);
    assert.notEqual(piped.json.code, "prompt-empty", "the prompt was read: the send fails later, on its unknown thread");
  });

  it("only touches the commands that take a prompt, and leaves --prompt-file and inline prompts as given", () => {
    const other = parseArgv(["read", "--prompt", "-"]);
    assert.equal(resolvePromptInput(other, { stdin: { isTTY: true } }), null);
    assert.equal(other.values.prompt, "-");
    assert.equal(resolvePromptInput(parseArgv(["send", "--prompt-file", "p.txt"])), "file");
    assert.equal(resolvePromptInput(parseArgv(["next", "--prompt", "hi"])), "inline");
  });

  it("a batch step can't take stdin (the batch is on it), and says how instead", () => {
    assert.throws(() => readPromptForCommand({ prompt: "-" }, "launch"), /batch step can't: give the prompt with <<WORD or --prompt-file/);
  });

  it("reads a prompt file as UTF-8 with or without its mark, or as UTF-16, and refuses a legacy code page", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-prompt-file-"));
    const file = (name, bytes) => {
      const p = path.join(dir, name);
      writeFileSync(p, bytes);
      return p;
    };
    const text = "Line one: café\r\nLine two\r\n";
    const want = "Line one: café\r\nLine two";
    // Set-Content -Encoding utf8 (5.1: with a mark), PowerShell 7 (without), `>` / Out-File in 5.1 (UTF-16LE).
    for (const bytes of [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]), Buffer.from(text), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])]) {
      assert.equal(readPromptForCommand({ "prompt-file": file("p.txt", bytes) }, "launch"), want);
    }
    // Set-Content in 5.1 without -Encoding: the ANSI code page.
    assert.throws(() => readPromptForCommand({ "prompt-file": file("ansi.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9])) }, "launch"), (e) => e.code === "prompt-not-utf8");
    assert.equal(decodePrompt(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("ab", "utf16le").swap16()]), "x"), "ab");
  });

  it("refuses UTF-16 cut mid-character rather than reading it with a replacement character (Codex review)", () => {
    assert.throws(() => decodePrompt(Buffer.from([0xff, 0xfe, 0x41]), "p.txt"), (e) => e.code === "prompt-not-utf8");
    assert.throws(() => decodePrompt(Buffer.from([0xff, 0xfe, 0x00, 0xd8]), "p.txt"), (e) => e.code === "prompt-not-utf8", "a lone surrogate");
  });

  it("refuses a prompt that is just \"-\" from stdin or a file, so it is never taken for --prompt - again (Codex review)", () => {
    assert.throws(() => readStdinPrompt(stdinOf("-\r\n")), (e) => e.code === "prompt-empty");
    const dir = mkdtempSync(path.join(tmpdir(), "gd-prompt-dash-"));
    const p = path.join(dir, "p.txt");
    writeFileSync(p, " -\n");
    assert.throws(() => readPromptForCommand({ "prompt-file": p }, "next"), (e) => e.code === "prompt-empty");
    writeFileSync(p, "");
    assert.throws(() => readPromptForCommand({ "prompt-file": p }, "launch"), (e) => e.code === "prompt-empty");
  });
});

describe("a prompt that may have been cut without a trace", () => {
  it("is warned about on Windows when an inline one-line prompt came through no wrapper of this install", () => {
    const warn = (o) => promptWarning({ from: "inline", prompt: "one line", shim: null, platform: "win32", ...o });
    assert.match(warn({}), /arrived as one line.*--prompt -/);
    assert.equal(warn({ shim: "cmd" }), null, "through grokbot-dispatcher.cmd a cut is caught for sure");
    assert.equal(warn({ shim: "ps1" }), null);
    assert.equal(warn({ prompt: "two\nlines" }), null);
    assert.equal(warn({ from: "stdin" }), null);
    assert.equal(warn({ from: "file" }), null);
    assert.equal(warn({ platform: "darwin" }), null);
  });
});

describe("the Windows wrappers", () => {
  const cmd = readFileSync(path.join(ROOT, "grokbot-dispatcher.cmd"), "utf8");
  const ps1 = readFileSync(path.join(ROOT, "grokbot-dispatcher.ps1"), "utf8");

  it("the .cmd hands the CLI its whole command line, read with delayed expansion, and runs node without it", () => {
    const lines = cmd.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^rem\b/i.test(l));
    const at = (re) => lines.findIndex((l) => re.test(l));
    const enable = at(/^setlocal EnableDelayedExpansion$/i);
    const take = at(/^set "GROKBOT_DISPATCHER_CMDLINE=!CMDCMDLINE!"$/i);
    const node = at(/^node "%SCRIPT_DIR%bin\\grokbot-dispatcher\.mjs" %\*$/);
    assert.ok(at(/^set "GROKBOT_DISPATCHER_SHIM=cmd"$/) >= 0);
    assert.ok(enable >= 0 && take > enable && node > take, cmd);
    // Delayed expansion is off again for node's line: on, it would eat every ! in the arguments.
    const disable = lines.slice(take, node).some((l) => /^setlocal DisableDelayedExpansion$/i.test(l));
    assert.ok(disable, "delayed expansion off for the node line");
    assert.ok(!cmd.split(/\r?\n/).some((l) => /^rem\b/i.test(l.trim()) && l.includes("%")), "no % in a rem line (cmd.exe expands it)");
  });

  it("the .ps1 passes its arguments and what is piped in straight to node, as UTF-8, and says it did", () => {
    assert.match(ps1, /\$env:GROKBOT_DISPATCHER_SHIM = "ps1"/);
    assert.match(ps1, /\$env:GROKBOT_DISPATCHER_CMDLINE = \$null/);
    assert.match(ps1, /\$MyInvocation\.ExpectingInput/);
    assert.match(ps1, /\$OutputEncoding = New-Object System\.Text\.UTF8Encoding \$false/);
    assert.match(ps1, /\$input \| & node \$NodeScript @args/);
    assert.match(ps1, /^\s+& node \$NodeScript @args$/m);
    assert.match(ps1, /finally \{[\s\S]*\$env:GROKBOT_DISPATCHER_SHIM = \$PrevShim/, "the session's variables are put back");
  });

  const win = { skip: process.platform !== "win32" };
  const ps = (script) => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-prompt-ps-"));
    const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { cwd: ROOT, env: cliEnv(home), encoding: "utf8", timeout: 60_000 });
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  };
  const send = `send --bot ${BOT_ID} --thread th_1`;

  it("Windows: an inline multi-line prompt through the .cmd is refused, not cut", win, () => {
    const out = ps(`.\\grokbot-dispatcher.cmd ${send} --prompt "line one\`nline two"`);
    assert.equal(out.code, "args-cut-by-cmd");
  });

  it("Windows: through the .ps1 it arrives whole (the send fails on its unknown thread, not on the prompt)", win, () => {
    const out = ps(`.\\grokbot-dispatcher.ps1 ${send} --prompt "line one\`nline two"`);
    assert.equal(out.ok, false);
    assert.notEqual(out.code, "args-cut-by-cmd");
  });

  it("Windows: piped into the .cmd and the .ps1 with --prompt -, it is read", win, () => {
    for (const wrapper of ["grokbot-dispatcher.cmd", "grokbot-dispatcher.ps1"]) {
      const out = ps(`$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "line one\`nline two" | .\\${wrapper} ${send} --prompt -`);
      assert.equal(out.ok, false);
      assert.ok(!["prompt-empty", "prompt-not-utf8", "args-cut-by-cmd"].includes(out.code), JSON.stringify(out));
    }
  });
});
