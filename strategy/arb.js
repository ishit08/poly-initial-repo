const fs = require('fs');
const path = require('path');

/**
 * Gabagool Binary Market Strategy
 * 
 * Strategy based on the Gabagool approach:
 * - Track cumulative shares and dollars spent
 * - Keep quantities roughly balanced (YES ≈ NO)
 * - Only buy if combined cost < 0.99 (safety margin)
 * - Stop when profit is locked: min(Qty_YES, Qty_NO) > (Cost_YES + Cost_NO)
 * - Goal: Combined avg < 0.99 (paid < 99¢ for $1 guaranteed)
 * - Start trading when one side is 0.35 and the other is 0.65
 */

class GabagoolStrategy {
    constructor() {
        this.initialWallet = 100.0;
        this.safetyMargin = 0.99; // Only buy if combined cost < 0.99
        this.entryThreshold = { low: 0.35, high: 0.65 };
        this.maxImbalance = 0.15; // Max 15% difference between YES and NO quantities
    }

    /**
     * Calculate if we should buy and how much
     * Only buy if new combined cost < safety margin
     */
    shouldBuy(currentQty, currentCost, newPrice, newShares, otherQty, otherCost, availableCapital, buildingInitialPosition = false) {
        // Check if we have capital first
        const tradeCost = newPrice * newShares;
        if (tradeCost > availableCapital) {
            return { shouldBuy: false, reason: 'Insufficient capital' };
        }
        
        // Simulate the new state
        const newQty = currentQty + newShares;
        const newCost = currentCost + tradeCost;
        
        // Calculate new combined cost per matched pair
        const matchedPairs = Math.min(newQty, otherQty);
        if (matchedPairs <= 0) {
            // No matched pairs yet - if building initial position, be more lenient
            if (buildingInitialPosition) {
                // Allow buying to build matched pairs, even if combined cost might be high initially
                // We'll optimize it later
                return { 
                    shouldBuy: true, 
                    combinedCost: 0, // Will calculate when we have matched pairs
                    newQty: newQty,
                    newCost: newCost
                };
            } else if (otherQty > 0) {
                // Other side has shares, buying this side will create matched pairs
                // Calculate what the combined cost would be after this trade
                const futureMatchedPairs = Math.min(newQty, otherQty);
                const futureCombinedCost = futureMatchedPairs > 0 ? (newCost + otherCost) / futureMatchedPairs : 1.0;
                
                // Only allow if combined cost would be < safety margin
                if (futureCombinedCost >= this.safetyMargin) {
                    return { shouldBuy: false, reason: `Future combined cost ${futureCombinedCost.toFixed(4)} >= ${this.safetyMargin}` };
                }
                
                return { 
                    shouldBuy: true, 
                    combinedCost: futureCombinedCost,
                    newQty: newQty,
                    newCost: newCost
                };
            } else {
                // We have shares but other side doesn't - allow to build the other side
                return { 
                    shouldBuy: true, 
                    combinedCost: 0,
                    newQty: newQty,
                    newCost: newCost
                };
            }
        }
        
        const combinedCost = (newCost + otherCost) / matchedPairs;
        
        // Check safety margin - only buy if combined cost < 0.99
        if (combinedCost >= this.safetyMargin) {
            return { shouldBuy: false, reason: `Combined cost ${combinedCost.toFixed(4)} >= ${this.safetyMargin}` };
        }
        
        // Check if profit would be locked after this trade (stop condition)
        if (matchedPairs > (newCost + otherCost)) {
            return { shouldBuy: false, reason: 'Profit would be locked after this trade' };
        }
        
        return { 
            shouldBuy: true, 
            combinedCost: combinedCost,
            newQty: newQty,
            newCost: newCost
        };
    }

