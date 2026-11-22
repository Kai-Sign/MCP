# Operator guide: publishing the "Launch on AWS" stack

This guide is for the **KaiSign operator**, i.e. whoever publishes the one-click AWS deploy that users run in **their own** AWS accounts. Work through it top to bottom. Section 6 is the acceptance test: the stack counts as "fully working" only when every row there passes.

What users get: `deploy/aws/kaisign-node.yaml` creates a Fargate task in their account with the following pieces.

| Component | Purpose |
|---|---|
| Nethermind light client (+ optional Sepolia light client) | Verified JSON-RPC from P2P; the Sepolia client verifies KaiSign registry reads too |
| KaiSign gateway | Clear-signing, approvals, activation fee, Web Push |
| Caddy | HTTPS with automatic Let's Encrypt certificates |
| Network Load Balancer + Elastic IP | Static address, so links and the Home Screen app survive restarts |
| EFS | Durable push keys, activation state, settings, TLS certificates |
| Secrets Manager | The wallet RPC token and approval key |
| Public subnet, no NAT gateway | Keeps the bill down |

KaiSign runs no infrastructure for users. You only host two **static files**: the template and the wizard page.

---

## 0. Prerequisites

- An AWS account for publishing (an S3 bucket), plus a **separate test account** for the acceptance test.
- AWS CLI v2, GitHub CLI (`gh`), and `pip install cfn-lint`.
- Admin rights on the `Kai-Sign/MCP` GitHub repository (Actions and Packages).

## 1. Publish the gateway image (GHCR, with provenance)

Fargate pulls images and cannot build from source, so the gateway is published by `.github/workflows/gateway-image.yml`:

```sh
git tag v1.0.0 && git push origin v1.0.0        # or: Actions → gateway-image → Run workflow
```

The run tests the code, builds `linux/amd64` and `linux/arm64`, pushes `ghcr.io/kai-sign/kaisign-gateway`, and attaches an SBOM plus a signed SLSA build‑provenance attestation. Copy the digest from the run summary.

1. **Make the package public.** In GitHub, go to *Packages → kaisign-gateway → Package settings → Change visibility → Public*. A private package makes every user's stack fail with `CannotPullContainerError`.
2. **Verify the provenance**, as users can too:
   ```sh
   gh attestation verify oci://ghcr.io/kai-sign/kaisign-gateway@sha256:<digest> -R Kai-Sign/MCP
   ```
3. **Check the light-client image exists.** The template defaults to `nethermindeth/nethermind:light-client-1.0.1` from NethermindEth/nethermind#14457:
   ```sh
   docker manifest inspect nethermindeth/nethermind:light-client-1.0.1 >/dev/null && echo published
   ```
   If that tag is not on Docker Hub yet (the PR is unmerged as of 2026‑11‑22), build `tools/LightClient/Dockerfile` from that PR yourself, push it to a public registry (GHCR or ECR Public), and use that reference below.

## 2. Pin the images in the template

Edit the defaults in `deploy/aws/kaisign-node.yaml` so every launch runs exactly what you verified:

```yaml
  GatewayImage:
    Default: ghcr.io/kai-sign/kaisign-gateway@sha256:<digest from step 1>
  LightClientImage:
    Default: nethermindeth/nethermind@sha256:<digest>   # or your own build
  CaddyImage:
    Default: caddy@sha256:<digest>                      # docker buildx imagetools inspect caddy:2
```

## 3. Validate

```sh
cfn-lint deploy/aws/kaisign-node.yaml                                   # must print nothing
aws cloudformation validate-template --template-body file://deploy/aws/kaisign-node.yaml
```

`validate-template` should list `CAPABILITY_IAM` under capabilities. The stack creates two unnamed IAM roles, and the console asks users to tick the acknowledgement for them.

## 4. Host the template on S3

Quick-create links only accept a template from an **S3 URL**. Use one bucket with **immutable, versioned paths**: never overwrite a published version, because users' links and updates reference it.

