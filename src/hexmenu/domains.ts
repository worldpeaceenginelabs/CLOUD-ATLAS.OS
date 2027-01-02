// domains.ts
//
// ─── SINGLE SOURCE OF TRUTH for every domain / model in the hex menu ───
//
// Previously, one model's config was split across three places:
//   - HexMenu.svelte's DOMAINS table   (id, label, anypay, description, examples)
//   - locationschema.ts's LOCATION_SCHEMA (geometry — keyed separately by model id)
//   - formSchema.ts's FORM_SCHEMA        (Details field spec — keyed separately by model id)
// The only thing tying these three together was the model id string
// matching across all three tables by convention, not by structure.
//
// Now every model carries its own complete config (anypay relations,
// location geometry, Details field spec) as one object. HexMenu.svelte
// no longer contains any model-specific data — it only reads this file,
// manages state, and coordinates the Location/Details/AnyPay components.
//
// There is exactly one MODE/ACTION/DOMAIN/MODEL table: DOMAINS below.
// A model may be `internalOnly` (reachable only through a shortcut mode
// rather than the normal DOMAIN→MODEL hex path — see SHORTCUT_MODES)
// and/or declare its `details` per-action (when its Details schema
// genuinely differs between 'offer' and 'search' — today only
// ridehailing); resolve it via detailsFor(), never by reading
// `.details` directly.
//
// Everything HexMenu.svelte needs to label and route its own hexagons —
// header modes, shortcut-mode buttons, listings actions, form-step
// labels, and the placeholder 'next' mode's content — is declared
// below in ─── MENU STRUCTURE ───, so a different app only has to
// redefine this file; HexMenu.svelte carries no app-specific strings.
// The one exception is the ambient flavor text shown in HexMenu's
// background, which lives in hexMessages.ts (unrelated to the domain
// model, so kept separate rather than crammed in here).
//
// Which fields must be filled in is decided in
// orchestrator/SharedValidationRules.ts (missingFields), for the form and
// the receiver alike; this file only says which fields a model has.
//
// Location.svelte keeps its own Globe-/Location-API runtime binding —
// that's fachliche Laufzeit-Logik of the Location domain, not
// configuration, so it deliberately stays out of this file.

import type { Platform } from '../shared/shell';

// ─── Shared field-shape types (unchanged from formSchema.ts) ───
// interactionMode: true | undefined
// title:        { label, placeholder } | undefined
// category:     { options, multi } | undefined
// date:         { label } | undefined
// description:  { placeholder } | undefined
// contact:      { hint } | undefined
// Everything present is required. The one exception: a search can leave
// the date open. interactionMode is never missing once the form is open:
// HexMenu pre-selects 'in_person' as a real value.

export type GeometryType = 'point' | 'route';

export interface LocationConfig {
  geometry: GeometryType;
  // 'manual' (the default — every model except ridehailing's Driver
  // side): the person picks a location via Location.svelte's globe
  // picker. 'device': there is nothing to pick — the person's own
  // current device position IS the location (a Driver offering rides
  // isn't choosing a point, they're saying "here I am right now").
  // HexMenu.svelte reads this to skip the picker modal entirely and
  // fetch the device's live position instead.
  source?: 'manual' | 'device';
}

// The confirmed value HexMenu stores in selLocation — declared once
// here so HexMenu.svelte doesn't need its own copy of this union.
export type LocationValue =
  | { geometry: 'point'; point: { latitude: number; longitude: number } }
  | { geometry: 'route'; from: { latitude: number; longitude: number }; to: { latitude: number; longitude: number } };

export interface CategoryOption {
  id: string;
  name: string;
  description?: string;
  /** Shown greyed out; a tap shows this text and chooses nothing. */
  unavailable?: string;
}

export interface DetailsConfig {
  // Whether this model's form includes the in-person/online/both
  // selector (Details.svelte) — how a listing can be taken part in
  // (see InteractionMode). Named `interactionMode` — not `mode` — to
  // avoid colliding with the app-level MODE concept (live/listings, see
  // HexMenu.svelte's selMode); this is an unrelated per-model field.
  // Models without the selector are in person by definition: every
  // listing still carries an explicit `interactionMode` in its content
  // (HexMenu writes 'in_person' for them), so nothing downstream ever
  // branches on whether a model has the selector.
  interactionMode?: true;
  /** What the selector asks, where a model words it its own way (for offer and search). */
  interactionHeading?: string;
  title?: { label: string; placeholder: string };
  category?: { options: CategoryOption[]; multi: boolean };
  /**
   * Which vehicle: one choice that has to be made. `remember`: it is kept on this device and set again next time.
   * The choice "both" stands for every real vehicle.
   * `identify`: the driver also says plate (required) and color of this vehicle; they are kept per vehicle.
   */
  vehicle?: { options: CategoryOption[]; remember: boolean; identify?: true };
  /** `dayOnly`: a search names a day, or none (set by detailsFor). */
  date?: { label?: string; dayOnly?: boolean };
  description?: { placeholder: string };
  contact?: { hint: string };
}

