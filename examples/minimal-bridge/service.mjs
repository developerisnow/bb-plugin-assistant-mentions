#!/usr/bin/env node
// Cross-platform local service manager (Linux systemd --user / detached PID, macOS launchd)
// for the bb-plugin-assistant-mentions bridge. Never prints plugin tokens to stdout/stderr.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertLocalhostUrl, buildExtendedPath, detectInstalledAgents, findBinary,
} from "./agent-responder.mjs";
import {
  parseEnvFile, redactSecrets, renderLaunchdPlist, renderSystemdUnit, summarizeFailedClaims,
} from "./service-helpers.mjs";

const BRIDGE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "bridge.mjs");
const ASSISTANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function validateAssistantId(raw) {
  const id = String(raw ?? "").trim().toLowerCase();
  if (!ASSISTANT_ID_RE.test(id)) {
    throw new Error(`Invalid --assistant "${raw}". Use 1-32 lowercase letters, digits, hyphens, or underscores.`);
  }
  return id;
}

function pathsFor(assistantId, configDir) {
  const base = resolve(configDir || join(homedir(), ".bb-assistant-mentions"));
  const systemdName = `bb-assistant-mentions-${assistantId}.service`;
  const launchdLabel = `io.getbb.assistant-mentions.${assistantId}`;
  return {
    configDir: base,
    tokenFile: join(base, `${assistantId}.token`),
    envFile: join(base, `${assistantId}.env`),
    stateFile: join(base, `${assistantId}.state.json`),
    pidFile: join(base, `${assistantId}.pid`),
    logFile: join(base, `${assistantId}.log`),
    metaFile: join(base, `${assistantId}.meta.json`),
    systemdName,
    systemdUnit: join(homedir(), ".config/systemd/user", systemdName),
    launchdLabel,
    launchdPlist: join(homedir(), "Library/LaunchAgents", `${launchdLabel}.plist`),
  };
}

