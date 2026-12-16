import net from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createParser } from './parser.js';
import { Store } from './store.js';
import { createLogger } from './logger.js';
import { createSweeper } from './sweeper.js';
import { parsePositiveInteger } from './positive-integer.js';

function simpleString(msg) { return `+${msg}\r\n`; }
function errorString(msg)  { return `-ERR ${msg}\r\n`; }
function bulkString(value) {
  const body = Buffer.from(value);
  return Buffer.concat([Buffer.from(`$${body.length}\r\n`), body, Buffer.from('\r\n')]);
}
function nullBulk()        { return '$-1\r\n'; }
function integerReply(n)   { return `:${n}\r\n`; }

const COMMANDS = {
  PING(args) {
    if (args.length !== 0) return errorString('wrong number of arguments for PING');
    return simpleString('PONG');
  },

  SET(args, store) {
    if (args.length < 2) return errorString('wrong number of arguments for SET');
    if (args.length !== 2 && (args.length !== 4 || args[2].toUpperCase() !== 'EX')) {
      return errorString('syntax error in SET');
    }

    const [key, value, ...rest] = args;
    let ttlSeconds = null;

    if (rest.length === 2) {
      ttlSeconds = parsePositiveInteger(rest[1]);
      if (ttlSeconds === null) {
        return errorString('invalid expire time in SET');
      }
    }

    try {
      store.set(key, value, ttlSeconds);
    } catch (err) {
      if (err instanceof RangeError) return errorString(err.message);
      throw err;
    }
    return simpleString('OK');
  },

  GET(args, store) {
    if (args.length !== 1) return errorString('wrong number of arguments for GET');
    const value = store.get(args[0]);
    return value === null ? nullBulk() : bulkString(value);
  },

  DEL(args, store) {
    if (args.length !== 1) return errorString('wrong number of arguments for DEL');
    return integerReply(store.del(args[0]));
  },

  EXPIRE(args, store) {
    if (args.length !== 2) return errorString('wrong number of arguments for EXPIRE');

    const seconds = parsePositiveInteger(args[1]);
    if (seconds === null) {
      return errorString('invalid expire time in EXPIRE');
    }

    return integerReply(store.setExpiry(args[0], seconds));
  },

  INFO(args, store, ctx) {
    if (args.length !== 0) return errorString('wrong number of arguments for INFO');
    const uptimeSeconds = Math.floor((Date.now() - ctx.startTime) / 1000);
    const { hits, misses } = store.stats;
    const reads = hits + misses;
    const body = [
      '# Server',
      `node_id: ${ctx.nodeId}`,
      `uptime_seconds: ${uptimeSeconds}`,
      `port: ${ctx.port}`,
      '',
      '# Stats',
      `keys: ${store.size()}`,
      `hits: ${hits}`,
      `misses: ${misses}`,
      `hit_ratio: ${reads ? hits / reads : 0}`,
      `expired_keys: ${store.stats.expiredKeys}`,
      `evicted_keys: ${store.stats.evictions}`,
      `total_commands: ${ctx.totalCommands}`,
      `connections_active: ${ctx.activeConnections}`,
      '',
      '# Memory',
      `max_entries: ${store.maxEntries}`,
      `used_bytes: ${store.usedBytes}`,
      `max_bytes: ${store.maxBytes === Infinity ? 'unlimited' : store.maxBytes}`,
    ].join('\r\n');

    return bulkString(body);
  },
};

/**
 * @param {{ port?: number, nodeId?: string, maxEntries?: number, maxBytes?: number, logLevel?: string }} [options]
 * @returns {{ start: () => Promise<void>, close: () => Promise<void>, store: Store, server: net.Server }}
 */
export function createCacheServer(options = {}) {
  const port = options.port ?? (parseInt(process.env.PORT, 10) || 7000);
  const nodeId = options.nodeId ?? process.env.NODE_ID ?? `node-${port}`;
  const log = createLogger({ nodeId, level: options.logLevel });
  const store = new Store({ maxEntries: options.maxEntries, maxBytes: options.maxBytes });
  const startTime = Date.now();

  const sockets = new Set();
  let closing;
  let totalCommands = 0;

  const ctx = {
    nodeId,
    port,
    startTime,
    get activeConnections() { return sockets.size; },
    get totalCommands() { return totalCommands; },
  };

  const server = net.createServer((socket) => {
    const remoteAddr = `${socket.remoteAddress}:${socket.remotePort}`;
    log.info(`client connected: ${remoteAddr}`);
    sockets.add(socket);

    const parser = createParser();

    socket.on('data', (data) => {
      let commands;
      try {
        commands = parser.parse(data);
      } catch (err) {
        socket.end(errorString(err.message));
        return;
      }

      let next = 0;
      function writeReplies() {
        while (next < commands.length) {
          const { command, args } = commands[next++];
          log.debug(`${command} ${args.join(' ')}`);
          totalCommands++;
          const handler = COMMANDS[command];
          const reply = handler
            ? handler(args, store, ctx)
            : errorString(`unknown command '${command}'`);
          if (!socket.write(reply)) {
            socket.pause();
            socket.once('drain', writeReplies);
            return;
          }
        }
        if (socket.isPaused()) socket.resume();
      }
      writeReplies();
    });

    socket.on('error', (err) => {
      if (err.code === 'ECONNRESET') {
        log.debug(`client reset connection: ${remoteAddr}`);
      } else {
        log.error(`socket error (${remoteAddr}):`, err.message);
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
      log.info(`client disconnected: ${remoteAddr}`);
    });
  });

  const sweeper = createSweeper(store, { logger: log });

  return {
    store,
    server,

    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, () => {
          server.removeListener('error', reject);
          log.info(`DistriCache node "${nodeId}" listening on port ${port}`);
          log.info(`capacity: ${store.maxEntries} entries (LRU eviction)`);
          resolve();
        });
      });
    },

    close() {
      if (closing) return closing;
      closing = new Promise((resolve) => {
        sweeper.stop();
        // Allow pending replies to drain, then release persistent connections.
        const deadline = setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, 1000);
        server.close(() => {
          clearTimeout(deadline);
          log.info('server closed');
          resolve();
        });
      });
      return closing;
    },
  };
}

const isMainModule = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const instance = createCacheServer();
  instance.start();

  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down...`);
    instance.close().then(() => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { COMMANDS };
