// Asks relays for the signed latest.json of one Nostr key (kind 30083, d-tag UPDATE). The app gives the input
// and takes the answer through window.CaosUpdate; it checks every signature itself.
//
//   CaosUpdate.input()  '{"key": <Nostr public key>, "saved": [<relay address of the web app>, ...]}'
//   CaosUpdate.done()   '[<content of an update event>, ...]'
(async () => {
  const ASK = 10;
  const LIMIT_MS = 5_000;

  const { key, saved } = JSON.parse(CaosUpdate.input());
  // The built-in list is asked too, so a faulty web app cannot cut off updates.
  const builtIn = await (await fetch('relays.json')).json();
  const relays = [...new Set([...builtIn.map(([url]) => url), ...saved])];

  // The first ASK places of a shuffle.
  const asked = Math.min(ASK, relays.length);
  for (let i = 0; i < asked; i++) {
    const j = i + Math.floor(Math.random() * (relays.length - i));
    [relays[i], relays[j]] = [relays[j], relays[i]];
  }

  const found = new Set();
  const ask = (url) => new Promise((resolve) => {
    const socket = new WebSocket(url);
    const end = () => {
      clearTimeout(timer);
      socket.close();
      resolve();
    };
    const timer = setTimeout(end, LIMIT_MS);
    socket.onopen = () => socket.send(JSON.stringify(['REQ', 'update', { kinds: [30083], authors: [key], '#d': ['UPDATE'] }]));
    socket.onmessage = ({ data }) => {
      const [type, , event] = JSON.parse(data);
      if (type === 'EVENT') found.add(event.content);
      else if (type === 'EOSE' || type === 'CLOSED') end();
    };
    socket.onerror = socket.onclose = end;
  });

  // An address that cannot even be opened only rejects its own entry.
  await Promise.allSettled(relays.slice(0, asked).map(ask));
  CaosUpdate.done(JSON.stringify([...found]));
})();
