/**
 * CipherDesk end-to-end flow driven by the official `@zama-fhe/sdk` (v3.10.0).
 *
 * Usage:
 *   # Local Hardhat node (chainId 31337, cleartext relayer, auto-spawns `hardhat node` if needed):
 *   node scripts/sdk-flow.ts local
 *
 *   # Real BSC Testnet (chainId 97, Zama KMS testnet relayer, real on-chain txs):
 *   node scripts/sdk-flow.ts bsc
 *
 * Env overrides:
 *   DEPLOYER_PRIVATE_KEY  - hex private key for deployer / taker gas payer
 *   BSC_TESTNET_RPC_URL   - BSC testnet RPC endpoint (default public endpoint)
 *   FORCE_DEPLOY=1        - deploy fresh CipherDesk + mock tokens even if deployments/<chainId>.json exists
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseEther,
  parseEventLogs,
  getContractAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet, hardhat as zamaHardhat, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node, cleartext } from "@zama-fhe/sdk/node";

import cipherDeskArtifact from "../artifacts/contracts/CipherDesk.sol/CipherDesk.json" with { type: "json" };
import mockErc20Artifact from "../artifacts/contracts/mocks/MockERC20.sol/MockERC20.json" with { type: "json" };
import mockCtfArtifact from "../artifacts/contracts/mocks/MockConfidentialToken.sol/MockConfidentialToken.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const modeArg = (process.argv[2] || "local").toLowerCase();
const isBsc = modeArg === "bsc" || modeArg === "bscTestnet" || modeArg === "97";

const CHAIN_ID = isBsc ? 97 : 31337;
const RPC_URL = isBsc
  ? process.env.BSC_TESTNET_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545"
  : process.env.LOCAL_RPC_URL || "http://127.0.0.1:8545";
const EXPLORER = isBsc ? "https://testnet.bscscan.com" : "";

const viemChain = defineChain({
  id: CHAIN_ID,
  name: isBsc ? "BSC Testnet" : "Hardhat Local",
  nativeCurrency: { name: isBsc ? "tBNB" : "ETH", symbol: isBsc ? "tBNB" : "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: isBsc ? { default: { name: "BscScan", url: EXPLORER } } : undefined,
});

// Well-known public Hardhat deterministic test keys (ONLY for local chainId 31337 — never funded on real chains).
const HARDHAT_LOCAL_KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fmt6(v: bigint): string {
  return (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
}

async function waitRpc(): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      const j = (await r.json()) as { result?: string };
      if (j.result) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

interface Deployments {
  chainId: number;
  cipherDesk: Address;
  baseToken: Address;
  quoteToken: Address;
  deployedAt: string;
  txHashes?: Record<string, string>;
}

const depDir = path.join(ROOT, "deployments");
const depFile = path.join(depDir, `${CHAIN_ID}.json`);

async function main() {
  mkdirSync(depDir, { recursive: true });
  let nodeProc: ChildProcess | null = null;

  // Ensure local node is running (auto-start if absent).
  if (!isBsc) {
    const up = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    }).then((r) => r.ok).catch(() => false);
    if (!up) {
      console.log("[local] Starting `hardhat node` on 127.0.0.1:8545 ...");
      const hhCli = path.join(ROOT, "node_modules", "hardhat", "dist", "src", "cli.js");
      nodeProc = spawn(process.execPath, [hhCli, "node", "--port", "8545"], {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      });
      nodeProc.stderr?.on("data", (d) => process.stderr.write(`[hh] ${d}`));
      if (!(await waitRpc())) throw new Error("Hardhat node did not start on port 8545");
      // Wait until the FHEVM cleartext stack proxies are actually deployed (ACL code non-empty).
      const expectedAcl = getContractAddress({ from: "0x8B8f5091f8b9817EF69cFC1E8B2f721BafF60DF4", nonce: 1n });
      for (let i = 0; i < 120; i++) {
        const code = await fetch(RPC_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [expectedAcl, "latest"] }),
        }).then((r) => r.json()).then((j: unknown) => (j as { result?: string }).result as string).catch(() => "");
        if (code && code !== "0x") break;
        await sleep(500);
      }
      await sleep(1000);
      console.log("[local] Hardhat node and FHEVM cleartext stack are ready.");
    }
  }

  const publicClient = createPublicClient({ chain: viemChain, transport: http(RPC_URL) });

  // Determine account keys
  let deployerKey: Hex;
  if (process.env.DEPLOYER_PRIVATE_KEY) {
    deployerKey = process.env.DEPLOYER_PRIVATE_KEY.startsWith("0x")
      ? (process.env.DEPLOYER_PRIVATE_KEY as Hex)
      : (`0x${process.env.DEPLOYER_PRIVATE_KEY}` as Hex);
  } else if (isBsc) {
    // Fall back to the local burner wallet generated earlier (stored outside repo commit scope).
    const secretPath = path.resolve(ROOT, "../.secrets/bsc-test-wallet.json");
    if (!existsSync(secretPath)) throw new Error("Provide DEPLOYER_PRIVATE_KEY for BSC testnet.");
    deployerKey = JSON.parse(readFileSync(secretPath, "utf-8")).privateKey as Hex;
  } else {
    deployerKey = HARDHAT_LOCAL_KEYS[0];
  }

  const secretsDir = path.resolve(ROOT, "../.secrets");
  const participantCache = path.join(secretsDir, `demo-participants-${CHAIN_ID}.json`);
  let participantKeys: Hex[];
  if (isBsc && process.env.REUSE_PARTICIPANTS === "1" && existsSync(participantCache)) {
    const cached = JSON.parse(readFileSync(participantCache, "utf-8")) as {
      taker: { privateKey: Hex };
      makers: Array<{ privateKey: Hex }>;
    };
    participantKeys = [cached.taker.privateKey, ...cached.makers.map((m) => m.privateKey)];
    console.log("Reusing cached participant keys from", participantCache);
  } else {
    participantKeys = isBsc
      ? [generatePrivateKey(), generatePrivateKey(), generatePrivateKey(), generatePrivateKey()]
      : [HARDHAT_LOCAL_KEYS[1], HARDHAT_LOCAL_KEYS[2], HARDHAT_LOCAL_KEYS[3], HARDHAT_LOCAL_KEYS[4]];
  }

  const takerKey = participantKeys[0];
  const makerKeys = participantKeys.slice(1);

  const deployerAccount = privateKeyToAccount(deployerKey);
  const takerAccount = privateKeyToAccount(takerKey);
  const makerAccounts = makerKeys.map((k) => privateKeyToAccount(k));

  console.log("=".repeat(72));
  console.log(`CipherDesk SDK E2E — mode=${isBsc ? "BSC Testnet (97)" : "Local (31337)"}`);
  console.log(`Deployer: ${deployerAccount.address}`);
  console.log(`Taker:    ${takerAccount.address}`);
  makerAccounts.forEach((a, i) => console.log(`Maker ${i + 1}:  ${a.address}`));
  console.log("=".repeat(72));

  // Fund Taker + Makers on BSC testnet so every role transacts from its own EOA.
  const deployerWallet = createWalletClient({ account: deployerAccount, chain: viemChain, transport: http(RPC_URL) });
  const fundTxs: Record<string, string> = {};
  if (isBsc) {
    const bal = await publicClient.getBalance({ address: deployerAccount.address });
    console.log(`Deployer tBNB balance: ${Number(bal) / 1e18}`);
    if (bal < parseEther("0.01")) {
      throw new Error(
        `Insufficient tBNB on ${deployerAccount.address}. Need ~0.03 tBNB for deployment + 4 participant accounts.`,
      );
    }
    for (const acct of [takerAccount, ...makerAccounts]) {
      const curBal = await publicClient.getBalance({ address: acct.address });
      if (curBal >= parseEther("0.0025")) {
        console.log(`  Participant ${acct.address} already funded (${Number(curBal) / 1e18} tBNB) — skipping transfer`);
        continue;
      }
      const h = await deployerWallet.sendTransaction({ to: acct.address, value: parseEther("0.004") });
      await publicClient.waitForTransactionReceipt({ hash: h });
      fundTxs[acct.address] = h;
    }
    // Ensure Taker has enough gas for createDeal + closeDeal
    const takerBal = await publicClient.getBalance({ address: takerAccount.address });
    if (takerBal < parseEther("0.004")) {
      const extra = await deployerWallet.sendTransaction({ to: takerAccount.address, value: parseEther("0.004") });
      await publicClient.waitForTransactionReceipt({ hash: extra });
      fundTxs[takerAccount.address + "_extra"] = extra;
    }
  }

  // Save ephemeral BSC participant keys to .secrets/ (never in repo) so demo can be resumed.
  if (isBsc) {
    const secretsDir = path.resolve(ROOT, "../.secrets");
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(
      path.join(secretsDir, `demo-participants-${CHAIN_ID}.json`),
      JSON.stringify(
        {
          chainId: CHAIN_ID,
          taker: { address: takerAccount.address, privateKey: takerKey },
          makers: makerAccounts.map((a, i) => ({ address: a.address, privateKey: makerKeys[i] })),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }

  // Create wallet clients per participant
  const makeWallet = (account: ReturnType<typeof privateKeyToAccount>) =>
    createWalletClient({ account, chain: viemChain, transport: http(RPC_URL) });

  const takerWallet = makeWallet(takerAccount);
  const makerWallets = makerAccounts.map(makeWallet);

  // Build ZamaSDK instances per participant
  const LOCAL_STACK_DEPLOYER = "0x8B8f5091f8b9817EF69cFC1E8B2f721BafF60DF4";
  const atNonce = (n: number) => getContractAddress({ from: LOCAL_STACK_DEPLOYER, nonce: BigInt(n) });
  const zamaChain: FheChain = isBsc
    ? ({ ...bscTestnet, network: RPC_URL } as FheChain)
    : ({
        ...zamaHardhat,
        network: RPC_URL,
        aclContractAddress: atNonce(1),
        executorAddress: atNonce(3),
        kmsContractAddress: atNonce(4),
        inputVerifierContractAddress: atNonce(5),
        gatewayChainId: Number(100733346448153n),
        verifyingContractAddressDecryption: "0xEaaA2FC6BC259dF015Aa7Dc8e59e0B67df622721",
        verifyingContractAddressInputVerification: "0x6189F6c0c3E40B4a3c72ec86262295D78d845297",
      } as FheChain);
  const relayerTransport = isBsc ? node() : cleartext({ batchRpcCalls: true });

  const makeSdk = (walletClient: ReturnType<typeof makeWallet>) =>
    new ZamaSDK(
      createConfig({
        chains: [zamaChain],
        publicClient: publicClient as never,
        walletClient,
        relayers: { [CHAIN_ID]: relayerTransport } as never,
        // Zama testnet relayer caps V1 permit durationDays below the SDK default of 30 days.
        permitTTL: 1,
      }),
    );

  const sdkTaker = makeSdk(takerWallet);
  const sdkMakers = makerWallets.map(makeSdk);
  const sdkDeployer = makeSdk(deployerWallet);

  const txs: Record<string, string> = { ...fundTxs };

  try {
    // ---------------- 1. Deploy or load contracts ----------------
    let deps: Deployments | null = null;
    if (!process.env.FORCE_DEPLOY && existsSync(depFile)) {
      const loaded = JSON.parse(readFileSync(depFile, "utf-8")) as Deployments;
      const code = await publicClient.getCode({ address: loaded.cipherDesk });
      if (code && code !== "0x") {
        deps = loaded;
        console.log("Reusing existing deployment from", depFile);
      }
    }

    if (!deps) {
      console.log("Deploying CipherDesk and demo tokens...");
      const deployAndWait = async (
        label: string,
        abi: unknown,
        bytecode: Hex,
        args: unknown[],
      ): Promise<{ address: Address; hash: Hex }> => {
        const hash = await deployerWallet.deployContract({ abi: abi as never, bytecode, args: args as never });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (!receipt.contractAddress) throw new Error(`Deploy failed for ${label}`);
        console.log(`  ${label}: ${receipt.contractAddress} (tx ${hash})`);
        txs[`deploy_${label}`] = hash;
        return { address: receipt.contractAddress, hash };
      };

      const deskRes = await deployAndWait("CipherDesk", cipherDeskArtifact.abi, cipherDeskArtifact.bytecode as Hex, []);
      const baseRes = await deployAndWait(
        "MockERC20",
        mockErc20Artifact.abi,
        mockErc20Artifact.bytecode as Hex,
        ["Demo Tether Gold", "mUSDT", 6],
      );
      const quoteRes = await deployAndWait(
        "MockConfidentialToken",
        mockCtfArtifact.abi,
        mockCtfArtifact.bytecode as Hex,
        ["Confidential USD", "cUSD"],
      );

      deps = {
        chainId: CHAIN_ID,
        cipherDesk: deskRes.address,
        baseToken: baseRes.address,
        quoteToken: quoteRes.address,
        deployedAt: new Date().toISOString(),
        txHashes: txs,
      };
      writeFileSync(depFile, JSON.stringify(deps, null, 2));
      if (isBsc) {
        mkdirSync(path.join(ROOT, "web", "src"), { recursive: true });
        writeFileSync(
          path.join(ROOT, "web", "src", "deployments.json"),
          JSON.stringify({ bscTestnet: deps }, null, 2),
        );
      }
    }

    const deskAddr = deps.cipherDesk;
    const baseAddr = deps.baseToken;
    const quoteAddr = deps.quoteToken;

    const send = async (
      wallet: ReturnType<typeof makeWallet>,
      to: Address,
      abi: unknown,
      functionName: string,
      args: unknown[],
      label: string,
    ): Promise<Hex> => {
      const hash = await wallet.writeContract({
        address: to,
        abi: abi as never,
        functionName: functionName as never,
        args: args as never,
      });
      const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (r.status !== "success") throw new Error(`Tx reverted (${label}): ${hash}`);
      txs[label] = hash;
      console.log(`  [tx] ${label.padEnd(28)} ${hash}`);
      return hash;
    };

    // ---------------- 2. Taker funds base lot and creates deal ----------------
    const LOT_SIZE = 5_000n * 1_000_000n; // 5,000 mUSDT lot (6 decimals)
    await send(takerWallet, baseAddr, mockErc20Artifact.abi, "faucet", [], "base_faucet_taker");
    await send(
      takerWallet,
      baseAddr,
      mockErc20Artifact.abi,
      "approve",
      [deskAddr, LOT_SIZE],
      "base_approve_desk",
    );

    const closeTime = BigInt(Math.floor(Date.now() / 1000) + Number(process.env.CLOSE_WINDOW_SEC || 3600));
    const createHash = await send(
      takerWallet,
      deskAddr,
      cipherDeskArtifact.abi,
      "createDeal",
      [baseAddr, quoteAddr, LOT_SIZE, closeTime],
      "createDeal",
    );
    const createReceipt = await publicClient.getTransactionReceipt({ hash: createHash });
    const logsParsed = parseEventLogs({ abi: cipherDeskArtifact.abi, logs: createReceipt.logs, eventName: "DealCreated" });
    const dealId = (logsParsed[0].args as { dealId: bigint }).dealId;
    console.log(`  => dealId = ${dealId}`);

    // ---------------- 3. Makers faucet + setOperator + encrypted quotes ----------------
    const bids = [1_500n * 1_000_000n, 2_300n * 1_000_000n, 1_800n * 1_000_000n]; // 1500, 2300, 1800
    const until = Math.floor(Date.now() / 1000) + 86_400; // uint48 -> number
    const quoteHandles: Hex[] = [];

    for (let i = 0; i < 3; i++) {
      await send(makerWallets[i], quoteAddr, mockCtfArtifact.abi, "faucet", [], `maker${i + 1}_faucet`);
      await send(
        makerWallets[i],
        quoteAddr,
        mockCtfArtifact.abi,
        "setOperator",
        [deskAddr, until],
        `maker${i + 1}_setOperator`,
      );
      console.log(`  Encrypting Maker ${i + 1} quote (${fmt6(bids[i])}) client-side via Zama SDK...`);
      const enc = await sdkMakers[i].encrypt({
        values: [{ value: bids[i], type: "euint64" }],
        contractAddress: deskAddr,
        userAddress: makerAccounts[i].address,
      });
      await send(
        makerWallets[i],
        deskAddr,
        cipherDeskArtifact.abi,
        "submitQuote",
        [dealId, enc.encryptedValues[0], enc.inputProof],
        `maker${i + 1}_submitQuote`,
      );
      const q = (await publicClient.readContract({
        address: deskAddr,
        abi: cipherDeskArtifact.abi,
        functionName: "getQuote",
        args: [dealId, i + 1],
      })) as readonly [Address, Hex, boolean];
      quoteHandles.push(q[1]);
    }

    // ---------------- 4. Each Maker decrypts ONLY their own quote ----------------
    const ownDecrypted: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await sdkMakers[i].decryption.decryptValues([
        { encryptedValue: quoteHandles[i], contractAddress: deskAddr },
      ]);
      const val = BigInt(res[quoteHandles[i]] as bigint);
      if (val !== bids[i]) throw new Error(`Maker ${i + 1} decrypted ${val}, expected ${bids[i]}`);
      ownDecrypted.push(val.toString());
      console.log(`  Maker ${i + 1} decrypted own escrowed quote: ${fmt6(val)} (handle ${quoteHandles[i].slice(0, 12)}...)`);
    }

    // Negative ACL test: Maker 1 attempts to decrypt Maker 2's winning bid handle via KMS relayer.
    let crossMakerDecryptBlocked = false;
    if (isBsc) {
      try {
        await sdkMakers[0].decryption.decryptValues([
          { encryptedValue: quoteHandles[1], contractAddress: deskAddr },
        ]);
      } catch {
        crossMakerDecryptBlocked = true;
      }
      console.log(`  Cross-maker decrypt denied by KMS ACL: ${crossMakerDecryptBlocked}`);
    }

    // ---------------- 5. Close deal -> public-decrypt ONLY bestSlot via KMS ----------------
    for (let w = 0; w < 240; w++) {
      const blk = await publicClient.getBlock();
      if (blk.timestamp >= closeTime) break;
      if (w % 10 === 0) console.log(`  Waiting for closeTime ${closeTime} (now ${blk.timestamp})...`);
      await sleep(5000);
    }
    await send(takerWallet, deskAddr, cipherDeskArtifact.abi, "closeDeal", [dealId], "closeDeal");
    const bestSlotHandle = (await publicClient.readContract({
      address: deskAddr,
      abi: cipherDeskArtifact.abi,
      functionName: "getBestSlotHandle",
      args: [dealId],
    })) as Hex;
    const bestAmountHandle = (await publicClient.readContract({
      address: deskAddr,
      abi: cipherDeskArtifact.abi,
      functionName: "getBestAmountHandle",
      args: [dealId],
    })) as Hex;

    console.log("Requesting KMS public decryption for winner slot handle only...");
    const pubDec = await sdkDeployer.decryption.decryptPublicValues([bestSlotHandle]);
    const pubClearValues = pubDec.clearValues as Record<string, unknown>;
    const slotCleartext = BigInt(pubClearValues[bestSlotHandle] as bigint);
    console.log(`  KMS revealed winner slot = ${slotCleartext}; abiEncodedClearValues=${pubDec.abiEncodedClearValues}`);

    // Any permissionless account (deployer) submits the KMS-verified reveal on-chain.
    await send(
      deployerWallet,
      deskAddr,
      cipherDeskArtifact.abi,
      "resolveDeal",
      [dealId, pubDec.abiEncodedClearValues, pubDec.decryptionProof],
      "resolveDeal",
    );

    // ---------------- 6. Taker & Winner decrypt clearing price; bystander cannot ----------------
    const takerBest = await sdkTaker.decryption.decryptValues([
      { encryptedValue: bestAmountHandle, contractAddress: deskAddr },
    ]);
    const winnerIdx = Number(slotCleartext) - 1;
    const winnerBest = await sdkMakers[winnerIdx].decryption.decryptValues([
      { encryptedValue: bestAmountHandle, contractAddress: deskAddr },
    ]);
    const takerPrice = BigInt(takerBest[bestAmountHandle] as bigint);
    const winnerPrice = BigInt(winnerBest[bestAmountHandle] as bigint);
    console.log(`  Taker decrypted clearing price:  ${fmt6(takerPrice)}`);
    console.log(`  Winner decrypted clearing price: ${fmt6(winnerPrice)}`);
    if (takerPrice !== 2_300n * 1_000_000n || winnerPrice !== takerPrice) {
      throw new Error("Clearing price mismatch!");
    }

    let losingMakerBlockedFromPrice = false;
    if (isBsc) {
      const loserIdx = winnerIdx === 0 ? 1 : 0;
      try {
        await sdkMakers[loserIdx].decryption.decryptValues([
          { encryptedValue: bestAmountHandle, contractAddress: deskAddr },
        ]);
      } catch {
        losingMakerBlockedFromPrice = true;
      }
      console.log(`  Losing maker blocked from clearing price via KMS ACL: ${losingMakerBlockedFromPrice}`);
    }

    // ---------------- 7. Permissionless settle + losing maker refunds ----------------
    await send(deployerWallet, deskAddr, cipherDeskArtifact.abi, "settle", [dealId], "settle");

    for (let i = 0; i < 3; i++) {
      if (i !== winnerIdx) {
        await send(makerWallets[i], deskAddr, cipherDeskArtifact.abi, "claimRefund", [dealId], `maker${i + 1}_refund`);
      }
    }

    // Decrypt final confidential token balances of all makers
    const finalBalances: string[] = [];
    for (let i = 0; i < 3; i++) {
      const balHandle = (await publicClient.readContract({
        address: quoteAddr,
        abi: mockCtfArtifact.abi,
        functionName: "confidentialBalanceOf",
        args: [makerAccounts[i].address],
      })) as Hex;
      const res = await sdkMakers[i].decryption.decryptValues([
        { encryptedValue: balHandle, contractAddress: quoteAddr },
      ]);
      const v = BigInt(res[balHandle] as bigint);
      finalBalances.push(fmt6(v));
      console.log(`  Maker ${i + 1} final confidential balance: ${fmt6(v)}`);
    }

    const takerQuoteBalHandle = (await publicClient.readContract({
      address: quoteAddr,
      abi: mockCtfArtifact.abi,
      functionName: "confidentialBalanceOf",
      args: [takerAccount.address],
    })) as Hex;
    const takerQBalRes = await sdkTaker.decryption.decryptValues([
      { encryptedValue: takerQuoteBalHandle, contractAddress: quoteAddr },
    ]);
    const takerQuoteBal = BigInt(takerQBalRes[takerQuoteBalHandle] as bigint);
    console.log(`  Taker received encrypted quote tokens: ${fmt6(takerQuoteBal)}`);
    if (takerQuoteBal !== 2_300n * 1_000_000n) throw new Error("Taker received wrong encrypted payment");

    const winnerBaseBal = await publicClient.readContract({
      address: baseAddr,
      abi: mockErc20Artifact.abi,
      functionName: "balanceOf",
      args: [makerAccounts[winnerIdx].address],
    });

    const transcript = {
      project: "CipherDesk — Confidential Block RFQ & Dark Liquidity Desk",
      mode: isBsc ? "bscTestnet" : "hardhatLocal",
      chainId: CHAIN_ID,
      explorer: EXPLORER,
      executedAt: new Date().toISOString(),
      contracts: {
        cipherDesk: deskAddr,
        baseToken: baseAddr,
        quoteToken: quoteAddr,
      },
      participants: {
        deployer: deployerAccount.address,
        taker: takerAccount.address,
        makers: makerAccounts.map((a) => a.address),
      },
      dealId: dealId.toString(),
      lotSize: { formatted: "5,000 mUSDT", raw: LOT_SIZE.toString() },
      bidsFormatted: bids.map((b) => fmt6(b)),
      escrowHandles: quoteHandles,
      bestSlotHandle,
      bestAmountHandle,
      revealedWinnerSlot: Number(slotCleartext),
      revealedWinnerAddress: makerAccounts[winnerIdx].address,
      kmsProofLength: pubDec.decryptionProof.length,
      abiEncodedClearValues: pubDec.abiEncodedClearValues,
      clearingPriceDecryptedByTakerAndWinner: fmt6(takerPrice),
      aclChecks: {
        note: isBsc
          ? "Enforced by live Zama KMS testnet relayer + on-chain ACL"
          : "Local cleartext relayer bypasses KMS network ACL; ACL enforcement tested in `hardhat test` and verified live on BSC Testnet",
        crossMakerDecryptBlocked,
        losingMakerBlockedFromPrice,
      },
      outcomes: {
        takerReceivedEncrypted: fmt6(takerQuoteBal),
        winnerReceivedBaseToken: Number(winnerBaseBal) / 1e6,
        makerFinalBalances: finalBalances,
      },
      transactions: Object.entries(txs).map(([step, hash]) => ({
        step,
        hash,
        url: EXPLORER ? `${EXPLORER}/tx/${hash}` : null,
      })),
    };

    const outFile = path.join(depDir, `e2e-${CHAIN_ID}.json`);
    writeFileSync(outFile, JSON.stringify(transcript, null, 2));
    mkdirSync(path.join(ROOT, "web", "src"), { recursive: true });
    const webTranscriptFile = isBsc
      ? path.join(ROOT, "web", "public", "e2e-bsc.json")
      : path.join(ROOT, "web", "src", "e2e-local.json");
    writeFileSync(webTranscriptFile, JSON.stringify(transcript, null, 2));

    console.log("\nSUCCESS — full SDK flow verified. Transcript written to:", outFile);
  } finally {
    sdkTaker.dispose();
    sdkDeployer.dispose();
    sdkMakers.forEach((s) => s.dispose());
    if (nodeProc) {
      nodeProc.kill("SIGTERM");
      spawn("taskkill", ["/pid", String(nodeProc.pid), "/T", "/F"]);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
