// src/settings.ts
//
// One place that reads this server's settings. The documented names are MSTASKS_*; the
// older MSTODO_* names (from before the project was renamed) are still honoured so existing
// .env files, MCP client configs and cloud deployments keep working unchanged.

const PREFERRED_PREFIX = "MSTASKS_"
const LEGACY_PREFIX = "MSTODO_"

/**
 * Read setting `name` (without prefix, e.g. "ACCESS_MODE"). Returns MSTASKS_<name> when it
 * is a non-empty string, otherwise MSTODO_<name> exactly as found (so an empty legacy value
 * stays empty and each caller keeps its existing empty/undefined handling).
 */
export function readSetting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const preferred = env[PREFERRED_PREFIX + name]
  if (preferred !== undefined && preferred !== "") return preferred
  return env[LEGACY_PREFIX + name]
}
