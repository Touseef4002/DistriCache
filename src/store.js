import { Node, DoublyLinkedList } from './lru.js';
import { parsePositiveInteger } from './positive-integer.js';

export class Store {
  /** @param {{ maxEntries?: number, maxBytes?: number }} [options] */
  constructor(options = {}) {
    const configuredMaxEntries = options.maxEntries ?? (process.env.MAX_ENTRIES || 10000);
    this.maxEntries = parsePositiveInteger(configuredMaxEntries);
    if (this.maxEntries === null) {
      throw new RangeError('maxEntries must be a positive safe integer');
    }
    const budget = options.maxBytes ?? process.env.MAX_BYTES;
    this.maxBytes = budget === undefined ? Infinity : parsePositiveInteger(budget);
    if (this.maxBytes === null) throw new RangeError('maxBytes must be a positive safe integer');
    this.usedBytes = 0;

    /** @type {Map<string, Node>} */
    this.map = new Map();
    this.list = new DoublyLinkedList();

    this.stats = {
      hits: 0,
      misses: 0,
      totalSets: 0,
      totalDels: 0,
      evictions: 0,
      expiredKeys: 0,
    };
  }

  /**
   * @param {string} key
   * @returns {string|null}
   */
  get(key) {
    const node = this.map.get(key);

    if (!node) {
      this.stats.misses++;
      return null;
    }

    if (node.expiresAt !== null && this.deleteIfExpired(key)) {
      this.stats.misses++;
      return null;
    }

    this.list.moveToFront(node);
    this.stats.hits++;
    return node.value;
  }

  /**
   * @param {string} key
   * @param {string} value
   * @param {number|null} [ttlSeconds]
   */
  set(key, value, ttlSeconds = null) {
    if (ttlSeconds !== null && parsePositiveInteger(ttlSeconds) === null) {
      throw new RangeError('ttlSeconds must be a positive safe integer');
    }

    const bytes = Buffer.byteLength(key) + Buffer.byteLength(value);
    if (bytes > this.maxBytes) throw new RangeError('entry exceeds MAX_BYTES');

    let node = this.map.get(key);
    if (node) {
      this.usedBytes -= node.bytes;
      node.value = value;
      this.list.moveToFront(node);
    } else {
      node = new Node(key, value);
      this.map.set(key, node);
      this.list.addToFront(node);
    }
    node.expiresAt = ttlSeconds !== null ? Date.now() + ttlSeconds * 1000 : null;
    node.bytes = bytes;
    this.usedBytes += bytes;
    while (this.map.size > this.maxEntries || this.usedBytes > this.maxBytes) {
      this._remove(this.list.peekLast());
      this.stats.evictions++;
    }
    this.stats.totalSets++;
  }

  /**
   * @param {string} key
   * @returns {number} 1 if deleted, 0 if not found
   */
  del(key) {
    const node = this.map.get(key);
    if (!node || this.deleteIfExpired(key)) return 0;

    this._remove(node);
    this.stats.totalDels++;
    return 1;
  }

  /** @param {string} key */
  has(key) {
    return this.map.has(key) && !this.deleteIfExpired(key);
  }

  /** @returns {number} */
  size() {
    return this.map.size;
  }

  /**
   * @param {string} key
   * @param {number} ttlSeconds
   * @returns {number} 1 if key exists, 0 if not
   */
  setExpiry(key, ttlSeconds) {
    if (parsePositiveInteger(ttlSeconds) === null) {
      throw new RangeError('ttlSeconds must be a positive safe integer');
    }

    const node = this.map.get(key);
    if (!node || this.deleteIfExpired(key)) return 0;
    node.expiresAt = Date.now() + ttlSeconds * 1000;
    return 1;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  deleteIfExpired(key) {
    const node = this.map.get(key);
    if (!node || node.expiresAt === null || node.expiresAt > Date.now()) return false;

    this._remove(node);
    this.stats.expiredKeys++;
    return true;
  }

  /** @returns {IterableIterator<string>} */
  keys() {
    return this.map.keys();
  }

  /** @private */
  _remove(node) {
    this.map.delete(node.key);
    this.list.remove(node);
    this.usedBytes -= node.bytes;
  }
}