    /**
     * Calculate trade size - buy more of the cheaper side to balance
     */
    calculateTradeSize(currentQty, currentCost, currentPrice, otherQty, otherCost, otherPrice, availableCapital) {
        // Determine which side needs more shares to balance
        const imbalance = currentQty - otherQty;
        const imbalancePct = otherQty > 0 ? Math.abs(imbalance / otherQty) : (currentQty > 0 ? 1.0 : 0.0);
        
        // If we're very imbalanced, prioritize balancing
        if (imbalancePct > this.maxImbalance && otherQty > 0) {
            // Buy enough to reduce imbalance (buy more of the side that's behind)
            if (imbalance < 0) {
                // Current side is behind, buy more to catch up
                const sharesNeeded = Math.abs(imbalance) * 0.6; // Buy 60% of imbalance
                const cost = Math.min(sharesNeeded * currentPrice, availableCapital * 0.5, availableCapital);
                return { shares: cost / currentPrice, cost };
            } else {
                // Current side is ahead, buy less
                const cost = Math.min(availableCapital * 0.2, 10.0);
                return { shares: cost / currentPrice, cost };
            }
        }
        
        // If prices are favorable (cheap), buy more
        // Buy more of the cheaper side to bring down combined average
        if (currentPrice < otherPrice) {
            // Current side is cheaper, buy more aggressively
            const cost = Math.min(availableCapital * 0.4, 20.0);
            return { shares: cost / currentPrice, cost };
        } else if (currentPrice > otherPrice) {
            // Other side is cheaper, buy less here
            const cost = Math.min(availableCapital * 0.2, 10.0);
            return { shares: cost / currentPrice, cost };
        } else {
            // Prices equal, buy moderately
            const cost = Math.min(availableCapital * 0.3, 15.0);
            return { shares: cost / currentPrice, cost };
        }
    }

