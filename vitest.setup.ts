import { vi } from "vitest"

// src/load-env.ts reads `.env` from the checkout and from the per-user config folder as
// soon as it is imported. Left alone, a developer's own settings (task source, access
// mode) leak into tests that check the defaults. Tests set what they need in process.env.
vi.mock("dotenv", () => ({ default: { config: () => ({ parsed: {} }) } }))
