// Onboarding content — the ONLY place with tour copy. Same split as
// domains.ts / hexMessages.ts: this file owns ids and text, Onboarding.svelte
// only renders whatever is listed here.
//
// Two kinds of step, played in array order:
//   - welcome card: no `target` — centered card, no spotlight
//   - spotlight step: `target` = one or several ids: a hex's `data-node-id`
//     in HexMenu or a `data-onboarding` tag. Hexes that only exist once the
//     menu is opened need `menu`. A step without `menu` whose target isn't
//     in the DOM is skipped with a console warning.
//
// `text` keeps its line breaks (white-space: pre-line) — "\n\n" makes a
// paragraph break.

import { DOMAINS, MODES, SHORTCUT_MODES } from '../hexmenu/domains';

const SKILL_MODELS = DOMAINS.find((d) => d.id === 'skills')!.models.map((m) => m.id);
const LIVE_ACTIONS = SHORTCUT_MODES.find((s) => s.modeId === 'live')!.actions.map((a) => a.id);
const CATEGORIES = DOMAINS.map((d) => d.id);
const MISSIONS = MODES.find((m) => m.id === 'next')!.placeholderNodes!.map((n) => n.id);

/** What the menu shows while a step is up. */
export type TourMenu = { mode: string; action?: 'offer' | 'search'; domain?: string };

/** One thing to point at: ids and the menu rows that have to be open for them. */
export type TourView = {
  target?: string | string[];
  /** Opened for display only; no hex is clicked. */
  menu?: TourMenu;
};

const LIVE_VIEW: TourView = { menu: { mode: 'live' }, target: ['live', ...LIVE_ACTIONS] };

export type OnboardingStep = TourView & {
  // No `target` and no `views` = welcome card (no spotlight).
  /** The card stays put while the spotlight takes turns between these. */
  views?: TourView[];
  /** The paragraph of `text` that is set as a quote. */
  quote?: string;
  title: string;
  text: string;
  /** Shows a "coming soon" chip next to the title. */
  comingSoon?: boolean;
  /** Card as wide as its area: right of the BBQ hex in landscape, edge to edge in portrait. */
  wide?: boolean;
  /** Overrides the "Next" button label for this step only. */
  cta?: string;
  /**
   * Full-bleed cinematic slide instead of a card: `text`'s paragraphs
   * reveal one at a time, then `title` lands last as the payoff line.
   * Doesn't count toward "Step X of N" and never shows a spotlight.
   * Only makes sense as the very first step (no `target`).
   */
  fullscreen?: boolean;
};

const WORLD_QUOTE = '“Before, the world happened to you.\nNow you happen to the world.”';

