/**
 * deviceStore.ts — What this device remembers: hints and tours already seen,
 * choices made, small progress. It is loaded from IndexedDB once at the start
 * (loadDeviceMemos) and kept in appStore.device, so that everything reads it
 * at once: a click handler cannot wait for a database. Writing (remember)
 * updates appStore.device first and then the database, in order.
 */

import type { VehicleDetails } from '../hexmenu/domains';
import { appStore } from './appStore';
import { getDb, STORE_DEVICE, type DeviceRecord } from './appDb';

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
