import { createInterface } from "node:readline";
import { notifyConfigPath } from "../../paths.js";
import {
  describeBotConfig,
  describeListedBot,
  findBotConfig,
  notifyUserName,
  readNotifyConfig,
  removeBotNotifyConfig,
  setBotNotifyConfig,
  setBotPauseThresholds,
  setBotWakeSettings,
  setNotifyUserName,
} from "../../state/notify-config.js";
import {
  defaultPoolSeconds,
  MAX_APPROVAL_POOL_SECONDS,
  MAX_CAP_WAKES,
  MAX_CAP_WINDOW_SECONDS,
  MAX_POOL_SECONDS,
  MAX_SETTLE_SECONDS,
  MIN_CAP_WINDOW_SECONDS,
  parseApprovalPoolSeconds,
  parseCapWakes,
  parseCapWindowSeconds,
  parsePoolSeconds,
  parseOnOff,
  parseSettleSeconds,
  RESEND_MODES,
  resolveWakePolicy,
  SETTLED_FINAL_MODES,
  WAKE_POLICIES,
} from "../../wake/policy.js";

/** `notify wake`'s on/off filter options and the wake entry fields they set (lib/wake/policy.js FILTER_FIELDS). */
const FILTER_FLAGS = [
  ["settle-after-work", "settleAfterWork"],
  ["hold-queued", "holdWhileQueued"],
  ["nudge-early-end", "nudgeEarlyEnd"],
  ["drop-after-stop", "dropAfterStop"],
  ["group-merges", "groupMerges"],
];
/** What `notify wake` shows as the bot's policy in force. */
const EFFECTIVE_FIELDS = [
  "wakePolicy",
  "settleSeconds",
  "poolSeconds",
  "approvalPoolSeconds",
  "capWakes",
  "capWindowSeconds",
  "resend",
  ...FILTER_FLAGS.map(([, field]) => field),
  "settledFinal",
];
import { parsePauseAt } from "../../usage/pause/policy.js";
import { buildNotifyPayload } from "../../wake/payload.js";
import { deriveNotifyState, resolveMonitorHoldMs, resolveStallMs } from "../../wake/derive.js";
import { deliverWake } from "../../notify-send.js";
import { chooseSetupConnector } from "../../notifiers/index.js";
import { toWake } from "../../wake/format.js";
import { botThreads, getThread } from "../../state/thread-store.js";
import { openThreadWorker, openWorker } from "../../backend/index.js";
import { approvalBlock, buildWakeResult, headCommit, questionBlock, wantsResult } from "../../wake/result.js";
import { withHints } from "../../wake/hints.js";
import { threadInstanceId } from "../../wake/usage.js";
import { launchSetupUi } from "../../setup-ui/launch.js";
import { findShellThread } from "../../shell-thread.js";
import { readBots } from "../../state/bots.js";
import { readSettings } from "../../state/settings.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `notify set --bot <id> [--connector <grokbot|openbot>] [--header <name>]
                                            (paste URL, then key or signing secret, at the
                                            prompt; --header is grokbot's; default grokbot)
notify set --gui --bot <id> [--connector <grokbot|openbot>] [--header <name>] [--open] [--timeout <min>]
                                            (same as setup ui)
notify list
notify user --name <your name>              (kept in notify.json; no wake shows it now)
notify pause-at --bot <id> [--percent <1-99> | --off] [--weekly <1-99|off>]
                                            (default --pause-at / --pause-at-weekly for
                                             the bot's threads, at least one: percent of
                                             usage LEFT on the 5-hour window (default 10%
                                             dispatcher-wide; --off disables it for this
                                             bot) and on the weekly one (default 2%;
                                             --weekly off disables it))
notify wake --bot <id> [--policy <act|all>] [--settle <seconds>] [--pool <seconds>]
            [--approval-pool <seconds>] [--cap <wakes>] [--cap-window <seconds>]
            [--resend <input-only|all|off>] [--settle-after-work on|off]
            [--hold-queued on|off] [--nudge-early-end on|off] [--drop-after-stop on|off]
            [--settled-final drop|send] [--group-merges on|off] [--reset]
                                            (how eagerly the bot is woken; default act;
                                            --pool: wait this long so wakes of several
                                            threads go out as one wake; default
                                            settings.json wakePoolSeconds, else 30; 0 off;
                                            --approval-pool: wait this long so a thread's
                                            approvals go out as one wake; default 5;
                                            --cap/--cap-window: at most this many wakes per
                                            thread per window, the rest held and sent as one
                                            wake when it ends; default 3 per 300 s; 0 off;
                                            filters, on under act, off under all: settle
                                            again after background work ends, hold while a
                                            follow-up is queued, nudge a turn that ended
                                            mid-step once, drop wakes of a thread you
                                            stopped, drop a settled thread's final wake,
                                            fold a wake group's merges into its one wake)
notify remove --bot <id>
notify test --bot <id> [--thread <id>] [--dry-run]`;

/**
 * Read URL then key (the connector's secret: `deps.secretPrompt`). On a console: prompts on stderr, key typed
 * hidden. Piped stdin: first line URL, second line key.
 */
export async function readUrlAndKey(deps = {}) {
  const input = deps.stdin ?? process.stdin;
  const errOut = deps.stderr ?? process.stderr;
  if (!input.isTTY) {
    const lines = await readAllLines(input);
    return { url: lines[0] ?? "", key: lines[1] ?? "" };
  }
  const url = await prompt(input, errOut, "Webhook URL: ", false);
  const key = await prompt(input, errOut, deps.secretPrompt ?? "Webhook key (Authorization header line or value, hidden): ", true);
  return { url, key };
}

async function readAllLines(input) {
  let text = "";
  input.setEncoding?.("utf8");
  for await (const chunk of input) text += chunk;
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function prompt(input, errOut, question, hidden) {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output: errOut, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) errOut.write(question);
        else if (s.includes("\n") || s.includes("\r")) errOut.write("\n");
        else errOut.write("*".repeat(s.length));
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) errOut.write("\n");
      resolve(answer.trim());
    });
  });
}

/** Pick the bot's thread for `notify test`: --thread, else its newest logged thread. */
export function pickTestThread(log, threadId) {
  if (threadId) return threadId;
  const sorted = [...log].sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return sorted[0]?.threadId ?? null;
}

export async function runNotifyCommand(sub, { values, flags }) {
  switch (sub) {
    case "set": {
      const bot = values.bot;
      if (!bot) throw new Error("notify set requires --bot <id>");
      if (values.url || values.key) {
        throw new Error("Do not pass --url/--key on the command line; run without them and paste at the prompt");
      }
      // --gui: the local setup page (same as `setup ui --bot <id>`, which checks --connector and --header) instead of the prompt.
      if (flags.gui) return launchSetupUi({ bot, header: values.header, connector: values.connector, timeoutMin: values.timeout, open: Boolean(flags.open) });
      // The connector (chooseSetupConnector): left out, the one the bot has. The header is --header or Authorization, as
      // it always was here. Checked before anything is asked.
      const existing = values.connector ? null : findBotConfig(readNotifyConfig(), bot);
      const { notifier, header } = chooseSetupConnector({ connector: values.connector, header: values.header, existing, keepHeader: false });
      const { url, key } = await readUrlAndKey({ secretPrompt: notifier.setup.secretPrompt });
      const described = setBotNotifyConfig(bot, { url, key, header, connector: notifier.type });
      return { ok: true, saved: true, configPath: notifyConfigPath(), connector: notifier.type, ...described };
    }
    case "list": {
      const config = readNotifyConfig();
      const names = readBots();
      return {
        ok: true,
        configPath: notifyConfigPath(),
        userName: notifyUserName(config),
        // Each bot by agent ID, with its display name (bots.json); never its URL path or key.
        bots: Object.entries(config.bots).map(([id, entry]) => ({ ...describeListedBot(id, entry), name: names[id.toLowerCase()]?.name ?? null })),
        pauseAt: config.pauseAt ?? {},
        pauseAtWeekly: config.pauseAtWeekly ?? {},
        wake: config.wake ?? {},
      };
    }
    case "user": {
      if (!values.name) throw new Error("notify user requires --name <your name>");
      return { ok: true, userName: setNotifyUserName(values.name) };
    }
    case "pause-at": {
      // A bot's default low-usage pause thresholds, for its threads launched without --pause-at (the 5-hour window:
      // --percent or --off) or --pause-at-weekly (the weekly window: --weekly <n|off>). Either or both; both are
      // checked before either is saved.
      const bot = values.bot;
      const raw = flags.off ? "off" : values.percent;
      const rawWeekly = values.weekly;
      if (!bot || (raw === undefined && rawWeekly === undefined)) {
        throw new Error(
          "notify pause-at requires --bot <id> and --percent <1-99> or --off (the percent of usage left to pause at on the 5-hour window), and/or --weekly <1-99|off> (on the weekly window)",
        );
      }
      if (flags.off && values.percent !== undefined) throw new Error("notify pause-at takes --percent or --off, not both");
      const session = raw !== undefined ? parsePauseAt(raw, "--percent") : undefined;
      const weekly = rawWeekly !== undefined ? parsePauseAt(rawWeekly, "--weekly") : undefined;
      // One write: both are saved, or neither.
      setBotPauseThresholds(bot, { pauseAt: session, pauseAtWeekly: weekly });
      return {
        ok: true,
        bot,
        ...(session !== undefined ? { pauseAt: session } : {}),
        ...(weekly !== undefined ? { pauseAtWeekly: weekly } : {}),
        configPath: notifyConfigPath(),
      };
    }
    case "wake": {
      // A bot's wake policy: how eagerly it is woken (lib/wake/policy.js).
      const bot = values.bot;
      const reset = Boolean(flags.reset);
      const changes = {};
      if (values.policy !== undefined) {
        if (!WAKE_POLICIES.includes(values.policy)) throw new Error(`notify wake --policy must be one of: ${WAKE_POLICIES.join(", ")}`);
        changes.wakePolicy = values.policy;
      }
      if (values.settle !== undefined) {
        changes.settleSeconds = parseSettleSeconds(values.settle);
        if (changes.settleSeconds === undefined) throw new Error(`notify wake --settle must be whole seconds, 0-${MAX_SETTLE_SECONDS}`);
      }
      if (values.pool !== undefined) {
        changes.poolSeconds = parsePoolSeconds(values.pool);
        if (changes.poolSeconds === undefined) throw new Error(`notify wake --pool must be whole seconds, 0-${MAX_POOL_SECONDS}`);
      }
      if (values["approval-pool"] !== undefined) {
        changes.approvalPoolSeconds = parseApprovalPoolSeconds(values["approval-pool"]);
        if (changes.approvalPoolSeconds === undefined) throw new Error(`notify wake --approval-pool must be whole seconds, 0-${MAX_APPROVAL_POOL_SECONDS}`);
      }
      if (values.cap !== undefined) {
        changes.capWakes = parseCapWakes(values.cap);
        if (changes.capWakes === undefined) throw new Error(`notify wake --cap must be a whole number of wakes, 0-${MAX_CAP_WAKES} (0: no cap)`);
      }
      if (values["cap-window"] !== undefined) {
        changes.capWindowSeconds = parseCapWindowSeconds(values["cap-window"]);
        if (changes.capWindowSeconds === undefined) throw new Error(`notify wake --cap-window must be whole seconds, ${MIN_CAP_WINDOW_SECONDS}-${MAX_CAP_WINDOW_SECONDS}`);
      }
      if (values.resend !== undefined) {
        if (!RESEND_MODES.includes(values.resend)) throw new Error(`notify wake --resend must be one of: ${RESEND_MODES.join(", ")}`);
        changes.resend = values.resend;
      }
      for (const [flag, field] of FILTER_FLAGS) {
        if (values[flag] === undefined) continue;
        const on = parseOnOff(values[flag]);
        if (on === undefined) throw new Error(`notify wake --${flag} must be on or off`);
        changes[field] = on;
      }
      if (values["settled-final"] !== undefined) {
        if (!SETTLED_FINAL_MODES.includes(values["settled-final"])) throw new Error(`notify wake --settled-final must be one of: ${SETTLED_FINAL_MODES.join(", ")}`);
        changes.settledFinal = values["settled-final"];
      }
      if (!bot || (!reset && !Object.keys(changes).length)) {
        throw new Error(
          "notify wake requires --bot <id> and at least one of --policy <act|all>, --settle <seconds>, --pool <seconds>, --approval-pool <seconds>, --cap <wakes>, --cap-window <seconds>, --resend <input-only|all|off>, --settle-after-work, --hold-queued, --nudge-early-end, --drop-after-stop, --group-merges <on|off>, --settled-final <drop|send>, --reset",
        );
      }
      const wake = setBotWakeSettings(bot, changes, { reset });
      const policy = resolveWakePolicy(readNotifyConfig(), bot, undefined, defaultPoolSeconds(readSettings()));
      const effective = Object.fromEntries(EFFECTIVE_FIELDS.map((f) => [f, policy[f]]));
      return { ok: true, bot, wake, effective, configPath: notifyConfigPath() };
    }
    case "remove": {
      const bot = values.bot;
      if (!bot) throw new Error("notify remove requires --bot <id>");
      return { ok: true, bot, removed: removeBotNotifyConfig(bot) };
    }
    case "test": {
      const bot = values.bot;
      if (!bot) throw new Error("notify test requires --bot <id>");
      // Before anything is read from T3: a connector that can't deliver is the answer.
      const configured = findBotConfig(readNotifyConfig(), bot);
      if (configured?.error) throw new Error(`Bot "${bot}" can't be notified: ${configured.error}`);
      // The wake is built from the backend's event model, as the watcher builds it.
      // The worker of the thread's backend (the bot's latest thread without --thread); no thread: the selected one.
      let worker;
      let threadId;
      if (values.thread) ({ worker, threadId } = await openThreadWorker(values.thread, { bot }));
      else {
        threadId = pickTestThread(botThreads(bot));
        worker = threadId ? (await openThreadWorker(threadId, { bot })).worker : openWorker({ bot });
      }
      await worker.connect();
      let shell = null;
      const fetchShell = async () => (shell ??= await worker.events.snapshot());
      if (!threadId) throw new Error(`No threads logged for bot "${bot}"; pass --thread <id>`);
      await fetchShell();
      const live = findShellThread(shell, threadId);
      if (!live) throw new Error(`Thread "${threadId}" not found in the T3 shell`);
      const config = readNotifyConfig();
      const stallMs = resolveStallMs({ env: process.env, config });
      const monitorHoldMs = resolveMonitorHoldMs({ env: process.env, config });
      const pendingWork = worker.events.pendingWork(live);
      const nowMs = Date.now();
      const derived = deriveNotifyState(live, nowMs, { pendingWork, stallMs, monitorHoldMs }) ?? {
        status: live.status === "idle" ? "idle" : `running:${live.status}`,
        key: null,
        at: null,
      };
      const payload = buildNotifyPayload({ bot, shellThread: live, derived, nowIso: new Date(nowMs).toISOString(), pendingWork });
      if (derived.key && wantsResult(derived.status)) {
        // Same block the watcher adds; a projection that can't be read leaves it partial.
        const [projection, commit] = await Promise.all([
          worker.events.projection(threadId, { timeoutMs: 15_000 }).catch(() => null),
          headCommit({ worktreePath: live.worktreePath, branch: live.branch }),
        ]);
        const runId = derived.key.slice(derived.key.indexOf(":") + 1);
        payload.result = buildWakeResult({ status: payload.status, shellThread: live, projection, runId, commit });
      } else if (derived.status === "approval-pending" && derived.key) {
        const projection = await worker.events.projection(threadId, { timeoutMs: 15_000 }).catch(() => null);
        payload.approval = approvalBlock({ projection, requestId: derived.key.slice(derived.key.indexOf(":") + 1), kind: live.pendingRuntimeRequest?.kind, answerable: worker.supports("requests") });
      } else if (derived.status === "question-pending" && derived.key) {
        const projection = await worker.events.projection(threadId, { timeoutMs: 15_000 }).catch(() => null);
        payload.question = questionBlock({ projection, requestId: derived.key.slice(derived.key.indexOf(":") + 1) });
      }
      // Same block every watcher POST carries.
      const logged = getThread(threadId);
      payload.usage = await worker.usage.wakeReader().forWake(threadInstanceId(live, logged));
      const entry = findBotConfig(readNotifyConfig(), bot);
      const target = describeBotConfig(bot, entry);
      const notifiable = derived.key !== null;
      if (flags["dry-run"]) {
        // As it would go out (with the hints toWake adds).
        return { ok: true, dryRun: true, notifiable, payload: withHints(payload), target };
      }
      if (!entry) throw new Error(`No webhook configured for "${bot}"; run: grokbot-dispatcher notify set --bot ${bot}`);
      // A test of a wake is not the delivery of that wake: its own delivery id, so OpenBot never takes one for the other's duplicate.
      const res = await deliverWake(entry, toWake(payload), { deliveryScope: `notify-test:${nowMs}` });
      return { ok: res.ok, dryRun: false, notifiable, payload: withHints(payload), target, http: res.status ?? null, attempts: res.attempts, ...(res.ok ? {} : { error: res.error }) };
    }
    default:
      throw new Error('notify requires subcommand "set", "list", "user", "pause-at", "wake", "remove", or "test"');
  }
}

/** `notify <sub>`. */
export function run(parsed) {
  return runNotifyCommand(parsed.positional[1], parsed);
}
