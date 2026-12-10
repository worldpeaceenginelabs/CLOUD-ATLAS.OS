// The rider's side of LIVE matching: a pure machine.
//
// stepRider(state, input, now) → { state, actions }
//
// A rider publishes a request and waits. A driver's accept message is what
// makes the match. Nothing in here knows a timer, a relay or the clock: the
// Orchestrator feeds in what happens (and the current time) and carries out
// the actions.

import {
  none,
  noteSighting,
  stepShared,
  type LiveHooks,
  type LiveInput,
  type LiveStep,
  type RiderState,
} from './liveCore';

// A rider sends no messages yet, so nothing can fail to be delivered.
const hooks: LiveHooks = { gaveUp: (state) => none(state) };

export function stepRider(state: RiderState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'claimResult': {
      const step = stepShared(state, input, now, hooks);
      // The rider also listens for the driver's accept message.
      if (input.purpose === 'start' && input.ok) step.actions.push({ type: 'startDmListener' });
      return step;
    }

    case 'counterpartClaim': {
      if (state.status !== 'searching') return none(state);

      try {
        JSON.parse(input.content);
      } catch {
        return none(state);
      }

      // A rider only learns about a match from the accept message: a claim just counts as "somebody is there".
      return { state: noteSighting(state, input.pubkey, now) as RiderState, actions: [] };
    }

    case 'dmAccept': {
      if (state.status !== 'searching') return none(state);
      if (input.messageType !== 'accept' || input.requestId !== state.dTag) return none(state);

      // heutiges Verhalten, wird in Schritt 3 geändert: the accept of ANY sender wins.
      return {
        state: { ...state, peerPubkey: input.sender, status: 'matched', deadlines: {} },
        actions: [{ type: 'closeSubs' }, { type: 'publishClaim', purpose: 'confirm' }],
      };
    }

    // Decisions on offers belong to the driver.
    case 'userAccept':
    case 'userReject':
      return none(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
