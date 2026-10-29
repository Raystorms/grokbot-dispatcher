#!/usr/bin/env node
// A stand-in for the `claude` binary (test/claude-cli.test.js): it logs each call (args, cwd and which CLAUDE*
// variables it got) to $FAKE_CC_LOG, keeps the background sessions in $FAKE_CC_STATE, and prints what Claude Code
// 2.1.312 printed (test/fixtures/claude-2.1.312/).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const fixtures = process.env.FAKE_CC_FIXTURES;
const statePath = process.env.FAKE_CC_STATE;
const session = process.env.FAKE_CC_SESSION;
appendFileSync(process.env.FAKE_CC_LOG, `${JSON.stringify({ args, cwd: process.cwd(), claudeVars: Object.keys(process.env).filter((k) => /^CLAUDE/i.test(k)).sort() })}\n`);
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { agents: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state));
const fixture = (name) => readFileSync(path.join(fixtures, name), "utf8");
const short = session.slice(0, 8);
const own = () => state.agents.find((a) => a.sessionId === session);

if (args[0] === "agents") {
  process.stdout.write(JSON.stringify(state.agents));
} else if (args[0] === "--bg") {
  state.agents = [{ id: short, sessionId: session, kind: "background", cwd: process.cwd(), name: args[args.indexOf("--name") + 1], state: "working", status: "busy", pid: 99999999, startedAt: Date.now() }];
  save();
  process.stdout.write(fixture("bg-launch.txt"));
} else if (args[0] === "--resume") {
  Object.assign(own(), { state: "working", status: "busy", pid: 99999999 });
  save();
  process.stdout.write(fixture("bg-resume.txt"));
} else if (args[0] === "stop") {
  Object.assign(own(), { state: "stopped", status: null, pid: null });
  save();
  process.stdout.write(`stopped ${args[1]}\n`);
} else if (args[0] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "alex@example.com", subscriptionType: "pro" }));
} else {
  process.stderr.write(`fake claude: unexpected ${args.join(" ")}\n`);
  process.exit(1);
}