export function resolveServiceMode(requested = "auto") {
  const mode = String(requested || "auto").toLowerCase();
  if (mode !== "auto") return mode;
  if (platform() === "darwin") {
    return spawnSync("launchctl", ["print", `gui/${userInfo().uid}`], { stdio: "ignore" }).status === 0 ? "launchd" : "detached";
  }
  if (platform() === "linux") {
    return spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status === 0 ? "systemd" : "detached";
  }
  return "unsupported";
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readMeta(metaFile) {
  if (!existsSync(metaFile)) return null;
  try { return JSON.parse(readFileSync(metaFile, "utf8")); } catch { return null; }
}

function writeMeta(metaFile, data) {
  writeFileSync(metaFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function readTokenSilent(bbBin, bbUrl, envPath) {
  if (process.env.BB_PLUGIN_TOKEN?.trim()) return process.env.BB_PLUGIN_TOKEN.trim();
  const cmd = bbBin || findBinary("bb", envPath) || "bb";
  const token = execFileSync(cmd, ["plugin", "token", "assistant-mentions"], {
    encoding: "utf8",
    env: { ...process.env, PATH: envPath, BB_SERVER_URL: bbUrl },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!token) throw new Error("Empty token returned by `bb plugin token assistant-mentions`");
  return token;
}

function stopExisting(p, { disableAutostart = false } = {}) {
  const meta = readMeta(p.metaFile);
  const mode = meta?.mode;
  if (mode === "systemd" || existsSync(p.systemdUnit)) {
    const args = disableAutostart ? ["--user", "disable", "--now", p.systemdName] : ["--user", "stop", p.systemdName];
    spawnSync("systemctl", args, { stdio: "ignore" });
  }
  if (mode === "launchd" || existsSync(p.launchdPlist)) {
    const uid = userInfo().uid;
    spawnSync("launchctl", ["bootout", `gui/${uid}`, p.launchdPlist], { stdio: "ignore" });
    if (disableAutostart) {
      spawnSync("launchctl", ["disable", `gui/${uid}/${p.launchdLabel}`], { stdio: "ignore" });
      if (existsSync(p.launchdPlist) && existsSync(p.envFile)) {
        const envPath = parseEnvFile(p.envFile).PATH || buildExtendedPath(process.env.PATH ?? "");
        writeFileSync(
          p.launchdPlist,
          renderLaunchdPlist({
            label: p.launchdLabel, nodeBin: meta?.nodeBin || process.execPath, bridgeScript: BRIDGE_SCRIPT,
            envVars: { PATH: envPath, BRIDGE_ENV_FILE: p.envFile }, logFile: p.logFile, enabled: false,
          }),
          "utf8",
        );
      }
    }
  }
  if (existsSync(p.pidFile)) {
    const pid = Number(readFileSync(p.pidFile, "utf8").trim());
    if (isPidAlive(pid)) { try { process.kill(pid, "SIGTERM"); } catch { /* exited */ } }
    rmSync(p.pidFile, { force: true });
  }
}

function launchServiceProcess(p, { mode, nodeBin, envPath, envVars }) {
  if (mode === "systemd") {
    mkdirSync(dirname(p.systemdUnit), { recursive: true });
    writeFileSync(p.systemdUnit, renderSystemdUnit({ assistantId: envVars.ASSISTANT_ID, nodeBin, bridgeScript: BRIDGE_SCRIPT, envFile: p.envFile, logFile: p.logFile }), "utf8");
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    execFileSync("systemctl", ["--user", "enable", "--now", p.systemdName], { stdio: "ignore" });
  } else if (mode === "launchd") {
    mkdirSync(dirname(p.launchdPlist), { recursive: true });
    writeFileSync(p.launchdPlist, renderLaunchdPlist({ label: p.launchdLabel, nodeBin, bridgeScript: BRIDGE_SCRIPT, envVars: { PATH: envPath, BRIDGE_ENV_FILE: p.envFile }, logFile: p.logFile, enabled: true }), "utf8");
    const uid = userInfo().uid;
    spawnSync("launchctl", ["enable", `gui/${uid}/${p.launchdLabel}`], { stdio: "ignore" });
    execFileSync("launchctl", ["bootstrap", `gui/${uid}`, p.launchdPlist], { stdio: "ignore" });
  } else {
    const outFd = openSync(p.logFile, "a", 0o600);
    const child = spawn(nodeBin, [BRIDGE_SCRIPT], { env: { ...process.env, ...envVars }, detached: true, stdio: ["ignore", outFd, outFd] });
    child.unref();
    if (child.pid) writeFileSync(p.pidFile, `${child.pid}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

export async function installService(opts) {
  const assistantId = validateAssistantId(opts.assistant || "reviewer");
  const agent = String(opts.agent || "demo").trim().toLowerCase();
  const bbUrl = assertLocalhostUrl(opts.bbUrl || process.env.BB_SERVER_URL || "http://127.0.0.1:38886", opts.allowRemote);
  const mode = resolveServiceMode(opts.serviceMode || "auto");
  if (mode === "unsupported") throw new Error(`Platform "${platform()}" is not verified for service install. Run bridge.mjs manually instead.`);

  const envPath = buildExtendedPath(process.env.PATH ?? "");
  const p = pathsFor(assistantId, opts.configDir);
  mkdirSync(p.configDir, { recursive: true, mode: 0o700 });
  chmodSync(p.configDir, 0o700);
  stopExisting(p, { disableAutostart: false });

  const token = opts.token ? String(opts.token).trim() : readTokenSilent(opts.bbBin, bbUrl, envPath);
  writeFileSync(p.tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(p.tokenFile, 0o600);

  const agentBin = opts.agentBin || (agent === "claude" || agent === "codex" ? findBinary(agent, envPath) || "" : "");
  const envVars = {
    PATH: envPath, BB_URL: bbUrl, BB_PLUGIN_TOKEN_FILE: p.tokenFile, ASSISTANT_ID: assistantId,
    BRIDGE_AGENT: agent, STATE_FILE: p.stateFile, POLL_INTERVAL_MS: String(opts.pollIntervalMs || 2000),
    ...(agentBin ? { BRIDGE_AGENT_BIN: agentBin } : {}),
    ...(opts.agentCmd ? { BRIDGE_AGENT_CMD: opts.agentCmd } : {}),
    ...(opts.webhookUrl ? { BRIDGE_WEBHOOK_URL: opts.webhookUrl } : {}),
    ...(opts.maxAttempts ? { BRIDGE_MAX_ATTEMPTS: String(opts.maxAttempts) } : {}),
    ...(opts.retryBaseMs !== undefined ? { BRIDGE_RETRY_BASE_MS: String(opts.retryBaseMs) } : {}),
    ...(opts.allowRemote ? { BRIDGE_ALLOW_REMOTE: "1" } : {}),
    ...(agent === "claude" && process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
  };
  writeFileSync(p.envFile, `${Object.entries(envVars).map(([k, v]) => `${k}=${v}`).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(p.envFile, 0o600);

  const nodeBin = process.execPath;
  launchServiceProcess(p, { mode, nodeBin, envPath, envVars });
  writeMeta(p.metaFile, { assistantId, agent, bbUrl, mode, nodeBin, stopped: false, installedAt: new Date().toISOString() });

  await new Promise((r) => setTimeout(r, 800));
  const st = getServiceStatus({ assistant: assistantId, configDir: opts.configDir });
  return { ok: st.running, ...st, tokenStoredAt: p.tokenFile, envStoredAt: p.envFile, logFile: p.logFile };
}

export async function startService(opts) {
  const assistantId = validateAssistantId(opts.assistant || "reviewer");
  const p = pathsFor(assistantId, opts.configDir);
  const meta = readMeta(p.metaFile);
  if (!meta || !existsSync(p.envFile)) throw new Error(`No installed bridge found for "${assistantId}". Run install first.`);
  stopExisting(p, { disableAutostart: false });
  const envVars = parseEnvFile(p.envFile);
  const envPath = envVars.PATH || buildExtendedPath(process.env.PATH ?? "");
  launchServiceProcess(p, { mode: meta.mode, nodeBin: meta.nodeBin || process.execPath, envPath, envVars });
  writeMeta(p.metaFile, { ...meta, stopped: false, startedAt: new Date().toISOString() });
  await new Promise((r) => setTimeout(r, 800));
  const st = getServiceStatus({ assistant: assistantId, configDir: opts.configDir });
  return { ok: st.running, ...st };
}

export function getServiceStatus(opts) {
  const assistantId = validateAssistantId(opts.assistant || "reviewer");
  const p = pathsFor(assistantId, opts.configDir);
  const meta = readMeta(p.metaFile);
  const mode = meta?.mode || "none";
  let running = false;
  let autostartEnabled = false;
  let pid = null;

  if (mode === "systemd") {
    const active = spawnSync("systemctl", ["--user", "is-active", p.systemdName], { encoding: "utf8" });
    const en = spawnSync("systemctl", ["--user", "is-enabled", p.systemdName], { encoding: "utf8" });
    running = active.status === 0 && active.stdout.trim() === "active";
    autostartEnabled = en.status === 0 && en.stdout.trim() === "enabled";
  } else if (mode === "launchd") {
    const res = spawnSync("launchctl", ["print", `gui/${userInfo().uid}/${p.launchdLabel}`], { encoding: "utf8" });
    running = res.status === 0 && /state\s*=\s*running/i.test(res.stdout);
    autostartEnabled = existsSync(p.launchdPlist) && /<key>RunAtLoad<\/key>\s*<true\/>/.test(readFileSync(p.launchdPlist, "utf8"));
  } else if (existsSync(p.pidFile)) {
    pid = Number(readFileSync(p.pidFile, "utf8").trim());
    running = isPidAlive(pid);
  }

  const envVars = parseEnvFile(p.envFile);
  const secrets = [existsSync(p.tokenFile) ? readFileSync(p.tokenFile, "utf8").trim() : "", envVars.CLAUDE_CODE_OAUTH_TOKEN || ""].filter(Boolean);
  const logTail = existsSync(p.logFile) ? redactSecrets(readFileSync(p.logFile, "utf8"), secrets).trim().split("\n").slice(-8) : [];
  const failedClaims = summarizeFailedClaims(p.stateFile, secrets);
  return {
    assistantId, mode, running, autostartEnabled, stopped: Boolean(meta?.stopped), pid, agent: meta?.agent ?? null,
    bbUrl: meta?.bbUrl ?? null, exhaustedClaims: failedClaims.filter((c) => c.exhausted).length,
    retryingClaims: failedClaims.filter((c) => !c.exhausted).length, failedClaims, logTail,
  };
}

export function stopService(opts) {
  const assistantId = validateAssistantId(opts.assistant || "reviewer");
  const p = pathsFor(assistantId, opts.configDir);
  stopExisting(p, { disableAutostart: true });
  const meta = readMeta(p.metaFile);
  if (meta) writeMeta(p.metaFile, { ...meta, stopped: true, stoppedAt: new Date().toISOString() });
  return { ok: true, assistantId, stopped: true, autostartEnabled: false };
}

export function uninstallService(opts) {
  const assistantId = validateAssistantId(opts.assistant || "reviewer");
  const p = pathsFor(assistantId, opts.configDir);
  stopExisting(p, { disableAutostart: true });
  if (existsSync(p.systemdUnit)) { rmSync(p.systemdUnit, { force: true }); spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }); }
  if (existsSync(p.launchdPlist)) rmSync(p.launchdPlist, { force: true });
  for (const f of [p.tokenFile, p.envFile, p.stateFile, p.pidFile, p.logFile, p.metaFile]) rmSync(f, { force: true });
  let pluginDisabled = false;
  if (opts.disablePlugin) {
    const envPath = buildExtendedPath(process.env.PATH ?? "");
    const cmd = opts.bbBin || findBinary("bb", envPath) || "bb";
    const res = spawnSync(cmd, ["plugin", "disable", "assistant-mentions"], {
      env: { ...process.env, PATH: envPath, ...(opts.bbUrl ? { BB_SERVER_URL: opts.bbUrl } : {}) }, stdio: "ignore",
    });
    pluginDisabled = res.status === 0;
  }
  return { ok: true, assistantId, uninstalled: true, pluginDisabled };
}

function parseCliArgs(argv) {
  const opts = { command: argv[0] || "detect" };
  const valMap = {
    "--assistant": "assistant", "--agent": "agent", "--agent-bin": "agentBin", "--agent-cmd": "agentCmd",
    "--webhook-url": "webhookUrl", "--bb-url": "bbUrl", "--bb-bin": "bbBin", "--config-dir": "configDir",
    "--service-mode": "serviceMode", "--poll-interval-ms": "pollIntervalMs",
    "--max-attempts": "maxAttempts", "--retry-base-ms": "retryBaseMs",
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a in valMap) opts[valMap[a]] = ["--poll-interval-ms", "--max-attempts", "--retry-base-ms"].includes(a) ? Number(argv[++i]) : argv[++i];
    else if (a === "--allow-remote") opts.allowRemote = true;
    else if (a === "--disable-plugin") opts.disablePlugin = true;
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const handlers = {
    detect: async () => ({
      ok: true, platform: platform(), serviceMode: resolveServiceMode("auto"),
      bbUrl: process.env.BB_SERVER_URL || "http://127.0.0.1:38886", agents: detectInstalledAgents(),
      windowsNote: platform() === "win32" ? "Windows service install is not verified." : null,
    }),
    install: () => installService(opts),
    start: () => startService(opts),
    status: async () => getServiceStatus(opts),
    stop: async () => stopService(opts),
    uninstall: async () => uninstallService(opts),
  };
  if (!(opts.command in handlers)) throw new Error(`Unknown command "${opts.command}". Use: detect | install | status | start | stop | uninstall`);
  console.log(JSON.stringify(await handlers[opts.command](), null, 2));
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirectRun) {
  main().catch((err) => { console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })); process.exitCode = 1; });
}
