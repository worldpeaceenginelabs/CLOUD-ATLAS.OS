/**
 * nostr.ts
 * ─────────────────────────────────────────────────────────────────────────
 * Generic Nostr infrastructure API.
 *
 * Provides the mechanisms for creating, signing, sending, asking,
 * subscribing to, encrypting and decrypting Nostr events over WebSocket
 * relays. It has no relay list of its own: every call names its relays.
 * A relay is connected only while somebody needs it.
 *
 * It is pure transport on the receiving side: whatever a relay sends is
 * handed on exactly as it came (as `unknown`, together with the relay it
 * came from). It does not verify, deduplicate, filter or interpret it, and
 * it treats events of our own pubkey no differently from anyone else's.
 * Deciding what an incoming event is and whether to believe it is the job
 * of the receive pipeline (orchestrator/ReceiveVerifyApply.ts).
 *
 * This module knows about the Nostr protocol. It does NOT know about any
 * application built on top of it: no domain models, no business workflows,
 * no persistence layer, no UI. Callers decide what an event kind, tag, or
 * payload *means*; this file only provides the primitives to move events
 * to and from relays correctly.
 *
 * Dependency direction:
 *
 *   Application / Domain
 *           │
 *           ▼
 *        nostr.ts
 *           │
 *           ▼
 *       nostr-tools
 *           │
 *           ▼
 *         Relays
 *
 * ─────────────────────────────────────────────────────────────────────────
 */

