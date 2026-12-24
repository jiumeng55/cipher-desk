import React, { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, isAddress, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { DESK_ABI, ERC20_ABI, CTF_ABI, STATUS_LABELS } from "./abi";
import {
  BSCSCAN_TESTNET,
  ensureBscTestnet,
  getBrowserSdk,
  getInjectedProvider,
  makeWalletClient,
  publicClient,
  type Eip1193,
} from "./fhe";
import deploymentsData from "./deployments.json";
import localTrace from "./e2e-local.json";

interface DeploymentInfo {
  chainId: number;
  cipherDesk: Address;
  baseToken: Address;
  quoteToken: Address;
}

interface DealView {
  dealId: bigint;
  taker: Address;
  baseToken: Address;
  quoteToken: Address;
  baseAmount: bigint;
  closeTime: bigint;
  quoteCount: number;
  status: number;
  winner: Address;
  winnerSlot: number;
}

interface LogItem {
  id: number;
  label: string;
  detail: string;
  kind: "ok" | "err" | "info";
  txHash?: string;
  time: string;
}

const defaultDeployment = (deploymentsData as { bscTestnet: DeploymentInfo | null }).bscTestnet;

const errMsg = (e: unknown): string => (e as { shortMessage?: string })?.shortMessage || (e as Error)?.message || String(e);
const short = (s: string) => (s && s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);
const pick = (obj: unknown, key: string, idx: number): unknown =>
  (obj as Record<string, unknown>)[key] ?? (obj as unknown[])[idx];

function fmtTs(ts: bigint): string {
  if (!ts || ts === 0n) return "-";
  const d = new Date(Number(ts) * 1000);
  return d.toLocaleTimeString();
}

export default function App() {
  const [tab, setTab] = useState<"desk" | "privacy" | "trace">("desk");
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [provider, setProvider] = useState<Eip1193 | undefined>(() => getInjectedProvider());
  const [tBNBBalance, setTBNBBalance] = useState<string>("");

  const [deskAddrInput, setDeskAddrInput] = useState<string>(defaultDeployment?.cipherDesk || "");
  const [baseTokenInput, setBaseTokenInput] = useState<string>(defaultDeployment?.baseToken || "");
  const [quoteTokenInput, setQuoteTokenInput] = useState<string>(defaultDeployment?.quoteToken || "");

  const [contractDeployed, setContractDeployed] = useState<boolean>(false);
  const [deals, setDeals] = useState<DealView[]>([]);
  const [selectedDealId, setSelectedDealId] = useState<bigint | null>(null);
  const [baseSymbol, setBaseSymbol] = useState<string>("base ERC-20");

  // Taker form
  const [lotSize, setLotSize] = useState<string>("5000");
  const [durationMin, setDurationMin] = useState<string>("60");
  const [skipFaucet, setSkipFaucet] = useState<boolean>(false);

  // Maker form
  const [bidAmount, setBidAmount] = useState<string>("1800");
  const [mySlot, setMySlot] = useState<number>(0);
  const [myQuoteHandle, setMyQuoteHandle] = useState<Hex | null>(null);
  const [myDecryptedBid, setMyDecryptedBid] = useState<string | null>(null);
  const [myConfBal, setMyConfBal] = useState<string | null>(null);

  // Reveal / settlement state
  const [kmsResult, setKmsResult] = useState<{ slot: string; clearValues: string; proof: string } | null>(null);
  const [decryptedPrice, setDecryptedPrice] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogItem[]>([]);

  // Trace tab data
  const [bscTrace, setBscTrace] = useState<typeof localTrace | null>(null);

  const deskAddress = isAddress(deskAddrInput) ? (deskAddrInput as Address) : null;
  const baseTokenAddr = isAddress(baseTokenInput) ? (baseTokenInput as Address) : null;
  const quoteTokenAddr = isAddress(quoteTokenInput) ? (quoteTokenInput as Address) : null;

  const selectedDeal = useMemo(
    () => deals.find((d) => d.dealId === selectedDealId) || deals[0] || null,
    [deals, selectedDealId],
  );

  const addLog = useCallback((label: string, detail: string, kind: LogItem["kind"], txHash?: string) => {
    setLogs((prev) => [
      { id: Date.now() + Math.random(), label, detail, kind, txHash, time: new Date().toLocaleTimeString() },
      ...prev.slice(0, 39),
    ]);
  }, []);

  useEffect(() => {
    const p = getInjectedProvider();
    setProvider(p);
    fetch(`${window.location.origin}/e2e-bsc.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (j && j.chainId === 97) setBscTrace(j);
      })
      .catch(() => {});

    if (!p) return;
    p.request({ method: "eth_accounts" })
      .then((accs) => {
        const list = accs as string[];
        if (list && list[0]) setAccount(list[0] as Address);
      })
      .catch(() => {});
    p.request({ method: "eth_chainId" })
      .then((id) => setChainId(parseInt(id as string, 16)))
      .catch(() => {});

    const onAccounts = (accs: unknown) => {
      const list = (accs as string[]) || [];
      setAccount(list[0] ? (list[0] as Address) : null);
      setMyDecryptedBid(null);
      setDecryptedPrice(null);
    };
    const onChain = (cid: unknown) => setChainId(parseInt(String(cid), 16));
    p.on?.("accountsChanged", onAccounts);
    p.on?.("chainChanged", onChain);
    return () => {
      p.removeListener?.("accountsChanged", onAccounts);
      p.removeListener?.("chainChanged", onChain);
    };
  }, []);

  useEffect(() => {
    if (!account) {
      setTBNBBalance("");
      return;
    }
    publicClient.getBalance({ address: account }).then((b) => setTBNBBalance(Number(formatUnits(b, 18)).toFixed(4))).catch(() => {});
  }, [account, contractDeployed]);

  const readDeal = useCallback(
    async (desk: Address, dealId: bigint): Promise<DealView> => {
      const res = await publicClient.readContract({
        address: desk,
        abi: DESK_ABI,
        functionName: "getDeal",
        args: [dealId],
      });
      return {
        dealId,
        taker: pick(res, "taker", 0) as Address,
        baseToken: pick(res, "baseToken", 1) as Address,
        quoteToken: pick(res, "quoteToken", 2) as Address,
        baseAmount: BigInt(pick(res, "baseAmount", 3) as bigint),
        closeTime: BigInt(pick(res, "closeTime", 4) as bigint),
        quoteCount: Number(pick(res, "quoteCount", 5) as number),
        status: Number(pick(res, "status", 6) as number),
        winner: pick(res, "winner", 7) as Address,
        winnerSlot: Number(pick(res, "winnerSlot", 8) as number),
      };
    },
    [],
  );

  const refreshDeals = useCallback(async () => {
    if (!deskAddress) {
      setContractDeployed(false);
      setDeals([]);
      return;
    }
    try {
      const code = await publicClient.getCode({ address: deskAddress });
      const deployed = Boolean(code && code !== "0x");
      setContractDeployed(deployed);
      if (!deployed) {
        setDeals([]);
        return;
      }
      const nextId = (await publicClient.readContract({
        address: deskAddress,
        abi: DESK_ABI,
        functionName: "nextDealId",
      })) as bigint;
      const start = nextId > 30n ? nextId - 30n : 1n;
      const list: DealView[] = [];
      for (let i = nextId - 1n; i >= start; i--) {
        list.push(await readDeal(deskAddress, i));
      }
      setDeals(list);
      if (list.length && selectedDealId === null) setSelectedDealId(list[0].dealId);
      if (list.length && baseTokenAddr) {
        try {
          const sym = (await publicClient.readContract({
            address: list[0].baseToken,
            abi: ERC20_ABI,
            functionName: "symbol",
          })) as string;
          setBaseSymbol(sym || "base ERC-20");
        } catch {}
      }
    } catch (e) {
      console.warn("refreshDeals error", e);
    }
  }, [deskAddress, baseTokenAddr, readDeal, selectedDealId]);

  useEffect(() => {
    refreshDeals();
    const t = setInterval(refreshDeals, 15_000);
    return () => clearInterval(t);
  }, [deskAddrInput]); // eslint-disable-line react-hooks/exhaustive-deps

  const connectWallet = async () => {
    const p = getInjectedProvider();
    if (!p) {
      addLog("Wallet", "No injected EVM wallet detected. Install MetaMask or Rabby to interact with BSC Testnet.", "err");
      return;
    }
    await ensureBscTestnet(p);
    const accs = (await p.request({ method: "eth_requestAccounts" })) as string[];
    setAccount(accs[0] as Address);
    setChainId(97);
    setProvider(p);
    addLog("Wallet connected", accs[0], "ok");
  };

  const getContext = () => {
    if (!account || !provider) throw new Error("Connect your EVM wallet first.");
    if (!deskAddress) throw new Error("Enter a valid CipherDesk contract address on BSC Testnet.");
    const walletClient = makeWalletClient(provider, account);
    const sdk = getBrowserSdk(account, walletClient);
    return { walletClient, sdk, desk: deskAddress };
  };

  const runWrite = async (
    label: string,
    to: Address,
    abi: typeof DESK_ABI | typeof ERC20_ABI | typeof CTF_ABI,
    functionName: string,
    args: unknown[],
  ): Promise<Hex> => {
    const { walletClient } = getContext();
    setBusyLabel(label);
    addLog(label, "Transaction submitted to wallet…", "info");
    try {
      const hash = (await walletClient.writeContract({
        address: to,
        abi,
        functionName,
        args,
      } as never)) as Hex;
      addLog(label, "Broadcasting to BSC Testnet…", "info", hash);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error(`Transaction reverted (${hash})`);
      addLog(label, "Confirmed on BSC Testnet", "ok", hash);
      return hash;
    } finally {
      setBusyLabel(null);
    }
  };

  // ---- Taker actions ----
  const onCreateDeal = async () => {
    try {
      if (!baseTokenAddr || !quoteTokenAddr) throw new Error("Base token and ERC-7984 quote token addresses required.");
      const { desk } = getContext();
      const lotRaw = parseUnits(lotSize, 6);
      const mins = Math.max(1, Number(durationMin) || 60);
      if (!skipFaucet) {
        await runWrite("Faucet base ERC-20", baseTokenAddr, ERC20_ABI, "faucet", []);
      }
      await runWrite("Approve base lot", baseTokenAddr, ERC20_ABI, "approve", [desk, lotRaw]);
      const closeTime = BigInt(Math.floor(Date.now() / 1000) + mins * 60);
      const hash = await runWrite("Create confidential RFQ", desk, DESK_ABI, "createDeal", [
        baseTokenAddr,
        quoteTokenAddr,
        lotRaw,
        closeTime,
      ]);
      const rc = await publicClient.getTransactionReceipt({ hash });
      const parsed = publicClient;
      void parsed;
      void rc;
      await refreshDeals();
    } catch (e) {
      addLog("Create RFQ failed", errMsg(e), "err");
    }
  };

  const onCancelUnfilled = async () => {
    try {
      if (!selectedDeal) return;
      await runWrite("Cancel unfilled RFQ", getContext().desk, DESK_ABI, "cancelUnfilled", [selectedDeal.dealId]);
      await refreshDeals();
    } catch (e) {
      addLog("Cancel failed", errMsg(e), "err");
    }
  };

  // ---- Maker actions ----
  const effectiveQuoteToken = selectedDeal?.quoteToken || quoteTokenAddr;

  const onFaucetQuote = async () => {
    try {
      if (!effectiveQuoteToken) throw new Error("Quote token address missing.");
      await runWrite("Faucet confidential cUSD", effectiveQuoteToken, CTF_ABI, "faucet", []);
    } catch (e) {
      addLog("Faucet failed", errMsg(e), "err");
    }
  };

  const onSetOperator = async () => {
    try {
      const { desk } = getContext();
      if (!effectiveQuoteToken) throw new Error("Quote token address missing.");
      const until = Math.floor(Date.now() / 1000) + 86_400;
      await runWrite("Authorize ERC-7984 operator", effectiveQuoteToken, CTF_ABI, "setOperator", [desk, until]);
    } catch (e) {
      addLog("setOperator failed", errMsg(e), "err");
    }
  };

  const onSubmitQuote = async () => {
    try {
      if (!selectedDeal || !account) throw new Error("Select an Open deal and connect wallet.");
      const { desk, sdk } = getContext();
      const bidRaw = parseUnits(bidAmount, 6);
      setBusyLabel("Encrypting quote with Zama SDK (ZK proof)…");
      addLog("FHE encryption", `Encrypting ${bidAmount} into euint64 for CipherDesk…`, "info");
      const enc = await sdk.encrypt({
        values: [{ value: bidRaw, type: "euint64" }],
        contractAddress: desk,
        userAddress: account,
      });
      setBusyLabel(null);
      await runWrite("Submit encrypted quote", desk, DESK_ABI, "submitQuote", [
        selectedDeal.dealId,
        enc.encryptedValues[0],
        enc.inputProof,
      ]);
      await refreshDeals();
      await refreshMyQuote(selectedDeal.dealId);
    } catch (e) {
      setBusyLabel(null);
      addLog("Submit quote failed", errMsg(e), "err");
    }
  };

  const refreshMyQuote = async (dealId: bigint) => {
    try {
      if (!deskAddress || !account) return;
      const slot = (await publicClient.readContract({
        address: deskAddress,
        abi: DESK_ABI,
        functionName: "makerSlot",
        args: [dealId, account],
      })) as number;
      setMySlot(Number(slot));
      if (Number(slot) > 0) {
        const q = await publicClient.readContract({
          address: deskAddress,
          abi: DESK_ABI,
          functionName: "getQuote",
          args: [dealId, Number(slot)],
        });
        setMyQuoteHandle(pick(q, "amount", 1) as Hex);
      } else {
        setMyQuoteHandle(null);
        setMyDecryptedBid(null);
      }
      const qt = effectiveQuoteToken || quoteTokenAddr;
      if (qt) {
        const balHandle = (await publicClient.readContract({
          address: qt,
          abi: CTF_ABI,
          functionName: "confidentialBalanceOf",
          args: [account],
        })) as Hex;
        if (balHandle && balHandle !== zeroAddress) setMyConfBal(balHandle);
      }
    } catch (e) {
      console.warn(e);
    }
  };

  useEffect(() => {
    if (selectedDeal) refreshMyQuote(selectedDeal.dealId);
  }, [selectedDeal?.dealId, account]); // eslint-disable-line react-hooks/exhaustive-deps

  const onDecryptMyBid = async () => {
    try {
      if (!myQuoteHandle || !account) throw new Error("No quote handle found for your wallet on this deal.");
      const { desk, sdk } = getContext();
      setBusyLabel("Decrypting your quote (EIP-712 permit)…");
      const res = await sdk.decryption.decryptValues([
        { encryptedValue: myQuoteHandle, contractAddress: desk },
      ]);
      const val = BigInt(res[myQuoteHandle] as bigint);
      setMyDecryptedBid(formatUnits(val, 6));
      addLog("ACL verified", `Decrypted your own escrowed bid: ${formatUnits(val, 6)}`, "ok");
    } catch (e) {
      addLog("Decrypt denied", errMsg(e), "err");
    } finally {
      setBusyLabel(null);
    }
  };

  const onDecryptBalance = async () => {
    try {
      const qt = effectiveQuoteToken || quoteTokenAddr;
      if (!qt || !account) throw new Error("Quote token missing.");
      const { sdk } = getContext();
      setBusyLabel("Decrypting confidential balance…");
      const handle = (await publicClient.readContract({
        address: qt,
        abi: CTF_ABI,
        functionName: "confidentialBalanceOf",
        args: [account],
      })) as Hex;
      const res = await sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: qt }]);
      const val = BigInt(res[handle] as bigint);
      addLog("Confidential balance", `${formatUnits(val, 6)} cUSD`, "ok");
    } catch (e) {
      addLog("Balance decrypt failed", errMsg(e), "err");
    } finally {
      setBusyLabel(null);
    }
  };

  // ---- Reveal & settlement ----
  const onCloseDeal = async () => {
    try {
      if (!selectedDeal) return;
      await runWrite("Close RFQ for reveal", getContext().desk, DESK_ABI, "closeDeal", [selectedDeal.dealId]);
      await refreshDeals();
    } catch (e) {
      addLog("closeDeal failed", errMsg(e), "err");
    }
  };

  const onKmsReveal = async (submitOnChain: boolean) => {
    try {
      if (!selectedDeal) return;
      const { desk, sdk } = getContext();
      const bestSlotHandle = (await publicClient.readContract({
        address: desk,
        abi: DESK_ABI,
        functionName: "getBestSlotHandle",
        args: [selectedDeal.dealId],
      })) as Hex;
      setBusyLabel("Requesting Zama KMS public decryption of winner slot…");
      const pub = await sdk.decryption.decryptPublicValues([bestSlotHandle]);
      const slot = String(pub.clearValues[bestSlotHandle]);
      setKmsResult({ slot, clearValues: pub.abiEncodedClearValues, proof: pub.decryptionProof });
      setBusyLabel(null);
      addLog("KMS slot decrypted", `Winner slot = ${slot}; clearing price remains encrypted.`, "ok");
      if (submitOnChain) {
        await runWrite("Resolve deal with KMS proof", desk, DESK_ABI, "resolveDeal", [
          selectedDeal.dealId,
          pub.abiEncodedClearValues,
          pub.decryptionProof,
        ]);
        await refreshDeals();
      }
    } catch (e) {
      setBusyLabel(null);
      addLog("KMS reveal failed", errMsg(e), "err");
    }
  };

  const onSettle = async () => {
    try {
      if (!selectedDeal) return;
      await runWrite("Atomic settlement", getContext().desk, DESK_ABI, "settle", [selectedDeal.dealId]);
      await refreshDeals();
    } catch (e) {
      addLog("settle failed", errMsg(e), "err");
    }
  };

  const onDecryptClearingPrice = async () => {
    try {
      if (!selectedDeal || !account) return;
      const { desk, sdk } = getContext();
      const handle = (await publicClient.readContract({
        address: desk,
        abi: DESK_ABI,
        functionName: "getBestAmountHandle",
        args: [selectedDeal.dealId],
      })) as Hex;
      setBusyLabel("Decrypting clearing price (ACL: Taker & Winner only)…");
      const res = await sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: desk }]);
      const val = BigInt(res[handle] as bigint);
      setDecryptedPrice(formatUnits(val, 6));
      addLog("Clearing price decrypted", `${formatUnits(val, 6)} cUSD — ACL allowed`, "ok");
    } catch (e) {
      setDecryptedPrice(null);
      addLog("ACL denied (expected for non-Taker/Winner)", errMsg(e), "err");
    } finally {
      setBusyLabel(null);
    }
  };

  const onRefund = async () => {
    try {
      if (!selectedDeal) return;
      await runWrite("Claim losing quote refund", getContext().desk, DESK_ABI, "claimRefund", [selectedDeal.dealId]);
      await refreshDeals();
    } catch (e) {
      addLog("claimRefund failed", errMsg(e), "err");
    }
  };

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">C</div>
          <div>
            <div className="brand-title">CipherDesk</div>
            <div className="brand-sub">Confidential Block RFQ · Zama FHEVM</div>
          </div>
        </div>
        <div className="topbar-right">
          <span className="pill gold dot">BNB Chain · Testnet (97)</span>
          {account ? (
            <>
              <span className="pill mono">{tBNBBalance ? `${tBNBBalance} tBNB` : ""}</span>
              <span className="pill mint mono">{short(account)}</span>
            </>
          ) : (
            <button className="btn primary" onClick={connectWallet}>Connect Wallet</button>
          )}
        </div>
      </header>

      <div className="container">
        <section className="hero">
          <div className="hero-badges">
            <span className="pill mint">BNB Privacy Hackathon · Zama Track</span>
            <span className="pill">Solidity 0.8.27 · FHEVM 0.14</span>
            <span className="pill">ERC-7984 Confidential Tokens</span>
          </div>
          <h1>
            Institutional block liquidity with <span>sealed bids</span> and a private clearing price.
          </h1>
          <p>
            Takers escrow a public lot of a base asset and solicit competing quotes denominated in ERC-7984 confidential
            tokens. Makers bid in encrypted <code>euint64</code> values; the contract finds the highest <em>actually
            escrowed</em> quote homomorphically via <code>FHE.gt</code> + <code>FHE.select</code>. Only the winning slot
            index is ever revealed by Zama KMS — losing bids and the clearing price stay encrypted forever.
          </p>
          <div className="row">
            <button className="btn primary lg" onClick={() => setTab("desk")}>Open Trading Desk</button>
            <button className="btn lg" onClick={() => setTab("trace")}>Verified Execution Trace</button>
            <button className="btn ghost lg" onClick={() => setTab("privacy")}>Privacy & Threat Model</button>
          </div>
        </section>

        <div className="tabs">
          <button className={`tab ${tab === "desk" ? "active" : ""}`} onClick={() => setTab("desk")}>Live Trading Desk</button>
          <button className={`tab ${tab === "trace" ? "active" : ""}`} onClick={() => setTab("trace")}>Verified Execution Trace</button>
          <button className={`tab ${tab === "privacy" ? "active" : ""}`} onClick={() => setTab("privacy")}>Privacy & Gas Model</button>
        </div>

        {tab === "desk" && (
          <>
            <div className="config-bar">
              <div className="config-item">
                <div className="config-label">
                  <span>CipherDesk Contract (BSC Testnet)</span>
                  <span className={`status-badge ${contractDeployed ? "status-1" : "status-2"}`}>
                    {contractDeployed ? "Deployed" : "Not deployed yet"}
                  </span>
                </div>
                <input
                  className="config-input"
                  placeholder="0x… (paste deployed CipherDesk address)"
                  value={deskAddrInput}
                  onChange={(e) => {
                    setDeskAddrInput(e.target.value.trim());
                    setKmsResult(null);
                    setDecryptedPrice(null);
                  }}
                />
              </div>
              <div className="config-item">
                <div className="config-label">
                  <span>Base ERC-20 Token (public lot)</span>
                  {baseTokenAddr && (
                    <a href={`${BSCSCAN_TESTNET}/address/${baseTokenAddr}`} target="_blank" rel="noreferrer">BscScan</a>
                  )}
                </div>
                <input className="config-input" placeholder="0x… base ERC-20" value={baseTokenInput} onChange={(e) => setBaseTokenInput(e.target.value.trim())} />
              </div>
              <div className="config-item">
                <div className="config-label">
                  <span>Quote ERC-7984 Token (encrypted bids)</span>
                  {quoteTokenAddr && (
                    <a href={`${BSCSCAN_TESTNET}/address/${quoteTokenAddr}`} target="_blank" rel="noreferrer">BscScan</a>
                  )}
                </div>
                <input className="config-input" placeholder="0x… ERC-7984 quote token" value={quoteTokenInput} onChange={(e) => setQuoteTokenInput(e.target.value.trim())} />
              </div>
            </div>

            {!contractDeployed && (
              <div className="box gold mb12">
                {deskAddress
                  ? "No bytecode found at the configured CipherDesk address on BSC Testnet (chainId 97)."
                  : "CipherDesk is not yet deployed on BSC Testnet — the burner wallet is awaiting 0.05 tBNB from the official faucet. Paste a deployed address above to interact immediately."}
                {" "}You can still explore the <a onClick={() => setTab("trace")} style={{ cursor: "pointer" }}>verified end-to-end execution trace</a> and the full privacy model below.
              </div>
            )}

            <div className="grid-3">
              {/* Column 1: Taker */}
              <div className="card">
                <div className="card-head">
                  <h2>Taker · Create RFQ</h2>
                  <span className="step-tag">STEP 1</span>
                </div>
                <p className="card-desc">
                  Lock a fixed public lot of base ERC-20 into escrow. Counterparties see the lot size, never competing prices.
                </p>
                <div className="field">
                  <label>Public Lot Size (6-decimals, in {baseSymbol})</label>
                  <input className="input" value={lotSize} onChange={(e) => setLotSize(e.target.value)} />
                </div>
                <div className="field">
                  <label>Bidding Window (minutes, 1 min – 7 days)</label>
                  <input className="input" value={durationMin} onChange={(e) => setDurationMin(e.target.value)} />
                </div>
                <label className="small muted" style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
                  <input type="checkbox" checked={skipFaucet} onChange={(e) => setSkipFaucet(e.target.checked)} />
                  Skip mock faucet (I already hold base tokens)
                </label>
                <button className="btn primary" disabled={Boolean(busyLabel) || !contractDeployed} onClick={onCreateDeal}>
                  Faucet → Approve → Create Sealed RFQ
                </button>
                <div className="box small muted">
                  Publicly visible on-chain: <b>lot size</b>, token addresses, quote count, maker addresses, close time.
                  <br />Never public: individual bid amounts, running best amount, and final clearing price.
                </div>

                <div className="card-head mt8">
                  <h3>Open & Active RFQs</h3>
                  <button className="btn sm ghost" onClick={() => refreshDeals()}>Refresh</button>
                </div>
                <div className="deal-list">
                  {deals.length === 0 && <div className="muted small">No RFQs on-chain yet. Create the first block RFQ above.</div>}
                  {deals.map((d) => (
                    <div
                      key={String(d.dealId)}
                      className={`deal-item ${selectedDeal?.dealId === d.dealId ? "selected" : ""}`}
                      onClick={() => {
                        setSelectedDealId(d.dealId);
                        setKmsResult(null);
                        setDecryptedPrice(null);
                        setMyDecryptedBid(null);
                      }}
                    >
                      <div className="deal-item-top">
                        <span className="mono" style={{ fontWeight: 700 }}>RFQ #{String(d.dealId)}</span>
                        <span className={`status-badge status-${d.status}`}>{STATUS_LABELS[d.status]}</span>
                      </div>
                      <div className="deal-item-meta">
                        <span>Lot: {Number(formatUnits(d.baseAmount, 6)).toLocaleString()} units</span>
                        <span>Sealed quotes: {d.quoteCount}</span>
                      </div>
                      <div className="deal-item-meta">
                        <span>Taker: {short(d.taker)}</span>
                        <span>Close: {fmtTs(d.closeTime)}</span>
                      </div>
                    </div>
                  ))}
                </div>
                {selectedDeal && selectedDeal.status === 1 && selectedDeal.taker.toLowerCase() === account?.toLowerCase() && selectedDeal.quoteCount === 0 && (
                  <button className="btn sm" disabled={Boolean(busyLabel)} onClick={onCancelUnfilled}>
                    Cancel Unfilled RFQ #{String(selectedDeal.dealId)} (Taker refund)
                  </button>
                )}
              </div>

              {/* Column 2: Maker */}
              <div className="card">
                <div className="card-head">
                  <h2>Maker · Sealed Quote</h2>
                  <span className="step-tag">STEP 2</span>
                </div>
                {selectedDeal ? (
                  <>
                    <p className="card-desc">
                      Bidding on <b>RFQ #{String(selectedDeal.dealId)}</b> ({STATUS_LABELS[selectedDeal.status]}).
                      Your quote is escrowed atomically in encrypted form; competing bids are unreadable to you.
                    </p>
                    <div className="box">
                      <div className="kv"><span className="k">Public lot size</span><span className="v">{Number(formatUnits(selectedDeal.baseAmount, 6)).toLocaleString()}</span></div>
                      <div className="kv"><span className="k">Submitted quotes</span><span className="v">{selectedDeal.quoteCount} (amounts encrypted)</span></div>
                      <div className="kv"><span className="k">Quote token (ERC-7984)</span><span className="v">{short(selectedDeal.quoteToken)}</span></div>
                    </div>
                    <div className="row">
                      <button className="btn sm" disabled={Boolean(busyLabel) || !contractDeployed} onClick={onFaucetQuote}>
                        Faucet 1M cUSD
                      </button>
                      <button className="btn sm" disabled={Boolean(busyLabel) || !contractDeployed} onClick={onSetOperator}>
                        setOperator (24h)
                      </button>
                      <button className="btn sm ghost" disabled={Boolean(busyLabel) || !account} onClick={onDecryptBalance}>
                        My Encrypted Balance
                      </button>
                    </div>
                    <div className="field">
                      <label>Your Encrypted Bid (euint64, in quote token units)</label>
                      <input className="input" value={bidAmount} onChange={(e) => setBidAmount(e.target.value)} />
                    </div>
                    <button
                      className="btn primary"
                      disabled={Boolean(busyLabel) || selectedDeal.status !== 1 || !contractDeployed}
                      onClick={onSubmitQuote}
                    >
                      Encrypt Bid & Escrow on-chain
                    </button>

                    <div className="box mint">
                      <div className="kv"><span className="k">My quote slot</span><span className="v">{mySlot || "Not submitted"}</span></div>
                      <div className="kv"><span className="k">My escrow handle</span><span className="v">{myQuoteHandle ? short(myQuoteHandle) : "-"}</span></div>
                      {myDecryptedBid !== null && (
                        <div className="kv"><span className="k">Decrypted (ACL verified)</span><span className="v" style={{ color: "var(--mint)" }}>{myDecryptedBid}</span></div>
                      )}
                    </div>
                    <div className="row">
                      <button className="btn sm" disabled={Boolean(busyLabel) || !myQuoteHandle} onClick={onDecryptMyBid}>
                        Decrypt My Escrowed Bid
                      </button>
                      {selectedDeal.status !== 1 && mySlot > 0 && (
                        <button className="btn sm gold" disabled={Boolean(busyLabel)} onClick={onRefund}>
                          Claim Refund (if losing)
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="muted small">No deal selected. Create or load an RFQ on the left.</p>
                )}
              </div>

              {/* Column 3: Reveal & Settlement */}
              <div className="card">
                <div className="card-head">
                  <h2>Verifiable Reveal & Settlement</h2>
                  <span className="step-tag">STEP 3</span>
                </div>
                {selectedDeal ? (
                  <>
                    <p className="card-desc">
                      Permissionless lifecycle for <b>RFQ #{String(selectedDeal.dealId)}</b>. Zama KMS reveals only the
                      winning slot index; the clearing price ACL is granted solely to Taker and Winner.
                    </p>
                    <div className="box">
                      <div className="kv"><span className="k">Status</span><span className="v">{STATUS_LABELS[selectedDeal.status]}</span></div>
                      <div className="kv"><span className="k">Winner</span><span className="v">{selectedDeal.winner !== zeroAddress ? short(selectedDeal.winner) : "Pending"}</span></div>
                      <div className="kv"><span className="k">Winner slot</span><span className="v">{selectedDeal.winnerSlot || "Encrypted"}</span></div>
                      {decryptedPrice !== null && (
                        <div className="kv"><span className="k">Clearing price (private)</span><span className="v" style={{ color: "var(--mint)" }}>{decryptedPrice}</span></div>
                      )}
                    </div>
                    <button className="btn" disabled={Boolean(busyLabel) || selectedDeal.status !== 1} onClick={onCloseDeal}>
                      1. Close Bidding (Taker early or after deadline)
                    </button>
                    <button
                      className="btn gold"
                      disabled={Boolean(busyLabel) || selectedDeal.status !== 2}
                      onClick={() => onKmsReveal(true)}
                    >
                      2. KMS Reveal Slot + Resolve On-chain
                    </button>
                    <button
                      className="btn primary"
                      disabled={Boolean(busyLabel) || selectedDeal.status !== 3}
                      onClick={onSettle}
                    >
                      3. Settle Atomically (Anyone can call)
                    </button>
                    <div className="row tight">
                      <button className="btn sm ghost" disabled={Boolean(busyLabel) || selectedDeal.status < 3 || selectedDeal.status === 5} onClick={onDecryptClearingPrice}>
                        Decrypt Clearing Price
                      </button>
                      <button className="btn sm ghost" disabled={Boolean(busyLabel) || selectedDeal.status !== 2} onClick={() => onKmsReveal(false)}>
                        Inspect KMS Proof Only
                      </button>
                    </div>

                    {kmsResult && (
                      <div className="box mint">
                        <div>KMS winner slot cleartext: <b>{kmsResult.slot}</b></div>
                        <div className="small muted">abiEncodedClearValues: {kmsResult.clearValues}</div>
                        <div className="small muted">decryptionProof ({kmsResult.proof.length} chars): {short(kmsResult.proof)}…</div>
                      </div>
                    )}
                    <p className="small muted" style={{ margin: 0 }}>
                      Note: <code>Decrypt Clearing Price</code> will intentionally fail with an ACL error for losing makers
                      and bystanders. That failure is the privacy guarantee working as designed.
                    </p>
                  </>
                ) : (
                  <p className="muted small">Select a deal to run close, reveal and settlement steps.</p>
                )}
              </div>
            </div>
          </>
        )}

        {tab === "trace" && (
          <div className="stack">
            {bscTrace && (
              <div className="card" style={{ borderColor: "rgba(56,232,198,0.45)" }}>
                <div className="card-head">
                  <h2>Live BSC Testnet Execution (chainId 97, Real Zama KMS Relayer)</h2>
                  <span className="pill mint">BSC Testnet Verified</span>
                </div>
                <p className="card-desc">Executed at {bscTrace.executedAt} · Deal ID #{bscTrace.dealId} · Contracts: <a href={`${BSCSCAN_TESTNET}/address/${bscTrace.contracts.cipherDesk}`} target="_blank" rel="noreferrer">{bscTrace.contracts.cipherDesk}</a></p>
                <div className="row tight" style={{ flexWrap: "wrap" }}>
                  {bscTrace.transactions.map((t) => (
                    <a key={t.hash} className="btn sm" href={`${BSCSCAN_TESTNET}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                      {t.step} ↗
                    </a>
                  ))}
                </div>
              </div>
            )}

            <div className="card">
              <div className="card-head">
                <h2>End-to-End SDK Execution Trace</h2>
                <span className="pill gold">Local FHEVM Node (chainId {localTrace.chainId})</span>
              </div>
              <p className="card-desc">
                Full flow driven programmatically via official <code>@zama-fhe/sdk@3.10.0</code> (<code>encrypt</code>,
                per-user <code>decryptValues</code>, and KMS-style <code>decryptPublicValues</code>) against our deployed
                <code> CipherDesk.sol</code>, <code>MockERC20</code> and ERC-7984-compatible <code>MockConfidentialToken</code>.
                Executed at <b>{new Date(localTrace.executedAt).toLocaleString()}</b>.
              </p>

              <div className="grid-3">
                <div className="box">
                  <div className="kv"><span className="k">Public lot size</span><span className="v">{localTrace.lotSize.formatted}</span></div>
                  <div className="kv"><span className="k">Bids (plaintext in test)</span><span className="v">{localTrace.bidsFormatted.join(" / ")}</span></div>
                  <div className="kv"><span className="k">KMS slot revealed</span><span className="v">{localTrace.revealedWinnerSlot} (Maker 2)</span></div>
                  <div className="kv"><span className="k">Clearing price ACL</span><span className="v">Taker + Winner decrypted {localTrace.clearingPriceDecryptedByTakerAndWinner}</span></div>
                </div>
                <div className="box">
                  <div className="kv"><span className="k">Taker received</span><span className="v">{localTrace.outcomes.takerReceivedEncrypted} (encrypted)</span></div>
                  <div className="kv"><span className="k">Winner received base lot</span><span className="v">{localTrace.outcomes.winnerReceivedBaseToken}</span></div>
                  <div className="kv"><span className="k">Maker final balances</span><span className="v">{localTrace.outcomes.makerFinalBalances.join(" / ")}</span></div>
                </div>
                <div className="box">
                  <div className="muted small">abiEncodedClearValues (verified on-chain via FHE.checkSignatures):</div>
                  <div className="mt8" style={{ wordBreak: "break-all" }}>{localTrace.abiEncodedClearValues}</div>
                  <div className="small muted mt8">{localTrace.aclChecks.note}</div>
                </div>
              </div>

              <h3 className="mt8">Transaction Sequence ({localTrace.transactions.length} verified EVM transactions)</h3>
              <table className="table">
                <thead><tr><th>Step</th><th>Transaction Hash (local EVM node)</th><th>Outcome</th></tr></thead>
                <tbody>
                  {localTrace.transactions.map((t) => (
                    <tr key={t.hash}>
                      <td className="mono">{t.step}</td>
                      <td className="mono small">{t.hash}</td>
                      <td><span className="status-badge status-1">Mined · Success</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === "privacy" && (
          <div className="stack">
            <div className="card">
              <h2>Three-Tier Privacy Architecture</h2>
              <p className="card-desc">
                CipherDesk is deliberately transparent about what remains public on a public blockchain (BNB Chain).
                FHE hides values and amounts, not network-level metadata.
              </p>
              <table className="table">
                <thead>
                  <tr><th>Data Item</th><th>Visibility</th><th>Mechanism</th></tr>
                </thead>
                <tbody>
                  <tr>
                    <td><b>Losing bids</b></td>
                    <td><span className="pill mint">NEVER revealed publicly</span></td>
                    <td className="small">Only each Maker has ACL decrypt rights on their own escrowed handle (<code>FHE.allow(escrowed, msg.sender)</code>). Never marked publicly decryptable; never emitted in event logs.</td>
                  </tr>
                  <tr>
                    <td><b>Clearing price (winning bid)</b></td>
                    <td><span className="pill mint">Encrypted forever</span></td>
                    <td className="small">Stored as encrypted handle <code>bestAmount</code>. At resolution, <code>FHE.allow</code> grants decryption exclusively to <b>Taker</b> and <b>Winner</b>. Never passed to <code>FHE.makePubliclyDecryptable</code>.</td>
                  </tr>
                  <tr>
                    <td><b>Winner slot index</b></td>
                    <td><span className="pill gold">Revealed after close</span></td>
                    <td className="small">Marked <code>FHE.makePubliclyDecryptable(d.bestSlot)</code> on close. Off-chain KMS public decryption produces a proof verified on-chain via <code>FHE.checkSignatures</code> — forged cleartexts revert.</td>
                  </tr>
                  <tr>
                    <td><b>Lot size, token addresses, quote count, Maker addresses, timestamps</b></td>
                    <td><span className="pill">Public metadata</span></td>
                    <td className="small">Necessary for RFQ discovery and permissionless settlement/refund pull model. Anyone can observe how many makers bid and who won.</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="grid-3">
              <div className="card">
                <h3>Anti-Inflation Collateral</h3>
                <p className="card-desc">
                  Comparing a user-supplied ciphertext alone would allow bids of 999,999 from an empty wallet.
                  <code>CipherDesk.submitQuote</code> escrows funds immediately through ERC-7984
                  <code> confidentialTransferFrom</code> and runs homomorphic <code>FHE.gt</code> on the
                  <b> actual escrowed handle</b> returned by the token. Insufficient balances transfer encrypted 0,
                  so phantom bids can never win. Unit tests verify this attack fails.
                </p>
              </div>
              <div className="card">
                <h3>Constant O(1) HCU Cost</h3>
                <p className="card-desc">
                  The running argmax maintains only <code>bestAmount</code> and <code>bestSlot</code> encrypted handles.
                  Each new quote performs one constant-time <code>FHE.gt</code> + two <code>FHE.select</code> operations,
                  regardless of how many quotes already exist.
                </p>
                <div className="box">
                  <div className="kv"><span className="k">HCU per submitQuote</span><span className="v">≈ 793,064</span></div>
                  <div className="kv"><span className="k">Max HCU depth</span><span className="v">≈ 414,000</span></div>
                  <div className="kv"><span className="k">Max quotes per RFQ</span><span className="v">64</span></div>
                  <div className="kv"><span className="k">Reentrancy guard</span><span className="v">All token flows</span></div>
                </div>
              </div>
              <div className="card">
                <h3>Testing & Verification</h3>
                <p className="card-desc">
                  Built on Hardhat v3 + viem + <code>@fhevm/hardhat-plugin-v3</code> and Zama's official <code>zama-skills</code> guidelines.
                </p>
                <ul className="small muted" style={{ lineHeight: 1.7, margin: 0, paddingLeft: 18 }}>
                  <li>Full 3-maker flow + ACL decrypt allow/deny matrix</li>
                  <li>Zero-balance whale bid attack neutralized</li>
                  <li>Forged cleartext & replayed KMS proof revert</li>
                  <li>Early close permissions & closed-deal bid block</li>
                  <li>Self-bid & double-bid guards; unfilled cancel refund</li>
                  <li>Official <code>@zama-fhe/sdk@3.10.0</code> E2E flow executed</li>
                </ul>
              </div>
            </div>
          </div>
        )}

        <div className="log-panel">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
            <b className="small" style={{ color: "var(--text)" }}>Activity & On-chain Log</b>
            {busyLabel ? <span className="pill gold">{busyLabel}</span> : <span className="pill">Idle</span>}
          </div>
          {logs.length === 0 && <div className="muted small">Connect a wallet or run a trace action to see transaction logs with BscScan links.</div>}
          {logs.map((l) => (
            <div className="log-line" key={l.id}>
              <span>
                <span style={{ color: "var(--text)" }}>[{l.label}]</span>{" "}
                <span className={l.kind === "err" ? "err" : l.kind === "ok" ? "ok" : ""}>{l.detail}</span>{" "}
                {l.txHash && (
                  <a href={`${BSCSCAN_TESTNET}/tx/${l.txHash}`} target="_blank" rel="noreferrer">{short(l.txHash)} ↗</a>
                )}
              </span>
              <span>{l.time}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
