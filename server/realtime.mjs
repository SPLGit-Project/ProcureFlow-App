export class NotificationSseHub {
  constructor() {
    /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
    this.clientsByUser = new Map();
  }

  attach(req, res, session) {
    if (!session?.userId) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ userId: session.userId })}\n\n`);

    const userId = String(session.userId);
    if (!this.clientsByUser.has(userId)) this.clientsByUser.set(userId, new Set());
    this.clientsByUser.get(userId).add(res);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': heartbeat\n\n');
    }, 25000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      const set = this.clientsByUser.get(userId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.clientsByUser.delete(userId);
      }
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
  }

  broadcast(payload) {
    const userId = payload?.user_id ? String(payload.user_id) : null;
    if (!userId) return 0;
    const set = this.clientsByUser.get(userId);
    if (!set || set.size === 0) return 0;
    const frame = `event: notification\ndata: ${JSON.stringify(payload)}\n\n`;
    let delivered = 0;
    for (const res of set) {
      if (!res.writableEnded) {
        res.write(frame);
        delivered += 1;
      }
    }
    return delivered;
  }

  closeAll() {
    for (const set of this.clientsByUser.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.clientsByUser.clear();
  }
}
