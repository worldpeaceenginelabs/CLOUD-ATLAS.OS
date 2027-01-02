// The price of a LIVE ride: the fixed prices per country, and what the rider's price field stands for. The app only
// suggests and passes on a price; it is paid between the two.

import { writable } from 'svelte/store';
import { reverse } from '../services/nominatimService';

/** [minimum price, the kilometers it covers, price of every further kilometer] */
export type Tariff = [base: number, upToKm: number, perKm: number];
export type PriceMode = 'own' | 'fixed';

/** Where a price that does not fit is reported. */
export const PRICE_REPORT_URL = 'https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/discussions/categories/live-prices';

/**
 * Every country with its currency, and the fixed price where there is one: only prices checked against what is charged
 * there. The prices are per kilometre of road.
 */
export const PRICES: Readonly<Record<string, { currency: string; motorbike?: Tariff; car?: Tariff }>> = {
  AD: { currency: 'EUR' },
  AE: { currency: 'AED', car: [13.5, 2, 2.26] },
  AF: { currency: 'AFN' },
  AG: { currency: 'XCD' },
  AI: { currency: 'XCD' },
  AL: { currency: 'ALL' },
  AM: { currency: 'AMD' },
  AO: { currency: 'AOA' },
  AR: { currency: 'ARS' },
  AS: { currency: 'USD' },
  AT: { currency: 'EUR', car: [6.64, 2, 1.42] },
  AU: { currency: 'AUD', car: [11, 2.5, 3.2] },
  AW: { currency: 'AWG' },
  AX: { currency: 'EUR' },
  AZ: { currency: 'AZN' },
  BA: { currency: 'BAM' },
  BB: { currency: 'BBD' },
  BD: { currency: 'BDT', motorbike: [57, 2, 13.5], car: [85, 2, 34] },
  BE: { currency: 'EUR' },
  BF: { currency: 'XOF' },
  BG: { currency: 'EUR' },
  BH: { currency: 'BHD' },
  BI: { currency: 'BIF' },
  BJ: { currency: 'XOF' },
  BL: { currency: 'EUR' },
  BM: { currency: 'BMD' },
  BN: { currency: 'BND' },
  BO: { currency: 'BOB' },
  BQ: { currency: 'USD' },
  BR: { currency: 'BRL' },
  BS: { currency: 'BSD' },
  BT: { currency: 'BTN' },
  BV: { currency: 'NOK' },
  BW: { currency: 'BWP' },
  BY: { currency: 'BYN' },
  BZ: { currency: 'BZD' },
  CA: { currency: 'CAD' },
  CC: { currency: 'AUD' },
  CD: { currency: 'CDF' },
  CF: { currency: 'XAF' },
  CG: { currency: 'XAF' },
  CH: { currency: 'CHF', car: [8.4, 2, 2.7] },
  CI: { currency: 'XOF' },
  CK: { currency: 'NZD' },
  CL: { currency: 'CLP' },
  CM: { currency: 'XAF' },
  CN: { currency: 'CNY' },
  CO: { currency: 'COP' },
  CR: { currency: 'CRC' },
  CU: { currency: 'CUP' },
  CV: { currency: 'CVE' },
  CW: { currency: 'XCG' },
  CX: { currency: 'AUD' },
  CY: { currency: 'EUR' },
  CZ: { currency: 'CZK' },
  DE: { currency: 'EUR', car: [7.35, 2, 2.3] },
  DJ: { currency: 'DJF' },
  DK: { currency: 'DKK' },
  DM: { currency: 'XCD' },
  DO: { currency: 'DOP' },
  DZ: { currency: 'DZD' },
  EC: { currency: 'USD' },
  EE: { currency: 'EUR' },
  EG: { currency: 'EGP' },
  EH: { currency: 'MAD' },
  ER: { currency: 'ERN' },
  ES: { currency: 'EUR', car: [8, 2, 1.25] },
  ET: { currency: 'ETB' },
  FI: { currency: 'EUR' },
  FJ: { currency: 'FJD' },
  FK: { currency: 'FKP' },
  FM: { currency: 'USD' },
  FO: { currency: 'DKK' },
  FR: { currency: 'EUR', car: [8, 2.7, 1.3] },
  GA: { currency: 'XAF' },
  GB: { currency: 'GBP', car: [4.96, 2, 1.23] },
  GD: { currency: 'XCD' },
  GE: { currency: 'GEL' },
  GF: { currency: 'EUR' },
  GG: { currency: 'GBP' },
  GH: { currency: 'GHS' },
  GI: { currency: 'GIP' },
  GL: { currency: 'DKK' },
  GM: { currency: 'GMD' },
  GN: { currency: 'GNF' },
  GP: { currency: 'EUR' },
  GQ: { currency: 'XAF' },
  GR: { currency: 'EUR' },
  GS: { currency: 'GBP' },
  GT: { currency: 'GTQ' },
  GU: { currency: 'USD' },
  GW: { currency: 'XOF' },
  GY: { currency: 'GYD' },
  HK: { currency: 'HKD' },
  HM: { currency: 'AUD' },
  HN: { currency: 'HNL' },
  HR: { currency: 'EUR' },
  HT: { currency: 'HTG' },
  HU: { currency: 'HUF' },
  ID: { currency: 'IDR', motorbike: [10100, 4, 2525], car: [19000, 4, 4750] },
  IE: { currency: 'EUR' },
  IL: { currency: 'ILS' },
  IM: { currency: 'GBP' },
  IN: { currency: 'INR', motorbike: [20.1, 2, 10.27], car: [45.4, 2, 22.72] },
  IO: { currency: 'USD' },
  IQ: { currency: 'IQD' },
  IR: { currency: 'IRR' },
  IS: { currency: 'ISK' },
  IT: { currency: 'EUR' },
  JE: { currency: 'GBP' },
  JM: { currency: 'JMD' },
  JO: { currency: 'JOD' },
  JP: { currency: 'JPY', car: [1000, 2, 431] },
  KE: { currency: 'KES' },
  KG: { currency: 'KGS' },
  KH: { currency: 'KHR' },
  KI: { currency: 'AUD' },
  KM: { currency: 'KMF' },
  KN: { currency: 'XCD' },
  KP: { currency: 'KPW' },
  KR: { currency: 'KRW', car: [5100, 2, 763] },
  KW: { currency: 'KWD' },
  KY: { currency: 'KYD' },
  KZ: { currency: 'KZT' },
  LA: { currency: 'LAK' },
  LB: { currency: 'LBP' },
  LC: { currency: 'XCD' },
  LI: { currency: 'CHF' },
  LK: { currency: 'LKR' },
  LR: { currency: 'USD' },
  LS: { currency: 'LSL' },
  LT: { currency: 'EUR' },
  LU: { currency: 'EUR' },
  LV: { currency: 'EUR' },
  LY: { currency: 'LYD' },
  MA: { currency: 'MAD' },
  MC: { currency: 'EUR' },
  MD: { currency: 'MDL' },
  ME: { currency: 'EUR' },
  MF: { currency: 'EUR' },
  MG: { currency: 'MGA' },
  MH: { currency: 'USD' },
  MK: { currency: 'MKD' },
  ML: { currency: 'XOF' },
  MM: { currency: 'MMK' },
  MN: { currency: 'MNT' },
  MO: { currency: 'MOP' },
  MP: { currency: 'USD' },
  MQ: { currency: 'EUR' },
  MR: { currency: 'MRU' },
  MS: { currency: 'XCD' },
  MT: { currency: 'EUR' },
  MU: { currency: 'MUR' },
  MV: { currency: 'MVR' },
  MW: { currency: 'MWK' },
  MX: { currency: 'MXN', car: [35, 3.1, 8.97] },
  MY: { currency: 'MYR' },
  MZ: { currency: 'MZN' },
  NA: { currency: 'NAD' },
  NC: { currency: 'XPF' },
  NE: { currency: 'XOF' },
  NF: { currency: 'AUD' },
  NG: { currency: 'NGN' },
  NI: { currency: 'NIO' },
  NL: { currency: 'EUR' },
  NO: { currency: 'NOK' },
  NP: { currency: 'NPR' },
  NR: { currency: 'AUD' },
  NU: { currency: 'NZD' },
  NZ: { currency: 'NZD' },
  OM: { currency: 'OMR' },
  PA: { currency: 'PAB' },
  PE: { currency: 'PEN' },
  PF: { currency: 'XPF' },
  PG: { currency: 'PGK' },
  PH: { currency: 'PHP', motorbike: [50, 2, 10], car: [99.5, 2, 21] },
  PK: { currency: 'PKR' },
  PL: { currency: 'PLN', car: [9.9, 2, 2.5] },
  PM: { currency: 'EUR' },
  PN: { currency: 'NZD' },
  PR: { currency: 'USD' },
  PS: { currency: 'ILS' },
  PT: { currency: 'EUR' },
  PW: { currency: 'USD' },
  PY: { currency: 'PYG' },
  QA: { currency: 'QAR' },
  RE: { currency: 'EUR' },
  RO: { currency: 'RON' },
  RS: { currency: 'RSD' },
  RU: { currency: 'RUB' },
  RW: { currency: 'RWF' },
  SA: { currency: 'SAR' },
  SB: { currency: 'SBD' },
  SC: { currency: 'SCR' },
  SD: { currency: 'SDG' },
  SE: { currency: 'SEK' },
  SG: { currency: 'SGD' },
  SH: { currency: 'SHP' },
  SI: { currency: 'EUR' },
  SJ: { currency: 'NOK' },
  SK: { currency: 'EUR' },
  SL: { currency: 'SLE' },
  SM: { currency: 'EUR' },
  SN: { currency: 'XOF' },
  SO: { currency: 'USD' },
  SR: { currency: 'SRD' },
  SS: { currency: 'SSP' },
  ST: { currency: 'STN' },
  SV: { currency: 'USD' },
  SX: { currency: 'XCG' },
  SY: { currency: 'SYP' },
  SZ: { currency: 'SZL' },
  TC: { currency: 'USD' },
  TD: { currency: 'XAF' },
  TF: { currency: 'EUR' },
  TG: { currency: 'XOF' },
  TH: { currency: 'THB', motorbike: [25, 2, 5], car: [74.5, 2, 14] },
  TJ: { currency: 'TJS' },
  TK: { currency: 'NZD' },
  TL: { currency: 'USD' },
  TM: { currency: 'TMT' },
  TN: { currency: 'TND' },
  TO: { currency: 'TOP' },
  TR: { currency: 'TRY', car: [230, 3.3, 47.92] },
  TT: { currency: 'TTD' },
  TV: { currency: 'AUD' },
  TW: { currency: 'TWD' },
  TZ: { currency: 'TZS' },
  UA: { currency: 'UAH' },
  UG: { currency: 'UGX' },
  UM: { currency: 'USD' },
  US: { currency: 'USD', car: [7.33, 2, 1.56] },
  UY: { currency: 'UYU' },
  UZ: { currency: 'UZS' },
  VA: { currency: 'EUR' },
  VC: { currency: 'XCD' },
  VE: { currency: 'VES' },
  VG: { currency: 'USD' },
  VI: { currency: 'USD' },
  VN: { currency: 'VND', motorbike: [18000, 2, 4300], car: [30000, 2, 15000] },
  VU: { currency: 'VUV' },
  WF: { currency: 'XPF' },
  WS: { currency: 'WST' },
  XK: { currency: 'EUR' },
  YE: { currency: 'YER' },
  YT: { currency: 'EUR' },
  ZA: { currency: 'ZAR' },
  ZM: { currency: 'ZMW' },
  ZW: { currency: 'ZWG' },
};

