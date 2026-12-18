import net from 'node:net';

/** @param {string} address @returns {{ host: string, port: number }} */
function parseAddress(address) {
  const lastColon = address.lastIndexOf(':');
  return {
    host: address.slice(0, lastColon),
    port: parseInt(address.slice(lastColon + 1), 10),
  };
}

function createConnection(host, port, requestTimeout) {
  const socket = new net.Socket();
  let buffer = Buffer.alloc(0);
  let connected = false;
  let destroyed = false;

  /** @type {Array<{resolve: Function, reject: Function, deadline: number}>} */
  let pending = [];
  let head = 0;
  let timer;

  function dequeue() {
    const request = pending[head];
    pending[head++] = undefined;
    if (head === pending.length) {
      pending.length = 0;
      head = 0;
    } else if (head >= 1024 && head * 2 >= pending.length) {
      pending = pending.slice(head);
      head = 0;
    }
    return request;
  }

  // Replies are ordered and share one timeout, so the oldest request expires first.
  function checkDeadline() {
    timer = undefined;
    if (pending.length === 0 || destroyed) return;
    const remaining = pending[head].deadline - performance.now();
    if (remaining > 0) {
      timer = setTimeout(checkDeadline, Math.ceil(remaining));
      return;
    }
    destroyed = true;
    socket.destroy(new Error(`Request to ${host}:${port} timed out`));
  }

  function connect() {
    return new Promise((resolve, reject) => {
      if (destroyed) return reject(new Error('Connection has been destroyed'));

      const cleanup = () => {
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onConnect = () => {
        connected = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Connection closed before connect'));
      };

      socket.once('connect', onConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.connect(port, host);
    });
  }

  socket.on('data', (data) => {
    buffer = buffer.length ? Buffer.concat([buffer, data]) : data;
    drainBuffer();
  });

  socket.on('error', (err) => {
    while (pending.length > 0) dequeue().reject(err);
  });

  socket.on('close', () => {
    clearTimeout(timer);
    connected = false;
    while (pending.length > 0) dequeue().reject(new Error('Connection closed'));
  });

  function drainBuffer() {
    let offset = 0;
    while (pending.length > 0 && offset < buffer.length) {
      const headerEnd = buffer.indexOf('\r\n', offset);
      if (headerEnd === -1) break;
      const type = String.fromCharCode(buffer[offset]);
      let end = headerEnd + 2;
      if (type === '$') {
        const header = buffer.toString('utf8', offset + 1, headerEnd);
        const length = Number(header);
        if (!/^(?:-1|\d+)$/.test(header) || !Number.isSafeInteger(length)) {
          socket.destroy(new Error('Invalid bulk response length'));
          return;
        }
        if (length !== -1) {
          end += length + 2;
          if (end > buffer.length) break;
          if (buffer[end - 2] !== 13 || buffer[end - 1] !== 10) {
            socket.destroy(new Error('Invalid bulk response terminator'));
            return;
          }
        }
      } else if (type !== '+' && type !== '-' && type !== ':') {
        dequeue().reject(new Error(`Unknown response type: ${type}`));
        offset = end;
        continue;
      }
      dequeue().resolve(buffer.toString('utf8', offset, end));
      offset = end;
    }
    if (offset) buffer = buffer.subarray(offset);
  }

  return {
    connect,

    /** @param {string} rawCommand @returns {Promise<string>} */
    send(rawCommand) {
      return new Promise((resolve, reject) => {
        if (destroyed || !connected) return reject(new Error('Connection not available'));
        pending.push({ resolve, reject, deadline: performance.now() + requestTimeout });
        timer ??= setTimeout(checkDeadline, requestTimeout);
        socket.write(rawCommand);
      });
    },

    close() {
      destroyed = true;
      connected = false;
      socket.destroy();
    },

    get isConnected() { return connected && !destroyed; },
  };
}

export class ConnectionPool {
  /** @param {{ connectTimeout?: number, requestTimeout?: number }} [options] */
  constructor(options = {}) {
    this.connectTimeout = options.connectTimeout ?? 5000;
    this.requestTimeout = options.requestTimeout ?? 5000;
    if (!Number.isInteger(this.requestTimeout) || this.requestTimeout < 1 || this.requestTimeout > 2147483647) {
      throw new RangeError('requestTimeout must be an integer between 1 and 2147483647 ms');
    }
    /** @type {Map<string, ReturnType<typeof createConnection>>} */
    this.connections = new Map();
    this.pendingConnections = new Map();
  }

  /** @param {string} nodeAddress @returns {Promise<ReturnType<typeof createConnection>>} */
  async _getConnection(nodeAddress) {
    const existing = this.connections.get(nodeAddress);
    if (existing?.isConnected) return existing;
    const pending = this.pendingConnections.get(nodeAddress);
    if (pending) return pending.promise;

    const { host, port } = parseAddress(nodeAddress);
    const conn = createConnection(host, port, this.requestTimeout);
    const pendingConnection = { conn, promise: null };
    let timer;
    const connecting = (async () => {
      try {
        await Promise.race([
          conn.connect(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              conn.close();
              reject(new Error(`Connection to ${nodeAddress} timed out`));
            }, this.connectTimeout);
          }),
        ]);
        this.connections.set(nodeAddress, conn);
        return conn;
      } catch (err) {
        conn.close();
        throw err;
      } finally {
        clearTimeout(timer);
        if (this.pendingConnections.get(nodeAddress) === pendingConnection) {
          this.pendingConnections.delete(nodeAddress);
        }
      }
    })();
    pendingConnection.promise = connecting;
    this.pendingConnections.set(nodeAddress, pendingConnection);
    return connecting;
  }

  /**
   * @param {string} nodeAddress
   * @param {string} rawCommand
   * @returns {Promise<string>}
   */
  async send(nodeAddress, rawCommand) {
    const conn = await this._getConnection(nodeAddress);
    return conn.send(rawCommand);
  }

  async close() {
    for (const [, conn] of this.connections) conn.close();
    for (const { conn } of this.pendingConnections.values()) conn.close();
    this.connections.clear();
    this.pendingConnections.clear();
  }
}
