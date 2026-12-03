/**
 * Auto-generated function registry.
 * DO NOT EDIT — regenerated on each deploy/dev runtime.
 * Repository fallback build: no project-local user functions are bundled.
 */
import { registerPluginFunctions, registerMiddleware, rebuildCompiledRoutes } from './lib/functions.js';
import { parseConfig } from './lib/runtime-config.js';
import { RoomsDO } from './durable-objects/rooms-do.js';
import config from './generated-config.js';

export function initFunctionRegistry(): void {
  const keepBundled = [config, registerMiddleware, RoomsDO];
  void keepBundled;
  registerPluginFunctions(parseConfig().plugins);
  rebuildCompiledRoutes();
}
