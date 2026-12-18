import { ConsistentHashRing } from './hash-ring.js';
import { ConnectionPool } from './connection-pool.js';
import { HealthChecker } from './health-checker.js';
import { parsePositiveInteger } from '../positive-integer.js';

/**
 * @param {string} raw
 * @returns {string|number|null}
 */
function parseResponse(raw) {
  const response = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const type = String.fromCharCode(response[0]);
  switch (type) {
    case '+': return response.toString('utf8', 1, response.length - 2);
    case '-': throw new Error(response.toString('utf8', 1, response.length - 2));
    case ':': return parseInt(response.toString('ascii', 1, response.length - 2), 10);
    case '$': {
      const headerEnd = response.indexOf('\r\n');
      const length = parseInt(response.toString('ascii', 1, headerEnd), 10);
      if (length === -1) return null;
      return response.toString('utf8', headerEnd + 2, headerEnd + 2 + length);
    }
    default: throw new Error(`Unknown response type: ${type}`);
  }
}

function encodeToken(value) {
  if (value === '') return '""';
  if (/[\r\n]/.test(value)) throw new Error('Command arguments cannot contain line breaks');
  return /[\s"\\]/.test(value)
    ? `"${value.replace(/(["\\])/g, '\\$1')}"`
    : value;
}

export class DistriCacheClient {
  /**
   * @param {string[]} nodes
   * @param {{ virtualNodes?: number, connectTimeout?: number, requestTimeout?: number, maxFailoverKeys?: number, healthCheck?: boolean, pingInterval?: number, pingTimeout?: number, failureThreshold?: number, onStateChange?: Function }} [options]
   */
  constructor(nodes, options = {}) {
    if (!nodes || nodes.length === 0) {
      throw new Error('At least one node address is required');
    }

    this.ring = new ConsistentHashRing(nodes, options.virtualNodes);
    this.pool = new ConnectionPool(options);
    this.nodes = [...nodes];
    this.failoverWrites = new Map();
    this.maxFailoverKeys = parsePositiveInteger(options.maxFailoverKeys ?? 10000);
    if (!this.maxFailoverKeys) throw new RangeError('maxFailoverKeys must be a positive safe integer');
    this.healthChecker = null;

    if (options.healthCheck !== false) {
      this.healthChecker = new HealthChecker(nodes, this.ring, {
        pingInterval: options.pingInterval,
        pingTimeout: options.pingTimeout,
        failureThreshold: options.failureThreshold,
        beforeRejoin: node => this._invalidateOwner(node),
        onStateChange: options.onStateChange,
      });
      this.healthChecker.start();
    }
  }

  async _invalidateOwner(owner) {
    const writes = this.failoverWrites.get(owner);
    if (!writes) return;
    const keys = [...writes.keys()];
    for (let i = 0; i < keys.length; i += 64) {
      if (this.failoverWrites.get(owner) !== writes) return;
      const batch = keys.slice(i, i + 64);
      const results = await Promise.allSettled(batch.map(async key => {
        const change = writes.get(key);
        if (!change || change.pending) return;
        parseResponse(await this.pool.send(owner, `DEL ${encodeToken(key)}\r\n`));
        if (writes.get(key) === change && !change.pending) writes.delete(key);
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    if (writes.size) throw new Error('Failover writes still pending');
    this.failoverWrites.delete(owner);
  }

  async _sendKey(command, key, suffix = '') {
    const node = this.ring.getNode(key);
    if (!node) throw new Error('No nodes available');
    const request = `${command} ${encodeToken(key)}${suffix}\r\n`;
    const pending = this.failoverWrites.get(node);
    if (pending?.has(key)) {
      // A caller can also restore ring membership manually.
      parseResponse(await this.pool.send(node, `DEL ${encodeToken(key)}\r\n`));
      pending.delete(key);
    }
    if (this.ring.getNodeCount() < this.nodes.length) {
      this.fullRing ??= new ConsistentHashRing(this.nodes, this.ring.virtualNodesPerPhysical);
      const owner = this.fullRing.getNode(key);
      if (node !== owner) {
        let writes = this.failoverWrites.get(owner);
        // A fallback may still hold data from an earlier outage.
        const current = writes?.get(key)?.node === node;
        if (command === 'GET' && !current) return null;
        if (command === 'EXPIRE' && !current) return 0;
        if (command !== 'GET') {
          if (!writes) {
            writes = new Map();
            this.failoverWrites.set(owner, writes);
          }
          if (!writes.has(key) && writes.size >= this.maxFailoverKeys) {
            throw new Error(`Failover key limit reached for ${owner}`);
          }
          const change = writes.get(key) ?? { node: null, pending: 0, dirty: false };
          writes.set(key, change);
          change.pending++;
          try {
            let reply;
            try {
              reply = await this.pool.send(node, request);
            } catch (err) {
              // A lost reply leaves the write outcome unknown.
              change.dirty = true;
              change.node = null;
              throw err;
            }
            const result = parseResponse(reply);
            change.dirty = true;
            change.node = command === 'SET' || (command === 'EXPIRE' && result === 1) ? node : null;
            // Delete stale fallback data, but count only keys visible in this outage.
            if (command === 'DEL' && !current) return 0;
            return result;
          } finally {
            change.pending--;
            if (!change.pending && !change.dirty && writes.get(key) === change) writes.delete(key);
          }
        }
      }
    }
    return parseResponse(await this.pool.send(node, request));
  }

  /**
   * @param {string} key
   * @param {string} value
   * @param {number} [ttlSeconds]
   * @returns {Promise<string>}
   */
  async set(key, value, ttlSeconds) {
    let suffix = ` ${encodeToken(value)}`;
    if (ttlSeconds != null) suffix += ` EX ${ttlSeconds}`;
    return this._sendKey('SET', key, suffix);
  }

  /**
   * @param {string} key
   * @returns {Promise<string|null>}
   */
  async get(key) {
    return this._sendKey('GET', key);
  }

  /**
   * @param {string} key
   * @returns {Promise<number>}
   */
  async del(key) {
    return this._sendKey('DEL', key);
  }

  /** @param {string} key @param {number} seconds @returns {Promise<number>} */
  async expire(key, seconds) {
    const ttl = parsePositiveInteger(seconds);
    if (ttl === null) throw new RangeError('seconds must be a positive safe integer');
    return this._sendKey('EXPIRE', key, ` ${ttl}`);
  }

  /** @param {string} [nodeAddress] @returns {Promise<string>} */
  async info(nodeAddress = this.nodes[0]) {
    return parseResponse(await this.pool.send(nodeAddress, 'INFO\r\n'));
  }

  /**
   * @param {string} [nodeAddress]
   * @returns {Promise<string>}
   */
  async ping(nodeAddress) {
    return parseResponse(await this.pool.send(nodeAddress || this.nodes[0], 'PING\r\n'));
  }

  /** @param {string} nodeAddress @returns {string} */
  getNodeStatus(nodeAddress) {
    return this.healthChecker?.getNodeStatus(nodeAddress) ?? 'healthy';
  }

  /** @returns {Map<string, string>} */
  getAllNodeStatuses() {
    if (this.healthChecker) return this.healthChecker.getAllNodeStatuses();
    return new Map(this.nodes.map(n => [n, 'healthy']));
  }

  async close() {
    this.healthChecker?.stop();
    this.failoverWrites.clear();
    await this.pool.close();
  }
}

export { parseResponse };
