# Clear-signing rendering levels

Every transaction the KaiSign RPC holds for approval is rendered by the first level that can
decode it. The approval page shows which level was used, so the user knows how much to trust
what they read.

| Level | Source | What it proves | Best verdict |
|---|---|---|---|
| **1** | [Ethereum Foundation ERC-7730 registry](https://github.com/ethereum/clear-signing-erc7730-registry) | A curated display, reviewed by pull request on GitHub | REVIEW |
| **1** | [Sourcify](https://sourcify.dev) verified ABI (+ NatSpec `@notice`) | The ABI matches the deployed bytecode; nobody curated the display | REVIEW |
| **2** | KaiSign registry | On-chain attestation (Sepolia SMT root) bound to the exact metadata file | **SAFE** (only level that can be) |
| **3** | Sourcify signature database + AI | Function signature that re-encodes the calldata exactly; AI wording is advice | REJECT (needs "Approve anyway") |

**Exception to the order:** if the KaiSign registry has an on-chain attestation for the contract, and the
local KaiSign file matches its hash, Level 2 renders the call even when Level 1 also knows it. It is the
only source that is cryptographically bound to the chain.

## Level 1: public registries

- **EF registry:** `index.calldata.json` maps `eip155:<chainId>:<address>` to a descriptor. Descriptors
  (schema v2) have no ABI, so the ABI is built from the signature keys, `$ref` / `includes` are resolved,
  and nested field groups are flattened. Proxies are looked up by the called address first, then by the
  EIP-1967 / Safe implementation behind them.
- **Sourcify:** `GET /server/v2/contract/{chainId}/{address}?fields=abi,userdoc,compilation,proxyResolution`.
  The NatSpec `@notice` becomes the intent. Sourcify's proxy resolution is followed to the implementation.
- **Hidden inner calls are never "decoded" here.** EF functions that display `format: "calldata"`, and
  Sourcify functions that take dynamic `bytes`, are skipped. Rendering only the outer call would hide the
  inner one, so these fall through to KaiSign (recursive rules) or Level 3.
- Results are cached in memory: the EF index for 6 hours, Sourcify lookups for 1 hour.

## Level 2: KaiSign registry

This is unchanged: local KaiSign metadata verified against the registry SMT, with nested calls decoded
by recursive rules. A contract counts as **attested** only when the KaiSign file itself rendered its calls.
An EF‑rendered call to a KaiSign‑attested address is reported as "EF registry", not "attested", because the
attested file is not what the user saw.

## Level 3: AI translation

1. The 4‑byte selector is looked up in Sourcify's signature database
   (`api.4byte.sourcify.dev/signature-database/v1/lookup`). Signatures seen in a verified contract come first.
   A signature is used **only if decoding and re-encoding reproduces the calldata byte for byte**.
2. The approval page shows the decoded arguments and:
   - with `ANTHROPIC_API_KEY` set on the node: a plain-English explanation from Claude (`claude-opus-5-5`
     by default, `KAISIGN_AI_MODEL` to change), filled in a few seconds after the approval appears;
   - always: **Copy prompt for any AI**, a self-contained prompt to paste into any assistant.
3. The AI is told the transaction data is untrusted and to never call a transaction safe. Its answer never
   changes the verdict.

The **Check a transaction** box on the approval page runs all three levels on pasted `to` / `data` /
`value` without sending anything.

## Submitting metadata (when Level 3 was needed)

The approval card offers **Fix this for everyone**:

1. **Download draft metadata.** An ERC-7730 v2 skeleton pre-filled with the contract, chain and decoded
   signature. Fill in the TODOs.
2. **Submit it yourself, with your own smart account.** Use your own KaiSign MCP (on your machine; it does
   not depend on any hosted node):
   - `init_submission_scope` with your smart-account address (keyless: it stores only the address);
   - `prepare_sponsored_commit` with the file. Send the returned transaction from your smart account;
   - `prepare_sponsored_reveal` once the commit is mined.
3. Optionally open a pull request to the EF registry too, so every ERC-7730 wallet benefits.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `KAISIGN_PUBLIC_SOURCES` | on | `off` disables Level 1 (EF registry + Sourcify) |
| `KAISIGN_EF_REGISTRY_REF` | `master` | Pin the EF registry to a commit SHA for reproducible rendering |
| `KAISIGN_EF_REGISTRY_REPO` | `ethereum/clear-signing-erc7730-registry` | Use a fork |
| `SOURCIFY_SERVER_URL` | `https://sourcify.dev/server` | Self-hosted Sourcify |
| `SOURCIFY_SIGNATURE_URL` | `https://api.4byte.sourcify.dev` | Signature database |
| `ANTHROPIC_API_KEY` | unset | Enables in-app AI explanations (otherwise copy-prompt only) |
| `KAISIGN_AI` | on when a key is set | `off` disables in-app AI |
| `KAISIGN_AI_MODEL` | `claude-opus-5-5` | Model for explanations |

## Privacy

Level 1 asks GitHub (EF registry), Sourcify and Sourcify's signature database about the contract address and
selector of each transaction. Level 3 with an API key sends the transaction (no keys, no signatures) to
Anthropic. Set `KAISIGN_PUBLIC_SOURCES=off` / `KAISIGN_AI=off` to keep everything local, falling back to
KaiSign metadata only.
