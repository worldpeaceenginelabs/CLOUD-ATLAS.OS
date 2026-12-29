/**
 * strings.ts — UI texts that live outside the components.
 *
 * Used by the profile panel and the "coming soon" badges; same shape as in other projects
 * (`strings.<area>.<key>`), so texts can move in and out unchanged.
 */

export const strings = {
  /** The badge on everything that is announced but not there yet. */
  comingSoon: 'Coming soon',
  profile: {
    heading: 'Profile',
    relaysHeading: 'Relays',
    relayAddHeading: 'Add a relay',
    relayPlaceholder: 'wss://relay.example.com',
    relayAdd: 'Add',
    /** What became of a relay entered by hand. */
    relayResult: {
      testing: 'Testing the relay…',
      added: 'Relay added.',
      known: 'A relay of this domain is already in the list.',
      invalid: 'This is not a public wss:// address.',
      time: 'The time could not be checked online, so the relay could not be tested.',
      unreachable: 'The relay could not be reached.',
      write: 'Not added: the relay did not accept a test entry.',
      read: 'Not added: the relay did not give the test entry back.',
      search: 'Not added: the relay did not find the test entry in a search.',
    },
    relaysUsedHeading: 'In use',
    relaysErrorsHeading: 'With errors',
    relayStrike: 'strike',
    relayStrikes: 'strikes',
    relayBlocked: 'blocked for invalid data',
    keysHeading: 'Keys',
    pubkeyHeading: 'Public key',
    pubkeyInfo: 'Your public key is your identity. You can share it freely.',
    pubkeyNpub: 'npub (to share)',
    pubkeyCopyFailed: 'Copying is not possible – please select the key by hand.',
    listingsHeading: 'My listings',
    /** Between the number in use and the most allowed at once: "1 of 10". */
    limitOf: 'of',
    listingsEmpty: 'You have no active listings.',
    missionsHeading: 'My missions',
    missionsEmpty: 'You have no active missions.',
    keyHeading: 'Back up private key',
    keyWarning: 'Anyone who knows this key can publish in your name. Never share it.',
    keyShow: 'Show key',
    keyHide: 'Hide',
    keyCopy: 'Copy',
    keyCopied: 'Copied!',
    keyCopyFailed: 'Copying is not possible – please select the key by hand.',
    keyExportFailed: 'The key could not be loaded.',
    importHeading: 'Import key',
    importWarning: 'Importing replaces the key on this device. Back up the current key first, otherwise its listings and missions can no longer be edited.',
    importPlaceholder: 'nsec… or 64 hex characters',
    importButton: 'Import',
    importInvalid: 'This is not a valid key. Paste an nsec… or 64 hex characters.',
    importFailed: 'The key could not be saved in the secure storage of this device.',
    reloadNotice: 'Key saved. Reload the app to activate it.',
    reload: 'Reload',
  },
  /** What the app asks on its first start, before the splash. */
  firstStart: {
    heading: 'Welcome to Cloud Atlas OS',
    info: 'Your identity is a private key. It stays on this device. If you use Cloud Atlas OS on another device, take your key from there.',
    fresh: 'Start fresh',
    haveKey: 'I already have a key',
    back: 'Back',
    backupInfo: 'Save your key in a password manager. Without it you cannot restore your identity on another device.',
    saved: 'I saved my key',
    continue: 'Continue',
  },
} as const;