export const PRICE_CURRENCIES: ReadonlySet<string> = new Set(Object.values(PRICES).map((p) => p.currency));

export const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Large amounts in whole units, small ones to the cent. */
const rounded = (amount: number): number => (amount >= 100 ? Math.round(amount) : Math.round(amount * 100) / 100);

/** How much longer the road is than the straight line from pickup to drop-off. */
const ROAD_PER_STRAIGHT = 1.3;

/** The fixed price of a ride of this length; null where the country has none for this vehicle. */
export function fixedPrice(country: string, vehicle: string, meters: number): number | null {
  const tariff = PRICES[country]?.[vehicle as 'motorbike' | 'car'];
  if (!tariff) return null;
  const [base, upToKm, perKm] = tariff;
  return rounded(base + Math.max(0, meters / 1000 - upToKm) * perKm);
}

/**
 * A typed price. "27,000" and "27.000" are twenty-seven thousand, "12,50" and "12.50" are twelve and a half; where the
 * currency has three decimals, "1.500" is one and a half. null: not a price.
 */
export function parsePrice(text: string, currency: string): number | null {
  const typed = text.replace(/\s/g, '');
  const threeDecimals = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 3;
  const grouped = /^[1-9]\d{0,2}(([.,])\d{3})(\2\d{3})*(?:(?!\2)[.,]\d{1,2})?$/.exec(typed);
  let plain: string | null = null;
  if (grouped && !(threeDecimals && /^\d+[.,]\d{3}$/.test(typed))) {
    plain = typed.split(grouped[2]).join('').replace(',', '.');
  } else if ((threeDecimals ? /^\d+([.,]\d{1,3})?$/ : /^\d+([.,]\d{1,2})?$/).test(typed)) {
    plain = typed.replace(',', '.');
  }
  const price = plain === null ? NaN : Number(plain);
  return isPrice(price) ? price : null;
}