import {
    finalizeEvent,
    generateSecretKey,
    getPublicKey,
    type EventTemplate,
    type Event as NostrEvent,
  } from 'nostr-tools/pure';
  import { v2 as nip44 } from 'nostr-tools/nip44';
  
  export type { NostrEvent, EventTemplate };
  
  // ═══════════════════════════════════════════════════════════════════════
  // Constants
  // ═══════════════════════════════════════════════════════════════════════
  
  /**
   * Default event kind used by signReplaceable() for NIP-33
   * parameterized-replaceable events. 30078 falls within the
   * parameterized-replaceable range (30000-39999) and is simply this
   * client's chosen default — callers may override it per-call via
   * ReplaceableEventInput.kind; nothing about NIP-33 requires this
   * specific kind.
   */
  export const DEFAULT_REPLACEABLE_KIND = 30078;
  
  /**
   * Default event kind used by sendEncrypted().
   * NIP-44 defines the encryption scheme (how content is encrypted/decrypted)
   * and is independent of event kind — it says nothing about which kind an
   * encrypted event should carry. This constant is only this client's
   * chosen default kind for transporting NIP-44-encrypted content; callers
   * may override it per-call via the `kind` parameter.
   */
  export const DEFAULT_ENCRYPTED_KIND = 14;
  
  // ═══════════════════════════════════════════════════════════════════════
  // Generic protocol types
  // ═══════════════════════════════════════════════════════════════════════
  
  /**
   * A generic NIP-01 style filter. Standard fields are typed; arbitrary
   * single-letter tag filters (`#e`, `#p`, `#d`, `#t`, `#g`, ...) are
   * supported through the index signature, since which tags matter is a
   * protocol-level (NIP-01/NIP-12) concern, not a domain concern.
   */
  export interface NostrFilter {
    ids?: string[];
    authors?: string[];
    kinds?: number[];
    since?: number;
    until?: number;
    limit?: number;
    search?: string;
    [tagFilter: `#${string}`]: string[] | number[] | number | string | undefined;
  }
  
  /** A handle returned by subscribe(), for ergonomic update/close without re-passing the id. */
  export interface SubscriptionHandle {
    id: string;
    update: (urls: readonly string[], filter: NostrFilter) => void;
    close: () => void;
  }

  /** One relay's answer to one filter. `complete` is true only if it ended with EOSE. */
  export interface RelayAnswer {
    complete: boolean;
    /** The events as the relay sent them, unchecked. */
    events: unknown[];
  }

  /** One connected relay, held for the length of a job (see NostrClient.use). */
  export interface RelayLine {
    readonly url: string;
    /** True once the connection is gone, which is nobody's fault until the relay cannot be reached. */
    readonly lost: boolean;
    /** Asks one request with one filter or several. The time to answer runs from the send. */
    request(filter: NostrFilter | readonly NostrFilter[], timeoutMs?: number): Promise<RelayAnswer>;
    /** Sends a signed event; true with the relay's `OK true`. */
    send(event: NostrEvent, timeoutMs?: number): Promise<boolean>;
  }

  /**
   * What became of a job: the relay could not be connected, the caller gave up, or the job ran on it. `refused`: the
   * relay said no to something (`CLOSED`, `OK false`), which is not the same as saying nothing.
   */
  export type RelayUse<T> =
    | { state: 'unreachable' }
    | { state: 'aborted' }
    | { state: 'used'; value: T; lost: boolean; refused: boolean };

  /** How long a relay has to open a connection. */
  export const CONNECT_TIMEOUT_MS = 10_000;
  /** How long to wait for a relay's `OK`, from the send; later ones are ignored. */
  export const PUBLISH_CONFIRM_TIMEOUT_MS = 5000;
  /** How long to wait for a relay's `EOSE`, from the send. */
  export const REQUEST_TIMEOUT_MS = 15_000;
  /** Most relays connected at the same time, unless relays are kept (a LIVE ride). */
  export const MAX_OPEN_RELAYS = 15;
  /** A kept relay that lost its connection is tried this long before it counts as down. */
  export const RECONNECT_WINDOW_MS = 60_000;

  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;

  /** What happened to a relay's connection: made, never made, lost after it was made, or let go by us. */
  export type RelayLink = 'open' | 'failed' | 'lost' | 'dropped';

  export interface ReplaceableEventInput {
    /** NIP-33 `d` tag value identifying this replaceable event. */
    dTag: string;
    tags?: string[][];
    content: string;
    /** Overrides the client's default replaceable kind for this call. */
    kind?: number;
    /** The exact `created_at` (unix seconds) to sign with: the validated time from `getNow()`, raised by the caller above the newest known version if needed. There is no fallback to the device clock. */
    createdAt: number;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Standalone key / crypto helpers (no relay state required)
  // ═══════════════════════════════════════════════════════════════════════
  
  /** Generate a new Nostr keypair. Persistence, if any, is the caller's responsibility. */
  export function generateKeypair(): { secretKey: Uint8Array; publicKey: string } {
    const secretKey = generateSecretKey();
    return { secretKey, publicKey: getPublicKey(secretKey) };
  }
  
  /** Derive the public key (hex) for a secret key. */
  export function derivePublicKey(secretKey: Uint8Array): string {
    return getPublicKey(secretKey);
  }
  
  /**
   * Tag value that marks a parameterized-replaceable event as a
   * deletion/tombstone marker (custom convention, not NIP-09). A tombstone
   * is itself an ordinary replaceable event: it carries the same `d` tag as
   * the resource it retires, tagged with ['t', DELETION_TAG_VALUE], so
   * relays and late subscribers converge on "this `d`-tag from this author
   * is deleted" the same way they converge on any other replaceable state.
   *
   * What one means is for the receiver to decide.
   */
  export const DELETION_TAG_VALUE = 'DELETE';
  
  /**
   * Build a generic NIP-01 filter from structured options, including
   * arbitrary indexable tag filters (any single-letter tag, e.g. d/t/g/p/e).
   * This is protocol-level convenience, not a domain concept.
   */
  export function buildFilter(opts: {
    kinds?: number[];
    authors?: string[];
    ids?: string[];
    tags?: Record<string, string[]>;
    since?: number;
    until?: number;
    limit?: number;
  }): NostrFilter {
    const filter: NostrFilter = {};
    if (opts.kinds?.length) filter.kinds = opts.kinds;
    if (opts.authors?.length) filter.authors = opts.authors;
    if (opts.ids?.length) filter.ids = opts.ids;
    if (opts.tags) {
      for (const [letter, values] of Object.entries(opts.tags)) {
        if (values?.length) filter[`#${letter}`] = values;
      }
    }
    if (opts.since != null) filter.since = opts.since;
    if (opts.until != null) filter.until = opts.until;
    if (opts.limit != null) filter.limit = opts.limit;
    return filter;
  }
  
  // ═══════════════════════════════════════════════════════════════════════
  // NostrClient
  // ═══════════════════════════════════════════════════════════════════════

  export interface NostrClientOptions {
    /** Default kind used by signReplaceable() when not overridden per-call. */
    replaceableKind?: number;
    /** Default kind used by signEncrypted() when not overridden per-call. */
    encryptedKind?: number;
    /**
     * Marks the events of one application: every signed event gets ["t", label], its other `t` values get `-label`
     * appended, and every request asks for the events marked that way.
     */
    label?: string;
    /** Optional hook for structured logging; defaults to a no-op. */
    onLog?: (level: 'info' | 'warn', message: string) => void;
  }

  interface Connection {
    ws: WebSocket;
    open: boolean;
    /** Jobs that are using it right now. */
    users: number;
    /** True once it is open, false if it never gets there. */
    ready: Promise<boolean>;
    settle: (open: boolean) => void;
    /** Told when this connection is gone. */
    gone: Set<() => void>;
  }

  interface Subscription {
    urls: Set<string>;
    filter: NostrFilter;
    /** Receives every event message of this subscription as the relay sent it: unchecked, undeduplicated. */
    onEvent: (event: unknown, relayUrl: string) => void;
  }

  /** A kept relay that is not open: how often it was tried, when next, and when it counts as down. */
  interface Retry {
    attempt: number;
    timer?: ReturnType<typeof setTimeout>;
    down?: ReturnType<typeof setTimeout>;
  }

  /**
   * A generic Nostr relay client. No domain logic, no relay list.
   *
   *   - `use`: connect one relay, ask it or send to it, let it go (at most MAX_OPEN_RELAYS at once)
   *   - `keep` / `drop`: relays that stay connected, with reconnect
   *   - `subscribe`: a standing request on kept relays
   *   - event signing, NIP-33 replaceable events, NIP-44 encryption
   */
  export class NostrClient {
    private readonly sk: Uint8Array;
    private readonly pk: string;
    private readonly replaceableKind: number;
    private readonly encryptedKind: number;
    private readonly label: string | undefined;
    private readonly log: (level: 'info' | 'warn', message: string) => void;

    private connections = new Map<string, Connection>();
    /** Jobs that wait for a free connection, oldest first; true once served. */
    private waiting: Array<() => boolean> = [];
    /** Who keeps which relays connected. */
    private keepers = new Map<string, Set<string>>();
    private retries = new Map<string, Retry>();
    private subscriptions = new Map<string, Subscription>();
    /** Open one-shot requests, by subscription id. */
    private requests = new Map<string, { event: (event: unknown) => void; end: (complete: boolean) => void }>();
    /** Sends that wait for a relay's `OK`, by relay and event id. */
    private acks = new Map<string, (ok: boolean) => void>();
    private requestSeq = 0;
    private conversationKeys = new Map<string, Uint8Array>(); // peer pubkey -> NIP-44 key
    /** Relays that must not be used: no connection, nothing sent to them. */
    private blockedRelays = new Set<string>();
    /** Told about every relay that gets connected (see whenConnected). */
    private connected = new Set<(url: string) => void>();
    private relayFaultCallback: ((url: string, reason: string) => void) | null = null;
    private relayCountCallback: ((connected: number) => void) | null = null;
    private relayDownCallback: ((url: string) => void) | null = null;
    private closed = false;

    constructor(secretKey: Uint8Array, options: NostrClientOptions = {}) {
      this.sk = secretKey;
      this.pk = getPublicKey(secretKey);
      this.replaceableKind = options.replaceableKind ?? DEFAULT_REPLACEABLE_KIND;
      this.encryptedKind = options.encryptedKind ?? DEFAULT_ENCRYPTED_KIND;
      this.label = options.label;
      this.log = options.onLog ?? (() => {});
    }

    /** Our Nostr public key (hex). */
    get pubkey(): string {
      return this.pk;
    }

    // ─── Connections ───────────────────────────────────────────────────

    /** Register a callback fired when a relay sent something that cannot come from an honest relay (a message that is not JSON). The caller decides what to do about it. */
    onRelayFault(cb: (url: string, reason: string) => void): void {
      this.relayFaultCallback = cb;
    }

    /** Register a callback fired when a kept relay cannot be connected, or stayed away for RECONNECT_WINDOW_MS. */
    onRelayDown(cb: (url: string) => void): void {
      this.relayDownCallback = cb;
    }

    /** Register a callback fired whenever the connected-relay count changes. */
    onRelayCountChange(cb: (connected: number) => void): void {
      this.relayCountCallback = cb;
      this.emitRelayCount();
    }

    /** URLs of relays currently connected. */
    getConnectedRelayUrls(): string[] {
      return [...this.connections].filter(([, c]) => c.open).map(([url]) => url);
    }

    /**
     * Connects one relay (or takes the connection that is there), runs `job` on it and lets it go. Waits for a
     * free place first. `signal` ends the waiting and whatever the job is waiting for.
     */
    async use<T>(url: string, job: (line: RelayLine) => Promise<T>, signal?: AbortSignal): Promise<RelayUse<T>> {
      const connection = await this.take(url, signal);
      if (!connection) return { state: 'aborted' };

      let abort = () => {};
      const aborted = new Promise<false>((resolve) => (abort = () => resolve(false)));
      signal?.addEventListener('abort', abort);

      try {
        const open = await Promise.race([connection.ready, aborted]);
        if (signal?.aborted || this.closed || this.blockedRelays.has(url)) return { state: 'aborted' };
        if (!open) return { state: 'unreachable' };

        const line = this.line(url, connection, signal);
        const value = await job(line);
        return signal?.aborted ? { state: 'aborted' } : { state: 'used', value, lost: line.lost, refused: line.refused };
      } finally {
        signal?.removeEventListener('abort', abort);
        connection.users--;
        this.letGo(url);
      }
    }

    /** A connection for one more user, once there is room for it; null if the caller gave up meanwhile. */
    private take(url: string, signal?: AbortSignal): Promise<Connection | null> {
      return new Promise((resolve) => {
        const serveOne = () => {
          if (this.closed || signal?.aborted || this.blockedRelays.has(url)) {
            resolve(null);
            return true;
          }
          let connection = this.connections.get(url);
          if (!connection && this.keepers.size === 0 && this.connections.size >= MAX_OPEN_RELAYS) return false;
          connection ??= this.open(url);
          connection.users++;
          signal?.removeEventListener('abort', this.serve);
          resolve(connection);
          return true;
        };
        if (serveOne()) return;
        this.waiting.push(serveOne);
        signal?.addEventListener('abort', this.serve);
      });
    }

    /** A place may have become free: the waiting jobs are served in their order. */
    private serve = (): void => {
      this.waiting = this.waiting.filter((serveOne) => !serveOne());
    };

    private isKept(url: string): boolean {
      for (const urls of this.keepers.values()) if (urls.has(url)) return true;
      return false;
    }

    /** Closes the connection of a relay nobody uses or keeps. */
    private letGo(url: string): void {
      const connection = this.connections.get(url);
      if (connection && connection.users === 0 && !this.isKept(url)) this.close(url);
    }

    /**
     * Keeps these relays connected (in place of what `owner` kept before) until `drop`. One that loses its
     * connection is connected again.
     */
    keep(owner: string, urls: readonly string[]): void {
      const before = this.keepers.get(owner) ?? new Set<string>();
      this.keepers.set(owner, new Set(urls));
      for (const url of urls) {
        if (!this.connections.has(url) && !this.retries.has(url)) this.open(url);
      }
      this.release(before);
    }

    drop(owner: string): void {
      const before = this.keepers.get(owner);
      if (!before) return;
      this.keepers.delete(owner);
      this.release(before);
    }

    private release(urls: Set<string>): void {
      for (const url of urls) {
        if (this.isKept(url)) continue;
        this.stopRetry(url);
        this.letGo(url);
      }
      this.serve();
    }

    private stopRetry(url: string): void {
      const retry = this.retries.get(url);
      if (!retry) return;
      clearTimeout(retry.timer);
      clearTimeout(retry.down);
      this.retries.delete(url);
    }

    private open(url: string): Connection {
      let settle: (open: boolean) => void = () => {};
      const ready = new Promise<boolean>((resolve) => (settle = resolve));
      let ws: WebSocket;

      try {
        ws = new WebSocket(url);
      } catch {
        // An address that cannot even be opened: a connection that never gets there.
        ws = { readyState: 3, send: () => {}, close: () => {} } as unknown as WebSocket;
        setTimeout(() => this.ended(url, connection), 0);
      }

      const connection: Connection = { ws, open: false, users: 0, ready, settle, gone: new Set() };
      this.connections.set(url, connection);
      const timeout = setTimeout(() => this.ended(url, connection), CONNECT_TIMEOUT_MS);
      connection.gone.add(() => clearTimeout(timeout));

      ws.onopen = () => {
        clearTimeout(timeout);
        connection.open = true;
        this.stopRetry(url);
        this.emitRelayCount();
        this.log('info', `Connected to ${url}`);
        for (const [id, sub] of this.subscriptions) {
          if (sub.urls.has(url)) this.send(url, connection.ws, ['REQ', id, sub.filter]);
        }
        this.onLink?.(url, 'open'); // DIAG
        settle(true);
        for (const told of [...this.connected]) told(url);
      };
      ws.onclose = () => this.ended(url, connection);
      ws.onerror = () => {};
      ws.onmessage = (msg) => this.handleMessage(msg.data as string, url);

      return connection;
    }

    /** Lets go of a connection, open or not; nothing it still says is heard. */
    private close(url: string): boolean {
      const connection = this.connections.get(url);
      if (!connection) return false;
      this.connections.delete(url);
      const { ws } = connection;
      ws.onopen = null;
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
      connection.open = false;
      connection.settle(false);
      for (const told of [...connection.gone]) told();
      connection.gone.clear();
      this.onLink?.(url, 'dropped'); // DIAG
      this.emitRelayCount();
      this.serve();
      return true;
    }

    /** A connection ended without our doing: never made, or lost. */
    private ended(url: string, connection: Connection): void {
      if (this.connections.get(url) !== connection) return;
      const opened = connection.open;
      this.connections.delete(url);
      connection.ws.onopen = null;
      connection.ws.onclose = null;
      connection.ws.onmessage = null;
      connection.ws.close();
      connection.open = false;
      connection.settle(false);
      for (const told of [...connection.gone]) told();
      connection.gone.clear();
      this.onLink?.(url, opened ? 'lost' : 'failed'); // DIAG
      this.emitRelayCount();
      if (this.isKept(url)) this.scheduleReconnect(url, opened);
      this.serve();
    }

    /**
     * Exponential backoff: 1s, 2s, 4s … 30s. A relay that was never reached is down at once; one that was lost,
     * once it stayed away for RECONNECT_WINDOW_MS. It is still tried until nobody keeps it any more.
     */
    private scheduleReconnect(url: string, lost: boolean): void {
      if (this.closed || this.blockedRelays.has(url)) return;

      let retry = this.retries.get(url);
      if (!retry) {
        retry = { attempt: 0 };
        this.retries.set(url, retry);
        if (lost) retry.down = setTimeout(() => this.relayDownCallback?.(url), RECONNECT_WINDOW_MS);
        else queueMicrotask(() => this.relayDownCallback?.(url));
      }

      clearTimeout(retry.timer);
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** retry.attempt, RECONNECT_MAX_MS);
      retry.attempt++;
      retry.timer = setTimeout(() => {
        retry.timer = undefined;
        if (this.isKept(url) && !this.connections.has(url)) this.open(url);
      }, delay);
    }

    /** Resolves true once one of these relays is connected, at a later attempt too; false if none is after `timeoutMs`. */
    whenConnected(urls: readonly string[], timeoutMs: number): Promise<boolean> {
      if (urls.some((url) => this.connections.get(url)?.open)) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (found: boolean) => {
          clearTimeout(timer);
          this.connected.delete(told);
          resolve(found);
        };
        const told = (url: string) => {
          if (urls.includes(url)) done(true);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        this.connected.add(told);
      });
    }

    /** Kept relays that wait for their next attempt are tried now. */
    reconnectNow(): void {
      for (const [url, retry] of this.retries) {
        if (retry.timer === undefined) continue;
        clearTimeout(retry.timer);
        retry.timer = undefined;
        this.open(url);
      }
    }

    /**
     * After the device was offline or in the background an open socket may be dead: every connection is let go, and
     * only the kept ones are built anew. The rest connect when they are needed.
     */
    reconnectAll(): void {
      for (const url of [...this.retries.keys()]) this.stopRetry(url);
      for (const url of [...this.connections.keys()]) this.close(url);
      for (const urls of this.keepers.values()) {
        for (const url of urls) if (!this.connections.has(url)) this.open(url);
      }
      this.emitRelayCount();
    }

    /** Stops using a relay: closes its connection and keeps it out of everything until `unblockRelay`. */
    blockRelay(url: string): void {
      this.blockedRelays.add(url);
      this.stopRetry(url);
      this.close(url);
      this.log('warn', `Relay blocked: ${url}`);
    }

    unblockRelay(url: string): void {
      if (!this.blockedRelays.delete(url)) return;
      this.log('info', `Relay unblocked: ${url}`);
      if (this.isKept(url)) this.open(url);
    }

    /** Disconnect from all relays. Clears cached and subscription state. */
    disconnect(): void {
      this.closed = true;
      this.keepers.clear();
      this.subscriptions.clear();
      for (const url of [...this.retries.keys()]) this.stopRetry(url);
      for (const url of [...this.connections.keys()]) this.close(url);
      this.serve();
      this.conversationKeys.clear();
      this.log('info', 'Disconnected from all relays');
    }

    private emitRelayCount(): void {
      this.relayCountCallback?.(this.getConnectedRelayUrls().length);
    }

    /** DIAG: every change of a relay's connection. */
    onLink?: (relayUrl: string, link: RelayLink) => void;

    /** DIAG: sees every message sent to a relay. */
    onSend?: (relayUrl: string, message: unknown[]) => void;

    /** DIAG: sees every message a relay sends. */
    onFrame?: (relayUrl: string, data: unknown[]) => void;

    // ─── Messages ──────────────────────────────────────────────────────

    /** The one place where something is sent to a relay. */
    private send(url: string, ws: WebSocket, message: unknown[]): void {
      const out =
        message[0] === 'REQ'
          ? [...message.slice(0, 2), ...message.slice(2).map((filter) => this.labelledFilter(filter as NostrFilter))]
          : message;
      ws.send(JSON.stringify(out));
      this.onSend?.(url, out); // DIAG
    }

    // ─── Label ─────────────────────────────────────────────────────────

    private labelledFilter(filter: NostrFilter): NostrFilter {
      if (!this.label) return filter;
      const values = filter['#t'] as string[] | undefined;
      return { ...filter, '#t': values ? values.map((v) => `${v}-${this.label}`) : [this.label] };
    }

    private labelledTags(tags: string[][]): string[][] {
      if (!this.label) return tags;
      return [...tags.map((t) => (t[0] === 't' ? ['t', `${t[1]}-${this.label}`] : t)), ['t', this.label]];
    }

    private handleMessage(raw: string, relayUrl: string): void {
      let data: unknown;

      try {
        data = JSON.parse(raw);
      } catch {
        this.relayFaultCallback?.(relayUrl, 'sent a message that is not JSON');
        return;
      }

      if (!Array.isArray(data)) {
        this.relayFaultCallback?.(relayUrl, 'sent a message that is not a JSON array');
        return;
      }

      this.onFrame?.(relayUrl, data); // DIAG

      try {
        const [type, id] = data;
        if (typeof id !== 'string') return;
        if (type === 'EVENT' && data[2] !== undefined) {
          // Handed on as it came: no verification, no deduplication, no special case for our own pubkey.
          this.subscriptions.get(id)?.onEvent(data[2], relayUrl);
          this.requests.get(id)?.event(data[2]);
        } else if (type === 'EOSE') {
          this.requests.get(id)?.end(true);
        } else if (type === 'CLOSED') {
          this.requests.get(id)?.end(false);
        } else if (type === 'OK') {
          this.acks.get(`${relayUrl} ${id}`)?.(data[2] === true);
        }
      } catch {
        // A handler failed; that is not the relay's doing.
      }
    }

    /** What a job can do with its relay. */
    private line(url: string, connection: Connection, signal?: AbortSignal): RelayLine & { readonly refused: boolean } {
      let refused = false;
      const client = this;
      const lost = () => this.connections.get(url) !== connection;

      /** Runs one wait on this connection: ended by its answer, its time limit, the connection or the caller. */
      const wait = <T>(failed: () => T, timeoutMs: number, begin: (done: (value: T) => void) => () => void): Promise<T> =>
        new Promise<T>((resolve) => {
          if (lost() || signal?.aborted) {
            resolve(failed());
            return;
          }
          let cleanUp = () => {};
          const done = (value: T) => {
            clearTimeout(timer);
            connection.gone.delete(fail);
            signal?.removeEventListener('abort', fail);
            cleanUp();
            cleanUp = () => {};
            resolve(value);
          };
          const fail = () => done(failed());
          const timer = setTimeout(fail, timeoutMs);
          connection.gone.add(fail);
          signal?.addEventListener('abort', fail);
          cleanUp = begin(done);
        });

      return {
        url,
        get lost() {
          return lost();
        },

        get refused() {
          return refused;
        },

        request(filter, timeoutMs = REQUEST_TIMEOUT_MS) {
          const events: unknown[] = [];
          const id = `req-${++client.requestSeq}`;
          return wait<RelayAnswer>(() => ({ complete: false, events }), timeoutMs, (done) => {
            const end = (complete: boolean) => {
              refused ||= !complete;
              done({ complete, events });
            };
            client.requests.set(id, { event: (e) => events.push(e), end });
            client.send(url, connection.ws, ['REQ', id, ...[filter].flat()]);
            return () => {
              client.requests.delete(id);
              if (!lost()) client.send(url, connection.ws, ['CLOSE', id]);
            };
          });
        },

        send(event, timeoutMs = PUBLISH_CONFIRM_TIMEOUT_MS) {
          const key = `${url} ${event.id}`;
          return wait<boolean>(() => false, timeoutMs, (done) => {
            // Registered BEFORE sending, so no answer can slip by.
            client.acks.set(key, (ok) => {
              refused ||= !ok;
              done(ok);
            });
            client.send(url, connection.ws, ['EVENT', event]);
            return () => client.acks.delete(key);
          });
        },
      };
    }

    // ─── Subscriptions ──────────────────────────────────────────────────

    /**
     * A standing request on the given relays, which are kept connected for it. A relay that is connected again is
     * asked again.
     */
    subscribe(
      id: string,
      urls: readonly string[],
      filter: NostrFilter,
      onEvent: (event: unknown, relayUrl: string) => void,
    ): SubscriptionHandle {
      const owner = `sub:${id}`;
      const put = (nextUrls: readonly string[], nextFilter: NostrFilter) => {
        const before = this.subscriptions.get(id);
        const next: Subscription = { urls: new Set(nextUrls), filter: nextFilter, onEvent };
        this.subscriptions.set(id, next);
        const changed = JSON.stringify(before?.filter) !== JSON.stringify(nextFilter);

        for (const [url, connection] of this.connections) {
          if (!connection.open) continue;
          const had = before?.urls.has(url);
          const has = next.urls.has(url);
          if (had && (changed || !has)) this.send(url, connection.ws, ['CLOSE', id]);
          if (has && (changed || !had)) this.send(url, connection.ws, ['REQ', id, nextFilter]);
        }
        // A relay that opens from here on gets the request with its connection.
        this.keep(owner, nextUrls);
      };

      put(urls, filter);

      return {
        id,
        update: put,
        close: () => {
          const sub = this.subscriptions.get(id);
          this.subscriptions.delete(id);
          for (const [url, connection] of this.connections) {
            if (connection.open && sub?.urls.has(url)) this.send(url, connection.ws, ['CLOSE', id]);
          }
          this.drop(owner);
        },
      };
    }

    // ─── Signing ────────────────────────────────────────────────────────

    /** Signs a NIP-33 parameterized-replaceable event (identified by its `d` tag), without sending it. */
    signReplaceable(input: ReplaceableEventInput): NostrEvent {
      const template: EventTemplate = {
        kind: input.kind ?? this.replaceableKind,
        created_at: input.createdAt,
        tags: this.labelledTags([['d', input.dTag], ...(input.tags ?? [])]),
        content: input.content,
      };
      return finalizeEvent(template, this.sk);
    }

    /**
     * Signs an event with a NIP-44 encrypted payload for one pubkey. `tags` are additional plaintext tags (e.g.
     * NIP-40 expiration); `p` is always added.
     */
    signEncrypted(toPubkey: string, plaintext: string, createdAt: number, tags: string[][] = [], kind?: number): NostrEvent {
      const template: EventTemplate = {
        kind: kind ?? this.encryptedKind,
        created_at: createdAt,
        tags: this.labelledTags([['p', toPubkey], ...tags]),
        content: this.encrypt(toPubkey, plaintext),
      };
      return finalizeEvent(template, this.sk);
    }

    // ─── NIP-44 encryption ──────────────────────────
  
    /** Get (or derive and cache) the NIP-44 conversation key for a peer. */
    private getConversationKey(peerPubkey: string): Uint8Array {
      let key = this.conversationKeys.get(peerPubkey);
      if (!key) {
        key = nip44.utils.getConversationKey(this.sk, peerPubkey);
        this.conversationKeys.set(peerPubkey, key);
      }
      return key;
    }
  
    /** NIP-44 encrypt plaintext for a given peer pubkey. */
    encrypt(peerPubkey: string, plaintext: string): string {
      return nip44.encrypt(plaintext, this.getConversationKey(peerPubkey));
    }
  
    /** NIP-44 decrypt ciphertext received from a given peer pubkey. */
    decrypt(peerPubkey: string, ciphertext: string): string {
      return nip44.decrypt(ciphertext, this.getConversationKey(peerPubkey));
    }
  }
