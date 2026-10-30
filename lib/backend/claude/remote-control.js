import { spawn, spawnSync } from "node:child_process";
import { redactSecrets } from "../../redact.js";
import { claudeBin, claudeEnv } from "./cli.js";
import { createScreen } from "./term-screen.js";

/**
 * Turning a Claude Code session's Remote Control off from outside it. Claude Code has no command for that (`claude
 * stop` leaves the session listed at claude.ai, offline, and a resume connects it again); the one way is the session's
 * own `/remote-control` panel, which has a "Disconnect this session" choice. So this attaches to the session the way
 * the user would (`claude attach <id>`, under a pseudo-terminal: the system's `script`, on macOS and Linux), reads its
 * screen (term-screen.js), and drives exactly that:
 *
 *  1. waits for the session's empty prompt (a turn running there, or anything else on screen, and it stops here);
 *  2. types `/remote-control` and reads how Claude Code offers it: "Disconnect Remote Control" (on) goes on;
 *     "Control this session from your phone…" (off already) or anything else, and the text is taken back with as
 *     many backspaces as were typed, and it stops;
 *  3. presses Enter and waits for the panel ("Remote Control", "Disconnect this session", "Enter to select");
 *  4. moves the selection up to "Disconnect this session", checking the screen after each key, and presses Enter;
 *  5. checks it took: the panel is gone, the session answered "Remote Control disconnected." and its header no
 *     longer says `/rc active`;
 *  6. detaches (Ctrl+Z, which leaves the session running and goes back to the shell: Claude Code's own detach key).
 *
 * Nothing else is ever typed into the session. When the screen doesn't show what a step expects within its time, it
 * presses nothing more but what undoes its own step (the backspaces; Esc, which closes the panel unchanged), detaches
 * and says why (`failed` and a `reason`). The texts matched are Claude Code's own (seen on 2.1.314); one a later
 * version changes makes it fail safe, never press on.
 */

/** What the session shows, as matched (exact substrings of its screen). */
export const RC_TEXT = Object.freeze({
  /** The command's description in the prompt's suggestions while Remote Control is on… */
  suggestion: "Disconnect Remote Control",
  /** …and while it is off. */
  offSuggestion: "Control this session from your phone",
  panelTitle: "Remote Control",
  disconnect: "Disconnect this session",
  panelHint: "Enter to select",
  /** A turn runs (its spinner line). */
  running: "esc to interrupt",
  /** Remote Control on, in the session's header. */
  active: "/rc active",
  connecting: "/rc connecting",
  /** What the session answers the disconnect with. */
  disconnected: "Remote Control disconnected.",
});

const COMMAND = "/remote-control";
const KEYS = Object.freeze({ enter: "\r", up: "\x1b[A", esc: "\x1b", backspace: "\x7f", detach: "\x1a" });

/** How long each step may take (ms). Attaching to a stopped session starts its process again, so that one is long. */
export const RC_TIMEOUTS = Object.freeze({ attach: 45_000, connecting: 20_000, suggestion: 5_000, panel: 10_000, select: 3_000, confirm: 15_000, detach: 8_000 });
/** The screen the session gets. */
const SIZE = Object.freeze({ cols: 160, rows: 50 });
const POLL_MS = 100;

/**
 * `claude attach <id>` under a pseudo-terminal: `script` gives it one, its size set with `stty`. macOS's `script`
 * refuses a socket for stdin, so it reads from `cat`. Returns the child; null where there is no `script` to use.
 */
