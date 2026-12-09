import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Server } from 'node:http';

const fixture = JSON.parse(await readFile('fixture.json', 'utf8'));

// No network or listener is used: exercise the real setup/startup entrypoints
// with SDK and RPC responses supplied at their fetch boundary.
globalThis.fetch = async (url, options) => {
  const path = new URL(String(url)).pathname;
  if (path === '/wallet/api/project/summary')
    return Response.json({
      organizationId: 'project',
      network: 'NETWORK_DEVNET',
    });
  if (path.endsWith(`/wallet-templates/${fixture.template.id}`))
    return Response.json({ walletTemplate: fixture.template });
  if (path === '/api/mcp/devnet-rpc') {
    const request = JSON.parse(options.body);
    if (request.method === 'getGenesisHash')
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: fixture.genesis,
      });
    if (request.method === 'getMultipleAccounts')
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: { context: { slot: 1 }, value: fixture.accounts },
      });
  }
  throw new Error(`Unexpected request in isolated setup check: ${path}`);
};

Server.prototype.listen = function (port, hostname) {
  assert.equal(port, 4295);
  assert.equal(hostname, '127.0.0.1');
  throw new Error('WORKSHOP_STARTUP_VALIDATED');
};