export interface ModelConfig {
  id: string;
  label: string;
  description: string;
  examples: string;
  anypay: string[]; // ANYPAY_OPTIONS[].id this model allows
  // Location schema. Either one LocationConfig shared by both actions
  // (the normal case — every model except ridehailing), or one
  // LocationConfig per action, for the rare case where the Location
  // schema genuinely differs between 'offer' and 'search' (today only
  // ridehailing: the Rider's request is a route — pickup + drop-off —
  // the Driver only ever offers their own current position). Resolve
  // with locationFor() below, mirroring details/detailsFor() exactly.
  location: LocationConfig | { offer: LocationConfig; search: LocationConfig };
  // Details field spec. Either one DetailsConfig shared by both actions
  // (the normal case — every model except ridehailing), or one
  // DetailsConfig per action, for the rare case where the Details
  // schema genuinely differs between 'offer' and 'search' (today only
  // ridehailing: cargo category is single-select + has a description
  // field on 'search', multi-select with no description on 'offer').
  // Resolve with detailsFor() below rather than reading this directly —
  // it's the one place that knows how to pick between the two shapes.
  details: DetailsConfig | { offer: DetailsConfig; search: DetailsConfig };
  // Set on models that exist in the domain/model table but are reached
  // through a different mode than the normal DOMAIN → MODEL selector —
  // today only 'ridehailing' (reached via the LIVE mode's fixed
  // domain=move/model=ridehailing binding, not picked from a hex row).
  // HexMenu filters these out when building the Listings model row, so
  // they never appear as a selectable hexagon there.
  internalOnly?: true;
  /** What the form starts with. */
  preselect?: { category: string; anypay: string[] };
}

// Resolves a model's Location schema for the action currently in effect.
// Mirrors detailsFor() exactly, for the same reason: a model can need a
// different location shape per action (ridehailing: the Rider's request
// is a route — pickup + drop-off — but the Driver only ever offers their
// own single current position, never a destination) — HexMenu.svelte
// asks for "the schema for this model + this action" without needing to
// know that ridehailing (or any future model) is the one where they
// differ.
export function locationFor(
  model: ModelConfig,
  action: 'offer' | 'search' | null
): LocationConfig {
  const spec = model.location;

  if ('offer' in spec && 'search' in spec) {
    return action === 'offer' ? spec.offer : spec.search;
  }

  return spec;
}

// Resolves a model's Details schema for the action currently in effect.
// Centralized here so callers (HexMenu.svelte) never need to know
// whether a given model varies its Details schema by action — they
// just ask for "the schema for this model + this action".
export function detailsFor(
  model: ModelConfig,
  action: 'offer' | 'search' | null
): DetailsConfig {
  const spec = model.details;

  if ('offer' in spec && 'search' in spec) {
    return action === 'offer' ? spec.offer : spec.search;
  }

  if (action === 'search') {
    const searchSchema = { ...spec };

    delete searchSchema.title;
    delete searchSchema.description;
    delete searchSchema.contact;
    if (searchSchema.date) searchSchema.date = { ...searchSchema.date, dayOnly: true };

    return searchSchema;
  }

  return spec;
}

// ─── How a listing can be taken part in ───
//
// These describe participation options, not event types:
//   in_person — only on site
//   online    — only online
//   both      — on site and online
//
// Tags (Orchestrator): `listing-<model>` (+ geohash) means "findable by
// the on-site search", `listing-online-<model>` means "can be taken part
// in online" — so a `both` listing carries both, an `online` one only the
// second, an `in_person` one only the first.
export type InteractionMode = 'in_person' | 'online' | 'both';

export const INTERACTION_MODES: readonly InteractionMode[] = ['in_person', 'online', 'both'];

export function isInteractionMode(value: unknown): value is InteractionMode {
  return typeof value === 'string' && (INTERACTION_MODES as readonly string[]).includes(value);
}

// Wording per place it is shown. Stored values never change.
export const INTERACTION_MODE_LABELS: Record<InteractionMode, string> = {
  in_person: 'In person only',
  online: 'Online only',
  both: 'In person & online',
};

// Offer form (Details.svelte): what the publisher's listing IS.
export const OFFER_INTERACTION_OPTIONS: { id: InteractionMode; label: string }[] = [
  { id: 'in_person', label: 'In person only' },
  { id: 'online', label: 'Online only' },
  { id: 'both', label: 'Both (in person & online)' },
];

// Search form (Details.svelte): how the searcher wants to take part —
// a `both` listing matches either answer, so there is no 'both' here.
export const SEARCH_INTERACTION_OPTIONS: { id: InteractionMode; label: string }[] = [
  { id: 'in_person', label: 'In person' },
  { id: 'online', label: 'Online' },
];

// Whether the form needs a location. Only an 'online' choice drops it —
// everything else (including models without the selector) needs one.
export function isLocationRequired(schema: DetailsConfig | null, values: Record<string, any>): boolean {
  return !(schema?.interactionMode && values.interactionMode === 'online');
}

// A category's display name within one model, or the id itself if the
// model/category is unknown (never throws — used for list rows only).
export function categoryLabel(modelId: string, categoryId: string): string {
  for (const domain of DOMAINS) {
    const model = domain.models.find((m) => m.id === modelId);

    if (!model) continue;

    const spec = model.details;
    const configs = 'offer' in spec && 'search' in spec ? [spec.offer, spec.search] : [spec];

    for (const cfg of configs) {
      const found = cfg.category?.options.find((o) => o.id === categoryId);
      if (found) return found.name;
    }
  }

  return categoryId;
}

export interface DomainConfig {
  id: string;
  label: string;
  models: ModelConfig[];
}

// ─── ANYPAY: 5 fixed payment modes, referenced by id from each model ───
export const ANYPAY_OPTIONS = [
  { id: 'money',      label: 'Money' },
  { id: 'share',      label: 'Share' },
  { id: 'zerodollar', label: 'ZeroDollar', comingSoon: true },
  { id: 'swap',       label: 'Swap' },
  { id: 'free',       label: 'Free' },
];

// ─── Category lists ───
// Shared lists carry a `description` per option (sourced from
// verticals.ts: HELPOUT_CATEGORIES, SOCIAL_CATEGORIES). Lists with no
// verticals.ts equivalent (Move, Goods, Food, Stay, Social Time,
// Production) have none yet.

