// Perch AI reverse-proxy provider plugin for magpie / OpenCode.
// Upstream discovered from the chat.perchai.app Next.js bundle:
//   POST /api/perch-terminal/model-call  { request: {model, messages, tools, ...}, lane: "chat" }
//   GET  /api/perchai/account            -> { ok, session, profile, usageMeter }
// Auth: Cookie header (web session) or Authorization: Bearer <cli token>.
// Login methods (src/methods.mjs):
//   1. browser login in an isolated Chromium window (CDP cookie capture)
//   2. import from local Chrome/Edge profile that is already signed in
//   3. import from a signed-in Perch desktop app / CLI (memory + config scan)
//   4. paste cookie/token manually (api method, fallback)

import { PerchAIAuthPlugin as buildHooks, _internal as core } from "./src/plugin.mjs"

export const PerchAIAuthPlugin = buildHooks
export const _internal = core
