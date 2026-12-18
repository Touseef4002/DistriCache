import net from 'node:net';
import { describe, test, expect } from '@jest/globals';
import { ConnectionPool } from '../src/client/connection-pool.js';
import { DistriCacheClient, parseResponse } from '../src/client/index.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

describe('ConnectionPool', () => {
  test('shares one in-flight connection between concurrent requests', async () => {
    let connections = 0;
    const server = net.createServer(socket => {
      connections++;
      let buffer = '';
      socket.on('data', chunk => {
        buffer += chunk.toString();
        while (buffer.includes('\r\n')) {
          buffer = buffer.slice(buffer.indexOf('\r\n') + 2);
          socket.write('+PONG\r\n');
        }
      });
    });
    const port = await listen(server);
    const pool = new ConnectionPool();

    try {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => pool.send(`127.0.0.1:${port}`, 'PING\r\n')),
      );
      expect(results).toEqual(Array(10).fill('+PONG\r\n'));
      expect(connections).toBe(1);
    } finally {
      await pool.close();
      await close(server);
    }
  });

  test('rejects queued requests on timeout and reconnects for the next command', async () => {
    let connections = 0;
    const server = net.createServer(socket => {
      connections++;
      if (connections === 1) socket.resume();
      else socket.once('data', () => socket.write('+PONG\r\n'));
    });
    const port = await listen(server);
    const client = new DistriCacheClient([`127.0.0.1:${port}`], {
      healthCheck: false,
      requestTimeout: 250,
    });

    try {
      await Promise.all([
        expect(client.get('first')).rejects.toThrow('timed out'),
        expect(client.get('second')).rejects.toThrow('timed out'),
      ]);
      expect(await client.ping()).toBe('PONG');
      expect(connections).toBe(2);
    } finally {
      await client.close();
      await close(server);
    }
  });

  test('a completed request cannot time out a later one on the same socket', async () => {
    const server = net.createServer(socket => {
      socket.once('data', () => socket.write('+PONG\r\n'));
    });
    const port = await listen(server);
    const node = '127.0.0.1:' + port;
    const pool = new ConnectionPool({ requestTimeout: 300 });
    try {
      expect(await pool.send(node, 'PING\r\n')).toBe('+PONG\r\n');
      await new Promise(resolve => setTimeout(resolve, 150));
      const start = performance.now();
      await expect(pool.send(node, 'PING\r\n')).rejects.toThrow('timed out');
      expect(performance.now() - start).toBeGreaterThanOrEqual(290);
    } finally {
      await pool.close();
      await close(server);
    }
  });

  test('preserves reply order across a deep pipeline and subsequent reuse', async () => {
    const server = net.createServer(socket => {
      let index = 0;
      let input = '';
      socket.on('data', chunk => {
        const commands = (input + chunk).split('\r\n');
        input = commands.pop();
        socket.write(commands.map(() => ':' + index++ + '\r\n').join(''));
      });
    });
    const port = await listen(server);
    const pool = new ConnectionPool();
    const ping = () => pool.send('127.0.0.1:' + port, 'PING\r\n');
    try {
      const replies = await Promise.all(Array.from({ length: 4096 }, ping));
      expect(replies.map(parseResponse)).toEqual(Array.from({ length: 4096 }, (_, i) => i));
      expect(parseResponse(await ping())).toBe(4096);
    } finally {
      await pool.close();
      await close(server);
    }
  });

  test('removes a refused connection attempt from the pool', async () => {
    const reservation = net.createServer();
    const port = await listen(reservation);
    await close(reservation);

    const pool = new ConnectionPool({ connectTimeout: 1000 });
    await expect(pool.send(`127.0.0.1:${port}`, 'PING\r\n')).rejects.toThrow();
    expect(pool.connections.size).toBe(0);
    expect(pool.pendingConnections.size).toBe(0);
    await pool.close();
  });

  test('frames a UTF-8 bulk response split inside a character', async () => {
    const server = net.createServer(socket => {
      socket.once('data', () => {
        const value = Buffer.from('你好 🌍');
        const header = Buffer.from(`$${value.length}\r\n`);
        const response = Buffer.concat([header, value, Buffer.from('\r\n')]);
        const split = header.length + 1;
        socket.write(response.subarray(0, split));
        setTimeout(() => socket.write(response.subarray(split)), 10);
      });
    });
    const port = await listen(server);
    const pool = new ConnectionPool();

    try {
      const raw = await pool.send(`127.0.0.1:${port}`, 'GET key\r\n');
      expect(parseResponse(raw)).toBe('你好 🌍');
    } finally {
      await pool.close();
      await close(server);
    }
  });

  test('decodes mixed pipelined replies across a partial bulk frame', async () => {
    const server = net.createServer(socket => {
      socket.once('data', () => {
        socket.write('+OK\r\n$-1\r\n$0\r\n\r\n$6\r\n');
        setTimeout(() => socket.write('🌍\r\n\r\n:1\r\n'), 10);
      });
    });
    const port = await listen(server);
    const pool = new ConnectionPool();
    try {
      const replies = await Promise.all(Array.from({ length: 5 }, () => pool.send('127.0.0.1:' + port, 'PING\r\n')));
      expect(replies.map(parseResponse)).toEqual(['OK', null, '', '🌍\r\n', 1]);
    } finally {
      await pool.close();
      await close(server);
    }
  });

  test('close() cancels an in-flight connection attempt', async () => {
    const server = net.createServer();
    const port = await listen(server);
    const pool = new ConnectionPool({ connectTimeout: 1000 });
    const connecting = pool._getConnection(`127.0.0.1:${port}`);

    await pool.close();
    await expect(connecting).rejects.toThrow();
    await close(server);
  });
});
