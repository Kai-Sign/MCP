# Deploy the KaiSign RPC: alternative wallet RPC with clear signing

This setup needs no light client and no VPN. It gives you a private HTTPS RPC endpoint that any wallet can
use as a custom network. Reads go straight to an Ethereum RPC provider. Every transaction is **held**,
clear-signed (rendering Levels 1 → 2 → 3, see [RENDERING_LEVELS.md](RENDERING_LEVELS.md)), and broadcast
only after you approve it on your phone.

```
wallet ──► https://<your-app>/rpc/<token> ──► Ethereum RPC provider (public or your Alchemy/Infura URL)
                 │ eth_sendRawTransaction held
                 ▼
           https://<your-app>/a/<key>/  ← approval page (Home Screen app + phone notifications)
```

Each deployment is single-owner: one wallet link and one approval page. The wallet link can only queue
transactions; only the approval page can release them.

## Option A: Render (one click)

1. Open `https://render.com/deploy?repo=https://github.com/Kai-Sign/MCP` and sign in.
2. Render reads [`render.yaml`](../render.yaml). Set:
   - `KAISIGN_CHAIN_ID`: `1` Ethereum, `8453` Base, `10` Optimism, `42161` Arbitrum, `11155111` Sepolia;
   - optionally `KAISIGN_WALLET_RPC_UPSTREAM`: your own provider URL (recommended for reliability);
   - optionally `ANTHROPIC_API_KEY`: in-app AI explanations for unknown transactions.
3. **Apply.** The secrets are generated for you. When the service is live, open its **Logs** and copy the
   two links printed at start:
   ```
   Wallet RPC URL : https://kaisign-rpc-xxxx.onrender.com/rpc/…
   Approvals page : https://kaisign-rpc-xxxx.onrender.com/a/…/
   ```
4. On your phone, open the approvals page, **Add to Home Screen**, open it from there, and tap
   **Enable** under phone notifications.
5. In your wallet, add a custom network with the wallet RPC URL and the chain ID you picked.

The blueprint uses a paid instance with a 1 GB disk. Free instances sleep when idle, which would stop
approvals and notifications, and cannot keep a disk, so settings and notification devices would reset on
every deploy.

## Option B: Railway

1. New project → **Deploy from GitHub repo** → `Kai-Sign/MCP`.
2. Service **Settings → Config-as-code**: set the path to `deploy/railway.json`. The repo-root
   `railway.json` is for the MCP server, not this RPC.
3. **Variables**:
   ```
   KAISIGN_CHAIN_ID=1
   KAISIGN_WALLET_RPC_HOST=0.0.0.0
   KAISIGN_RPC_TOKEN=<48+ random URL-safe chars>
   KAISIGN_APPROVAL_KEY=<another 48+ random URL-safe chars>
   ```
   (`openssl rand -hex 24` prints a suitable value.)
4. Add a **volume** mounted at `/data`. Under **Networking**, generate a domain with target port `8546`.
5. Copy the two links from the deploy logs, then follow steps 4 and 5 of Option A.

## Option C: any server with Docker

The app needs HTTPS for the Home Screen app and notifications, so put it behind a TLS proxy (Caddy, a
platform load balancer, or [the Tailscale kit](REMOTE_DEPLOY.md)):

```sh
docker run -d --name kaisign --restart unless-stopped -p 127.0.0.1:8546:8546 -v kaisign:/data \
  -e KAISIGN_CHAIN_ID=1 -e KAISIGN_WALLET_RPC_HOST=0.0.0.0 \
  -e KAISIGN_RPC_TOKEN=$(openssl rand -hex 24) -e KAISIGN_APPROVAL_KEY=$(openssl rand -hex 24) \
  -e KAISIGN_PUBLIC_URL=https://rpc.example.com \
  ghcr.io/kai-sign/kaisign-gateway:latest
caddy reverse-proxy --from rpc.example.com --to 127.0.0.1:8546
docker logs kaisign   # prints the two links
```

## Settings

| Variable | Meaning |
|---|---|
| `KAISIGN_CHAIN_ID` | Use that chain's built-in public RPC when no upstream is set |
| `KAISIGN_WALLET_RPC_UPSTREAM` | Any Ethereum JSON-RPC URL. It is shown on the page as host only, so API keys in the path stay private |
| `KAISIGN_UPSTREAM_KIND` | `rpc` (default) or `light-client` (Nethermind light client: verified reads, `/status`) |
| `KAISIGN_PUBLIC_URL` | Public base URL for the printed links. Auto-detected on Render, Railway and Fly |
| `KAISIGN_APPROVAL_TIMEOUT_SECONDS` | Default 180 (30–1800). Also adjustable on the approvals page |
| `KAISIGN_AUTO_APPROVE=safe` | Broadcast SAFE verdicts (Level 2 attested) without a click |
| `ANTHROPIC_API_KEY` | In-app Level 3 AI explanations |
| `KAISIGN_FEE_RECIPIENT`, `KAISIGN_FEE_AMOUNT` | Optional one-time USDC activation fee, verified on-chain |

## Trust model compared with the light-client node

A provider-backed RPC trusts that provider for **reads** (balances, nonces, simulation). Approvals,
clear-signing and broadcast work the same. For trust-minimised reads, run the light-client kit
([REMOTE_DEPLOY.md](REMOTE_DEPLOY.md), [AWS_LAUNCH_STACK.md](AWS_LAUNCH_STACK.md)), where the same gateway
sits in front of a Nethermind light client.

Note that the hosting platform can read the container's memory and environment. That includes the
approval key, and the platform can see which transactions are pending. It can never sign: the private key
stays in your wallet.