export function spawnAttach(agentId, { env = process.env, platform = process.platform, spawnFn = spawn } = {}) {
  const inner = 'stty cols "$GD_RC_COLS" rows "$GD_RC_ROWS"; exec "$GD_RC_BIN" attach "$GD_RC_ID"';
  const vars = { GD_RC_BIN: claudeBin(env), GD_RC_ID: String(agentId), GD_RC_COLS: String(SIZE.cols), GD_RC_ROWS: String(SIZE.rows), TERM: "xterm-256color" };
  const childEnv = { ...claudeEnv(env), ...vars };
  // Its own process group (detached), so the shell, `cat`, `script` and `claude attach` are ended together.
  const opts = { env: childEnv, stdio: ["pipe", "pipe", "pipe"], detached: true };
  if (platform === "darwin") return spawnFn("/bin/sh", ["-c", `cat | /usr/bin/script -q /dev/null /bin/sh -c '${inner}'`], opts);
  if (platform === "linux") return spawnFn("/bin/sh", ["-c", `cat | script -q -e -c '${inner}' /dev/null`], opts);
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Whether a process of the group led by `pid` is left (the leader may have exited before the rest). */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * The processes under `rootPid` (from `ps`), each with its process group: `script` starts the attach in a session and
 * group of its own, so signalling the wrapper's group alone can miss it. Read while the wrapper still runs (its
 * descendants are re-parented once it has gone). Empty when `ps` can't be read.
 * @returns {{ pid: number, pgid: number }[]}
 */
export function processTree(rootPid, { run = spawnSync } = {}) {
  let out;
  try {
    out = run("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 5_000 });
  } catch {
    return [];
  }
  if (!out || out.status !== 0 || typeof out.stdout !== "string") return [];
  const kids = new Map();
  for (const line of out.stdout.split("\n")) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push({ pid, pgid });
  }
  const found = [];
  const queue = [rootPid];
  while (queue.length && found.length < 64) {
    for (const k of kids.get(queue.shift()) ?? []) {
      found.push(k);
      queue.push(k.pid);
    }
  }
  return found;
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** Signal the attach's process group (spawnAttach starts it as its own), or the child alone when it has none. */
function killGroup(child, signal) {
  try {
    if (Number.isInteger(child.pid) && child.pid > 0) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* gone */
    }
  }
}
const has = (lines, text) => lines.some((l) => l.includes(text));
const rcActive = (lines) => has(lines, RC_TEXT.active);
/**
 * The session's input box: the rows between the last two separator lines (Claude Code draws a rule above its prompt,
 * with the session's name in it, and one below), and the row index of the upper rule; null when there is none (a panel
 * covers it). Only these rows say what is typed: the conversation above shows past prompts the same way (`❯ …`).
 */
export function inputBox(lines) {
  const rule = (l) => /^\s*─{10,}/.test(l);
  let below = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (rule(lines[i])) {
    below = i;
    break;
  }
  let above = -1;
  for (let i = below - 1; i >= 0; i--) if (rule(lines[i])) {
    above = i;
    break;
  }
  if (above < 0) return null;
  return { rows: lines.slice(above + 1, below), above };
}

/**
 * The input box holds exactly `text` after its `❯` (empty: nothing typed), on one row. Any whitespace counts as the gap
 * (Claude Code draws a no-break space after the `❯`).
 */
const promptHolds = (lines, text = "") => {
  const box = inputBox(lines);
  if (!box || box.rows.length !== 1) return false;
  const row = box.rows[0].replace(/\s+/g, " ").trim();
  return row === (text ? `❯ ${text}` : "❯");
};
const emptyPrompt = (lines) => promptHolds(lines);
/** The command's suggestion row, just above the input box, carries `text`. */
const suggests = (lines, text) => {
  const box = inputBox(lines);
  return Boolean(box) && lines.slice(Math.max(0, box.above - 6), box.above).some((x) => x.includes(COMMAND) && x.includes(text));
};

/** How far from the bottom of the screen the panel's hint line may be (the panel opens at the bottom). */
const PANEL_BOTTOM_ROWS = 4;

/**
 * The panel's options as `{ label, row, selected }`, top to bottom, or null when the panel isn't on screen. The panel
 * is the one at the bottom: its hint line within the last PANEL_BOTTOM_ROWS rows, its title the nearest above it, so
 * the same words higher up in the conversation never count.
 */
export function panelOptions(lines) {
  let hint = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(RC_TEXT.panelHint)) {
    hint = i;
    break;
  }
  if (hint < 0 || hint < lines.length - PANEL_BOTTOM_ROWS) return null;
  let title = -1;
  for (let i = hint - 1; i >= 0; i--) if (lines[i].trim() === RC_TEXT.panelTitle) {
    title = i;
    break;
  }
  if (title < 0) return null;
  const out = [];
  for (let i = title + 1; i < hint; i++) {
    const m = /^\s*(❯)?\s*(Disconnect this session|Show QR code|Continue)\b/.exec(lines[i]);
    if (m) out.push({ label: m[2], row: i, selected: Boolean(m[1]) });
  }
  return out.some((o) => o.label === RC_TEXT.disconnect) ? out : null;
}