```sh
B=kaisign-launch-$(openssl rand -hex 4)          # globally unique name; write it down
aws s3api create-bucket --bucket "$B" --region us-east-1
aws s3api put-bucket-versioning --bucket "$B" --versioning-configuration Status=Enabled
# Allow a public *policy* on this bucket only (ACLs stay blocked)
aws s3api put-public-access-block --bucket "$B" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=false,RestrictPublicBuckets=false
aws s3api put-bucket-policy --bucket "$B" --policy "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [{ \"Sid\": \"PublicReadTemplates\", \"Effect\": \"Allow\", \"Principal\": \"*\",
                   \"Action\": \"s3:GetObject\", \"Resource\": \"arn:aws:s3:::$B/kaisign-node/*\" }]
}"
aws s3 cp deploy/aws/kaisign-node.yaml "s3://$B/kaisign-node/v1.0.0.yaml" --content-type text/yaml
curl -fsSI "https://$B.s3.amazonaws.com/kaisign-node/v1.0.0.yaml" | head -1   # HTTP/1.1 200 OK
```

Template URL: `https://<bucket>.s3.amazonaws.com/kaisign-node/v1.0.0.yaml`.

> If a region's console rejects the template URL, upload a copy to a bucket in that region and use that URL for the region's link.

## 5. Register the Launch Stack

### 5a. The wizard: recommended, generates the secrets for the user

Set the operator constants at the top of the `<script>` in `deploy/wizard.html`:

```js
const FEE_RECIPIENT = '0xYourFeeAddress';
const FEE_AMOUNT = '10';
const AWS_TEMPLATE_URL = 'https://<bucket>.s3.amazonaws.com/kaisign-node/v1.0.0.yaml';
const AWS_GATEWAY_IMAGE = 'ghcr.io/kai-sign/kaisign-gateway@sha256:<digest>';
```

Host `wizard.html` on any **static HTTPS** host, for example GitHub Pages or the bucket behind CloudFront. It makes no network requests and contains no secrets.

When a user taps **Launch on AWS**, the wizard builds a quick-create link:

```
https://<region>.console.aws.amazon.com/cloudformation/home?region=<region>#/stacks/quickcreate
  ?templateURL=<template URL>&stackName=kaisign-node
  &param_Network=mainnet&param_RpcToken=<generated>&param_ApprovalKey=<generated>
  &param_ApprovalTimeoutSeconds=180&param_FeeRecipient=<yours>&param_FeeAmount=10 …
```

Everything after `#` is a URL fragment. Browsers never send fragments over the network; the console reads them locally. The secrets are `NoEcho` parameters, stored in Secrets Manager, and kept out of stack Outputs.

### 5b. A plain README button (for users who generate their own secrets)

```markdown
[![Launch Stack](https://s3.amazonaws.com/cloudformation-examples/cloudformation-launch-stack.png)](https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/quickcreate?templateURL=https%3A%2F%2F<bucket>.s3.amazonaws.com%2Fkaisign-node%2Fv1.0.0.yaml&stackName=kaisign-node&param_FeeRecipient=0xYourFeeAddress&param_FeeAmount=10)
```

Users then fill `RpcToken` and `ApprovalKey` themselves (`openssl rand -hex 32`, two different values). Prefer the wizard.

## 6. Acceptance test: repeat until every row passes

Run in the **test account**, on **Sepolia**, from the wizard exactly as a user would. Use test USDC from Circle's faucet for the fee. Record pass or fail and the time taken.