export const ONBOARDING_STEPS: OnboardingStep[] = [
  // ─── Prologue (fullscreen, plays once before FREE YOUR WORK) ───
  {
    fullscreen: true,
    cta: 'Let’s go',
    title: 'Welcome to the World Peace Game.',
    text:
      'If you’re employed, your employer keeps most of what you earn.\n\n' +
      'If you’re a freelancer, the gig economy takes 30%.\n\n' +
      'Your country takes 50% of what remains.\n\n' +
      'Your landlord takes 40% of what’s left.\n\n' +
      'And the bank takes a cut from every transaction.\n\n' +
      'What if there was a game where beating that system is the mission?\n\n' +
      'There is.',
  },

  // ─── Spotlight steps ───
  {
    views: [
      LIVE_VIEW,
      { menu: { mode: 'listings', action: 'offer', domain: 'skills' }, target: ['listings', ...SKILL_MODELS] },
    ],
    title: 'FREE YOUR WORK',
    text:
      'Cloud Atlas OS is your new operating system.\n\n' +
      'But forget the system. Just operate.\n\n' +
      'Not: “Become an entrepreneur and learn the entire system first.”\n\n' +
      'Instead: You have a skill, and you just want to put it to work. So Cloud Atlas OS gives you the infrastructure — free advertising included. ' +
      'You advertise. You work. You earn. You handle your own taxes. Done.',
  },
  {
    views: [LIVE_VIEW, { menu: { mode: 'listings', action: 'offer' }, target: ['listings', ...CATEGORIES] }],
    title: 'OWN THE SUPERAPP',
    text:
      'Cloud Atlas OS is a so-called superapp. Imagine owning Uber, BlaBlaCar, DoorDash, Too Good To Go, Airbnb, Couchsurfing, HomeExchange, Upwork, Fiverr, Workaway, Meetup, Kickstarter, Twitch, Wikipedia, and an App Store, all at once. ' +
      'But community owned. Zero commission. Zero fees. Free. Forever. Nobody takes a cut. Ever.\n\n' +
      'We are planning to cross $1 billion in the first year, in collective savings to workers. ' +
      'Not revenue. Savings. Yours! Not ours.',
  },
  {
    ...LIVE_VIEW,
    title: 'LIVE',
    text:
      'Right now, right here. Need a ride, or driving anyway? Match with someone nearby in real time. ' +
      'Ridehailing is first — moving people, packages and pets, all through one service. Food delivery and more live services will follow.\n\n' +
      'Money, swap, share, free: you choose. Zero commission. Zero fees. Free. Forever. Nobody takes a cut. Ever.',
  },
  {
    menu: { mode: 'listings', action: 'offer' },
    target: ['listings', ...CATEGORIES],
    title: 'LISTINGS',
    text:
      'Offer what you have, find what you need. Rides, rooms, meals, tools, skills, socializing, volunteer projects: post it on the ' +
      'globe, or find the right human for the thing you want to do right now.\n\n' +
      'Money, swap, share, free. You set the terms. Zero commission. Zero fees. Free. Forever. Nobody takes a cut. Ever.',
  },
  {
    menu: { mode: 'next' },
    target: ['next', ...MISSIONS],
    title: 'NEXT',
    text:
      'One app, one flow, four missions to change how we work, govern, learn and live. ' +
      'Finish the first one to unlock the next.',
  },
  {
    menu: { mode: 'next' },
    target: 'm2',
    title: 'FREE YOUR WORLD',
    wide: true,
    quote: WORLD_QUOTE,
    text:
      'Swarm Governance. Flip the script on any bad news! ' +
      'Take any flood, fire, drought, blackout, eviction, protest, injustice, crisis, or failure — or any everyday issue, whether local or global — and turn it into a public brainstorming.\n\n' +
      'Then you organize people around it: a petition, funding, ' +
      'or just enough people, same place, same time, with the right tools. From your street to the entire planet.\n\n' +
      'No committee. No NGO. No permission. Just people, intent, and lawful action.\n\n' +
      WORLD_QUOTE + '\n\n' +
      'PS: This works for entrepreneurs and builders as well. Skip the guesswork, Lean Startup style: prototype through public brainstorms, with the people who will actually use it, and let their feedback shape it before you’ve built it. What survives this contact with reality beats what sounded good in a pitch deck, and beats every assumption. And once it’s ready, the same tools take it from prototype to the street.\n\n' +
      'That\'s the push toward a circular economy. Somewhere, someone decided "built to last" was bad for business, and that whole new devices or products with tiny iterations were good for business. Built to fail, or built to feel outdated — either way, it\'s profitable. That\'s the default everywhere else. But NOT here. Sometimes the brainstorm shows you nobody needs a tenth version of the same thing. Sometimes it means planning past launch day: what happens while it\'s in use, and what happens once it\'s done.',
  },
  {
    menu: { mode: 'next' },
    target: 'm3',
    title: 'UNDERSTAND YOUR WORLD',
    comingSoon: true,
    text:
      'Omnipedia. Imagine taking all 7 million Wikipedia articles and turning them into a videogame on a 3D globe — and literally letting the articles eat each other. ' +
      'A living movie of Earth, where every article is a place, and every era is a timestamp. Navigable, contributable, owned by no one and everyone.',
  },
  {
    menu: { mode: 'next' },
    target: 'm4',
    title: 'INHABIT IT DIFFERENTLY',
    comingSoon: true,
    text:
      'Collective land conservation. We buy land to do literally NOTHING with it. No extraction. No concrete. ' +
      'Temporary, reversible, minimal structures. A network of protected habitats where humans learn to exist ' +
      'more lightly on Earth.',
  },
  {
    target: 'missiontv',
    title: 'MissionTV',
    comingSoon: true,
    text:
      'Stream your mission progress from the field and earn tips. Your audience doesn’t just watch: ' +
      'they fund your project and bring their expertise through live video chat. ' +
      'Social change as entertainment, where people are celebrated for doing good.',
  },
  {
    target: 'bbq',
    title: 'BBQ',
    comingSoon: true,
    text: 'BBQ Circus: a very special campfire in the park, run by the community. Host one in your city.',
  },
];

export const ONBOARDING_LABELS = {
  next: 'Next',
  back: 'Back',
  skip: 'Skip',
  done: 'Let’s go',
  progress: (i: number, n: number) => `Step ${i} of ${n}`,
};
