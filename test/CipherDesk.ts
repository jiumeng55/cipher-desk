import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { encodeAbiParameters } from 'viem';
import type { Address } from 'viem';

void describe('CipherDesk — Confidential Block RFQ on FHEVM', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const publicClient = await viem.getPublicClient();

  const LOT_SIZE = 50_000_000n; // 50 base tokens (6 decimals)
  const SCALE = 1_000_000n; // quoteToken decimals = 6
  const FAUCET_BALANCE = 1_000_000_000_000n; // 1M * 1e6

  type SetupEnv = Awaited<ReturnType<typeof setupActors>>;
  type Wallet = SetupEnv['wallets']['m1W'];

  async function setupActors() {
    const wallets = await viem.getWalletClients();
    const [takerW, m1W, m2W, m3W, spectatorW, poorW] = wallets;

    const baseToken = await viem.deployContract('MockERC20', ['Mock Asset Lot', 'tASSET', 6]);
    const quoteToken = await viem.deployContract('MockConfidentialToken', ['Confidential Test USD', 'cTUSD']);
    const desk = await viem.deployContract('CipherDesk', []);

    await baseToken.write.faucet({ account: takerW.account });
    const until = Math.floor(Date.now() / 1000) + 86_400;
    for (const w of [m1W, m2W, m3W, poorW]) {
      if (w !== poorW) {
        await quoteToken.write.faucet({ account: w.account });
      }
      await quoteToken.write.setOperator([desk.address, until], { account: w.account });
    }

    const a = (w: (typeof wallets)[number]) => w.account.address as Address;
    return {
      baseToken,
      quoteToken,
      desk,
      wallets: { takerW, m1W, m2W, m3W, spectatorW, poorW },
      actors: { taker: a(takerW), m1: a(m1W), m2: a(m2W), m3: a(m3W), spectator: a(spectatorW), poor: a(poorW) },
    };
  }

  async function approveAndCreateDeal(env: SetupEnv, durationSec = 3600): Promise<bigint> {
    const { baseToken, quoteToken, desk, wallets } = env;
    await baseToken.write.approve([desk.address, LOT_SIZE], { account: wallets.takerW.account });
    const latest = await publicClient.getBlock();
    const closeTime = Number(latest.timestamp) + durationSec;
    await desk.write.createDeal([baseToken.address, quoteToken.address, LOT_SIZE, BigInt(closeTime)], {
      account: wallets.takerW.account,
    });
    return (await desk.read.nextDealId()) - 1n;
  }

  async function placeQuote(env: SetupEnv, dealId: bigint, makerW: Wallet, amountUnits: bigint) {
    const { desk } = env;
    const enc = await fhevm.helpers.encryptUint64({
      value: amountUnits,
      contractAddress: desk.address,
      userAddress: makerW.account.address,
    });
    const txHash = await desk.write.submitQuote([dealId, enc.externalEuint64, enc.inputProof], {
      account: makerW.account,
    });
    const hcu = await fhevm.computeTransactionHCU(txHash);
    console.log('    [HCU] submitQuote totalHCU=' + hcu.globalHCU + ', maxDepth=' + hcu.maxHCUDepth);
  }

  async function closeAndResolve(env: SetupEnv, dealId: bigint): Promise<number> {
    const { desk, wallets } = env;
    await desk.write.closeDeal([dealId], { account: wallets.takerW.account });
    const bestSlotHandle = await desk.read.getBestSlotHandle([dealId]);
    const reveal = await fhevm.helpers.decryptPublicUint32WithSignatures({ euint32: bestSlotHandle });
    await desk.write.resolveDeal(
      [dealId, reveal.checkSignaturesArgs.abiEncodedCleartexts, reveal.checkSignaturesArgs.decryptionProof],
      { account: wallets.spectatorW.account },
    );
    return reveal.clearValue;
  }

  async function getConfidentialBalance(env: SetupEnv, user: Address, decryptFor: Address): Promise<bigint> {
    const handle = await env.quoteToken.read.confidentialBalanceOf([user]);
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: env.quoteToken.address,
      userAddress: decryptFor,
    });
  }

  void it('1. complete 3-maker confidential RFQ: ACL privacy, atomic settlement and 100% refunds', async function () {
    const env = await setupActors();
    const { baseToken, desk, wallets, actors } = env;
    const dealId = await approveAndCreateDeal(env, 3600);

    assert.equal(await baseToken.read.balanceOf([desk.address]), LOT_SIZE);

    await placeQuote(env, dealId, wallets.m1W, 1_500n * SCALE);
    await placeQuote(env, dealId, wallets.m2W, 2_300n * SCALE);
    await placeQuote(env, dealId, wallets.m3W, 1_800n * SCALE);
    assert.equal(await desk.read.getDealQuoteCount([dealId]), 3);

    const slot2Amount = (await desk.read.getQuote([dealId, 2]))[1];
    assert.equal(
      await fhevm.helpers.decryptUint64({
        euint64: slot2Amount,
        contractAddress: desk.address,
        userAddress: actors.m2,
      }),
      2_300n * SCALE,
    );

    const winningSlot = await closeAndResolve(env, dealId);
    assert.equal(winningSlot, 2);

    const deal = await desk.read.getDeal([dealId]);
    assert.equal(Number(deal[6]), 3);
    assert.equal((deal[7] as string).toLowerCase(), actors.m2.toLowerCase());

    const bestHandle = await desk.read.getBestAmountHandle([dealId]);
    for (const who of [actors.taker, actors.m2]) {
      assert.equal(
        await fhevm.helpers.decryptUint64({
          euint64: bestHandle,
          contractAddress: desk.address,
          userAddress: who,
        }),
        2_300n * SCALE,
      );
    }

    await assert.rejects(
      fhevm.helpers.decryptUint64({
        euint64: bestHandle,
        contractAddress: desk.address,
        userAddress: actors.spectator,
      }),
    );

    const losingHandle = (await desk.read.getQuote([dealId, 1]))[1];
    await assert.rejects(
      fhevm.helpers.decryptUint64({
        euint64: losingHandle,
        contractAddress: desk.address,
        userAddress: actors.m3,
      }),
    );

    await desk.write.settle([dealId], { account: wallets.spectatorW.account });

    assert.equal(await baseToken.read.balanceOf([actors.m2]), LOT_SIZE);
    assert.equal(await baseToken.read.balanceOf([desk.address]), 0n);
    assert.equal(await getConfidentialBalance(env, actors.taker, actors.taker), 2_300n * SCALE);
    assert.equal(await getConfidentialBalance(env, actors.m2, actors.m2), FAUCET_BALANCE - 2_300n * SCALE);

    await desk.write.claimRefund([dealId], { account: wallets.m1W.account });
    await desk.write.claimRefund([dealId], { account: wallets.m3W.account });
    assert.equal(await getConfidentialBalance(env, actors.m1, actors.m1), FAUCET_BALANCE);
    assert.equal(await getConfidentialBalance(env, actors.m3, actors.m3), FAUCET_BALANCE);

    await assert.rejects(desk.write.claimRefund([dealId], { account: wallets.m2W.account }));
    await assert.rejects(desk.write.claimRefund([dealId], { account: wallets.m1W.account }));
    await assert.rejects(desk.write.settle([dealId], { account: wallets.takerW.account }));
  });

  void it('2. credits ACTUAL escrowed amounts: an underfunded maker cannot bluff a higher bid', async function () {
    const env = await setupActors();
    const { desk, wallets, actors } = env;
    const dealId = await approveAndCreateDeal(env, 3600);

    await placeQuote(env, dealId, wallets.poorW, 900_000n * SCALE);
    await placeQuote(env, dealId, wallets.m1W, 100n * SCALE);

    await closeAndResolve(env, dealId);

    const deal = await desk.read.getDeal([dealId]);
    assert.equal((deal[7] as string).toLowerCase(), actors.m1.toLowerCase());

    await desk.write.settle([dealId], { account: wallets.spectatorW.account });
    assert.equal(await getConfidentialBalance(env, actors.taker, actors.taker), 100n * SCALE);
    assert.equal(await getConfidentialBalance(env, actors.poor, actors.poor), 0n);
  });

  void it('3. rejects forged cleartexts and replayed proofs via FHE.checkSignatures', async function () {
    const env = await setupActors();
    const { desk, wallets } = env;
    const dealId = await approveAndCreateDeal(env, 3600);
    await placeQuote(env, dealId, wallets.m1W, 1_000n * SCALE);
    await placeQuote(env, dealId, wallets.m2W, 2_000n * SCALE);

    await desk.write.closeDeal([dealId], { account: wallets.takerW.account });
    const bestSlotHandle = await desk.read.getBestSlotHandle([dealId]);
    const reveal = await fhevm.helpers.decryptPublicUint32WithSignatures({ euint32: bestSlotHandle });

    const forged = encodeAbiParameters([{ type: 'uint32' }], [1]);
    await assert.rejects(
      desk.write.resolveDeal([dealId, forged, reveal.checkSignaturesArgs.decryptionProof], {
        account: wallets.spectatorW.account,
      }),
    );

    await desk.write.resolveDeal(
      [dealId, reveal.checkSignaturesArgs.abiEncodedCleartexts, reveal.checkSignaturesArgs.decryptionProof],
      { account: wallets.spectatorW.account },
    );

    await assert.rejects(
      desk.write.resolveDeal(
        [dealId, reveal.checkSignaturesArgs.abiEncodedCleartexts, reveal.checkSignaturesArgs.decryptionProof],
        { account: wallets.spectatorW.account },
      ),
    );
  });

  void it('4. enforces close-window rules and blocks quotes after close', async function () {
    const env = await setupActors();
    const { desk, wallets } = env;
    const dealId = await approveAndCreateDeal(env, 3600);
    await placeQuote(env, dealId, wallets.m1W, 500n * SCALE);

    await assert.rejects(desk.write.closeDeal([dealId], { account: wallets.m2W.account }));
    await closeAndResolve(env, dealId);
    await assert.rejects(placeQuote(env, dealId, wallets.m2W, 9_999n * SCALE));
  });

  void it('5. forbids self-bidding and duplicate maker quotes, and refunds unfilled/empty deals', async function () {
    const env = await setupActors();
    const { desk, baseToken, wallets, actors } = env;
    const dealId = await approveAndCreateDeal(env, 3600);

    await assert.rejects(placeQuote(env, dealId, wallets.takerW, 5_000n * SCALE));
    await placeQuote(env, dealId, wallets.m1W, 1_000n * SCALE);
    await assert.rejects(placeQuote(env, dealId, wallets.m1W, 2_000n * SCALE));

    const deal2 = await approveAndCreateDeal(env, 3600);
    assert.equal(await baseToken.read.balanceOf([actors.taker]), FAUCET_BALANCE - 2n * LOT_SIZE);
    await desk.write.cancelUnfilled([deal2], { account: wallets.takerW.account });
    assert.equal(await baseToken.read.balanceOf([actors.taker]), FAUCET_BALANCE - 1n * LOT_SIZE);

    const deal3 = await approveAndCreateDeal(env, 120);
    const testClient = await viem.getTestClient();
    await testClient.increaseTime({ seconds: 180 });
    await testClient.mine({ blocks: 1 });
    await desk.write.closeDeal([deal3], { account: wallets.spectatorW.account });
    const d3 = await desk.read.getDeal([deal3]);
    assert.equal(Number(d3[6]), 5);
    void dealId;
  });
});
