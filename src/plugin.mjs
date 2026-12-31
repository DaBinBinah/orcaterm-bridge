// 装配入口：每个钩子的实现都在 src/ 里，改哪一块就去看哪个文件。
// 代码主体来自 magpie-orcaterm（MIT，Copyright (c) 2026 cat-clash），见 LICENSE。

import { authHooks } from "./auth.mjs"
import { PROVIDER } from "./context.mjs"
import { configHook } from "./hooks/config.mjs"
import { modelsHook } from "./hooks/models.mjs"

export const OrcaTermBridgePlugin = async (input, options) => ({
  config: configHook(),
  auth: authHooks(input, options),
  provider: { id: PROVIDER, models: modelsHook() },
})
