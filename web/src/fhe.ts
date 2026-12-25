import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
  type Address,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet, type FheChain } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';

export const BSC_TESTNET_RPC = 'https://data-seed-prebsc-1-s1.bnbchain.org:8545';
export const BSCSCAN_TESTNET = 'https://testnet.bscscan.com';

export const bscTestnetChain = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [BSC_TESTNET_RPC] } },
  blockExplorers: { default: { name: 'BscScan Testnet', url: BSCSCAN_TESTNET } },
});

export const publicClient: PublicClient = createPublicClient({
  chain: bscTestnetChain,
  transport: http(BSC_TESTNET_RPC, { timeout: 30_000 }),
});

export type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};

export function getInjectedProvider(): Eip1193 | undefined {
  return (window as unknown as { ethereum?: Eip1193 }).ethereum;
}

export async function ensureBscTestnet(provider: Eip1193): Promise<void> {
  try {
    await provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0x61' }],
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 4902 || code === -32603) {
      await provider.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: '0x61',
            chainName: 'BNB Smart Chain Testnet',
            nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
            rpcUrls: [BSC_TESTNET_RPC],
            blockExplorerUrls: [BSCSCAN_TESTNET],
          },
        ],
      });
    } else {
      throw err;
    }
  }
}

export function makeWalletClient(provider: Eip1193, account: Address): WalletClient {
  return createWalletClient({
    account,
    chain: bscTestnetChain,
    transport: custom(provider),
  });
}

const sdkCache = new Map<string, ZamaSDK>();

export function getBrowserSdk(account: Address, walletClient: WalletClient): ZamaSDK {
  const key = account.toLowerCase();
  const existing = sdkCache.get(key);
  if (existing) return existing;

  const chain: FheChain = {
    ...bscTestnet,
    network: BSC_TESTNET_RPC,
  };

  const sdk = new ZamaSDK(
    createConfig({
      chains: [chain],
      publicClient,
      walletClient,
      relayers: {
        97: web({ offloadWorker: new URL('encrypt.worker.js', document.baseURI).href }),
      },
      permitTTL: 1,
    }),
  );
  sdkCache.set(key, sdk);
  return sdk;
}
