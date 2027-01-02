/**
 * outbox.ts — What has to happen although what asked for it is gone: the messages that end a LIVE match, the blocks
 * of partners, the deletions of own listings and missions, and what undoes a publish. Each stays until it is
 * confirmed. The orders are stored together with the running ride (live/liveSessionStore.ts): a ride step writes
 * both in one transaction (liveRuntime.ts), a change here writes the orders alone.
 */

import type { NostrClient, NostrEvent } from '../nostr';
import { getNow } from './TimeSync';
import { POSITION_KIND, type LivePositionMessage } from './SharedValidationRules';
import type { RelaysApi } from './relays';
import type { IngestItem } from './ReceiveVerifyApply';
import { setDeleting, setRideSending, showError } from './appStore';
import { LIVE_END_TTL_SECS, LIVE_ORDER_RETRY_MS } from '../live/liveTimings';
import type { LiveOrder } from '../live/liveMatch';
import {
  loadLiveOrders,
  saveLive,
  type StoredDeleteOrder,
  type StoredLiveOrder,
  type StoredOrder,
  type StoredRollbackOrder,
} from '../live/liveSessionStore';
import { diagLine } from '../live/liveDiag'; // DIAG

/** What the outbox needs from the app around it. */
export interface OutboxHost {
  /** Null until the keys are loaded and the client exists. */
  getClient(): NostrClient | null;
  /** The relay list; there whenever the client is. */
  getRelays(): RelaysApi;
  /** Runs events through ReceiveVerifyApply. */
  ingestRaw(items: IngestItem[]): Promise<unknown>;
  /** Blocks a pubkey like a violation would; false without a validated time. */
  block(pubkey: string): Promise<boolean>;
}

export type OutboxApi = ReturnType<typeof createOutbox>;

