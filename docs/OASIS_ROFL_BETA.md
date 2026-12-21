# KaiSign shared RPC beta on Oasis ROFL (testnet)

One public HTTPS endpoint that anyone can use as their wallet's RPC. Each person gets a
private channel without an account, and transactions wait on that person's approval page
with a clear-signing summary. It runs inside an Intel TDX enclave on Oasis ROFL, and TLS is
terminated inside the enclave, so the machine's provider cannot read the traffic.

Every page carries a **BETA** banner. The beta runs on **Sapphire Testnet**, so it may reset or
go offline (see [why testnet](#why-testnet-and-what-that-means)).

## How a user uses it

1. Open the endpoint URL (`https://p8546.<machine>.rofl.app/`) and tap **Create my private
   channel**. The browser generates a random 256-bit key. No email or wallet signature is involved.
2. The approval page (`/a/<key>/`) shows the wallet RPC URL (`/rpc/<channel>`). Set it as
   the network's RPC in the wallet. Keep a second RPC configured as a backup.
3. Add the approval page to the Home Screen and enable notifications. Each transaction then shows up
   with Level 1/2/3 clear signing. Approve and it is broadcast. Reject or ignore and the wallet
   sees "rejected".

The channel ID is `base64url(sha256("kaisign-channel:" + key))`. The server derives the
channel from the key, never the reverse. So a leaked wallet URL can queue transactions but
cannot see or approve them.

## What the shared mode guarantees (and what it doesn't)

| | |
|---|---|
| Client IP | Never read. The code has no `remoteAddress`, `X-Forwarded-For` or PROXY-protocol handling (a test enforces this), and the ROFL proxy's `proxy_protocol` is not enabled. Rate limits are per channel and global. |
| Logs | Aggregate counts only, every 15 min: channels, approvals, rate‑limited requests. ROFL logs are stored unencrypted on the node, so no ids, addresses or hashes are logged. |
| Storage | Channels live in memory and are dropped after 30 min idle. Disk (encrypted by ROFL) holds only one shared VAPID key and the push subscriptions of owners who enabled notifications, in files named by a hash of the channel. |
| AI (Level 3) | Off unless `KAISIGN_SHARED_AI=on`, because the AI provider would see transaction data. Users still get the copy‑prompt. |
| Funds | Wallets sign on the device. The endpoint can delay or refuse a transaction but cannot alter it. |
| Not hidden | The upstream RPC provider sees transactions and reads, as with any RPC. The registry lookups (GitHub, Sourcify) see which contracts are decoded, from the enclave's IP, not the user's. |
| Not yet built | The PWA does not verify the enclave attestation itself. Today you verify with the Oasis CLI (below). Browser-side verification is the next step. |

Limits (env, defaults): `KAISIGN_SHARED_RATE` 20 req/s and `KAISIGN_SHARED_BURST` 200 per
channel; up to 10 waiting approvals per channel; `KAISIGN_SHARED_MAX_CHANNELS` 5000;
`KAISIGN_SHARED_NEW_PER_MINUTE` 300.

## Try it locally first (no Oasis needed)

```bash
npm ci && npx tsc
KAISIGN_SHARED=1 KAISIGN_CHAIN_ID=11155111 node dist/wallet-rpc.js
# open http://127.0.0.1:8546/  → Create my private channel
```

## Deploy to Sapphire Testnet

Prerequisites:
- The [Oasis CLI](https://github.com/oasisprotocol/cli/releases).
- The published gateway image `ghcr.io/kai-sign/kaisign-gateway`. It must be **public**: ROFL pulls it anonymously.
- About 150 TEST tokens. The Oasis quickstart, updated 2026‑12‑05, says "about 150 tokens … for ROFL registration, renting a machine and paying for gas". The default testnet offer costs 5 TEST/hour: 2 vCPU, 4 GiB RAM.

```bash
oasis wallet create kaisign-deployer --file.algorithm secp256k1-bip44
oasis wallet show kaisign-deployer          # fund this address at https://faucet.testnet.oasis.io

# Optional: your own RPC provider URL (stored as an encrypted ROFL secret)
export KAISIGN_WALLET_RPC_UPSTREAM='https://sepolia.example/your-key'
HOURS=4 ./deploy/rofl/deploy-testnet.sh
```

The script runs `oasis rofl create --network testnet` (first time only), sets the secret, and then runs
`oasis rofl build`, `oasis rofl update` and `oasis rofl deploy --term hour --term-count $HOURS`. It finishes
with `oasis rofl machine show`, whose **Proxy** section lists the public URL:

```
Proxy:
  Ports from compose file:
    8546 (kaisign): https://p8546.mXXX.test-proxy-X.rofl.app
```

Extend the rental: `oasis rofl machine top-up --term hour --term-count 24`.
Logs (aggregate only): `oasis rofl machine logs`.

### Settings that change the enclave identity

`deploy/rofl/compose.yaml` and `rofl.yaml` are covered by the enclave identity. Changing the chain
(`KAISIGN_CHAIN_ID`, 11155111 for this Sepolia beta), the banner text, resources, or the image digest requires
`oasis rofl build && oasis rofl update && oasis rofl deploy`. Secrets
(`KAISIGN_WALLET_RPC_UPSTREAM`, optionally `ANTHROPIC_API_KEY` together with
`KAISIGN_SHARED_AI=on` in compose) are not part of the identity. They take effect after
`oasis rofl update` and a machine restart.

### Proxy timeouts

A wallet's `eth_sendRawTransaction` stays open while the user decides. The proxy's defaults
are a 30 s idle and 45 s total limit, which would cut approvals short. Compose raises both to
1900 s with `net.oasis.proxy.ports.8546.timeout_*`. The provider may cap these; the lower value
wins. If approvals fail at a fixed time, check that cap and lower the approval timeout to fit
under it.

## Verify what is running

```bash
oasis rofl show                 # on-chain policy: allowed enclave IDs, admin, running instances
oasis rofl build --verify       # rebuild from this repo and check the enclave ID matches on-chain
```

`--verify` is how anyone can check that the endpoint runs this repository's code with this
compose file and image digest. The image itself carries SLSA provenance:
`gh attestation verify oci://ghcr.io/kai-sign/kaisign-gateway@<digest> -R Kai-Sign/MCP`.

## Why testnet, and what that means

The testnet chain holds the app's policy and secrets. Its tokens have no value, so it has
far less economic security than mainnet. It can also be reset or upgraded with breaking
changes, and its machines carry no uptime promise. For this beta:
- the only secret at stake is the RPC provider key (use a capped key);
- users can't lose funds through the endpoint (they sign locally);
- privacy rests on the no-IP / no-log design above as much as on the TEE.

Moving to mainnet (paid in ROSE) or Marlin Oyster later uses the same image and compose
file.
