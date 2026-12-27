// Выбор транспорта зеркала очереди: OQB_CHANNEL=rpc — JSON-RPC/WebSocket, всё остальное — прежний Chromium
// (OQB_CHANNEL=chromium|chrome — канал браузера). По умолчанию поведение не меняется.
export function mirrorKind(env = process.env) {
  return String(env?.OQB_CHANNEL || '').trim().toLowerCase() === 'rpc' ? 'rpc' : 'chromium';
}

/**
 * Создать зеркало нужного вида. Загрузчики модулей — чтобы не тянуть Playwright в режиме rpc (и в тестах):
 * rpc() возвращает { RpcMirror }, chromium() — { ArtifactMirror }.
 */
export async function createMirror({ env = process.env, opts, rpc, chromium } = {}) {
  if (mirrorKind(env) === 'rpc') {
    const mod = await rpc();
    return new mod.RpcMirror(opts);
  }
  const mod = await chromium();
  return new mod.ArtifactMirror(opts);
}
