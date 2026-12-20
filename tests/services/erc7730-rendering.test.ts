import { afterEach, describe, expect, it, vi } from 'vitest';
import { Interface, parseEther } from 'ethers';
import { decodeTransaction } from '../../src/tools/decode-transaction.js';
import { renderCallTree } from '../../src/tools/signing-policy.js';
import { metadataService, type ContractMetadata } from '../../src/services/metadata-service.js';

const target = '0x16d5a408e807db8ef7c578279beeee6b228f1c1c';
const vault = '0xd63070114470f685b75b74d60eec7c1113d33a3d';
const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const receiver = '0x2222222222222222222222222222222222222222';
const owner = '0x3333333333333333333333333333333333333333';

// Model the rendering boundary with a prepared ABI and display formats. These are
// not attestations or tests of descriptor fetching or include resolution.
function prepare(address: string, signature: string, fields: NonNullable<ContractMetadata['display']>['formats'][string]['fields']) {
  const abi = new Interface([signature]);
  const fragment = abi.fragments[0];
  const descriptor: ContractMetadata = {
    context: { contract: { abi: [JSON.parse(fragment.format('json'))] } },
    metadata: { constants: { underlyingToken: usdc } },
    display: { formats: { [fragment.format('sighash')]: { intent: 'Review transaction', fields } } }
  };
  vi.spyOn(metadataService, 'getContractMetadata').mockImplementation(async to => to === address ? descriptor : null);
  return (args: unknown[], value?: bigint) => decodeTransaction({
    to: address, chainId: 1, data: abi.encodeFunctionData(fragment.format('sighash'), args),
    value: value?.toString(), skipVerification: true
  });
}

afterEach(() => vi.restoreAllMocks());

describe('ERC-7730 display rows', () => {
  it('displays the envelope ETH value, never a same-named calldata parameter', async () => {
    const render = prepare(target, 'function swapTo(uint256 value, uint256 _minTokensOut) payable', [
      { path: '@.value', label: 'ETH input', format: 'amount' }
    ]);
    for (const amount of ['1', '2.5', '0']) {
      const output = await render([parseEther('999'), 17n], parseEther(amount));
      expect(output.root.formatted['@.value']).toMatchObject({ label: 'ETH input', rawValue: parseEther(amount).toString() });
      expect(output.root.formatted['@.value'].value).toBe(`${amount} ETH`);
      expect(renderCallTree(output.root)).toContain(`ETH input: ${amount} ETH`);
      expect(output.fullyClearSigned).toBe(false);
    }
    expect((await render([parseEther('999'), 17n])).root.formatted['@.value']).toBeUndefined();
  });

  it('scales a Morpho asset amount using the descriptor token constant', async () => {
    const render = prepare(vault, 'function withdraw(uint256 assets,address receiver,address owner)', [
      { path: 'assets', label: 'Withdraw exactly', format: 'tokenAmount', params: { token: '$.metadata.constants.underlyingToken' } },
      { path: 'receiver', label: 'To', format: 'addressName' },
      { path: 'owner', label: 'Owner', format: 'addressName' }
    ]);
    const token = vi.spyOn(metadataService, 'getTokenMetadata').mockResolvedValue({ decimals: 6, symbol: 'USDC', unitsResolved: true, name: 'USD Coin', address: usdc });
    const output = await render([1234567n, receiver, owner]);
    expect(token).toHaveBeenCalledWith(usdc, 1);
    expect(output.root.formatted.assets.value).toBe('1.234567 USDC');
    expect(output.root.formatted.receiver.value.toLowerCase()).toBe(receiver);
    expect(output.root.formatted.owner.value.toLowerCase()).toBe(owner);
    token.mockResolvedValue({ decimals: 18, symbol: 'USDC', unitsResolved: false, name: 'USD Coin', address: usdc });
    expect((await render([1234567n, receiver, owner])).root.formatted.assets.value).toBe('1234567 (raw units)');
    token.mockRejectedValue(new Error('unavailable'));
    const fallback = await render([1234567n, receiver, owner]);
    expect(fallback.root.formatted.assets.value).toBe('1234567 (raw units)');
    expect(fallback.fullyClearSigned).toBe(false);
  });
});
