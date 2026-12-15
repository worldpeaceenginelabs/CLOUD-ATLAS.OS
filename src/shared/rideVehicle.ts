/**
 * rideVehicle.ts — What a driver's vehicle is recognized by. It is typed once
 * per vehicle and kept on this device only: the menu writes it, the ride reads
 * it for the matched rider. It is never part of an offer.
 */

export interface VehicleCard {
  plate: string;
  color: string;
  model: string;
}

/** The longest text of each field. */
export const VEHICLE_CARD_MAX: Record<keyof VehicleCard, number> = { plate: 16, color: 20, model: 30 };

const key = (vehicle: string) => `live.vehicle.card.${vehicle}`;

export function readVehicleCard(vehicle: string): VehicleCard {
  let saved: Partial<VehicleCard> = {};
  try {
    saved = JSON.parse(localStorage.getItem(key(vehicle)) ?? '{}') ?? {};
  } catch {
    // Without storage it is asked again next time.
  }
  const text = (field: keyof VehicleCard) => String(saved[field] ?? '').slice(0, VEHICLE_CARD_MAX[field]);
  return { plate: text('plate'), color: text('color'), model: text('model') };
}

export function saveVehicleCard(vehicle: string, card: VehicleCard): void {
  try {
    localStorage.setItem(key(vehicle), JSON.stringify(card));
  } catch {
    // Without storage it is asked again next time.
  }
}
