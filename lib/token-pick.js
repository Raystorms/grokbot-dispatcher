import { readdirSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { botsDir as dataBotsDir, botTokenPath } from "./paths.js";
import { verifyToken } from "./t3-client.js";
import { parseTokenFileText, readBotTokenFile } from "./token-file.js";

export async function resolveToken({ botName }, deps = {}) {
  if (botName) {
    const tokenPath = botTokenPath(botName);
    if (!existsSync(tokenPath)) {
      throw new Error(`No token for bot "${botName}"; run: grokbot-dispatcher auth --bot ${botName}`);
    }
    return { token: readBotTokenFile(botName, tokenPath, deps), tokenPath, botName };
  }
  const botsDir = dataBotsDir();
  if (!existsSync(botsDir)) {
    throw new Error(`No ${botsDir} directory; run grokbot-dispatcher auth --bot <name> first`);
  }
  const read = deps.readFileSync ?? readFileSync;
  const list = deps.readdirSync ?? readdirSync;
  for (const name of list(botsDir)) {
    if (!name.endsWith(".token")) continue;
    const tokenPath = path.join(botsDir, name);
    // Skip corrupted files: sending one would throw an invalid-header error.
    const token = parseTokenFileText(read(tokenPath, "utf8"));
    if (token && (await verifyToken(token, deps))) {
      return { token, tokenPath, botName: name.replace(/\.token$/, "") };
    }
  }
  throw new Error("No valid bot token found; run grokbot-dispatcher auth --bot <name>");
}
