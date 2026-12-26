import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// The catalog exports an ESM import target only. Keep synchronous provider and
// picker APIs while letting explicit gateways skip the generated catalog.
export function builtinModels() {
  const url = import.meta.resolve("@earendil-works/pi-ai/providers/all");
  const catalog = createRequire(import.meta.url)(fileURLToPath(url)) as
    typeof import("@earendil-works/pi-ai/providers/all");
  return catalog.builtinModels();
}
