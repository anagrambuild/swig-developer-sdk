import { Connection } from '@solana/web3.js';

// Project credentials stay in this local Node process. The hosted relay exposes
// only bounded Devnet reads/simulation; sponsored writes still use the SDK.
export function connectDevnet(): Connection {
  const override = process.env.SOLANA_RPC_URL;
  const apiKey = process.env.SWIG_API_KEY;
  if (!override && !apiKey)
    throw new Error(
      'Connect your project with Swig MCP before starting the app.',
    );
  return new Connection(
    override || 'https://dashboard.onswig.com/api/mcp/devnet-rpc',
    {
      commitment: 'confirmed',
      disableRetryOnRateLimit: true,
      ...(!override && apiKey
        ? { httpHeaders: { 'X-Swig-Api-Key': apiKey } }
        : {}),
      fetch: async (url, options) => {
        let response: Response;
        try {
          response = await fetch(url, {
            ...options,
            redirect: 'error',
            signal: AbortSignal.timeout(20_000),
          });
        } catch {
          throw new Error(
            'Devnet RPC could not be reached. Resume the saved action when the connection recovers.',
          );
        }
        if (!response.ok)
          throw new Error(
            `Devnet RPC unavailable (HTTP ${response.status}). Resume the saved action; do not recreate the wallet.`,
          );
        return response;
      },
    },
  );
}