    /**
     * Backtest a single market data file
     */
    backtestMarket(dataFile, availableWallet = null) {
        const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        const ticks = data.ticks || [];
        
        // Use provided wallet or start fresh
        const initialWalletForThisMarket = availableWallet !== null ? availableWallet : this.initialWallet;
        
        // Allocate 50% of wallet to each side
        let upCapital = initialWalletForThisMarket * 0.5;   // 50% for UP/YES
        let downCapital = initialWalletForThisMarket * 0.5; // 50% for DOWN/NO
        
        // Track cumulative totals (Gabagool approach)
        let qtyYES = 0;  // UP shares
        let costYES = 0; // Total dollars spent on UP
        let qtyNO = 0;   // DOWN shares
        let costNO = 0;  // Total dollars spent on DOWN
        let upTrades = [];
        let downTrades = [];
        
        let tradingStarted = false;
        let profitLocked = false;
        let profitLockedAt = null;
        
        // Process each tick
        for (const tick of ticks) {
            if (profitLocked) break; // Stop trading once profit is locked
            
            const { prices, market } = tick;
            if (!prices || !market) continue;
            
            const upPrice = prices.upAsk || 0;
            const downPrice = prices.downAsk || 0;
            
            // Check if market has ended
            if (tick.timeRemaining !== undefined && tick.timeRemaining <= 0.1) {
                break;
            }
            
            // Check entry condition: one side <= 0.35 (cheap side)
            const upIsCheap = upPrice <= this.entryThreshold.low;
            const downIsCheap = downPrice <= this.entryThreshold.low;
            
            if (!tradingStarted && (upIsCheap || downIsCheap)) {
                tradingStarted = true;
                console.log(`\n📊 Starting trading at tick ${tick.tickNumber}`);
                console.log(`   UP: $${upPrice.toFixed(4)}, DOWN: $${downPrice.toFixed(4)}`);
                if (upIsCheap) console.log(`   🎯 UP is cheap - buying UP first (leg 1)`);
                if (downIsCheap) console.log(`   🎯 DOWN is cheap - buying DOWN first (leg 1)`);
            }
            
            if (!tradingStarted) continue;
            
            // Check if profit is already locked (stop condition)
            const currentMatchedPairs = Math.min(qtyYES, qtyNO);
            if (currentMatchedPairs > 0 && currentMatchedPairs > (costYES + costNO)) {
                profitLocked = true;
                profitLockedAt = tick.tickNumber;
                console.log(`   ✅ Profit LOCKED at tick ${tick.tickNumber}! Matched pairs: ${currentMatchedPairs.toFixed(4)}, Total cost: $${(costYES + costNO).toFixed(2)}`);
                break;
            }
            
            // Recalculate averages after previous trades (at start of each tick)
            const currentUpAvg = qtyYES > 0 ? costYES / qtyYES : 0;
            const currentDownAvg = qtyNO > 0 ? costNO / qtyNO : 0;
            const currentCombinedCost = currentMatchedPairs > 0 ? (costYES + costNO) / currentMatchedPairs : 1.0;
            const costFromTarget = currentCombinedCost - this.safetyMargin;
            const hasNoMatchedPairs = currentMatchedPairs === 0;
            
            // Determine which leg we're on
            // Leg 1: Buy the cheap side first
            // Leg 2: Buy the other side to balance and create matched pairs
            
            // Check if we need to complete leg 1 (buy cheap side)
            const needLeg1 = hasNoMatchedPairs && ((upIsCheap && qtyYES === 0) || (downIsCheap && qtyNO === 0));
            
            // Check if we need leg 2 (balance with other side)
            const needLeg2 = (qtyYES > 0 && qtyNO === 0) || (qtyNO > 0 && qtyYES === 0);
            
            // Check if we need to rebalance (both sides have shares but imbalanced)
            const imbalance = Math.abs(qtyYES - qtyNO);
            const needRebalance = currentMatchedPairs > 0 && (imbalance / Math.max(qtyYES, qtyNO)) > this.maxImbalance;
            
            // Check if we need to optimize (bring combined cost down)
            const needOptimize = currentMatchedPairs > 0 && currentCombinedCost > this.safetyMargin;
            
            // Trade frequency: more frequent when building or far from target
            // CRITICAL: Trade more frequently if combined cost >= 1.0 (in loss)
            const isInLoss = currentCombinedCost >= 1.0;
            const shouldTradeThisTick = 
                needLeg1 || needLeg2 || // Building legs
                needOptimize || // Optimizing combined cost
                needRebalance || // Rebalancing
                isInLoss || // In loss - trade every tick to bring it down
                costFromTarget > 0.05 || // Far from target
                (costFromTarget > 0.02 && tick.tickNumber % 5 === 0) || // Moderately far
                (costFromTarget <= 0.02 && tick.tickNumber % 10 === 0); // Close to target
            
            if (!shouldTradeThisTick) continue;
            
            // LEG 1: Buy the cheap side first
            // Use smaller size initially to ensure leg 2 can complete
            if (needLeg1 && (upCapital > 0.01 || downCapital > 0.01)) {
                if (upIsCheap && qtyYES === 0 && upPrice > 0 && upPrice < 0.99 && upCapital > 0.01) {
                    // Buy UP (leg 1) - use smaller size so leg 2 can complete
                    // Use 30% or $20 max to leave room for leg 2
                    const tradeSize = Math.min(upCapital * 0.3, 20.0);
                    const actualCost = Math.min(tradeSize, upCapital);
                    const actualShares = upPrice > 0 && isFinite(upPrice) ? actualCost / upPrice : 0;
                    
                    if (isFinite(actualShares) && actualShares > 0 && actualCost > 0) {
                        qtyYES += actualShares;
                        costYES += actualCost;
                        upCapital -= actualCost;
                        
                        const newUpAvg = qtyYES > 0 ? costYES / qtyYES : 0;
                        
                        upTrades.push({
                            tick: tick.tickNumber,
                            price: upPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyYES: qtyYES,
                            costYES: costYES,
                            combinedCost: 0,
                            avgAfterTrade: newUpAvg
                        });
                    }
                } else if (downIsCheap && qtyNO === 0 && downPrice > 0 && downPrice < 0.99 && downCapital > 0.01) {
                    // Buy DOWN (leg 1) - use smaller size so leg 2 can complete
                    const tradeSize = Math.min(downCapital * 0.3, 20.0);
                    const actualCost = Math.min(tradeSize, downCapital);
                    const actualShares = downPrice > 0 && isFinite(downPrice) ? actualCost / downPrice : 0;
                    
                    if (isFinite(actualShares) && actualShares > 0 && actualCost > 0) {
                        qtyNO += actualShares;
                        costNO += actualCost;
                        downCapital -= actualCost;
                        
                        const newDownAvg = qtyNO > 0 ? costNO / qtyNO : 0;
                        
                        downTrades.push({
                            tick: tick.tickNumber,
                            price: downPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyNO: qtyNO,
                            costNO: costNO,
                            combinedCost: 0,
                            avgAfterTrade: newDownAvg
                        });
                    }
                }
            }
            
            // LEG 2: Buy the other side to balance and create matched pairs
            // Use remaining 50% of allocated capital for this side
            // Goal: Buy equal dollar amounts to maintain balance, ensure combined cost < 1.0
            if (needLeg2 && (upCapital > 0.01 || downCapital > 0.01)) {
                if (qtyYES > 0 && qtyNO === 0 && downPrice > 0 && downPrice < 0.99 && downCapital > 0.01 && costYES > 0) {
                    // Buy DOWN to balance UP - use remaining DOWN capital (50% of wallet)
                    // Buy equal dollar amount to what we spent on UP to keep balanced
                    const targetDownCost = Math.min(costYES, downCapital); // Match UP cost, use available DOWN capital
                    const actualCost = Math.min(targetDownCost, downCapital);
                    const actualShares = downPrice > 0 && isFinite(downPrice) ? actualCost / downPrice : 0;
                    
                    // CRITICAL: Leg 2 MUST complete to avoid naked pairs
                    // Calculate combined cost - we'll average down later if needed
                    const newMatchedPairs = Math.min(qtyYES, actualShares);
                    const newCombinedCost = newMatchedPairs > 0 ? (costYES + actualCost) / newMatchedPairs : 0;
                    
                    // Always complete leg 2 if we have capital (naked pairs = direct loss)
                    // We'll aggressively average down if combined cost > 1.0
                    if (actualShares > 0 && isFinite(actualShares) && actualCost > 0) {
                        qtyNO += actualShares;
                        costNO += actualCost;
                        downCapital -= actualCost;
                        
                        // Recalculate averages after trade
                        const finalMatchedPairs = Math.min(qtyYES, qtyNO);
                        const finalUpAvg = qtyYES > 0 ? costYES / qtyYES : 0;
                        const finalDownAvg = qtyNO > 0 ? costNO / qtyNO : 0;
                        const finalCombinedCost = finalMatchedPairs > 0 ? (costYES + costNO) / finalMatchedPairs : 0;
                        
                        downTrades.push({
                            tick: tick.tickNumber,
                            price: downPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyNO: qtyNO,
                            costNO: costNO,
                            combinedCost: finalCombinedCost,
                            avgAfterTrade: finalDownAvg,
                            upAvgAfterTrade: finalUpAvg
                        });
                    }
                } else if (qtyNO > 0 && qtyYES === 0 && upPrice > 0 && upPrice < 0.99 && upCapital > 0.01 && costNO > 0) {
                    // Buy UP to balance DOWN - use remaining UP capital (50% of wallet)
                    // Buy equal dollar amount to what we spent on DOWN to keep balanced
                    const targetUpCost = Math.min(costNO, upCapital); // Match DOWN cost, use available UP capital
                    const actualCost = Math.min(targetUpCost, upCapital);
                    const actualShares = upPrice > 0 && isFinite(upPrice) ? actualCost / upPrice : 0;
                    
                    // CRITICAL: Leg 2 MUST complete to avoid naked pairs
                    // Calculate combined cost - we'll average down later if needed
                    const newMatchedPairs = Math.min(qtyNO, actualShares);
                    const newCombinedCost = newMatchedPairs > 0 ? (costNO + actualCost) / newMatchedPairs : 0;
                    
                    // Always complete leg 2 if we have capital (naked pairs = direct loss)
                    // We'll aggressively average down if combined cost > 1.0
                    if (actualShares > 0 && isFinite(actualShares) && actualCost > 0) {
                        qtyYES += actualShares;
                        costYES += actualCost;
                        upCapital -= actualCost;
                        
                        // Recalculate averages after trade
                        const finalMatchedPairs = Math.min(qtyYES, qtyNO);
                        const finalUpAvg = qtyYES > 0 ? costYES / qtyYES : 0;
                        const finalDownAvg = qtyNO > 0 ? costNO / qtyNO : 0;
                        const finalCombinedCost = finalMatchedPairs > 0 ? (costYES + costNO) / finalMatchedPairs : 0;
                        
                        upTrades.push({
                            tick: tick.tickNumber,
                            price: upPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyYES: qtyYES,
                            costYES: costYES,
                            combinedCost: finalCombinedCost,
                            avgAfterTrade: finalUpAvg,
                            downAvgAfterTrade: finalDownAvg
                        });
                    }
                }
            }
            
            // OPTIMIZE: After each trade, recalculate averages and trade to minimize combined cost toward ~0.98
            // Key: Spend roughly equal amounts on both sides, but averages can differ
            // Goal: Combined average ~0.98 (NOT 0.49 each side necessarily)
            // CRITICAL: Never buy if combined cost would be >= 1.0 (no trade should go in loss)
            if (currentMatchedPairs > 0 && currentCombinedCost > this.safetyMargin && upCapital > 0.01 && downCapital > 0.01) {
                const targetCombined = 0.98; // Target combined average, not per side
                
                // Calculate if buying both sides would improve combined average
                // Always buy equal dollar amounts to maintain balance
                // Use more capital if combined cost is > 1.0 (need to bring it down urgently)
                const isInLoss = currentCombinedCost >= 1.0;
                const tradeSize = isInLoss 
                    ? Math.min(upCapital * 0.3, downCapital * 0.3, 10.0) // Use 30% or $10 if in loss
                    : Math.min(upCapital * 0.15, downCapital * 0.15, 5.0); // Use 15% or $5 normally
                
                if (tradeSize >= 0.01 && upPrice > 0 && downPrice > 0 && isFinite(upPrice) && isFinite(downPrice)) {
                    // Test: if we buy $X on both sides, what's the new combined cost?
                    const testUpShares = tradeSize / upPrice;
                    const testDownShares = tradeSize / downPrice;
                    const testMatchedPairs = Math.min(qtyYES + testUpShares, qtyNO + testDownShares);
                    const testCombinedCost = testMatchedPairs > 0 ? ((costYES + tradeSize) + (costNO + tradeSize)) / testMatchedPairs : 0;
                    
                    // CRITICAL: Only buy if combined cost will be < 1.0 (no loss)
                    // This ensures we never go in loss
                    const noLoss = testCombinedCost < 1.0;
                    const movesTowardTarget = testCombinedCost < currentCombinedCost && testCombinedCost < targetCombined + 0.02;
                    const improvesAverage = testCombinedCost < currentCombinedCost;
                    const pricesAllowTarget = (upPrice + downPrice) < 0.99;
                    
                    // Buy if: no loss AND (prices allow target OR it improves average toward 0.98)
                    if (isFinite(testCombinedCost) && noLoss && tradeSize > 0 && 
                        (pricesAllowTarget || improvesAverage || movesTowardTarget)) {
                        // ALWAYS buy both sides together to maintain balance
                        // Buy UP
                        if (upCapital >= tradeSize) {
                            const upCost = Math.min(tradeSize, upCapital);
                            const upShares = upCost / upPrice;
                            
                            if (isFinite(upShares) && upShares > 0) {
                                qtyYES += upShares;
                                costYES += upCost;
                                upCapital -= upCost;
                                
                                // Recalculate average after trade
                                const newUpAvg = qtyYES > 0 ? costYES / qtyYES : 0;
                                
                                upTrades.push({
                                    tick: tick.tickNumber,
                                    price: upPrice,
                                    shares: upShares,
                                    cost: upCost,
                                    qtyYES: qtyYES,
                                    costYES: costYES,
                                    combinedCost: 0,
                                    avgAfterTrade: newUpAvg
                                });
                            }
                        }
                        
                        // Buy DOWN (equal dollar amount - ALWAYS buy both together)
                        if (downCapital >= tradeSize) {
                            const downCost = Math.min(tradeSize, downCapital);
                            const downShares = downCost / downPrice;
                            
                            if (isFinite(downShares) && downShares > 0) {
                                qtyNO += downShares;
                                costNO += downCost;
                                downCapital -= downCost;
                                
                                // Recalculate average after trade
                                const newDownAvg = qtyNO > 0 ? costNO / qtyNO : 0;
                                const newMatchedPairs = Math.min(qtyYES, qtyNO);
                                const newCombinedCost = newMatchedPairs > 0 ? (costYES + costNO) / newMatchedPairs : 0;
                                
                                downTrades.push({
                                    tick: tick.tickNumber,
                                    price: downPrice,
                                    shares: downShares,
                                    cost: downCost,
                                    qtyNO: qtyNO,
                                    costNO: costNO,
                                    combinedCost: newCombinedCost,
                                    avgAfterTrade: newDownAvg
                                });
                            }
                        }
                    }
                }
            }
            
            // REBALANCE: If we have matched pairs but they're imbalanced, rebalance
            if (needRebalance && (upCapital > 0.01 || downCapital > 0.01)) {
                if (qtyYES > qtyNO && downPrice > 0 && downPrice < 0.99 && downCapital > 0.01) {
                    // Buy more DOWN to balance - use DOWN capital
                    const trade = this.calculateTradeSize(qtyNO, costNO, downPrice, qtyYES, costYES, upPrice, downCapital);
                    const shouldBuy = this.shouldBuy(qtyNO, costNO, downPrice, trade.shares, qtyYES, costYES, downCapital, false);
                    
                    if (shouldBuy.shouldBuy && trade.shares > 0.0001 && trade.cost >= 0.01) {
                        const actualCost = Math.min(trade.cost, downCapital);
                        const actualShares = actualCost / downPrice;
                        
                        qtyNO += actualShares;
                        costNO += actualCost;
                        downCapital -= actualCost;
                        
                        downTrades.push({
                            tick: tick.tickNumber,
                            price: downPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyNO: qtyNO,
                            costNO: costNO,
                            combinedCost: shouldBuy.combinedCost
                        });
                    }
                } else if (qtyNO > qtyYES && upPrice > 0 && upPrice < 0.99 && upCapital > 0.01) {
                    // Buy more UP to balance - use UP capital
                    const trade = this.calculateTradeSize(qtyYES, costYES, upPrice, qtyNO, costNO, downPrice, upCapital);
                    const shouldBuy = this.shouldBuy(qtyYES, costYES, upPrice, trade.shares, qtyNO, costNO, upCapital, false);
                    
                    if (shouldBuy.shouldBuy && trade.shares > 0.0001 && trade.cost >= 0.01) {
                        const actualCost = Math.min(trade.cost, upCapital);
                        const actualShares = actualCost / upPrice;
                        
                        qtyYES += actualShares;
                        costYES += actualCost;
                        upCapital -= actualCost;
                        
                        upTrades.push({
                            tick: tick.tickNumber,
                            price: upPrice,
                            shares: actualShares,
                            cost: actualCost,
                            qtyYES: qtyYES,
                            costYES: costYES,
                            combinedCost: shouldBuy.combinedCost
                        });
                    }
                }
            }
        }
        
        // Determine which side won
        const lastTick = ticks[ticks.length - 1];
        let upWon = false;
        if (lastTick) {
            const spotPrice = lastTick.spotPrice || 0;
            const strikePrice = lastTick.market?.strikePrice || 0;
            upWon = spotPrice > strikePrice;
        }
        
        // Calculate final values
        const matchedPairs = Math.min(qtyYES, qtyNO);
        const nakedUpShares = Math.max(0, qtyYES - qtyNO);
        const nakedDownShares = Math.max(0, qtyNO - qtyYES);
        const nakedPairs = Math.abs(qtyYES - qtyNO);
        
        // Matched pairs always resolve to $1 total
        const matchedValue = matchedPairs * 1.0;
        
        // Naked positions: only worth $1 if that side wins, otherwise $0
        const nakedUpValue = upWon ? nakedUpShares * 1.0 : 0.0;
        const nakedDownValue = upWon ? 0.0 : nakedDownShares * 1.0;
        
        // Final wallet = remaining capital + matched pairs value + naked positions value
        const finalWallet = upCapital + downCapital + matchedValue + nakedUpValue + nakedDownValue;
        
        // Calculate averages (with safety checks)
        const avgUpPrice = (qtyYES > 0 && isFinite(qtyYES) && isFinite(costYES)) ? costYES / qtyYES : 0;
        const avgDownPrice = (qtyNO > 0 && isFinite(qtyNO) && isFinite(costNO)) ? costNO / qtyNO : 0;
        const combinedAvg = (matchedPairs > 0 && isFinite(matchedPairs) && isFinite(costYES) && isFinite(costNO)) 
            ? (costYES + costNO) / matchedPairs : 0;
        
        // Safety check: if we have invalid values, reset
        if (!isFinite(finalWallet) || !isFinite(qtyYES) || !isFinite(qtyNO)) {
            console.error(`   ⚠️ Invalid values detected - resetting`);
            return {
                file: path.basename(dataFile),
                initialWallet: initialWalletForThisMarket,
                finalWallet: initialWalletForThisMarket, // Return initial if invalid
                upTrades: 0,
                downTrades: 0,
                qtyYES: 0,
                qtyNO: 0,
                costYES: 0,
                costNO: 0,
                avgUpPrice: 0,
                avgDownPrice: 0,
                combinedAvg: 0,
                matchedPairs: 0,
                nakedPairs: 0,
                nakedUpShares: 0,
                nakedDownShares: 0,
                upWon: false,
                tradingStarted: false,
                profitLocked: false,
                profitLockedAt: null,
                remainingUpCapital: upCapital,
                remainingDownCapital: downCapital,
                remainingWallet: upCapital + downCapital
            };
        }
        
        return {
            file: path.basename(dataFile),
            initialWallet: initialWalletForThisMarket,
            finalWallet: finalWallet,
            upTrades: upTrades.length,
            downTrades: downTrades.length,
            qtyYES: qtyYES,
            qtyNO: qtyNO,
            costYES: costYES,
            costNO: costNO,
            avgUpPrice: avgUpPrice,
            avgDownPrice: avgDownPrice,
            combinedAvg: combinedAvg,
            matchedPairs: matchedPairs,
            nakedPairs: nakedPairs,
            nakedUpShares: nakedUpShares,
            nakedDownShares: nakedDownShares,
            upWon: upWon,
            tradingStarted: tradingStarted,
            profitLocked: profitLocked,
            profitLockedAt: profitLockedAt,
            remainingUpCapital: upCapital,
            remainingDownCapital: downCapital,
            remainingWallet: upCapital + downCapital
        };
    }

