// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vault} from "../../src/Vault.sol";
import {MockERC20} from "../../src/MockERC20.sol";
import {MockOracle} from "../../src/MockOracle.sol";
import {CollateralHandler} from "../invariant/handlers/CollateralHandler.sol";

/// @notice The Vault rejects a withdrawal that leaves the cap 1 wei short, so the
///         handler's largest withdrawal must round the way the Vault does.
contract CollateralHandlerRounding is Test {
    function test_maxWithdrawStaysWithinCap() public {
        MockERC20 debt = new MockERC20();
        MockERC20 collateral = new MockERC20();
        MockOracle oracle = new MockOracle(1853841176449176230281);
        Vault vault = new Vault(address(debt), address(collateral), address(oracle), 10_00, 5_00);
        CollateralHandler handler = new CollateralHandler(vault, debt, collateral);
        address borrower = handler.getActors()[0];

        debt.approve(address(vault), type(uint256).max);
        vault.deposit(100_000e18);
        vm.startPrank(borrower);
        vault.depositCollateral(100e18);
        vault.borrow(6373005119432594540955);
        vm.stopPrank();

        handler.withdrawCollateral(0, type(uint256).max);
        assertEq(handler.withdrawCalls(), 1);
    }
}
