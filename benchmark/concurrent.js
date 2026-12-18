import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHistogram } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DistriCacheClient } from '../src/client/index.js';
import { createCacheServer } from '../src/server.js';
import { parsePositiveInteger } from '../src/positive-integer.js';

const keys = Array.from({ length: 4096 }, (_, i) => `key:${i}`);
const values = keys.map((_, i) => String(i).padStart(15, '0'));

async function runClient({ nodes, id, depth }) {
  const client = new DistriCacheClient(nodes, { healthCheck: false });
  let cursor = id * 379;
  await Promise.all(nodes.map(node => client.ping(node)));
  parentPort.on('message', async ({ op, start, duration }) => {
    await delay(Math.max(0, start - performance.now()));
    const latency = createHistogram();
    async function sendRequests() {
      do {
        const i = cursor++ % keys.length;
        const sent = process.hrtime.bigint();
        if (op === 'GET') assert.equal(await client.get(keys[i]), values[i]);
        else assert.equal(await client.set(keys[i], values[i]), 'OK');
        latency.record(process.hrtime.bigint() - sent);
      } while (performance.now() < start + duration);
    }
    await Promise.all(Array.from({ length: depth }, sendRequests));
    parentPort.postMessage({ latency, end: performance.now() });
  });
  parentPort.postMessage('ready');
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      clients: { type: 'string', default: '8' },
      depth: { type: 'string', default: '128' },
      seconds: { type: 'string', default: '7' },
    },
  });
  const clients = parsePositiveInteger(options.clients);
  const depth = parsePositiveInteger(options.depth);
  const seconds = parsePositiveInteger(options.seconds);
  if (!clients || !depth || !seconds) throw new Error('Use positive integer clients, depth and seconds');

  const workers = [];
  function spawn(data) {
    const worker = new Worker(new URL(import.meta.url), { workerData: data });
    workers.push(worker);
    return worker;
  }
  const receive = async worker => (await once(worker, 'message'))[0];

  try {
    const nodes = await Promise.all(Array.from({ length: 3 }, () => receive(spawn({ server: true }))));
    const seed = new DistriCacheClient(nodes, { healthCheck: false });
    try {
      for (let i = 0; i < keys.length; i += 64) {
        await Promise.all(keys.slice(i, i + 64).map((key, j) => seed.set(key, values[i + j])));
      }
    } finally {
      await seed.close();
    }

    const load = Array.from({ length: clients }, (_, id) => spawn({ nodes, id, depth }));
    await Promise.all(load.map(receive));
    console.log(`3 localhost nodes, ${clients} clients, ${depth} in flight per client, ${seconds}s per phase`);
    console.log(`${keys.length} preloaded keys, 15-byte values, verified hits and overwrites`);
    for (const op of ['GET', 'SET']) {
      for (const duration of [400, seconds * 1000]) {
        const start = performance.now() + 100;
        const responses = load.map(receive);
        for (const worker of load) worker.postMessage({ op, start, duration });
        const results = await Promise.all(responses);
        if (duration === 400) continue; // Warm up each phase.
        const elapsed = Math.max(...results.map(result => result.end)) - start;
        const latency = createHistogram();
        for (const result of results) latency.add(result.latency);
        assert.equal(latency.exceeds, 0);
        assert.ok(latency.count >= clients * depth);
        const rate = Math.round(latency.count * 1000 / elapsed);
        const ms = p => (latency.percentile(p) / 1e6).toFixed(3);
        console.log(`${op}: ${rate} ops/sec (${latency.count} verified), p95=${ms(95)}ms p99=${ms(99)}ms`);
      }
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

if (isMainThread) {
  await main();
} else if (workerData.server) {
  const node = createCacheServer({ port: 0, logLevel: 'error' });
  await node.start();
  parentPort.postMessage('127.0.0.1:' + node.server.address().port);
} else {
  await runClient(workerData);
}
