// src/msal-client.ts
import { ICachePlugin, LogLevel, PublicClientApplication } from "@azure/msal-node"
import { existsSync, mkdirSync, renameSync } from "fs"
import { homedir } from "os"
import { join } from "path"

import { readSetting } from "./settings.js"
import { resolveTokenStore, type TokenStore } from "./token-store.js"

export const scopes = [
  "offline_access", // keep first so it isn't dropped from consent
  "openid",
  "profile",
  "Tasks.Read",
  "Tasks.Read.Shared",
  "Tasks.ReadWrite",
  "Tasks.ReadWrite.Shared",
  "User.Read",
]

/**
 * The user's home directory, or `fallback` when there is none. os.homedir() throws when
 * HOME is unset and the user has no passwd entry, as in some containers. This runs while
 * modules load, so a throw here would stop the server before it answered anything.
 */
export function homeOr(home: () => string, fallback: string): string {
  try {
    return home()
  } catch {
    return fallback
  }
}

const CONFIG_DIR_NAME = "microsoft-tasks-mcp"
/** The folder's name before the project was renamed. Still used when only it exists. */
const LEGACY_CONFIG_DIR_NAME = "microsoft-todo-mcp"

function configDirNamed(name: string): string {
  const home = homeOr(homedir, process.cwd())
  return process.platform === "win32"
    ? join(process.env.APPDATA || join(home, "AppData", "Roaming"), name)
    : join(home, ".config", name)
}

/** Picks between the two folder names: the new one, unless only the old one exists. */
export function chooseConfigDir(current: string, legacy: string, exists: (path: string) => boolean): string {
  return !exists(current) && exists(legacy) ? legacy : current
}

/**
 * The per-user config directory path. Creates nothing. A folder left under the old name
 * (a move that failed, or one that has not happened yet) is still used, so a sign-in is
 * never lost to the rename.
 */
export function getConfigDirPath(): string {
  return chooseConfigDir(configDirNamed(CONFIG_DIR_NAME), configDirNamed(LEGACY_CONFIG_DIR_NAME), existsSync)
}

/**
 * Moves the folder from its old name to the new one, once. Does nothing when there is no
 * old folder or the new one already exists, and never throws: if the move fails (a file
 * in use, say) the old folder keeps being used and the next start tries again.
 * Returns true when it moved the folder.
 */
export function moveLegacyConfigDir(
  current = configDirNamed(CONFIG_DIR_NAME),
  legacy = configDirNamed(LEGACY_CONFIG_DIR_NAME),
): boolean {
  try {
    if (!existsSync(legacy) || existsSync(current)) return false
    renameSync(legacy, current)
    return true
  } catch {
    return false
  }
}

/** As above, but creates the directory — use this before writing into it. */
export function getConfigDir(): string {
  const configDir = getConfigDirPath()

  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true })
  }

  return configDir
}

/**
 * Where the encrypted token cache lives. Only a path: the folder is made when the cache is
 * first written (writeEncryptedFile), not here, because this runs while the server starts
 * and a folder that can't be made (a read-only home, say) used to stop it from starting.
 */
export function getCacheFilePath(): string {
  return readSetting("TOKEN_FILE") || join(getConfigDirPath(), "token-cache.bin")
}

function createCachePlugin(store: TokenStore): ICachePlugin {
  return {
    beforeCacheAccess: async (cacheContext) => {
      const data = await store.read()
      if (data) {
        cacheContext.tokenCache.deserialize(data)
      }
    },
    afterCacheAccess: async (cacheContext) => {
      if (cacheContext.cacheHasChanged) {
        await store.write(cacheContext.tokenCache.serialize())
      }
    },
  }
}

export function getTenantId(): string {
  return process.env.TENANT_ID || "organizations"
}

export function createPublicClientApplication(): PublicClientApplication {
  const clientId = process.env.CLIENT_ID
  if (!clientId) {
    throw new Error("CLIENT_ID is required. Set it in your .env file.")
  }

  return new PublicClientApplication({
    auth: {
      clientId,
      authority: `https://login.microsoftonline.com/${getTenantId()}`,
    },
    cache: {
      cachePlugin: createCachePlugin(resolveTokenStore(getCacheFilePath())),
    },
    system: {
      loggerOptions: {
        loggerCallback: (_level, message) => {
          console.error(`MSAL: ${message}`)
        },
        // Must stay false: PII logging can include tokens and account claims.
        piiLoggingEnabled: false,
        logLevel: LogLevel.Warning,
      },
    },
  })
}
