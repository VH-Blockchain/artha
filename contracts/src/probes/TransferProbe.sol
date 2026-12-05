// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

/// @title TransferProbe
/// @notice Read-only token safety probe (P2.12). NEVER deployed: its runtime code is injected with an
///         eth_call state override at an address that already holds `token` (e.g. a DEX pool), so the
///         token's own storage supplies the balance. Nothing is broadcast and no state persists.
/// @dev Measures what the recipient actually receives: received < amount ⇒ fee-on-transfer (or worse).
contract TransferProbe {
    error TransferFailed();

    /// @return received   recipient balance increase
    /// @return senderDelta sender balance decrease
    function probe(address token, address to, uint256 amount) external returns (uint256 received, uint256 senderDelta) {
        uint256 fromBefore = IERC20Balance(token).balanceOf(address(this));
        uint256 toBefore = IERC20Balance(token).balanceOf(to);
        // Low-level call: some tokens (USDT) return no bool from transfer.
        // solhint-disable-next-line avoid-low-level-calls
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        received = IERC20Balance(token).balanceOf(to) - toBefore;
        senderDelta = fromBefore - IERC20Balance(token).balanceOf(address(this));
    }
}
