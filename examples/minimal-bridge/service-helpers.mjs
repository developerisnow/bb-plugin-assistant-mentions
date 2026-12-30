// Pure helper templates and state readers for service.mjs (systemd/launchd/status).

import { existsSync, readFileSync } from "node:fs";
import { redactSecret } from "./agent-responder.mjs";

const xmlEsc = (v) =>
  String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderSystemdUnit({ assistantId, nodeBin, bridgeScript, envFile, logFile }) {
  return `[Unit]
Description=GetBB Assistant Mentions Bridge (${assistantId})
After=network.target

[Service]
Type=simple
EnvironmentFile=${envFile}
ExecStart=${nodeBin} ${bridgeScript}
Restart=on-failure
RestartSec=3
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`;
}

export function renderLaunchdPlist({ label, nodeBin, bridgeScript, envVars, logFile, enabled = true }) {
  const entries = Object.entries(envVars)
    .map(([k, v]) => `    <key>${xmlEsc(k)}</key><string>${xmlEsc(v)}</string>`)
    .join("\n");
  const flag = enabled ? "<true/>" : "<false/>";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xmlEsc(label)}</string>
  <key>ProgramArguments</key><array><string>${xmlEsc(nodeBin)}</string><string>${xmlEsc(bridgeScript)}</string></array>
  <key>EnvironmentVariables</key><dict>
${entries}
  </dict>
  <key>RunAtLoad</key>${flag}
  <key>KeepAlive</key>${flag}
  <key>StandardOutPath</key><string>${xmlEsc(logFile)}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(logFile)}</string>
</dict></plist>
`;
}

export function parseEnvFile(envFile) {
  if (!existsSync(envFile)) return {};
  const out = {};
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return out;
}

export function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) out = redactSecret(out, s);
  return out;
}

export function summarizeFailedClaims(stateFile, secrets) {
  if (!existsSync(stateFile)) return [];
  const list = Array.isArray(secrets) ? secrets : [secrets];
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8"));
    const failures = raw?.failures;
    if (!failures || typeof failures !== "object") return [];
    return Object.entries(failures)
      .filter(([, f]) => f && (f.attempts > 0 || f.exhausted || f.lastError))
      .map(([claimId, f]) => ({
        claimId,
        threadId: f.threadId || null,
        attempts: f.attempts ?? 0,
        exhausted: Boolean(f.exhausted),
        nextRetryAt: f.nextRetryAt ? new Date(f.nextRetryAt).toISOString() : null,
        failedAt: f.failedAt ?? null,
        hasCachedReply: Boolean(f.pendingReplyText),
        lastError: redactSecrets(f.lastError || "", list),
      }));
  } catch {
    return [];
  }
}