/** "27,000 VND", "12.50 EUR" */
export function priceLabel(price: number, currency: string): string {
  const amount = price.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(price) ? 0 : 2, maximumFractionDigits: 3 });
  return `${amount} ${currency}`;
}

// ─── the country of the pickup ─────────────────────────────────────────

/** 'none': there is no pickup yet. 'unknown': it could not be looked up, or it lies in no country. */
export type PickupCountry = { state: 'none' | 'looking' | 'unknown' } | { state: 'found'; code: string };

/** The code the price list knows. Hong Kong and Macau may be given as part of China. */
export function countryCodeOf(address: { country_code?: string; 'ISO3166-2-lvl3'?: string } | undefined): string | null {
  const region = address?.['ISO3166-2-lvl3'];
  if (region === 'CN-HK' || region === 'CN-MO') return region.slice(3);
  return address?.country_code?.toUpperCase() ?? null;
}

/** Looks up the country of the pickup. Asking again for the same place looks again only after a failed attempt. */
export function pickupCountry(lookUp: typeof reverse = reverse) {
  const country = writable<PickupCountry>({ state: 'none' });
  let asked = '';
  let failed = false;

  async function ask(pickup: { latitude: number; longitude: number } | null) {
    const place = pickup ? `${pickup.latitude},${pickup.longitude}` : '';
    if (place === asked && !failed) return;
    asked = place;
    failed = false;
    if (!pickup) {
      country.set({ state: 'none' });
      return;
    }
    country.set({ state: 'looking' });
    const code = countryCodeOf((await lookUp(pickup.latitude, pickup.longitude))?.address);
    // The pickup has changed meanwhile: this answer is not wanted any more.
    if (place !== asked) return;
    failed = code === null;
    country.set(code === null ? { state: 'unknown' } : { state: 'found', code });
  }

  return { subscribe: country.subscribe, ask };
}

// ─── the price field ───────────────────────────────────────────────────

export interface RideQuote {
  mode: PriceMode;
  /** null while the country of the pickup is not known. */
  currency: string | null;
  price: number | null;
  /** Why there is no price, in the words the form shows. */
  problem: string | null;
}

/** What the price field stands for. `meters`: the length of the chosen route, null without one. */
export function rideQuote(values: Record<string, unknown>, meters: number | null, country: PickupCountry): RideQuote {
  const mode: PriceMode = values.priceMode === 'fixed' ? 'fixed' : 'own';
  const without = (problem: string): RideQuote => ({ mode, currency: null, price: null, problem });

  if (meters === null || country.state === 'none') return without('Choose your route first');
  if (country.state === 'looking') return without('Looking up your country…');
  const entry = country.state === 'found' ? PRICES[country.code] : undefined;
  if (!entry) return without('Your country could not be recognised from your pickup. Check your connection, then open Details again.');

  const { currency } = entry;
  if (mode === 'fixed') {
    if (typeof values.vehicle !== 'string') return { mode, currency, price: null, problem: 'Choose your vehicle first' };
    const price = fixedPrice((country as { code: string }).code, values.vehicle, meters * ROAD_PER_STRAIGHT);
    return { mode, currency, price, problem: price === null ? 'No fixed price for your country yet' : null };
  }

  const typed = typeof values.price === 'string' ? values.price.trim() : '';
  const price = parsePrice(typed, currency);
  return { mode, currency, price, problem: typed && price === null ? 'Enter a number' : null };
}

/** The values after "Your Price" or "Fixed" was tapped: coming from "Fixed", its price is there to be changed. */
export function withPriceMode(values: Record<string, unknown>, mode: PriceMode, shown: RideQuote): Record<string, unknown> {
  const taken = mode === 'own' && shown.mode === 'fixed' && shown.price !== null ? { price: String(shown.price) } : {};
  return { ...values, ...taken, priceMode: mode };
}