| # | Step | Pass when |
|---|---|---|
| 1 | Wizard → AWS → Sepolia → *Generate* → *Launch on AWS* → tick IAM → *Create stack* | Stack reaches `CREATE_COMPLETE`, typically in about 10 minutes (the ECS service waits for a healthy target) |
| 2 | `ADDR=$(aws cloudformation describe-stacks --stack-name kaisign-node --query "Stacks[0].Outputs[?OutputKey=='NodeAddress'].OutputValue" --output text)`, then `curl -fsS $ADDR/healthz` | Returns `{"ok":true}` with a **valid** certificate (no `-k`) |
| 3 | `aws logs tail <Logs output> --log-stream-name-prefix gateway --since 30m` | Shows `Mode : remote` and `Notifications : Web Push on` |
| 4 | `aws logs tail <Logs output> --log-stream-name-prefix light-client --since 30m` | Light client reaches `running`; the approval page header says *fresh head* |
| 5 | Paste NodeAddress into the wizard → open the approval link on an iPhone → *Share → Add to Home Screen* → open from the Home Screen | Page loads full-screen with the KaiSign icon |
| 6 | *Pay in MetaMask app* (Sepolia test USDC) | The card flips to **✓ Node activated** within about a minute |
| 7 | *Settings → Phone notifications → Enable*, then *Test* | iPhone shows "KaiSign notifications work" |
| 8 | Add the wallet RPC URL in MetaMask, then send 0 ETH to yourself | Phone buzzes; tapping opens the clear-sign card; *Approve & send* → MetaMask shows the hash → the tx is on a Sepolia explorer |
| 9 | Set the time limit to 1 min, send a tx and ignore it | After about 60 s the wallet shows it rejected and the notification disappears; *+1 min* on another tx extends its countdown |
| 10 | `aws ecs update-service --cluster <cluster> --service <service> --force-new-deployment` and wait for the new task | **Same** NodeAddress; still activated (no paywall); notifications still arrive without re-enabling; time limit kept; Caddy logs show no new certificate issuance |
| 11 | *Update stack → Replace template* with the same URL and change `ApprovalTimeoutSeconds` | Update completes; address unchanged |
| 12 | Delete the stack | `DELETE_COMPLETE`; no leftover EIP, NLB, EFS or secret (check the consoles) |

When rows 1–12 pass, publish the wizard with the new constants and announce the version.

## 7. Releasing a new version

1. Tag a release (`v1.1.0`). The workflow publishes a new digest; verify it (step 1).
2. Update the pinned defaults (step 2), validate (step 3), and upload to a **new path** `kaisign-node/v1.1.0.yaml` (step 4).
3. Run the acceptance test (step 6) at least on rows 1–2, 6–8 and 10.
4. Update `AWS_TEMPLATE_URL` and `AWS_GATEWAY_IMAGE` in the wizard and republish it.
5. Tell existing users: *CloudFormation → kaisign-node → Update → Replace existing template →* new URL → keep parameters. The Elastic IP and EFS stay, so their links, activation and notifications carry over.

## 8. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Console: *Requires capabilities: [CAPABILITY_IAM]* | The user did not tick the IAM acknowledgement |
| Stack rolls back at `Service` | Deployment circuit breaker: read the gateway and Caddy log streams. Check that images are public and the digests are correct |
| `CannotPullContainerError` | GHCR package not public, or the light-client tag isn't published (step 1) |
| `ResourceInitializationError … EFS` | Mount target not ready or NFS security group changed. Redeploy; don't edit resources by hand |
| Caddy: `too many certificates` / rate-limited | Let's Encrypt limits on `sslip.io`. Set the `DomainName` parameter to the user's own hostname with an A record to `NodeIp` |
| Page says *STALE head* for long | The light client lacks peers or its checkpoint is too old. Check its log stream; the provider may be down (set `CheckpointUrl`) |
| Notifications never arrive on iPhone | The page must be opened **from the Home Screen** (iOS 16.4+) and notifications allowed in iOS Settings → KaiSign. Re-enable on the page |
| Wallet shows "rejected" quickly | The time limit is too short, or the wallet gave up first (the gateway then cancels for safety). Raise the time limit |

## 9. Cost (paid by the user, to AWS)

These are billed per hour or per GB: Fargate vCPU and memory, the Network Load Balancer, the public IPv4 address (Elastic IP), EFS storage, CloudWatch Logs, and one Secrets Manager secret. There is **no NAT gateway**. Estimate for the chosen `TaskSize` and region with the [AWS Pricing Calculator](https://calculator.aws/) before announcing a price. It will be well above a small VPS, which remains the cheapest path (`docs/REMOTE_DEPLOY.md`).