const MOVE_VEHICLE_CATEGORIES: CategoryOption[] = [
  { id: 'bicycles-ebikes', name: 'Bicycles & E-Bikes' },
  { id: 'motorcycles-scooters', name: 'Motorcycles & Scooters' },
  { id: 'cars', name: 'Cars' },
  { id: 'boats-watercraft', name: 'Boats & Watercraft' },
  { id: 'campers-rvs', name: 'Campers & RVs' },
  { id: 'other-vehicles', name: 'Other Vehicles' },
];

const ROUTE_SHARING_CATEGORIES: CategoryOption[] = [
  { id: 'passenger-seats', name: 'Passenger Seat(s)' },
  { id: 'small-package', name: 'Small Package' },
  { id: 'medium-item', name: 'Medium Item' },
  { id: 'large-cargo', name: 'Large Cargo' },
  { id: 'pet-transport', name: 'Pet Transport' },
  { id: 'other-cargo', name: 'Other' },
];

const GOODS_CATEGORIES: CategoryOption[] = [
  { id: 'tools-equipment', name: 'Tools & Equipment' },
  { id: 'outdoor-camping-gear', name: 'Outdoor & Camping Gear' },
  { id: 'storage-garage-space', name: 'Storage & Garage Space' },
  { id: 'land-garden-space', name: 'Land & Garden Space' },
  { id: 'workshops-workbenches', name: 'Workshops & Workbenches' },
  { id: 'other-goods', name: 'Other Goods' },
];

const FOOD_PRODUCTION_CATEGORIES: CategoryOption[] = [
  { id: 'home-cooked-meals', name: 'Home-Cooked Meals' },
  { id: 'baked-goods', name: 'Baked Goods' },
  { id: 'dairy-fermented-foods', name: 'Dairy & Fermented Foods' },
  { id: 'garden-produce', name: 'Garden Produce' },
  { id: 'community-kitchen', name: 'Community Kitchen' },
  { id: 'other-homemade-food', name: 'Other Homemade Food' },
];

const MEAL_SHARING_CATEGORIES: CategoryOption[] = [
  { id: 'dinners-potlucks', name: 'Dinners & Potlucks' },
  { id: 'bbqs-cookouts', name: 'BBQs & Cookouts' },
  { id: 'community-meals', name: 'Community Meals' },
  { id: 'cooking-together', name: 'Cooking Together' },
  { id: 'other-meal-gatherings', name: 'Other Meal Gatherings' },
];

const FOOD_EXCHANGE_CATEGORIES: CategoryOption[] = [
  { id: 'surplus-food', name: 'Surplus Food' },
  { id: 'garden-produce', name: 'Garden Produce' },
  { id: 'home-cooked-meals', name: 'Home-Cooked Meals' },
  { id: 'pantry-dry-goods', name: 'Pantry & Dry Goods' },
  { id: 'other-food-items', name: 'Other Food Items' },
];

const FOOD_RESCUE_CATEGORIES: CategoryOption[] = [
  { id: 'household-surplus', name: 'Household Surplus' },
  { id: 'restaurant-cafe-surplus', name: 'Restaurant & Café Surplus' },
  { id: 'grocery-market-surplus', name: 'Grocery & Market Surplus' },
  { id: 'bakery-surplus', name: 'Bakery Surplus' },
  { id: 'other-rescued-food', name: 'Other Rescued Food' },
];

// Shared by Freelance Work, Skill Pooling, Helpout — verbatim from
// verticals.ts HELPOUT_CATEGORIES (ids included).
const HELPOUT_CATEGORIES: CategoryOption[] = [
  { id: 'art-music', name: 'Art & Music', description: 'Instruments, singing, painting, photography' },
  { id: 'cooking', name: 'Cooking & Nutrition', description: 'Recipes, dietary guidance, baking, special diets' },
  { id: 'computers', name: 'Computers & Electronics', description: 'Software, programming, web design, IT support' },
  { id: 'business', name: 'Business & Career', description: 'Career coaching, communication, planning, marketing' },
  { id: 'finance', name: 'Finance & Legal', description: 'Taxes, investment advice, basic legal guidance' },
  { id: 'health', name: 'Health & Fitness', description: 'Yoga, meditation, workouts, nutrition, coaching' },
  { id: 'languages', name: 'Languages & Learning', description: 'Language lessons, exam prep, learning strategies' },
  { id: 'lifestyle', name: 'Lifestyle & Hobbies', description: 'DIY, crafting, travel, fashion, pets, gardening' },
  { id: 'other', name: 'Other / Specialty Skills', description: "Everything else that doesn't fit standard categories" },
];

// Production has its own list — NOT the same as HELPOUT_CATEGORIES,
// and has no verticals.ts source, so no descriptions.
const PRODUCTION_CATEGORIES: CategoryOption[] = [
  { id: 'woodworking', name: 'Woodworking' },
  { id: 'metalworking', name: 'Metalworking' },
  { id: '3d-printing', name: '3D Printing' },
  { id: 'sewing-textiles', name: 'Sewing & Textiles' },
  { id: 'ceramics-pottery', name: 'Ceramics & Pottery' },
  { id: 'electronics', name: 'Electronics' },
  { id: 'handmade-art', name: 'Handmade Art' },
  { id: 'other-production', name: 'Other Production' },
];

const STAY_EXCHANGE_CATEGORIES: CategoryOption[] = [
  { id: 'couchsurfing-free-stay', name: 'Couchsurfing / Free Stay' },
  { id: 'home-exchange', name: 'Home Exchange' },
  { id: 'spare-room', name: 'Spare Room' },
  { id: 'other-accommodation', name: 'Other Accommodation' },
];

