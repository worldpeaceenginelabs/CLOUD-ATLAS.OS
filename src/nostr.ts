/**
 * nostr.ts
 * ─────────────────────────────────────────────────────────────────────────
 * Generic Nostr infrastructure API.
 *
 * Provides the mechanisms for creating, signing, publishing, querying,
 * subscribing to, encrypting, and decrypting Nostr events, plus the
 * relay-connectivity and synchronization primitives needed to use those
 * mechanisms reliably over real WebSocket relays.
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
   * A small set of well-connected public relays, usable as a default when
   * the caller doesn't want to supply its own relay list. Purely a
   * convenience — any NostrClient can be constructed with a different list.
   */
  export const DEFAULT_RELAYS: readonly string[] = [
    'wss://nos.lol',
    'wss://nostr.mom',
    'wss://relay.nostr.wirednet.jp',
    'wss://relay.primal.net',
    'wss://nostr.data.haus',
    'wss://relay.ditto.pub',
    'wss://relay.nostr.net',
  ];
  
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
  
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;
  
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
  
  export type RelaySyncStatus = 'synced' | 'partial' | 'failed';
  
  export interface RelayQueryMeta {
    connectedAtStart: number;
    eoseReceived: number;
    retriesUsed: number;
    timedOut: boolean;
  }
  
  export interface RelayQueryResult {
    status: RelaySyncStatus;
    /** The events as the relays sent them, unchecked. */
    events: unknown[];
    /** The relay that delivered each event, in the order of `events`. */
    relays: string[];
    meta: RelayQueryMeta;
  }
  
  /** A handle returned by subscribe(), for ergonomic update/close without re-passing the id. */
  export interface SubscriptionHandle {
    id: string;
    update: (filter: NostrFilter) => void;
    close: () => void;
  }
  
  interface StoredSubscription {
    id: string;
    /** If set, the subscription lives on this one relay only (see queryRelay) instead of on every connected relay. */
    relayUrl?: string;
    filter: NostrFilter;
    /** Receives every event message of this subscription as the relay sent it: unchecked, undeduplicated. */
    onEvent: (event: unknown, relayUrl: string) => void;
    onEose?: () => void;
    onEoseRelay?: (relayUrl: string) => void;
    /** Set for a one-shot query: told when a relay's connection is lost, and never asked again on a new one. */
    onGone?: (relayUrl: string) => void;
  }
  
  export interface WaitReadyOptions {
    /** Stop waiting early once this many relays are connected. */
    expectedRelays?: number;
    /** Consider the connection count "settled" after this many ms without a new connection. */
    settleQuietMs?: number;
    /** Minimum connected relays required to consider readiness successful. */
    minRelaysAfterSettle?: number;
    /** Hard timeout for the wait. */
    timeoutMs?: number;
    /** Poll interval while waiting. */
    pollMs?: number;
  }
  
  export interface WaitReadyResult {
    ok: boolean;
    connected: number;
    relayUrls: string[];
  }
  
  export interface QueryOptions extends WaitReadyOptions {
    subIdPrefix?: string;
    retries?: number;
    retryBackoffMs?: number;
    timeoutMs?: number;
    onEvent?: (event: unknown) => void;
    onMetrics?: (meta: RelayQueryMeta & { status: RelaySyncStatus }) => void;
  }
  
  /** How long to wait for a relay's `OK`; later ones are ignored. */
  export const PUBLISH_CONFIRM_TIMEOUT_MS = 5000;

  /** What happened to a relay's connection: made, never made, lost after it was made, or let go by us. */
  export type RelayLink = 'open' | 'failed' | 'lost' | 'dropped';

  export interface ConfirmOptions {
    timeoutMs?: number;
  }

  /** The outcome of a publish that waited for the relays' `OK` answers. */
  export interface DeliveryResult {
    event: NostrEvent;
    /** At least one relay answered `OK true`. */
    delivered: boolean;
  }

  export interface PublishOptions {
    /** Event kind for a one-off (non-replaceable) publish. */
    kind: number;
    tags?: string[][];
    content?: string;
    /** The exact `created_at` (unix seconds) to sign with: the validated time from `getNow()`. There is no fallback to the device clock. */
    createdAt: number;
  }
  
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
    relays?: string[];
    /** Default kind used by signReplaceable() when not overridden per-call. */
    replaceableKind?: number;
    /** Default kind used by sendEncrypted() when not overridden per-call. */
    encryptedKind?: number;
    /** Optional hook for structured logging; defaults to a no-op. */
    onLog?: (level: 'info' | 'warn', message: string) => void;
  }
  
  /**
   * A generic Nostr relay client.
   *
   * Provides Nostr primitives with no domain-specific logic:
   *   - WebSocket relay connections with exponential-backoff auto-reconnect
   *   - Event creation and signing
   *   - NIP-33 parameterized-replaceable events (NIP-40 expiration friendly)
   *   - One-off event publishing
   *   - Publishing that waits for a relay's `OK`
   *   - Subscriptions with late-relay replay, EOSE tracking, and updates
   *   - Reliable snapshot queries (settle-detection, timeout, retry)
   *   - NIP-44 payload encryption/decryption and encrypted event sending
   */
  export class NostrClient {
    private readonly sk: Uint8Array;
    private readonly pk: string;
    private readonly relays: string[];
    private readonly replaceableKind: number;
    private readonly encryptedKind: number;
    private readonly log: (level: 'info' | 'warn', message: string) => void;
  
    private sockets = new Map<string, WebSocket>();
    private subscriptions = new Map<string, StoredSubscription>();
    private querySeq = 0;
    private conversationKeys = new Map<string, Uint8Array>(); // peer pubkey -> NIP-44 key
    private reconnectAttempts = new Map<string, number>();
    private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** Relays that must not be used: no connection, no reconnect, nothing published to them. */
    private blockedRelays = new Set<string>();
    private relayFaultCallback: ((url: string, reason: string) => void) | null = null;
    private relayCountCallback: ((connected: number, total: number) => void) | null = null;
    private relayConnectCallback: ((url: string) => void) | null = null;
    private relayQueryCounter = 0;
    /** Sends that wait for a relay's `OK`, by event id. A relay that connects meanwhile gets the message too. */
    private pendingAcks = new Map<string, { message: unknown[]; done: (delivered: boolean) => void }>();
    private closed = false;
  
    constructor(secretKey: Uint8Array, options: NostrClientOptions = {}) {
      this.sk = secretKey;
      this.pk = getPublicKey(secretKey);
      this.relays = options.relays ?? [...DEFAULT_RELAYS];
      this.replaceableKind = options.replaceableKind ?? DEFAULT_REPLACEABLE_KIND;
      this.encryptedKind = options.encryptedKind ?? DEFAULT_ENCRYPTED_KIND;
      this.log = options.onLog ?? (() => {});
    }
  
    /** Our Nostr public key (hex). */
    get pubkey(): string {
      return this.pk;
    }
  
    // ─── Connection ────────────────────────────────────────────────────
  
    /** Register a callback fired each time a relay (re)connects — after the stored subscriptions were replayed to it. `null` removes it. */
    onRelayConnect(cb: ((url: string) => void) | null): void {
      this.relayConnectCallback = cb;
    }

    /** Register a callback fired when a relay sent something that cannot come from an honest relay (a message that is not JSON). The caller decides what to do about it. */
    onRelayFault(cb: (url: string, reason: string) => void): void {
      this.relayFaultCallback = cb;
    }

    /**
     * Stops using a relay: closes its connection, cancels its reconnect and
     * keeps it out of every connect and publish until `unblockRelay`.
     */
    blockRelay(url: string): void {
      this.blockedRelays.add(url);

      const timer = this.reconnectTimers.get(url);
      if (timer) clearTimeout(timer);
      this.reconnectTimers.delete(url);
      this.reconnectAttempts.delete(url);

      this.dropSocket(url);
      this.emitRelayCount();
      this.log('warn', `Relay blocked: ${url}`);
    }

    /** Takes a relay back into use and connects to it. */
    unblockRelay(url: string): void {
      if (!this.blockedRelays.delete(url)) return;
      this.log('info', `Relay unblocked: ${url}`);
      this.connectRelay(url);
    }

    /** The relays that are configured and not blocked. */
    getUsableRelayCount(): number {
      return this.relays.filter((url) => !this.blockedRelays.has(url)).length;
    }

    /** Register a callback fired whenever the connected-relay count changes. */
    onRelayCountChange(cb: (connected: number, total: number) => void): void {
      this.relayCountCallback = cb;
      this.emitRelayCount();
    }
  
    /** Number of relays currently connected (readyState OPEN). */
    getConnectedRelayCount(): number {
      let count = 0;
      for (const ws of this.sockets.values()) if (ws.readyState === WebSocket.OPEN) count++;
      return count;
    }
  
    /** URLs of relays currently connected (readyState OPEN). */
    getConnectedRelayUrls(): string[] {
      const urls: string[] = [];
      for (const [url, ws] of this.sockets.entries()) if (ws.readyState === WebSocket.OPEN) urls.push(url);
      return urls;
    }
  
    /** Start connecting to all configured relays in the background (non-blocking). */
    connect(): void {
      for (const url of this.relays) this.connectRelay(url);
    }
  
    /** Relays that wait for their next attempt are tried now; connected and connecting ones are left alone. */
    reconnectNow(): void {
      // A copy: a failed attempt puts its relay back into the map.
      for (const [url, timer] of [...this.reconnectTimers]) {
        clearTimeout(timer);
        this.reconnectTimers.delete(url);
        this.connectRelay(url);
      }
    }
  
    /** Every connection is built anew: after the device was offline or in the background, an open socket may be dead. */
    reconnectAll(): void {
      for (const url of this.relays) {
        const timer = this.reconnectTimers.get(url);
        if (timer) clearTimeout(timer);
        this.reconnectTimers.delete(url);
        this.reconnectAttempts.delete(url);
        this.dropSocket(url);
        this.connectRelay(url);
      }
      this.emitRelayCount();
    }

    /** Lets go of a relay's connection, open or not; nothing it still says is heard. */
    private dropSocket(url: string): void {
      const ws = this.sockets.get(url);
      if (!ws) return;
      this.sockets.delete(url);
      ws.onopen = null;
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
      this.onLink?.(url, 'dropped'); // DIAG
      this.endQueries(url);
    }

    /** The one-shot queries do not wait for a connection that is gone. */
    private endQueries(url: string): void {
      for (const sub of [...this.subscriptions.values()]) sub.onGone?.(url);
    }

    /** Disconnect from all relays and cancel pending reconnections. Clears cached/subscription state. */
    disconnect(): void {
      this.closed = true;
  
      for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
      this.reconnectTimers.clear();
      this.reconnectAttempts.clear();
  
      for (const ws of this.sockets.values()) ws.close();
  
      this.sockets.clear();
      this.subscriptions.clear();
      this.conversationKeys.clear();
      for (const pending of [...this.pendingAcks.values()]) pending.done(false);
      this.log('info', 'Disconnected from all relays');
    }
  
    /**
     * Wait until relay connectivity looks "ready": either the expected relay
     * count is reached, or the connection count has gone quiet (no new
     * connections for settleQuietMs) — whichever comes first, bounded by
     * timeoutMs.
     */
    async waitReady(options: WaitReadyOptions = {}): Promise<WaitReadyResult> {
      const expectedRelays = options.expectedRelays ?? this.relays.length;
      const settleQuietMs = options.settleQuietMs ?? 3000;
      const minRelaysAfterSettle = options.minRelaysAfterSettle ?? 1;
      const timeoutMs = options.timeoutMs ?? 20000;
      const pollMs = options.pollMs ?? 100;
      // Timeouts are plain timers: no clock is read.
      let timedOut = false;
      const giveUp = setTimeout(() => (timedOut = true), timeoutMs);
      let quiet = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      const armQuiet = () => {
        if (quietTimer) clearTimeout(quietTimer);
        quiet = false;
        quietTimer = setTimeout(() => (quiet = true), settleQuietMs);
      };

      let lastCount = this.getConnectedRelayCount();
      if (lastCount > 0) armQuiet();

      try {
        while (!timedOut) {
          const connected = this.getConnectedRelayCount();
          if (connected > lastCount) armQuiet();
          lastCount = connected;

          if (connected >= expectedRelays || quiet) {
            const relayUrls = this.getConnectedRelayUrls();
            return { ok: relayUrls.length >= minRelaysAfterSettle, connected: relayUrls.length, relayUrls };
          }

          await sleep(pollMs);
        }

        const relayUrls = this.getConnectedRelayUrls();
        return { ok: relayUrls.length >= minRelaysAfterSettle, connected: relayUrls.length, relayUrls };
      } finally {
        clearTimeout(giveUp);
        if (quietTimer) clearTimeout(quietTimer);
      }
    }
  
    private connectRelay(url: string): void {
      if (this.closed || this.blockedRelays.has(url)) return;
  
      try {
        const ws = new WebSocket(url);
        // Held from the start, so that one that is still connecting can be dropped too.
        this.sockets.set(url, ws);
        let opened = false;
  
        ws.onopen = () => {
          if (this.closed || this.blockedRelays.has(url)) {
            ws.close();
            return;
          }
          opened = true;
          this.reconnectAttempts.delete(url);
          this.emitRelayCount();
          this.log('info', `Connected to ${url}`);
  
          // What still waits for an `OK` goes to this newly connected relay too.
          for (const pending of this.pendingAcks.values()) this.send(url, ws, pending.message);
  
          // Replay the standing subscriptions (single-relay ones only to their own relay). One-shot queries are not
          // asked again: the same events would arrive twice in one answer.
          for (const sub of this.subscriptions.values()) {
            if (sub.onGone || (sub.relayUrl && sub.relayUrl !== url)) continue;
            this.send(url, ws, ['REQ', sub.id, sub.filter]);
          }

          this.onLink?.(url, 'open'); // DIAG
          this.relayConnectCallback?.(url);
        };
  
        ws.onclose = () => {
          this.sockets.delete(url);
          this.endQueries(url);
          this.onLink?.(url, opened ? 'lost' : 'failed'); // DIAG
          this.emitRelayCount();
          this.scheduleReconnect(url);
        };
  
        ws.onerror = () => {};
  
        ws.onmessage = (msg) => this.handleMessage(msg.data as string, url);
      } catch {
        this.scheduleReconnect(url);
      }
    }
  
    /** Exponential-backoff reconnect: 1s -> 2s -> 4s -> ... -> 30s (capped). */
    private scheduleReconnect(url: string): void {
      if (this.closed || this.blockedRelays.has(url)) return;
  
      const attempt = this.reconnectAttempts.get(url) ?? 0;
      const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, attempt), RECONNECT_MAX_MS);
      this.reconnectAttempts.set(url, attempt + 1);
  
      const existing = this.reconnectTimers.get(url);
      if (existing) clearTimeout(existing);
  
      this.reconnectTimers.set(
        url,
        setTimeout(() => {
          this.reconnectTimers.delete(url);
          if (!this.closed) {
            this.log('info', `Reconnecting to ${url} (attempt ${attempt + 1}, delay ${delay}ms)`);
            this.connectRelay(url);
          }
        }, delay),
      );
    }
  
    private emitRelayCount(): void {
      if (!this.relayCountCallback) return;
      this.relayCountCallback(this.getConnectedRelayCount(), this.relays.length);
    }
  
    /** DIAG: every change of a relay's connection. */
    onLink?: (relayUrl: string, link: RelayLink) => void;

    /** DIAG: sees every message sent to a relay. */
    onSend?: (relayUrl: string, message: unknown[]) => void;

    /** DIAG: sees every message a relay sends. */
    onFrame?: (relayUrl: string, data: unknown[]) => void;

    // ─── Message handling ──────────────────────────────────────────────

    private handleMessage(raw: string, relayUrl: string): void {
      if (this.blockedRelays.has(relayUrl)) return;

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
        if (data[0] === 'EVENT' && typeof data[1] === 'string' && data[2] !== undefined) {
          // Handed on as it came: no verification, no deduplication, no special case for our own pubkey.
          this.subscriptions.get(data[1])?.onEvent(data[2], relayUrl);
        } else if (data[0] === 'EOSE' && data[1]) {
          const sub = this.subscriptions.get(data[1] as string);
          sub?.onEoseRelay?.(relayUrl);
          sub?.onEose?.();
        } else if (data[0] === 'OK' && typeof data[1] === 'string') {
          // A relay's answer to an event we sent: only `true` counts.
          if (data[2] === true) this.pendingAcks.get(data[1])?.done(true);
        }
      } catch {
        // A handler failed; that is not the relay's doing.
      }
    }

    // ─── Publishing ─────────────────────────────────────────────────────
  
    /** The one place where something is sent to a relay. */
    private send(url: string, ws: WebSocket, message: unknown[]): void {
      ws.send(JSON.stringify(message));
      this.onSend?.(url, message); // DIAG
    }

    /** Broadcast a signed event message to all connected relays. */
    private broadcast(message: unknown[]): void {
      for (const [url, ws] of this.sockets) {
        if (ws.readyState === WebSocket.OPEN) this.send(url, ws, message);
      }
    }
  
    /**
     * Sign and publish a one-off (non-replaceable) event, without waiting for
     * an answer.
     */
    publish(input: PublishOptions): NostrEvent {
      const template: EventTemplate = {
        kind: input.kind,
        created_at: input.createdAt,
        tags: input.tags ?? [],
        content: input.content ?? '',
      };
      const event = finalizeEvent(template, this.sk);
      this.broadcast(['EVENT', event]);
      return event;
    }

    /** Signs a NIP-33 parameterized-replaceable event (identified by its `d` tag), without sending it. */
    signReplaceable(input: ReplaceableEventInput): NostrEvent {
      const template: EventTemplate = {
        kind: input.kind ?? this.replaceableKind,
        created_at: input.createdAt,
        tags: [['d', input.dTag], ...(input.tags ?? [])],
        content: input.content,
      };
      return finalizeEvent(template, this.sk);
    }

    /**
     * Sends a signed event and waits for a relay's `OK`: true as soon as one
     * relay said `OK true`. A relay that connects while we wait gets the event
     * too. Afterwards the event is not held any more.
     */
    sendConfirmed(event: NostrEvent, options: ConfirmOptions = {}): Promise<boolean> {
      const message = ['EVENT', event];
      return new Promise((resolve) => {
        const pending = {
          message,
          done: (delivered: boolean) => {
            clearTimeout(timer);
            if (this.pendingAcks.get(event.id) === pending) this.pendingAcks.delete(event.id);
            resolve(delivered);
          },
        };
        const timer = setTimeout(() => pending.done(false), options.timeoutMs ?? PUBLISH_CONFIRM_TIMEOUT_MS);

        // Registered BEFORE sending, so no answer can slip by.
        this.pendingAcks.set(event.id, pending);
        this.broadcast(message);
      });
    }

    /** `signReplaceable`, then `sendConfirmed`. */
    async publishReplaceableConfirmed(input: ReplaceableEventInput, options: ConfirmOptions = {}): Promise<DeliveryResult> {
      const event = this.signReplaceable(input);
      const delivered = await this.sendConfirmed(event, options);
      this.log('info', `Replaceable event (kind=${event.kind}, d=${input.dTag}) ${delivered ? 'confirmed' : 'not confirmed'}`);
      return { event, delivered };
    }
  
    // ─── Subscriptions ──────────────────────────────────────────────────
  
    /**
     * Subscribe to events matching a filter. Stored and replayed to
     * late-connecting relays. onEose fires per relay (onEoseRelay) and once
     * overall (onEose) — useful for detecting when stored-event backfill is
     * complete. Returns a handle for convenient update/close.
     */
    subscribe(
      id: string,
      filter: NostrFilter,
      onEvent: (event: unknown, relayUrl: string) => void,
      onEose?: () => void,
      onEoseRelay?: (relayUrl: string) => void,
      relayUrl?: string,
      onGone?: (relayUrl: string) => void,
    ): SubscriptionHandle {
      this.subscriptions.set(id, { id, relayUrl, filter, onEvent, onEose, onEoseRelay, onGone });
  
      for (const [url, ws] of this.sockets) {
        if (relayUrl && relayUrl !== url) continue;
        if (ws.readyState === WebSocket.OPEN) this.send(url, ws, ['REQ', id, filter]);
      }
  
      return {
        id,
        update: (nextFilter: NostrFilter) => this.updateSubscription(id, nextFilter),
        close: () => this.unsubscribe(id),
      };
    }
  
    /** Remove a subscription and send CLOSE to all connected relays. */
    unsubscribe(id: string): void {
      const sub = this.subscriptions.get(id);
      this.subscriptions.delete(id);
      for (const [url, ws] of this.sockets) {
        if (sub?.relayUrl && sub.relayUrl !== url) continue;
        if (ws.readyState === WebSocket.OPEN) this.send(url, ws, ['CLOSE', id]);
      }
    }
  
    /**
     * Update an existing subscription with a new filter (same id, same
     * callbacks). Sends CLOSE then REQ with the new filter to all connected
     * relays — e.g. to expand a query's scope without tearing the subscription down.
     */
    updateSubscription(id: string, newFilter: NostrFilter): void {
      const sub = this.subscriptions.get(id);
      if (!sub) return;
      sub.filter = newFilter;
      for (const [url, ws] of this.sockets) {
        if (sub.relayUrl && sub.relayUrl !== url) continue;
        if (ws.readyState === WebSocket.OPEN) {
          this.send(url, ws, ['CLOSE', id]);
          this.send(url, ws, ['REQ', id, newFilter]);
        }
      }
    }
  
    // ─── Reliable snapshot queries ──────────────────────────────────────
  
    /**
     * Run a one-shot snapshot query: waits for relay readiness, subscribes,
     * collects events until every connected relay has sent EOSE (or a
     * timeout is hit), then closes the subscription. Retries on failure.
     *
     * This is the generic mechanism behind "give me all matching events
     * right now" — the caller decides what the filter and events mean.
     */
    async query(filter: NostrFilter, options: QueryOptions = {}): Promise<RelayQueryResult> {
      const timeoutMs = options.timeoutMs ?? 20000;
      const retries = options.retries ?? 2;
      const retryBackoffMs = options.retryBackoffMs ?? 500;
      const subIdPrefix = options.subIdPrefix ?? 'query';
  
      let last: RelayQueryResult | null = null;
  
      for (let attempt = 0; attempt <= retries; attempt++) {
        const ready = await this.waitReady(options);
  
        if (!ready.ok || ready.relayUrls.length === 0) {
          last = {
            status: 'failed',
            events: [],
            relays: [],
            meta: { connectedAtStart: ready.connected, eoseReceived: 0, retriesUsed: attempt, timedOut: true },
          };
        } else {
          const result = await this.runSingleQuery(filter, subIdPrefix, ready.relayUrls, timeoutMs, options.onEvent);
          result.meta.retriesUsed = attempt;
          last = result;
          options.onMetrics?.({ ...result.meta, status: result.status });
          if (result.status !== 'failed') return result;
        }
  
        if (attempt < retries) await sleep(retryBackoffMs * (attempt + 1));
      }
  
      const fallback: RelayQueryResult = last ?? {
        status: 'failed',
        events: [],
        relays: [],
        meta: { connectedAtStart: 0, eoseReceived: 0, retriesUsed: retries, timedOut: true },
      };
      options.onMetrics?.({ ...fallback.meta, status: fallback.status });
      return fallback;
    }
  
    private runSingleQuery(
      filter: NostrFilter,
      subIdPrefix: string,
      connectedRelayUrls: string[],
      timeoutMs: number,
      onEvent?: (event: unknown) => void,
    ): Promise<RelayQueryResult> {
      const events: unknown[] = [];
      const relays: string[] = [];
      const expected = new Set(connectedRelayUrls);
      /** Those still to answer: neither done nor gone. */
      const open = new Set(connectedRelayUrls);
      const seenEose = new Set<string>();
      const subId = `${subIdPrefix}-${++this.querySeq}`;
  
      return new Promise((resolve) => {
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const finish = (timedOut: boolean) => {
          if (settled) return;
          settled = true;
          this.unsubscribe(subId);
  
          if (expected.size === 0) {
            resolve({
              status: 'failed',
              events,
              relays,
              meta: { connectedAtStart: 0, eoseReceived: 0, retriesUsed: 0, timedOut },
            });
            return;
          }
  
          const allEose = seenEose.size >= expected.size;
          const hasSomeEose = seenEose.size > 0;
          const status: RelaySyncStatus = allEose ? 'synced' : hasSomeEose ? 'partial' : 'failed';
          resolve({
            status,
            events,
            relays,
            meta: { connectedAtStart: expected.size, eoseReceived: seenEose.size, retriesUsed: 0, timedOut },
          });
        };
  
        const answered = (relayUrl: string) => {
          if (!open.delete(relayUrl) || open.size > 0) return;
          clearTimeout(timeout);
          finish(false);
        };
  
        this.subscribe(
          subId,
          filter,
          (event, relayUrl) => {
            events.push(event);
            relays.push(relayUrl);
            onEvent?.(event);
          },
          () => {},
          (relayUrl) => {
            if (expected.has(relayUrl)) seenEose.add(relayUrl);
            answered(relayUrl);
          },
          undefined,
          answered,
        );

        // The wait starts once the request is sent: whoever times it from the send is done first.
        timeout = setTimeout(() => finish(true), timeoutMs);
      });
    }
  
    /**
     * One-shot snapshot query against exactly one relay. `complete` is true
     * only if that relay answered with EOSE; a relay that is not connected,
     * stalls past the timeout, or drops mid-query yields `complete: false`
     * (with whatever events arrived until then). There is no in-between: a
     * caller walking a relay page by page knows for certain whether this
     * relay delivered everything it was asked for.
     */
    queryRelay(
      url: string,
      filter: NostrFilter,
      options: { timeoutMs?: number } = {},
    ): Promise<{ complete: boolean; events: unknown[] }> {
      const events: unknown[] = [];
      const ws = this.sockets.get(url);

      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.resolve({ complete: false, events });
      }

      const subId = `relayq-${++this.relayQueryCounter}`;

      return new Promise((resolve) => {
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;

        const finish = (complete: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          this.unsubscribe(subId);
          resolve({ complete, events });
        };

        this.subscribe(
          subId,
          filter,
          (event) => {
            events.push(event);
          },
          undefined,
          (relayUrl) => {
            if (relayUrl === url) finish(true);
          },
          url,
          (relayUrl) => {
            if (relayUrl === url) finish(false);
          },
        );

        // As in query(): the wait starts once the request is sent.
        timeout = setTimeout(() => finish(false), options.timeoutMs ?? 20000);
      });
    }

    // ─── NIP-44 encryption / encrypted events ──────────────────────────
  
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
  
    /**
     * Sign, NIP-44 encrypt, and publish a payload string to a specific
     * pubkey. `tags` are additional plaintext tags (e.g. NIP-40 expiration);
     * `p` is always added automatically per NIP-44 convention.
     */
    sendEncrypted(toPubkey: string, plaintext: string, createdAt: number, tags: string[][] = [], kind?: number): NostrEvent {
      const event = this.signEncrypted(toPubkey, plaintext, createdAt, tags, kind);
      this.broadcast(['EVENT', event]);
      this.log('info', `Encrypted event sent to ${toPubkey.slice(0, 8)}`);
      return event;
    }

    private signEncrypted(toPubkey: string, plaintext: string, createdAt: number, tags: string[][], kind?: number): NostrEvent {
      const template: EventTemplate = {
        kind: kind ?? this.encryptedKind,
        created_at: createdAt,
        tags: [['p', toPubkey], ...tags],
        content: this.encrypt(toPubkey, plaintext),
      };
      return finalizeEvent(template, this.sk);
    }

    /** `sendEncrypted`, then waits for a relay's `OK` (see `sendConfirmed`). */
    async sendEncryptedConfirmed(
      toPubkey: string,
      plaintext: string,
      createdAt: number,
      tags: string[][] = [],
      kind?: number,
      options: ConfirmOptions = {},
    ): Promise<DeliveryResult> {
      const event = this.signEncrypted(toPubkey, plaintext, createdAt, tags, kind);
      const delivered = await this.sendConfirmed(event, options);
      this.log('info', `Encrypted event to ${toPubkey.slice(0, 8)} ${delivered ? 'confirmed' : 'not confirmed'}`);
      return { event, delivered };
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════
  // Internal utilities
  // ═══════════════════════════════════════════════════════════════════════
  
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }