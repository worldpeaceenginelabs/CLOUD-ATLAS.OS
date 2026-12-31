/**
 * deviceStore.ts — What this device remembers: hints and tours already seen,
 * choices made, small progress. It is loaded from IndexedDB once at the start
 * (loadDeviceMemos) and kept in appStore.device, so that everything reads it
 * at once: a click handler cannot wait for a database. Writing (remember)
 * updates appStore.device first and then the database, in order.
 *
 * Also here: what a window does that has to remember something on the way
 * (tours, the Operator Agreement) and the questions of the first start,
 * which are about the key this device keeps.
 */

import type { VehicleDetails } from '../hexmenu/domains';
import { appStore, closeTour, replayHeldHex, setFirstStart, setFirstStartError } from './appStore';
import { getDb, STORE_DEVICE, type DeviceRecord } from './appDb';
import { firstStartStep, getKeypair, restoreKey } from './keyManager';

/** Every memo, with the type of its value. */
export interface DeviceMemos {
  onboardingDone: boolean;
  missionsUnlocked: boolean;
  operatorAccepted: boolean;
  mapsGuideSeen: boolean;
  tourMission1: boolean;
  tourMission2: boolean;
  tourEntityOwner: boolean;
  tourEntityVisitor: boolean;
  /** The driver's chosen vehicle (its id). */
  vehicle: string;
  /** Mission 1: the stars earned and when the last share was made (ms). */
  mission1: { stars: number; lastShareAt: number };
  /** Start of the last mission sync that every asked relay answered (unix seconds). */
  missionsSyncedAt: number;
  /** The relays that confirmed an own listing or mission (by its record id): a deletion goes to them as well. */
  [confirmed: `confirmed.${string}`]: { uid: string; urls: string[] };
  /** Plate and color the driver gave for one vehicle. */
  [vehicleDetails: `vehicleDetails.${string}`]: VehicleDetails;
}

/** The memos whose value is just "yes". */
export type DeviceFlag = {
  [K in keyof DeviceMemos]: DeviceMemos[K] extends boolean ? K : never;
}[keyof DeviceMemos];

let chain: Promise<void> = Promise.resolve();

/** Reads all memos into appStore.device. Memos that cannot be read count as not there: the hints simply come again. */
export async function loadDeviceMemos(): Promise<void> {
  try {
    const db = await getDb();
    const rows = await db.getAll<DeviceRecord>(STORE_DEVICE);
    const device: Record<string, unknown> = {};
    for (const row of rows) device[row.key] = row.value;
    appStore.update((s) => ({ ...s, device: device as Partial<DeviceMemos> }));
  } catch (error) {
    console.warn('[deviceStore] Could not load what this device remembers:', error);
  }
}

export function recall<K extends keyof DeviceMemos>(key: K): DeviceMemos[K] | undefined {
  return appStore.get().device[key] as DeviceMemos[K] | undefined;
}

export function isSet(flag: DeviceFlag): boolean {
  return recall(flag) === true;
}

export function remember<K extends keyof DeviceMemos>(key: K, value: DeviceMemos[K]): void {
  appStore.update((s) => ({ ...s, device: { ...s.device, [key]: value } }));
  chain = chain
    .then(async () => {
      const db = await getDb();
      await db.set<DeviceRecord>(STORE_DEVICE, { key, value });
    })
    .catch((error) => console.warn(`[deviceStore] Could not save "${key}":`, error));
}

/** What this device remembers for one vehicle: null if nothing. */
export function readVehicleDetails(vehicleId: string): VehicleDetails | null {
  const kept = recall(`vehicleDetails.${vehicleId}`);
  return kept ? { plate: String(kept.plate ?? ''), color: String(kept.color ?? '') } : null;
}

export function saveVehicleDetails(vehicleId: string, details: VehicleDetails): void {
  remember(`vehicleDetails.${vehicleId}`, details);
}

/** The relays known to hold this entry. */
export function confirmedRelays(id: string, uid: string): string[] {
  const kept = recall(`confirmed.${id}`);
  return kept?.uid === uid ? kept.urls : [];
}

/** A relay confirmed this entry. Another one on the same slot takes over the memo. */
export function noteConfirmedRelay(id: string, uid: string, url: string): void {
  const urls = confirmedRelays(id, uid);
  if (!urls.includes(url)) remember(`confirmed.${id}`, { uid, urls: [...urls, url] });
}

/** A tour is over: if it was seen to the end (the first-run tour: "Let's go" or "Skip"), the device remembers that. */
export function finishTour(completed: boolean): void {
  const flag = appStore.get().tour?.flag;
  if (completed && flag) remember(flag, true);
  closeTour();
}

/** "Accept" of the Operator Agreement: the device remembers it, and the hex that was held back is tapped again. */
export function acceptOperatorAgreement(): void {
  remember('operatorAccepted', true);
  replayHeldHex();
}

// ─── The first start in an app shell (before the splash) ─────────────

/** What to ask is decided by keyManager.ts: a key to choose, or nothing. The app (and with it the Orchestrator, which would create a key) starts only after the splash. */
export async function checkFirstStart(): Promise<void> {
  setFirstStart(await firstStartStep());
}

/** Creates the key, then asks the person to back it up. If the key cannot be saved, the question stays and says why. */
export async function startFresh(): Promise<void> {
  try {
    await getKeypair();
    setFirstStart('backup');
  } catch (error) {
    console.warn('[firstStart] Could not create the key:', error);
    setFirstStartError('failed');
  }
}

/** The key the person brought: if it is not usable, the question stays and says why. */
export async function useOwnKey(input: string): Promise<void> {
  const outcome = await restoreKey(input);
  if (outcome === 'ok') setFirstStart(null);
  else setFirstStartError(outcome);
}