const STAY_POOLING_CATEGORIES: CategoryOption[] = [
  { id: 'hotel-room', name: 'Hotel Room' },
  { id: 'airbnb-vacation-rental', name: 'Airbnb / Vacation Rental' },
  { id: 'long-term-apartment', name: 'Long-Term Apartment' },
  { id: 'coliving-nomad-space', name: 'Co-living / Nomad Space' },
  { id: 'other-pooled-stay', name: 'Other Pooled Stay' },
];

// Verbatim from verticals.ts SOCIAL_CATEGORIES (ids included).
const SOCIAL_CATEGORIES: CategoryOption[] = [
  { id: 'sports', name: 'Sports & Fitness', description: 'Running, cycling, football, tennis, yoga, workouts, swimming' },
  { id: 'outdoors', name: 'Outdoors & Nature', description: 'Hiking, nature walks, camping, picnics, climbing' },
  { id: 'games', name: 'Games & Fun', description: 'Board games, card games, e-gaming, trivia nights' },
  { id: 'nightlife', name: 'Social & Nightlife', description: 'Parties, bar groups, dinner groups, community hangouts' },
  { id: 'culture', name: 'Culture & Entertainment', description: 'Movies, concerts, theatre, art exhibitions, museums' },
  { id: 'food', name: 'Food & Drink', description: 'Group dinners, cooking together, food tasting, cafe meetups' },
  { id: 'learning', name: 'Learning & Skills', description: 'Language exchanges, workshops, study groups' },
  { id: 'travel', name: 'Travel & Excursions', description: 'Weekend trips, sightseeing tours, travel companions' },
  { id: 'family', name: 'Family & Kids', description: 'Activities for parents and children, family outings' },
  { id: 'creative', name: 'Creative & Arts', description: 'Music jamming, singing, drawing, painting groups' },
  { id: 'community', name: 'Other Community', description: 'Book clubs, photography walks, volunteering, hobby groups' },
];

const SOCIAL_TIME_CATEGORIES: CategoryOption[] = [
  { id: 'animal-shelter-rescue', name: 'Animal Shelter & Rescue' },
  { id: 'environmental-action', name: 'Environmental Action' },
  { id: 'reforestation-planting', name: 'Reforestation & Planting' },
  { id: 'community-garden', name: 'Community Garden' },
  { id: 'community-health', name: 'Community Health' },
  { id: 'education-tutoring', name: 'Education & Tutoring' },
  { id: 'repair-fixit-days', name: 'Repair & Fix-It Days' },
  { id: 'other-community-projects', name: 'Other Community Projects' },
];

// "What's being transported" — the minimal category vocabulary for the
// 'live' ride-matching flow (need_ride / offer_ride). No verticals.ts
// source, defined fresh from the transport-matching spec.
export const RIDE_CARGO_CATEGORIES: CategoryOption[] = [
  { id: 'person', name: 'Person' },
  {
    id: 'food',
    name: 'Food',
    unavailable:
      'We’re putting Food Delivery on hold for now because we figured out a complete novel approach. We’ll roll it out once we’ve built up a critical mass of drivers through our live ridehailing services.',
  },
  { id: 'package', name: 'Package' },
  { id: 'animal', name: 'Animal' },
];

// The vehicles a ride is made with. Only these two exist; "both" is a choice
// of the rider, not a vehicle (see vehicleIdsOf).
export const RIDE_VEHICLES: CategoryOption[] = [
  { id: 'motorbike', name: 'Motorbike' },
  { id: 'car', name: 'Car' },
];
export const RIDE_VEHICLE_BOTH: CategoryOption = { id: 'both', name: 'Both' };

/** How a driver's vehicle is recognised: only the matched rider gets it (see LivePositionMessage). */
export interface VehicleDetails {
  plate: string;
  color: string;
}
export const VEHICLE_DETAIL_MAX: Record<keyof VehicleDetails, number> = { plate: 16, color: 24 };

/** The vehicles a choice stands for: "both" is all of them. Empty for no or an unknown choice. */
export function vehicleIdsOf(choice: unknown): string[] {
  if (choice === RIDE_VEHICLE_BOTH.id) return RIDE_VEHICLES.map((v) => v.id);
  return RIDE_VEHICLES.some((v) => v.id === choice) ? [choice as string] : [];
}