    /**
     * Run backtest on all files > 3MB
     */
    async runBacktest() {
        const dataDir = path.join(__dirname, '..', 'data');
        const files = fs.readdirSync(dataDir)
            .filter(f => f.endsWith('.json'))
            .map(f => path.join(dataDir, f))
            .filter(f => {
                const stats = fs.statSync(f);
                return stats.size > 3 * 1024 * 1024; // > 3MB
            });
        
        console.log(`\n🚀 Starting Gabagool Strategy backtest on ${files.length} files (>3MB)\n`);
        console.log('='.repeat(100));
        
        const results = [];
        let currentWallet = this.initialWallet; // Start with $100, carry forward
        
        for (const file of files) {
            try {
                console.log(`\n📁 Processing: ${path.basename(file)}`);
                const result = this.backtestMarket(file, currentWallet);
                results.push(result);
                
                // Carry forward the final wallet to next market
                currentWallet = result.finalWallet;
                
                console.log(`   Initial Wallet: $${result.initialWallet.toFixed(2)}`);
                console.log(`   Final Wallet: $${result.finalWallet.toFixed(2)}`);
                console.log(`   UP Trades: ${result.upTrades}, DOWN Trades: ${result.downTrades}`);
                console.log(`   Qty YES: ${result.qtyYES.toFixed(4)}, Qty NO: ${result.qtyNO.toFixed(4)}`);
                console.log(`   Cost YES: $${result.costYES.toFixed(2)}, Cost NO: $${result.costNO.toFixed(2)}`);
                console.log(`   Avg UP: $${result.avgUpPrice.toFixed(4)}, Avg DOWN: $${result.avgDownPrice.toFixed(4)}`);
                console.log(`   Combined Avg: $${result.combinedAvg.toFixed(4)} (Target: < $0.99)`);
                console.log(`   Matched Pairs: ${result.matchedPairs.toFixed(4)}`);
                console.log(`   Naked Pairs: ${result.nakedPairs.toFixed(4)}`);
                console.log(`   Profit Locked: ${result.profitLocked ? `YES (at tick ${result.profitLockedAt})` : 'NO'}`);
                console.log(`   UP Won: ${result.upWon ? 'YES' : 'NO'}`);
            } catch (error) {
                console.error(`   ❌ Error processing ${file}:`, error.message);
            }
        }
        
        // Summary
        console.log('\n' + '='.repeat(100));
        console.log('\n📊 SUMMARY\n');
        
        const startingWallet = this.initialWallet;
        const endingWallet = results.length > 0 ? results[results.length - 1].finalWallet : startingWallet;
        const totalUpTrades = results.reduce((sum, r) => sum + r.upTrades, 0);
        const totalDownTrades = results.reduce((sum, r) => sum + r.downTrades, 0);
        const totalMatchedPairs = results.reduce((sum, r) => sum + r.matchedPairs, 0);
        const totalNakedPairs = results.reduce((sum, r) => sum + r.nakedPairs, 0);
        const totalCostYES = results.reduce((sum, r) => sum + r.costYES, 0);
        const totalCostNO = results.reduce((sum, r) => sum + r.costNO, 0);
        const marketsWithTrades = results.filter(r => r.tradingStarted).length;
        const marketsWithLockedProfit = results.filter(r => r.profitLocked).length;
        
        const avgCombinedCost = totalMatchedPairs > 0 ? (totalCostYES + totalCostNO) / totalMatchedPairs : 0;
        
        console.log(`Total Markets: ${results.length}`);
        console.log(`Markets with Trades: ${marketsWithTrades}`);
        console.log(`Markets with Locked Profit: ${marketsWithLockedProfit}`);
        console.log(`Starting Wallet: $${startingWallet.toFixed(2)}`);
        console.log(`Ending Wallet: $${endingWallet.toFixed(2)}`);
        console.log(`Total Return: $${(endingWallet - startingWallet).toFixed(2)}`);
        console.log(`Return %: ${(((endingWallet - startingWallet) / startingWallet) * 100).toFixed(2)}%`);
        console.log(`Total UP Trades: ${totalUpTrades}`);
        console.log(`Total DOWN Trades: ${totalDownTrades}`);
        console.log(`Total Matched Pairs: ${totalMatchedPairs.toFixed(4)}`);
        console.log(`Total Naked Pairs: ${totalNakedPairs.toFixed(4)}`);
        console.log(`Average Combined Cost: $${avgCombinedCost.toFixed(4)} (Target: < $0.99)`);
        console.log(`\n💡 Expected profit if combined cost = 0.99:`);
        console.log(`   Cost per pair: $0.99`);
        console.log(`   Value per pair: $1.00`);
        console.log(`   Profit per pair: $0.01 = 1%`);
        console.log(`   With ${totalMatchedPairs.toFixed(0)} pairs: Expected profit = $${(totalMatchedPairs * 0.01).toFixed(2)}`);
        
        // Detailed results table
        console.log('\n' + '='.repeat(100));
        console.log('\n📋 DETAILED RESULTS\n');
        console.log('File'.padEnd(50) + 
                   'Initial'.padStart(12) + 
                   'Final'.padStart(12) + 
                   'Combined Avg'.padStart(14) + 
                   'UP Trades'.padStart(10) + 
                   'DOWN Trades'.padStart(12) + 
                   'Naked Pairs'.padStart(12) +
                   'Locked'.padStart(8));
        console.log('-'.repeat(120));
        
        for (const result of results) {
            const filename = result.file.length > 48 ? result.file.substring(0, 45) + '...' : result.file;
            console.log(
                filename.padEnd(50) +
                `$${result.initialWallet.toFixed(2)}`.padStart(12) +
                `$${result.finalWallet.toFixed(2)}`.padStart(12) +
                `$${result.combinedAvg.toFixed(4)}`.padStart(14) +
                result.upTrades.toString().padStart(10) +
                result.downTrades.toString().padStart(12) +
                result.nakedPairs.toFixed(4).padStart(12) +
                (result.profitLocked ? 'YES' : 'NO').padStart(8)
            );
        }
        
        return results;
    }
}

// Run if executed directly
if (require.main === module) {
    const strategy = new GabagoolStrategy();
    strategy.runBacktest().catch(console.error);
}

module.exports = GabagoolStrategy;
