# Oracle quote fixtures

`quote-response-reference.json` is a `POST /wallet/api/oracle/quotes` response
(`api_oracle.v1.CreateOracleQuoteResponse` in proto3 JSON) whose `instructionData`
is the shared reference vector: `REFERENCE_INSTRUCTION` in swig-wallet's
`state/src/oracle_quote.rs` (commit `43e5f4a`), the same bytes the Developer Portal
encoder and the on-chain parser test against.

- Signer: `GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB` (seed `[7; 32]`, a test key).
- Slot: 400000000.
- Prices: wrapped SOL (rate 40757576640696, shift 49), USDC (549645862857, 39),
  BONK (8479984, 36). 1 SOL, 1 USDC and 100,000 BONK charge 72,400,001,
  999,801 and 12,340,001 micro-USD.