// ─── DOMAIN / MODEL TABLE ───
// This *is* the menu, from Row 2 down: one entry per domain, each with
// its own model list (length varies — 1 to 4). A domain with <= 1
// model has no model-selection row at all; the form appears right
// after the domain is picked, using that single model as the
// "effective model". A model with an empty anypay[] (only Social,
// today) makes the ANYPAY hex disappear from the form entirely — no
// special-casing needed, it all falls out of this one table.
export const DOMAINS: DomainConfig[] = [
  {
    id: 'move', label: 'MOVE',
    models: [
      {
        id: 'vehicle_exchange', label: 'Vehicle Exchange', anypay: ['share', 'swap'],
        description: 'Share or swap existing vehicles between people.',
        examples: 'Bikes, motorcycles, cars, boats, campers used jointly.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Vehicle Title', placeholder: 'e.g. Mountain Bike, Family Car, Fishing Boat...' },
          category: { options: MOVE_VEHICLE_CATEGORIES, multi: false },
          description: { placeholder: "Describe the vehicle and how you'd like to share or swap it..." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      {
        id: 'p2p_vehicle_rental', label: 'P2P Vehicle Rental', anypay: ['money', 'zerodollar'],
        description: 'Private individuals make vehicles temporarily available to others.',
        examples: 'Renting out a private car, motorcycle, or camper.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Vehicle Title', placeholder: 'e.g. Scooter for Rent, Weekend Camper...' },
          category: { options: MOVE_VEHICLE_CATEGORIES, multi: false },
          description: { placeholder: 'Describe the vehicle, availability, and rental terms...' },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      // Covers both classic P2P vehicle rides-for-hire AND casual route
      // sharing ("I'm heading that way anyway") — Vehicle Ride Sharing
      // was merged into this model, it no longer exists as its own
      // hexagon.
      {
        id: 'route_sharing', label: 'Route Sharing', anypay: ['free', 'share', 'zerodollar'],
        description: 'People use trips they were already making to carry extra people or goods.',
        examples: '"I\'m heading to Berlin anyway, I can take your package."',
        location: { geometry: 'route' },
        details: {
          title: { label: 'Trip Title', placeholder: 'e.g. Cebu → Manila, Tomorrow 8 AM...' },
          category: { options: ROUTE_SHARING_CATEGORIES, multi: true },
          date: { label: 'Departure' },
          description: { placeholder: 'Anything riders or senders should know — luggage space, recurring trips, pets, pickup flexibility, etc.' },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      // Functionally part of MOVE, like every other model here — only
      // reachable through a shortcut mode instead of the DOMAIN→
      // MODEL hex path (see `internalOnly`). Which mode binds here and
      // what its buttons are called ("I NEED A RIDE" / "I OFFER A
      // RIDE") is defined in SHORTCUT_MODES further down — that too is
      // domain configuration, not HexMenu knowledge.
      //
      // `details` is not the only place this table's schema varies by
      // action anymore — `location` does too, for the same reason:
      // the Rider's request is a route (pickup + drop-off, resolved via
      // locationFor()), the Driver only ever offers their own current
      // position, never a destination.
      {
        id: 'ridehailing', label: 'Ridehailing',
        anypay: ANYPAY_OPTIONS.map(o => o.id), // live path leaves all 5 open
        description: 'Real-time matching between someone who needs a ride and someone driving right now.',
        examples: 'Person, package or animal pickup, on-demand — no listing, no browsing.',
        internalOnly: true,
        // Chosen already when the form opens; can be changed as usual.
        preselect: { category: 'person', anypay: ['money'] },
        location: {
          search: { geometry: 'route' },
          offer: { geometry: 'point', source: 'device' },
        },
        details: {
          search: {
            category: { options: RIDE_CARGO_CATEGORIES, multi: false },
            // The rider says so for every ride, nothing is remembered.
            vehicle: { options: [...RIDE_VEHICLES, RIDE_VEHICLE_BOTH], remember: false },
          },
          offer: {
            category: { options: RIDE_CARGO_CATEGORIES, multi: true },
            vehicle: { options: RIDE_VEHICLES, remember: true, identify: true },
          },
        },
      },
    ],
  },
  {
    id: 'goods', label: 'GOODS',
    models: [
      {
        id: 'goods_sharing', label: 'Goods Sharing', anypay: ['share', 'zerodollar', 'swap'],
        description: 'Shared use of existing items or spaces.',
        examples: 'Tools, tents, garages, workbenches, unused gardens, land.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Item Title', placeholder: 'e.g. Power Drill, Camping Tent, Garden Plot...' },
          category: { options: GOODS_CATEGORIES, multi: false },
          description: { placeholder: "Describe the item and how you'd like to share, lend, or swap it..." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
    ],
  },
  {
    id: 'food', label: 'FOOD',
    models: [
      {
        id: 'food_rescue', label: 'Food Rescue', anypay: ['swap', 'free'],
        description: 'Rescue food from being wasted.',
        examples: 'Surplus food from households or businesses.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Title', placeholder: 'e.g. End-of-Day Bakery Surplus, Grocery Overstock...' },
          category: { options: FOOD_RESCUE_CATEGORIES, multi: false },
          description: { placeholder: "What's available, how much is there, and when should it be collected?" },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      {
        id: 'food_production', label: 'Food Production', anypay: ['money', 'share', 'zerodollar', 'swap'],
        description: 'People produce food or meals for others.',
        examples: 'Home cooking, bread, cheese, garden produce, community kitchens.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Title', placeholder: 'e.g. Sourdough Bread, Weekly Meal Boxes...' },
          category: { options: FOOD_PRODUCTION_CATEGORIES, multi: false },
          description: { placeholder: 'What are you making, and how can people get it?' },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      {
        id: 'meal_sharing', label: 'Meal Sharing', anypay: ['share', 'zerodollar', 'swap'],
        description: 'Cooking and eating together as a social activity.',
        examples: 'Dinners, cookouts, community meals.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Meal Title', placeholder: 'e.g. Sunday Dinner, Neighborhood BBQ...' },
          category: { options: MEAL_SHARING_CATEGORIES, multi: false },
          date: { label: 'Date & Time' },
          description: { placeholder: "What's on the menu? Tell people about the meal and the gathering." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      {
        id: 'food_exchange', label: 'Food Exchange', anypay: ['share', 'zerodollar', 'swap', 'free'],
        description: 'Share existing food or meals.',
        examples: 'Surplus food, garden produce, home-cooked meals.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Title', placeholder: 'e.g. Extra Tomatoes, Leftover Bread...' },
          category: { options: FOOD_EXCHANGE_CATEGORIES, multi: false },
          description: { placeholder: 'What do you have available, and what (if anything) would you like in return?' },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
    ],
  },
  {
    id: 'skills', label: 'SKILLS',
    models: [
      {
        id: 'freelance_work', label: 'Freelance Work', anypay: ['money', 'share', 'zerodollar', 'swap'],
        description: 'Offer individual skills as a service.',
        examples: 'Programming, design, consulting, repairs.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          interactionHeading: 'Mode of Delivery',
          title: { label: 'Title', placeholder: 'e.g. Logo Design, Web Development...' },
          category: { options: HELPOUT_CATEGORIES, multi: false },
          description: { placeholder: "What can you offer, and what's your experience?" },
          contact: { hint: 'Telegram, WhatsApp, Signal, Zoom, or any link' },
        },
      },
      {
        id: 'production', label: 'Production', anypay: ['money', 'share', 'zerodollar', 'swap'],
        description: 'Direct production of physical goods between people.',
        examples: 'Carpentry, 3D printing, furniture making, craftwork.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          interactionHeading: 'Mode of Delivery',
          title: { label: 'Title', placeholder: 'e.g. Custom Furniture, 3D-Printed Parts...' },
          category: { options: PRODUCTION_CATEGORIES, multi: false },
          description: { placeholder: 'What can you make, and what do you need from the other person to get started?' },
          contact: { hint: 'Telegram, WhatsApp, Signal, Zoom, or any link' },
        },
      },
      {
        id: 'skill_pooling', label: 'Skill Pooling', anypay: ['money', 'share', 'zerodollar', 'swap'],
        description: 'Pool several skills toward a shared goal.',
        examples: 'Open source, house building, community projects.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          title: { label: 'Project Title', placeholder: 'e.g. Open Source App...' },
          category: { options: HELPOUT_CATEGORIES, multi: false },
          description: { placeholder: "What's the project, and what skills are you looking to combine?" },
          contact: { hint: 'Telegram, WhatsApp, Signal, Zoom, or any link' },
        },
      },
      {
        id: 'helpout', label: 'Helpout', anypay: ['share', 'zerodollar', 'swap'],
        description: 'Direct everyday support.',
        examples: 'Moving help, errands, neighborly assistance.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          title: { label: 'Title', placeholder: 'e.g. Help Installing Shelves, Need Gardening Help...' },
          category: { options: HELPOUT_CATEGORIES, multi: false },
          description: { placeholder: 'What do you need help with, or what would you like to help others with?' },
          contact: { hint: 'Telegram, WhatsApp, Signal, Zoom, or any link' },
        },
      },
    ],
  },
  {
    id: 'stay', label: 'STAY',
    models: [
      {
        id: 'stay_exchange', label: 'Stay Exchange', anypay: ['share', 'zerodollar', 'swap'],
        description: 'Share or swap existing accommodation.',
        examples: 'Couchsurfing, home exchange, spare rooms.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Title', placeholder: 'e.g. Guest Room in Cebu...' },
          category: { options: STAY_EXCHANGE_CATEGORIES, multi: false },
          description: { placeholder: "Describe the space and the kind of exchange or stay you're offering." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
      {
        id: 'stay_pooling', label: 'Stay Pooling', anypay: ['money'],
        description: 'Several people jointly fund a place to stay.',
        examples: 'Splitting a hotel room, Airbnb, vacation rental, nomad apartment.',
        location: { geometry: 'point' },
        details: {
          title: { label: 'Title', placeholder: 'e.g. Airbnb in Bali...' },
          category: { options: STAY_POOLING_CATEGORIES, multi: false },
          description: { placeholder: 'Describe the accommodation and how the costs will be shared.' },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
    ],
  },
  {
    id: 'social', label: 'SOCIAL',
    models: [
      {
        id: 'social_activity_sharing', label: 'Social Network / Activity Sharing', anypay: [],
        description: 'People create, discover, and join shared activities. Focus: meeting people, leisure, and social connection.',
        examples: 'Discover local activities, join interest-based groups, and connect with people for hiking, games, sports, dining, and spontaneous meetups.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          title: { label: 'Event Title', placeholder: 'e.g. Saturday Morning Run, Board Game Night...' },
          category: { options: SOCIAL_CATEGORIES, multi: false },
          date: { label: 'Date & Time' },
          description: { placeholder: "What's the plan? Tell people about the activity." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
    ],
  },
  {
    id: 'social_time', label: 'SOCIAL\nTIME',
    models: [
      {
        id: 'social_time', label: 'Social Time', anypay: ['free', 'zerodollar'],
        description: 'People contribute time, experience, and voluntary work to community projects. Projects state their own requirements; people decide for themselves whether to join.',
        examples: 'Animal shelter help, environmental action, reforestation, community gardens, health drives, education projects, repair days.',
        location: { geometry: 'point' },
        details: {
          interactionMode: true,
          title: { label: 'Project Title', placeholder: 'e.g. Beach Clean-Up...' },
          category: { options: SOCIAL_TIME_CATEGORIES, multi: false },
          date: { label: 'Date & Time' },
          description: { placeholder: "What's the project about, and how can people help? Mention any useful skills if applicable—but everyone can decide for themselves whether they're a good fit." },
          contact: { hint: 'Telegram, WhatsApp, Signal, or any link' },
        },
      },
    ],
  },
];

// ─── MENU STRUCTURE (mode / action / form-step vocabulary) ───
// Everything below is what makes HexMenu.svelte a generic engine: it
// labels and routes the component's own hexagons (header, shortcut
// buttons, listings actions, form steps), so none of this wording or
// ID vocabulary has to be hardcoded there. A different app wanting the
// same hex-menu engine redefines DOMAINS above plus this section —
// HexMenu.svelte itself stays untouched.

// What a hex of any kind (mode, action or placeholder hex) can carry. HexMenu only asks for these flags, it never
// knows which hex is which.
export interface AppRequirement {
  // Where the hex works. The "Get the full app" window offers the apps among these.
  openOn: Platform[];
  // What that window says.
  text: string;
}

export interface HexFlags {
  // The first click ever opens OperatorAgreement instead (today: LIVE, OFFER, mission 2).
  requiresOperatorAgreement?: true;
  // Anywhere else a click opens the "Get the full app" window instead (today: LIVE, I OFFER A RIDE, OFFER, missions).
  requiresApp?: AppRequirement;
  // Shown with a lock. 'closed': greyed out and does nothing (today: BBQ, mission 4). 'teaser': stays clickable and
  // opens a teaser instead (today: mission 3). Mission 2 is locked until mission 1 is done, see `lockOf`.
  locked?: 'closed' | 'teaser';
}

export interface ModeConfig extends HexFlags {
  id: string;
  label: string;
  // Exactly one MODES entry should set this: the mode that drives the
  // generic ACTION → DOMAIN → MODEL flow below (today: 'listings').
  // HexMenu checks this flag rather than any mode's id, so renaming or
  // replacing 'listings' in a different app needs no HexMenu.svelte edit.
  genericFlow?: true;
  // For a mode that's neither genericFlow nor a SHORTCUT_MODES entry —
  // a reserved placeholder with no flow wired up yet (today: 'next').
  // Its hexagons render at row 1 and go nowhere.
  placeholderNodes?: (HexFlags & { id: string; label: string })[];
}

const MISSIONS_NEED_APP: AppRequirement = {
  openOn: ['android', 'windows'],
  text: 'Missions can only be created in the Cloud Atlas OS app. This helps keep spam out.',
};

// Row 0 (header). 'listings' is the one mode that drives the generic
// ACTION → DOMAIN → MODEL flow below (see `genericFlow`); every other
// mode is either a SHORTCUT_MODES entry (bound to one fixed
// domain/model) or, like 'next', just shows its own placeholderNodes.
export const MODES: ModeConfig[] = [
  {
    id: 'live', label: 'LIVE', requiresOperatorAgreement: true,
    // On an iPhone or iPad a ride can be asked for in the browser (there is no app); offering one cannot, see below.
    requiresApp: {
      openOn: ['android', 'ios'],
      text: 'LIVE is available only in the Cloud Atlas OS app for Android, with alerts and location updates even when your screen is off.',
    },
  },
  { id: 'listings', label: 'LISTINGS', genericFlow: true },
  {
    id: 'next', label: 'NEXT',
    placeholderNodes: [
      // Exactly two lines each: a locked hex prepends a 🔒 line in
      // HexMenu, and three lines is the most a hex holds. The mission
      // numbers are implicit (hex order + locks); m1..m4 are the ids
      // HexMenu's MISSION_WINDOWS keys on, not something shown.
      { id: 'm1', label: 'FREE YOUR\nWORK', requiresApp: MISSIONS_NEED_APP },
      { id: 'm2', label: 'FREE YOUR\nWORLD', requiresApp: MISSIONS_NEED_APP, requiresOperatorAgreement: true },
      { id: 'm3', label: 'UNDERSTAND\nYOUR WORLD', locked: 'teaser' },
      { id: 'm4', label: 'INHABIT IT\nDIFFERENTLY', requiresApp: MISSIONS_NEED_APP, locked: 'closed' },
    ],
  },
  { id: 'bbq', label: 'BBQ', locked: 'closed' },
];

export interface ShortcutActionConfig extends HexFlags {
  id: string;                  // hex id for this button
  label: string;
  action: 'offer' | 'search';  // must match one of ACTIONS[].id below
}

export interface ShortcutModeConfig {
  modeId: string;   // references MODES[].id
  domain: string;   // references DOMAINS[].id
  model: string;    // references a model id within that domain — normally `internalOnly`
  actions: ShortcutActionConfig[];
}

// A "shortcut mode" skips DOMAIN/MODEL selection entirely and binds
// straight onto one fixed model. Today's only one: LIVE → move →
// ridehailing (see that model's comment above). Its two buttons are
// UI navigation, but which action they mean and which domain/model
// they bind to is fachliche Konfiguration, so it lives here rather
// than as literals in HexMenu.svelte.
export const SHORTCUT_MODES: ShortcutModeConfig[] = [
  {
    modeId: 'live',
    domain: 'move',
    model: 'ridehailing',
    actions: [
      { id: 'need_ride', label: 'I NEED\nA RIDE', action: 'search' },
      {
        id: 'offer_ride', label: 'I OFFER\nA RIDE', action: 'offer',
        requiresApp: {
          openOn: ['android'],
          text: 'Rides can only be offered in the Cloud Atlas OS app for Android, with alerts and location updates even when your screen is off.',
        },
      },
    ],
  },
];

export interface ActionConfig extends HexFlags {
  id: 'offer' | 'search'; // the value stored as selAction; also the row-1 hex id under 'listings'
  label: string;          // row-1 hex label under 'listings'
  submitNodeId: string;   // hex id for the final form-row button
  submitLabel: string;    // its label
}

// The two actions shared by every mode — 'listings' shows them
// directly as its row-1 choice; SHORTCUT_MODES entries reference the
// same `action` values from their own buttons instead of showing this
// row (see shortcutNodes/actionNodes in HexMenu.svelte).
export const ACTIONS: ActionConfig[] = [
  {
    id: 'offer', label: 'OFFER', submitNodeId: 'submit', submitLabel: 'SUBMIT',
    requiresOperatorAgreement: true,
    requiresApp: {
      openOn: ['android', 'windows'],
      text: 'Offers can only be created in the Cloud Atlas OS app. This helps keep spam off the map.',
    },
  },
  { id: 'search', label: 'SEARCH', submitNodeId: 'gosearch', submitLabel: 'SEARCH' },
];

// Every hex of any kind, looked up by id.
export const HEXES: (HexFlags & { id: string; label: string })[] = [
  ...MODES, ...ACTIONS, ...MODES.flatMap(m => m.placeholderNodes ?? []), ...SHORTCUT_MODES.flatMap(s => s.actions),
];

// What a hex is right now, one answer for the look and for the click:
//   'app'    — not on this platform: the click opens the "Get the full app" window (greyed out, with a lock)
//   'closed' — greyed out, with a lock, does nothing
//   'teaser' — with a lock, but not greyed out, opens its teaser
//   null     — a normal hex
// Pure on purpose: the caller passes the state in, so a Svelte `$:` block notices when it changes.
export function lockOf(id: string, platform: Platform, missionsUnlocked: boolean): 'app' | 'closed' | 'teaser' | null {
  const hex = HEXES.find(h => h.id === id);
  if (!hex) return null;
  if (hex.requiresApp && !hex.requiresApp.openOn.includes(platform)) return 'app';
  if (id === 'm2' && !missionsUnlocked) return 'closed'; // mission 2 opens once mission 1 is done
  return hex.locked ?? null;
}

// Labels for the three fixed form-row hexagons (LOCATION/DETAILS always
// shown when the form is; ANYPAY only when the effective model has
// anypay options — see HexMenu's showAnypayHex). Their ids stay literal
// in HexMenu.svelte since each is wired to one specific component
// (Location/Details/Anypay.svelte) — only the label text is data here,
// not the component wiring itself.
export const FORM_STEP_LABELS = {
  location: 'LOCATION',
  details: 'DETAILS',
  anypay: 'ANYPAY',
} as const;

// ─── The selection below the mode ─────────────────────────────────────

export interface Selection {
  action: string | null;
  domain: string | null;
  model: string | null;
  anypay: string[];
  details: Record<string, unknown>;
  location: LocationValue | null;
}

export const NO_SELECTION: Selection = { action: null, domain: null, model: null, anypay: [], details: {}, location: null };

/**
 * A change of the mode. What was chosen under a mode with the generic flow (LISTINGS) is kept and comes back with it;
 * every other mode starts empty.
 */
export function changeMode(from: string | null, to: string | null, current: Selection, kept: Selection): { selection: Selection; kept: Selection } {
  const generic = (id: string | null) => !!MODES.find((m) => m.id === id)?.genericFlow;
  const keep = generic(from) ? current : kept;
  return { selection: generic(to) ? keep : NO_SELECTION, kept: keep };
}

// ─── What the form starts with and what it sends ──────────────────────

/**
 * Whether the participation selector still has to be set to 'in_person', the value it shows as chosen. A search asks
 * how to take part, which has no 'both' answer (a `both` listing matches either one).
 */
export function needsInPerson(schema: DetailsConfig | null, action: string | null, values: Record<string, unknown>): boolean {
  if (!schema?.interactionMode) return false;
  return !values.interactionMode || (action === 'search' && values.interactionMode === 'both');
}

/**
 * The form of a model with a preselection (`ModelConfig.preselect`), filled in where it is still empty. The vehicle is
 * the saved one on the side that remembers it (the driver), otherwise none: a rider is asked every time, and a choice
 * left over from the other side is not carried over.
 */
export function preselected(
  model: ModelConfig,
  schema: DetailsConfig,
  anypay: string[],
  values: Record<string, unknown>,
  savedVehicle: string | undefined,
  vehicleDetailsOf: (vehicleId: string | undefined) => VehicleDetails,
): { anypay: string[]; details: Record<string, unknown> } {
  const preset = model.preselect!;
  const { multi } = schema.category!;
  const field = multi ? 'categoryIds' : 'categoryId';
  const chosen = values[field] as string | string[] | undefined;
  let details: Record<string, unknown> = chosen?.length ? values : { ...values, [field]: multi ? [preset.category] : preset.category };

  if (schema.vehicle) {
    const known = schema.vehicle.remember && schema.vehicle.options.some((o) => o.id === savedVehicle);
    const vehicle = known ? savedVehicle : undefined;
    details = { ...details, vehicle, ...(schema.vehicle.identify ? vehicleDetailsOf(vehicle) : {}) };
  }

  return { anypay: anypay.length ? anypay : [...preset.anypay], details };
}

/** The content of a submit, made from what the form holds. */
export function submitContent(
  model: ModelConfig,
  action: 'offer' | 'search',
  values: Record<string, unknown>,
  anypay: string[],
  location: LocationValue | null,
): Record<string, unknown> {
  const schema = detailsFor(model, action);
  const content = { ...values };

  // What was typed travels without spaces at its ends, as the rule judges it.
  for (const key of ['title', 'description', 'contact']) {
    if (typeof content[key] === 'string') content[key] = (content[key] as string).trim();
  }

  // Only the category field the current schema asks for: a value left over from the other action must not travel along.
  if (schema.category) delete content[schema.category.multi ? 'categoryId' : 'categoryIds'];
  // The vehicle travels as the list of vehicles it stands for ("both" is both of them).
  if (schema.vehicle) content.vehicleIds = vehicleIdsOf(content.vehicle);
  delete content.vehicle;
  // Recognition marks never go into the public content: they stay on this device and reach the matched rider only.
  delete content.plate;
  delete content.color;
  // A search names a day, an offer a date and time with its zone: only the one of this form travels.
  if (schema.date?.dayOnly) {
    delete content.date;
    delete content.timeZone;
  } else {
    delete content.day;
  }

  return {
    // A listing model without the in-person/online/both selector is in person by definition, and every listing says so.
    ...(!model.internalOnly && !schema.interactionMode ? { interactionMode: 'in_person' } : {}),
    ...content,
    anypay,
    location,
  };
}
