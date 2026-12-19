// A relay connection that works with the browser WebSocket and with the ws package
// (both implement addEventListener). Frames are JSON; unmatched frames queue for take().
export function openSocket(url, WebSocketImpl = globalThis.WebSocket) {
  const socket = new WebSocketImpl(url), frames = [], waiters = [], listeners = new Set();
  const text = data => typeof data === 'string' ? data : new TextDecoder().decode(data);
  socket.addEventListener('message', event => {
    let frame; try { frame = JSON.parse(text(event.data)); } catch { return; }
    const index = waiters.findIndex(waiter => waiter.match(frame));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(frame); else frames.push(frame);
    for (const listener of [...listeners]) listener(frame);
  });
  socket.addEventListener('error', () => {});
  const closed = new Promise(resolve => socket.addEventListener('close', event => resolve(event.code)));
  return {
    socket, closed,
    send: frame => socket.readyState === 1 && (socket.send(JSON.stringify(frame)), true),
    close: () => socket.close(),
    next(match, timeoutMs) {
      const test = typeof match === 'string' ? frame => frame.t === match : match;
      const index = frames.findIndex(test);
      if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match: test, resolve };
        waiters.push(waiter);
        const fail = error => { const i = waiters.indexOf(waiter); if (i >= 0) { waiters.splice(i, 1); reject(error); } };
        if (timeoutMs) { const timer = setTimeout(() => fail(new Error('relay did not answer in time')), timeoutMs); timer.unref?.(); }
        closed.then(() => fail(new Error('relay connection closed')));
      });
    },
    // Called for every frame, matched or not; returns an unsubscribe function.
    onFrame(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    take: () => frames.shift(),
  };
}
