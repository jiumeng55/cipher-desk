// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Minimal ERC-7984-compatible confidential token for demos & tests
/// @notice Uses Zama FHEVM 0.14 APIs directly (no OpenZeppelin 0.11 dependency mixing).
///         Semantics match ERC-7984: insufficient balance transfers an encrypted zero
///         instead of reverting, and returns the actually transferred encrypted handle.
///         Includes a public `faucet()` for frictionless BSC Testnet judging.
contract MockConfidentialToken is ZamaBscConfig {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;

    uint64 public constant FAUCET_AMOUNT = 1_000_000 * 1_000_000; // 1,000,000 tokens (6 decimals)

    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => uint48)) private _operators;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);
    event OperatorSet(address indexed holder, address indexed operator, uint48 until);
    event FaucetMinted(address indexed account, euint64 minted);

    error HandleNotAllowed();
    error NotOperator();
    error ZeroAddress();

    constructor(string memory _name, string memory _symbol) {
        name = _name;
        symbol = _symbol;
    }

    function faucet() external returns (euint64 minted) {
        minted = _mintTo(msg.sender, FAUCET_AMOUNT);
        emit FaucetMinted(msg.sender, minted);
    }

    function faucetTo(address to) external returns (euint64 minted) {
        minted = _mintTo(to, FAUCET_AMOUNT);
        emit FaucetMinted(to, minted);
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return _operators[holder][spender] >= block.timestamp;
    }

    function setOperator(address operator, uint48 until) external {
        _operators[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred) {
        transferred = _move(msg.sender, to, amount, false);
    }

    function confidentialTransferFrom(
        address from,
        address to,
        euint64 amount
    ) external returns (euint64 transferred) {
        if (msg.sender != from && !isOperator(from, msg.sender)) {
            revert NotOperator();
        }
        transferred = _move(from, to, amount, true);
    }

    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        transferred = _move(msg.sender, to, amount, false);
    }

    function _mintTo(address to, uint64 amount) internal returns (euint64 minted) {
        if (to == address(0)) revert ZeroAddress();
        minted = FHE.asEuint64(amount);
        FHE.allowThis(minted);
        FHE.allow(minted, to);

        euint64 nextBal = FHE.add(_balanceOfInit(to), minted);
        _balances[to] = nextBal;
        FHE.allowThis(nextBal);
        FHE.allow(nextBal, to);
    }

    function _move(address from, address to, euint64 amount, bool checkSenderAcl) internal returns (euint64 transferred) {
        if (from == address(0) || to == address(0)) revert ZeroAddress();
        // Caller must have granted this token contract access to `amount` (e.g. via FHE.allowTransient).
        if (checkSenderAcl) {
            if (!FHE.isSenderAllowed(amount)) revert HandleNotAllowed();
        }

        euint64 fromBal = _balanceOfInit(from);
        euint64 toBal = _balanceOfInit(to);

        ebool canCover = FHE.ge(fromBal, amount);
        transferred = FHE.select(canCover, amount, FHE.asEuint64(0));

        euint64 nextFrom = FHE.sub(fromBal, transferred);
        euint64 nextTo = FHE.add(toBal, transferred);

        _balances[from] = nextFrom;
        FHE.allowThis(nextFrom);
        FHE.allow(nextFrom, from);

        _balances[to] = nextTo;
        FHE.allowThis(nextTo);
        FHE.allow(nextTo, to);

        FHE.allowThis(transferred);
        FHE.allow(transferred, from);
        FHE.allow(transferred, to);

        emit ConfidentialTransfer(from, to, transferred);
    }

    function _balanceOfInit(address account) internal returns (euint64 bal) {
        bal = _balances[account];
        if (euint64.unwrap(bal) == bytes32(0)) {
            bal = FHE.asEuint64(0);
            _balances[account] = bal;
            FHE.allowThis(bal);
            FHE.allow(bal, account);
        }
    }
}
