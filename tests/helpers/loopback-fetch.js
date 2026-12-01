'use strict';

/**
 * Minimal fetch-shaped client for tests that talk to a server on 127.0.0.1.
 *
 * Why not the global fetch (OBS-69a194): fetch is undici, whose HTTP parser is
 * WebAssembly. After the first request V8 keeps compiling that module on
 * background threads for a few hundred milliseconds. When a test file ends
 * inside that window and the runner exits it with --test-force-exit
 * (process.exit), Windows aborts the process in libuv with
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c`
 * and node:test fails the whole file even though every test passed. node:http
 * parses natively, so it compiles nothing in the background.
 *
 * Each request uses its own connection (`agent: false`, Connection: close), so
 * no keep-alive socket outlives the test either.
 */
const http = require('node:http');

function loopbackFetch(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { loopbackFetch };