export function createOutbox(host: OutboxHost) {
  let orders: StoredOrder[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  /** Something was added while a run was under way: it goes right after. */
  let again = false;
  /** The page goes away. */
  let gone = false;

  /** Resolved once the stored orders have been read: nothing is put into them from outside before that. */
  let markLoaded: () => void;
  const loaded = new Promise<void>((resolve) => (markLoaded = resolve));

  /** The orders given with the key that is in use. */
  const own = () => orders.filter((o) => o.from === host.getClient()?.pubkey);

  const dTagOf = (order: StoredDeleteOrder | StoredRollbackOrder) => order.event.tags.find((t) => t[0] === 'd')?.[1] ?? '';

  /** One order per entry and key: a deletion after an import of another key does not replace the one of the old key. */
  const entryId = (kind: 'delete' | 'rollback', event: NostrEvent) =>
    `${kind}:${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === 'd')?.[1]}`;

  /** The deletions not every section has confirmed yet. */
  const openDeletes = () => own().filter((o): o is StoredDeleteOrder => o.kind === 'delete' && !o.done);

  /** What the Store tells of the orders: what "Deleting…" is shown for, and whether a ride's message still waits. */
  function report() {
    setDeleting(openDeletes().map((o) => `${o.from}:${dTagOf(o)}`));
    setRideSending(own().some((o) => o.kind === 'cancel' || o.kind === 'done' || o.kind === 'failed'));
  }

  /** Stores the orders; the stored ride stays as it is. */
  const save = () => saveLive(undefined, orders);

  function put(order: StoredOrder): Promise<void> {
    orders = [...orders.filter((o) => o.id !== order.id), order];
    report();
    return save();
  }

  function drop(order: StoredOrder): Promise<void> {
    orders = orders.filter((o) => o !== order);
    report();
    return save();
  }

  async function load(): Promise<void> {
    orders = await loadLiveOrders();
    markLoaded();
    report();
  }

  // ─── LIVE: messages to the partner and blocks ───

  /** Takes in an order of a ride; the ride step that gave it stores both. */
  function add(order: LiveOrder, notBefore: number): void {
    const client = host.getClient();
    if (!client) return;
    const entry: StoredLiveOrder = {
      ...order,
      id: `${order.kind}:${order.requestId}:${order.to}`,
      from: client.pubkey,
      notBefore,
    };
    orders = [...orders.filter((o) => o.id !== entry.id), entry];
    report();
  }

  /** The end of a match as a position event: it replaces the sender's last position. */
  function sendEndEvent(order: StoredLiveOrder, end: NonNullable<LivePositionMessage['end']>, createdAt: number): Promise<boolean> {
    const event = host.getClient()!.signEncrypted(
      order.to,
      JSON.stringify({ pos: null, end }),
      createdAt,
      [['d', `pos-${order.requestId}`], ['expiration', String(createdAt + LIVE_END_TTL_SECS)]],
      POSITION_KIND,
    );
    return host.getRelays().send(order.relays, event);
  }

  /** The blocks that wait are entered (that needs a validated time, no relays). */
  async function applyBlocks() {
    for (const order of own()) {
      if (order.kind === 'block' && (await host.block(order.to))) drop(order);
    }
  }

  // ─── own listings and missions: deletions and rollbacks ───

  /** The `d` tags of this kind that a deletion or a rollback still has business with. */
  function pendingSlots(kind: number): string[] {
    return own()
      .filter((o): o is StoredDeleteOrder | StoredRollbackOrder => o.kind === 'rollback' || (o.kind === 'delete' && !o.done))
      .filter((o) => o.event.kind === kind)
      .map(dTagOf);
  }

  /** Whether a deletion of this entry is still waiting for its confirmations: until then the entry stays. */
  function isDeleting(kind: number, author: string, dTag: string): boolean {
    return openDeletes().some((o) => o.event.kind === kind && o.from === author && dTagOf(o) === dTag);
  }

  /** Whether this is the marker of a deletion that is still waiting: it takes no effect here yet. */
  const isPendingMarker = (eventId: string) => openDeletes().some((o) => o.event.id === eventId);

  /** Deliveries under way: one at a time per order. */
  const delivering = new Set<string>();

  /**
   * One attempt at a deletion: every section until all have confirmed it, then the entry goes, and after that the
   * relays that had confirmed the entry. False if no relay took it.
   */
  async function deliverDelete(order: StoredDeleteOrder): Promise<boolean> {
    delivering.add(order.id);
    let taken = false;
    const confirmed = (url: string) => {
      taken = true;
      order.also = order.also.filter((u) => u !== url);
    };

    try {
      if (!order.done && (await host.getRelays().publish(order.event, confirmed)) !== null) {
        order.done = true;
        diagLine(`Deletion confirmed by every section: ${dTagOf(order)}`); // DIAG
        report();
        await host.ingestRaw([{ raw: order.event }]);
      }
      if (order.done && order.also.length) await host.getRelays().send(order.also, order.event, confirmed);
      // A newer order for the same entry has taken over meanwhile: it is not touched.
      if (orders.includes(order)) await (order.done && !order.also.length ? drop(order) : save());
    } finally {
      delivering.delete(order.id);
    }

    return taken;
  }

  /**
   * A listing or mission of the person's own is deleted. `also`: the relays known to hold it. False: no relay could
   * be reached, and nothing changes.
   */
  async function queueDelete(event: NostrEvent, also: string[]): Promise<boolean> {
    await loaded;
    const client = host.getClient();
    if (!client) return false;

    const id = entryId('delete', event);
    const before = orders.find((o): o is StoredDeleteOrder => o.id === id && o.kind === 'delete');
    const order: StoredDeleteOrder = {
      kind: 'delete', id, from: client.pubkey, event, done: false, also: [...new Set([...(before?.also ?? []), ...also])],
    };
    delivering.add(id);
    await put(order);

    const taken = await deliverDelete(order);
    if (!taken && !order.done) await drop(order);
    else void flush();
    return taken || order.done;
  }

  /** Into the outbox before the publish it undoes, and on disk before anything is sent. */
  async function holdRollback(event: NostrEvent, title: string): Promise<void> {
    await loaded;
    const client = host.getClient();
    if (!client) return;
    await put({ kind: 'rollback', id: entryId('rollback', event), from: client.pubkey, event, held: true, title });
  }

  /** The publish succeeded: there is nothing to undo. */
  async function dropRollback(event: NostrEvent): Promise<void> {
    const order = orders.find((o) => o.kind === 'rollback' && o.event.id === event.id);
    if (order) await drop(order);
  }

  /** The publish failed: undone, here at once and at the relays. */
  async function releaseRollback(event: NostrEvent): Promise<void> {
    const order = orders.find((o): o is StoredRollbackOrder => o.kind === 'rollback' && o.event.id === event.id);
    if (!order) return;
    order.held = false;
    diagLine(`Undoing the publish of “${order.title}”`); // DIAG
    await save();
    await host.ingestRaw([{ raw: order.event }]);
    void flush();
  }

  /** A rollback still held at the start: the app went away during the publish. */
  async function releaseInterrupted(): Promise<void> {
    for (const order of own()) {
      if (order.kind !== 'rollback' || !order.held) continue;
      showError(`Publishing of “${order.title}” was interrupted, so it’s being undone. Please publish again.`);
      await releaseRollback(order.event);
    }
  }

  // ─── delivery ───

  /**
   * Works through the outbox: blocks first, then the rest; each stays until it is confirmed (a ride's message by a
   * relay of the match, a deletion or rollback by every section). A ride's message is built and signed now, with the
   * validated time of now; a marker is signed already and given up once it has run out.
   */
  async function flush() {
    const client = host.getClient();
    clearTimeout(timer);
    if (!client || gone) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    again = false;

    try {
      await applyBlocks();
      for (const order of own()) {
        if (order.kind === 'block' || delivering.has(order.id) || (order.kind === 'rollback' && order.held)) continue;
        const now = await getNow();
        if (now === null) break;

        if (order.kind !== 'delete' && order.kind !== 'rollback') {
          if (await sendEndEvent(order, order.kind, Math.max(now, order.notBefore))) await drop(order);
        } else if (Number(order.event.tags.find((t) => t[0] === 'expiration')?.[1]) <= now) {
          await drop(order);
        } else if (order.kind === 'delete') {
          await deliverDelete(order);
        } else if ((await host.getRelays().publish(order.event)) !== null) {
          await drop(order);
        }
      }
    } finally {
      running = false;
      // A held rollback waits for its publish, not for the timer.
      if (!gone && own().some((o) => o.kind !== 'rollback' || !o.held)) {
        timer = setTimeout(() => void flush(), again ? 0 : LIVE_ORDER_RETRY_MS);
      }
    }
  }

  function stop() {
    gone = true;
    clearTimeout(timer);
  }

  return {
    load,
    /** Every order, for the ride step that stores them with the ride. */
    list: () => orders,
    add,
    applyBlocks,
    flush,
    queueDelete,
    holdRollback,
    dropRollback,
    releaseRollback,
    releaseInterrupted,
    pendingSlots,
    isDeleting,
    isPendingMarker,
    stop,
  };
}
