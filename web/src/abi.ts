import { parseAbi } from "viem";

export const DESK_ABI = parseAbi([
  "function nextDealId() view returns (uint256)",
  "function getDeal(uint256 dealId) view returns (address taker, address baseToken, address quoteToken, uint64 baseAmount, uint64 closeTime, uint32 quoteCount, uint8 status, address winner, uint32 winnerSlot, bytes32 bestAmount, bytes32 bestSlot)",
  "function getQuote(uint256 dealId, uint32 slot) view returns (address maker, bytes32 amount, bool refunded)",
  "function makerSlot(uint256 dealId, address maker) view returns (uint32)",
  "function getBestAmountHandle(uint256 dealId) view returns (bytes32)",
  "function getBestSlotHandle(uint256 dealId) view returns (bytes32)",
  "function createDeal(address baseToken, address quoteToken, uint64 baseAmount, uint64 closeTime) returns (uint256 dealId)",
  "function submitQuote(uint256 dealId, bytes32 offerInput, bytes inputProof)",
  "function closeDeal(uint256 dealId)",
  "function resolveDeal(uint256 dealId, bytes abiEncodedCleartexts, bytes decryptionProof)",
  "function settle(uint256 dealId)",
  "function claimRefund(uint256 dealId)",
  "function cancelUnfilled(uint256 dealId)",
  "event DealCreated(uint256 indexed dealId, address indexed taker, address indexed baseToken, address quoteToken, uint64 baseAmount, uint64 closeTime)",
]);

export const ERC20_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function faucet() returns (bool)",
  "function approve(address spender, uint256 value) returns (bool)",
]);

export const CTF_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function faucet() returns (bytes32 minted)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function setOperator(address operator, uint48 until)",
]);

export const STATUS_LABELS: Record<number, string> = {
  0: "None",
  1: "Open",
  2: "Awaiting Reveal",
  3: "Resolved",
  4: "Settled",
  5: "Cancelled",
};