/**
 * Turn the session's Remote Control off (see the module comment).
 * @param {string} agentId the session's short id (`claude agents`)
 * @param {{ spawnAttach?: Function, timeouts?: object, log?: Function }} [deps]
 * @returns {Promise<{ state: "off" | "failed" | "busy", reason: string, wasOn?: boolean, url?: string }>}
 *   `off`: Remote Control is off now (`wasOn`: this turned it off; false: it was off already). `busy`: a turn runs
 *   there, nothing was typed. `failed`: anything else, with what didn't match.
 */
export async function disconnectRemoteControl(agentId, deps = {}) {
  const t = { ...RC_TIMEOUTS, ...(deps.timeouts ?? {}) };
  const log = deps.log ?? (() => {});
  /** `trace(step, lines)`: the screen at each step (diagnostics; tests). */
  const trace = deps.trace ?? (() => {});
  const child = (deps.spawnAttach ?? spawnAttach)(agentId);
  if (!child) return { state: "failed", reason: "unsupported-platform" };
  const screen = createScreen(SIZE);
  let exited = false;
  let output = 0;
  child.stdout?.on("data", (d) => {
    output += d.length;
    screen.write(d.toString("utf8"));
  });
  child.stderr?.on("data", (d) => screen.write(d.toString("utf8")));
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", () => {
    exited = true;
  });
  child.stdin?.on("error", () => {});
  const send = (keys) => {
    if (!exited) child.stdin.write(keys);
  };
  const lines = () => screen.lines();
  /** Poll until `test(lines)` holds; false on timeout or when the attach ended. */
  const until = async (test, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (test(lines())) return true;
      if (exited) return false;
      await sleep(POLL_MS);
    }
    return test(lines());
  };
  /** The screen as it is once nothing has changed for `quietMs` (a TUI redraws in bursts). */
  const settled = async (quietMs = 400, ms = 3_000) => {
    const deadline = Date.now() + ms;
    let last = output;
    let since = Date.now();
    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      if (output !== last) {
        last = output;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) break;
    }
    return lines();
  };
  const hasPid = Number.isInteger(child.pid) && child.pid > 0;
  /** The attach's processes, read before the detach (`script`'s child is in a group of its own). */
  let tree = [];
  /** Every process of the attach has ended: its whole group (the shell is only its leader), each one found under it, or the child itself. */
  const allGone = () => (hasPid ? exited && !groupAlive(child.pid) && !tree.some((p) => pidAlive(p.pid)) : exited);
  /** Signal the wrapper's group, each other group found under it, and each process found (never this process's own group). */
  const signalAll = (signal) => {
    killGroup(child, signal);
    const own = new Set([process.pid]);
    for (const pgid of new Set(tree.map((p) => p.pgid))) {
      if (!Number.isInteger(pgid) || pgid <= 1 || pgid === child.pid || own.has(pgid) || !tree.some((p) => p.pid === pgid)) continue;
      try {
        process.kill(-pgid, signal);
      } catch {
        /* gone */
      }
    }
    for (const p of tree) {
      try {
        process.kill(p.pid, signal);
      } catch {
        /* gone */
      }
    }
  };
  const waitFor = async (test, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (test()) return true;
      await sleep(POLL_MS);
    }
    return test();
  };
  const detach = async () => {
    if (hasPid) tree = (deps.processTree ?? processTree)(child.pid);
    send(KEYS.detach);
    try {
      child.stdin.end();
    } catch {
      /* gone */
    }
    if (await waitFor(allGone, t.detach)) return true;
    // Didn't detach, or something of it is left: its whole process group ended (the attach, `script`, `cat`), SIGKILL
    // after SIGTERM while any of it is left, and waited for.
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      signalAll(signal);
      if (await waitFor(allGone, t.detach)) break;
    }
    return false;
  };
  const urlOf = (ls) => ls.join("\n").match(/https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+/)?.[0];
  const finish = async (out) => {
    trace(`finish:${out.state}:${out.reason}`, lines());
    const detached = await detach();
    if (!detached && out.state === "off") return { ...out, detached: false };
    log("claude-rc-off", { agentId, state: out.state, reason: out.reason });
    return out;
  };

  try {
    // 1. The session at its empty prompt, Remote Control settled (no longer connecting).
    if (!(await until((ls) => emptyPrompt(ls) || has(ls, RC_TEXT.running), t.attach))) {
      return finish({ state: "failed", reason: exited ? "attach-ended" : "no-empty-prompt" });
    }
    await until((ls) => !has(ls, RC_TEXT.connecting), t.connecting);
    let ls = await settled();
    if (has(ls, RC_TEXT.running)) return finish({ state: "busy", reason: "turn-running" });
    trace("attached", ls);
    if (!emptyPrompt(ls)) return finish({ state: "failed", reason: "no-empty-prompt" });
    if (has(ls, RC_TEXT.connecting)) return finish({ state: "failed", reason: "still-connecting" });
    let url = urlOf(ls);

    // 2. The command, as Claude Code offers it: Disconnect while Remote Control is on.
    send(COMMAND);
    const typedIn = (l) => promptHolds(l, COMMAND);
    await until((l) => typedIn(l) && (suggests(l, RC_TEXT.suggestion) || suggests(l, RC_TEXT.offSuggestion)), t.suggestion);
    ls = await settled();
    trace("typed", ls);
    if (!(typedIn(ls) && suggests(ls, RC_TEXT.suggestion))) {
      const off = typedIn(ls) && suggests(ls, RC_TEXT.offSuggestion);
      send(KEYS.backspace.repeat(COMMAND.length));
      await until(emptyPrompt, t.suggestion);
      if (off) return finish({ state: "off", reason: "not-connected", wasOn: false });
      return finish({ state: "failed", reason: typedIn(ls) ? "unexpected-suggestion" : "command-not-typed" });
    }

    // 3. The panel.
    send(KEYS.enter);
    if (!(await until((l) => panelOptions(l) !== null, t.panel))) {
      // Not the panel: whatever is on screen is left as it is (no key but the detach).
      return finish({ state: "failed", reason: "panel-not-shown" });
    }

    /** Esc, only while the panel is on screen (it closes it unchanged); gone, Esc could stop a turn started since. */
    const closePanel = () => {
      if (panelOptions(lines()) !== null) send(KEYS.esc);
    };
    // 4. Select "Disconnect this session", one key at a time, each checked.
    ls = await settled();
    url ??= urlOf(ls);
    for (let i = 0; i < 4; i++) {
      const opts = panelOptions(ls);
      const selected = opts?.find((o) => o.selected);
      if (selected?.label === RC_TEXT.disconnect) break;
      if (!opts || !selected) {
        closePanel();
        return finish({ state: "failed", reason: "selection-not-shown" });
      }
      const before = selected.label;
      send(KEYS.up);
      await until((l) => panelOptions(l)?.find((o) => o.selected)?.label !== before, t.select);
      ls = await settled();
    }
    if (panelOptions(ls)?.find((o) => o.selected)?.label !== RC_TEXT.disconnect) {
      closePanel();
      return finish({ state: "failed", reason: "disconnect-not-selected" });
    }
    trace("selected", ls);
    send(KEYS.enter);

    // 5. It took: the panel gone, and Remote Control no longer active on screen.
    const took = await until((l) => panelOptions(l) === null && has(l, RC_TEXT.disconnected) && !rcActive(l) && emptyPrompt(l), t.confirm);
    ls = await settled(1_000, 5_000);
    trace("after-disconnect", ls);
    if (!took || rcActive(ls)) return finish({ state: "failed", reason: "not-confirmed", ...(url ? { url } : {}) });
    return finish({ state: "off", reason: "disconnected", wasOn: true, ...(url ? { url } : {}) });
  } catch (e) {
    return finish({ state: "failed", reason: `error: ${redactSecrets(e?.message ?? String(e)).slice(0, 200)}` });
  }
}
