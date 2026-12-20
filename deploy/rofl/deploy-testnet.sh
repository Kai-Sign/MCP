#!/usr/bin/env bash
# Deploy the KaiSign shared RPC beta to Oasis Sapphire Testnet (ROFL, Intel TDX).
# Run from your own machine with the Oasis CLI installed and a funded testnet account:
#   oasis wallet create kaisign-deployer --file.algorithm secp256k1-bip44
#   (fund it at https://faucet.testnet.oasis.io)
#   KAISIGN_WALLET_RPC_UPSTREAM=https://... HOURS=4 ./deploy/rofl/deploy-testnet.sh
set -euo pipefail
cd "$(dirname "$0")"

ACCOUNT="${OASIS_ACCOUNT:-kaisign-deployer}"
HOURS="${HOURS:-4}"

command -v oasis >/dev/null || { echo "Install the Oasis CLI first: https://github.com/oasisprotocol/cli/releases" >&2; exit 1; }
if grep -q IMAGE_DIGEST_PLACEHOLDER compose.yaml; then
  echo "compose.yaml has no image digest yet; pin ghcr.io/kai-sign/kaisign-gateway@sha256:... first." >&2
  exit 1
fi

# 1. Register the app on-chain once (writes app_id + a 'default' deployment into rofl.yaml).
if ! grep -q '^deployments:' rofl.yaml; then
  oasis rofl create --network testnet --account "$ACCOUNT"
fi

# 2. Optional secret: your RPC provider URL (often contains an API key). It is encrypted to the
#    attested app; not even the admin can read it back.
if [ -n "${KAISIGN_WALLET_RPC_UPSTREAM:-}" ]; then
  oasis rofl secret rm KAISIGN_WALLET_RPC_UPSTREAM >/dev/null 2>&1 || true
  printf %s "$KAISIGN_WALLET_RPC_UPSTREAM" | oasis rofl secret set KAISIGN_WALLET_RPC_UPSTREAM -
fi

# 3. Build the bundle (computes the enclave identity), publish the policy, rent and deploy.
oasis rofl build
oasis rofl update --account "$ACCOUNT"
oasis rofl deploy --account "$ACCOUNT" --term hour --term-count "$HOURS" --yes

# 4. The Proxy section shows the public HTTPS URL (https://p8546.<machine>.rofl.app).
oasis rofl machine show
echo
echo "Open the p8546 URL above, create a channel, and put the shown RPC URL in your wallet."
echo "Extend the rental: oasis rofl machine top-up --term hour --term-count 24 --account $ACCOUNT"
