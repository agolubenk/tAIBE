/**
 * События очереди (docs/specs/queue-rust.md, фаза 2): после коммита записи (oqWrite) об изменённом документе узнают
 * подписчики WebSocket страницы (/api/oq/v1/ws, server/queue/ws.ts) и Rust-ядро — `POST /notify` по QUEUE_RUST_URL
 * с общим секретом QUEUE_RUST_INTERNAL_TOKEN. Без адреса Rust события живут только в процессе консоли.
 */
import { getEnv } from '../env'

export interface QueueChanged {
  collection: string
  id: string
}

type Listener = (event: QueueChanged) => void

const listeners = new Set<Listener>()

/** Подписка WebSocket-клиента; возвращает отписку. */
export function subscribeQueue(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Одно изменение ушло в транзакцию: подписчики и Rust узнают о нём после коммита. */
export function publishQueueChanged(changed: QueueChanged[]): void {
  if (!changed.length) return
  for (const event of changed) {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch (err) {
        console.warn('[oq-events] подписчик упал:', err instanceof Error ? err.message : err)
      }
    }
  }
  void notifyRust(changed)
}

async function notifyRust(changed: QueueChanged[]): Promise<void> {
  const { queueRustUrl, queueRustInternalToken } = getEnv()
  if (!queueRustUrl) return
  for (const event of changed) {
    try {
      await fetch(`${queueRustUrl}/notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(queueRustInternalToken ? { Authorization: `Bearer ${queueRustInternalToken}` } : {}),
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(2_000),
      })
    } catch {
      // Rust-ядро не поднято или недоступно: запись не ждёт события, страница получает его своим WebSocket.
    }
  }
}
