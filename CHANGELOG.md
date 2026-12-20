# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Shared endpoint beta** (`KAISIGN_SHARED=1`, `src/shared-hub.ts`, `docs/OASIS_ROFL_BETA.md`):
  - **One public URL with a private channel per user.** The browser makes a 256-bit key and opens the approval page `/a/<key>/`. The wallet RPC is `/rpc/<sha256 channel>`. No accounts, and a leaked wallet URL cannot approve.
  - **No IP retention.** Client addresses are never read (a test enforces this). Rate limits are per channel and global. Logs are aggregate counts only. Channels stay in memory; only push subscriptions the owner enabled are stored, under hashed names with one shared VAPID key.
  - **Abuse limits.** Waiting approvals are capped per channel, plus caps on channel capacity and on new channels per minute.
  - **AI is opt-in** on the shared endpoint (`KAISIGN_SHARED_AI=on`).
  - **BETA banner** on the start page and the approval page (`KAISIGN_BETA_NOTICE`); single-owner deployments can set it too.
  - **Oasis ROFL testnet packaging** (`deploy/rofl/`): the TDX container manifest, compose with the ROFL proxy (TLS terminated in the enclave, approval-length timeouts), and `deploy-testnet.sh`.
- **Three-level clear-signing rendering** (`docs/RENDERING_LEVELS.md`):
  - **Level 1:** Ethereum Foundation ERC-7730 registry (index lookup, ABI built from v2 signature keys, `$ref`/`includes` resolved), then Sourcify-verified ABI with NatSpec intents. Both render as REVIEW. Functions whose display would hide an embedded call are skipped.
  - **Level 2:** KaiSign registry. An on-chain attested file still wins over Level 1. Contracts count as attested only when the attested file rendered them.
  - **Level 3:** AI translation from Sourcify's signature database, using only signatures that re-encode the calldata exactly. In-app explanation via Claude (`@anthropic-ai/sdk`, `ANTHROPIC_API_KEY`) or a copy-prompt for any AI. The verdict stays REJECT. The card offers a pre-filled ERC-7730 draft and the smart-account submission steps (`init_submission_scope` → `prepare_sponsored_commit` → `prepare_sponsored_reveal`).
  - **Check a transaction** box on the approval page (`POST /translate`): runs all levels on pasted data.
- **Hosted alternative RPC:** the gateway runs in front of any Ethereum RPC provider (`KAISIGN_UPSTREAM_KIND=rpc`, the default; `KAISIGN_CHAIN_ID` picks a built-in public RPC). Light-client features (`/status`, tag rewriting, verified-read labels) apply only to real light clients. Upstream URLs are shown host-only so provider API keys stay private. One-click deploy via `render.yaml` (Render) and `deploy/railway.json` (Railway). Platform public URLs and generated (base64) secrets are picked up automatically. An unwritable data dir falls back with a warning. Guide: `docs/HOSTED_RPC.md`.

- **Nethermind light client support** (NethermindEth/nethermind#14457) — `LIGHT_CLIENT_RPC_URL` routes registry reads (`smtRoot`, attestations) and proxy-slot reads through the locally verified light-client RPC; results report `registryReadVia`. Registry log replay uses 512-block chunks, falling back to public RPCs only for root-checked log input (`LIGHT_CLIENT_ONLY=true` disables).
- **KaiSign Wallet RPC** (`npm run start:wallet-rpc`, `kaisign-wallet-rpc`) — wallet-facing RPC in front of the light client that holds each `eth_sendRawTransaction`, clear-signs it, and relays it after one-click approval (browser page, terminal `y`/`n`, or `--auto-approve safe`). Maps `pending`/`safe` block tags and serves pending nonces so stock wallets work with the light client.
- Gnosis (chain 100) RPC defaults and Gnosis/Hoodi chain names.
- **Remote node deployment** (`deploy/`) — compose stack (Nethermind light client + KaiSign gateway + Tailscale HTTPS, only P2P ports public), gateway image built on the user's server from a pinned commit, and `deploy/wizard.html`, an offline page that generates secrets in the browser and outputs cloud-init for any VPS provider.
- **Gateway remote mode** — `KAISIGN_RPC_TOKEN` (wallet URL `/rpc/<token>`, can only queue) and `KAISIGN_APPROVAL_KEY` (owner page `/a/<key>/`), constant-time checked; `/healthz` for container health.
- **On-chain activation fee** — optional `KAISIGN_FEE_RECIPIENT`/`KAISIGN_FEE_AMOUNT`: the node asks for a unique USDC amount, finds the Transfer log through its own light client, and opens the RPC. The approval page pays with one tap (MetaMask universal link, EIP-681 link, in-browser wallet, or QR).
- **Web Push notifications** — the node generates its own VAPID keys and pushes end-to-end-encrypted alerts straight to the browser vendor (Apple/Google/Mozilla) when a transaction waits; the alert clears once decided. The approval page is an installable Home Screen app (manifest, icons, service worker) for iOS 16.4+ push.
- **Adjustable approval time limit** — default 3 minutes (was 5), range 30 s–30 min; set via env/wizard/AWS parameter, changed live on the page (persisted), and extended per transaction with **+1 min**.
- **AWS one-click deploy** — `deploy/aws/kaisign-node.yaml` (Fargate + NLB/Elastic IP + Caddy HTTPS + EFS + Secrets Manager, no NAT) launched from the wizard via a CloudFormation quick-create link with secrets in the URL fragment; `.github/workflows/gateway-image.yml` publishes the gateway image with SBOM and SLSA provenance; operator guide `docs/AWS_LAUNCH_STACK.md` including the acceptance test.

## [1.0.0] - 2024-12-01

### Added

- **KaiSign MCP Server** — MCP server for verified transaction decoding
- **On-chain verification** — Cryptographic verification against KaiSign Registry on Sepolia
- **Transaction decoding** — ERC-7730 metadata-based calldata decoding
- **7 MCP tools:**
  - `verify_contract_metadata` — Verify contract against on-chain registry
  - `decode_transaction` — Decode calldata into human-readable intent
  - `validate_transaction` — Validate transaction payloads
  - `get_clear_sign_prompt` — Formatted signing prompt for user confirmation
  - `get_cached_metadata` — Cache status inspection
  - `clear_cache` — Manual cache clearing
  - `prune_expired_cache` — Remove expired cache entries
- **Clear signing flow** — Verification badge + decoded intent for transaction confirmation
- **Multi-chain support** — Ethereum, Base, Optimism, Arbitrum, Sepolia
- **Proxy detection** — EIP-1967, Diamond, and Safe proxy resolution
- **Smart caching** — TTL-based caching with token savings estimation
- **Test suite** — Verification tests, transaction validation tests, trust proof tests
