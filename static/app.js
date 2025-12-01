let fullData = null;
let currentIndex = 0;
let isPlaying = false;
let timer = null;
let playbackSpeed = 1000;
let shortcutHelpVisible = false;

// 交易标记数组 - 用于在图表上显示买卖点
let tradeMarkers = [];  // { index, timestamp, type: 'buy'|'sell'|'close', price, qty, pnl }

// ==================== 数据预加载缓存 ====================
const dataCache = new Map();  // 缓存已加载的股票数据 { filename: { dates: [...], data: {...} } }
let preloadQueue = [];        // 预加载队列
let isPreloading = false;     // 是否正在预加载
const MAX_CACHE_SIZE = 10;    // 最大缓存股票数量

// ==================== 图表渲染优化 ====================
let chartInstance = null;     // Plotly图表实例引用
let lastRenderTime = 0;       // 上次渲染时间
const MIN_RENDER_INTERVAL = 50; // 最小渲染间隔(ms)，防止过度渲染
let pendingRender = null;     // 待处理的渲染请求

// 账户状态
const INITIAL_BALANCE = 100000;

// ==================== Toast 通知系统 ====================
function showToast(message, type = 'info', duration = 3000) {
    // 移除现有的toast
    const existingToast = document.querySelector('.toast');
    if (existingToast) {
        existingToast.remove();
    }
    
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    
    // 根据类型设置颜色
    switch(type) {
        case 'success':
            toast.style.background = 'linear-gradient(135deg, #00c853 0%, #00e676 100%)';
            break;
        case 'error':
            toast.style.background = 'linear-gradient(135deg, #ff1744 0%, #ff5252 100%)';
            break;
        case 'warning':
            toast.style.background = 'linear-gradient(135deg, #ff9100 0%, #ffab40 100%)';
            break;
        default:
            toast.style.background = 'linear-gradient(135deg, #2196f3 0%, #42a5f5 100%)';
    }
    
    document.body.appendChild(toast);
    
    // 触发动画
    setTimeout(() => toast.classList.add('show'), 10);
    
    // 自动隐藏
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

// ==================== 加载指示器 ====================
function showLoading(message = '加载中...') {
    let overlay = document.getElementById('loading-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'loading-overlay';
        overlay.className = 'loading-overlay';
        overlay.innerHTML = `
            <div class="loading-spinner"></div>
            <div class="loading-text">${message}</div>
        `;
        document.body.appendChild(overlay);
    } else {
        overlay.querySelector('.loading-text').textContent = message;
    }
    overlay.classList.add('show');
}

function hideLoading() {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) {
        overlay.classList.remove('show');
    }
}

// ==================== 快捷键帮助面板 ====================
function toggleShortcutHelp() {
    const panel = document.getElementById('shortcut-help');
    if (panel) {
        shortcutHelpVisible = !shortcutHelpVisible;
        panel.classList.toggle('show', shortcutHelpVisible);
    }
}
let account = {
    balance: INITIAL_BALANCE,
    equity: INITIAL_BALANCE,
    position: 0, // 正数多头，负数空头
    entryPrice: 0,
    entryIndex: -1, // 开仓时的K线索引，用于防止同根K线触发止损
    realizedPnL: 0,
    trades: [], // 记录平仓交易 { time, side, qty, price, pnl }
    stopLossPrice: null,
    takeProfitPrice: null,
    // Risk Management State
    slMode: 'pct', // 'pct' or 'atr'
    slValue: 0,
    tpValue: 0,
    isTrailingSL: false,
    isTrailingTP: false,
    equityHistory: [INITIAL_BALANCE], // 记录净值曲线
    stats: {
        wins: 0,
        losses: 0,
        totalWinAmt: 0,
        totalLossAmt: 0
    }
};

function setQuickQty(fraction) {
    if (!fullData || currentIndex < 0) {
        alert('请先加载数据');
        return;
    }

    const currentPrice = fullData.close[currentIndex];
    if (currentPrice <= 0) return;

    // 计算可用资金 = 总资产 - 持仓占用
    let availableFunds = account.balance;
    if (account.position !== 0) {
        availableFunds -= Math.abs(account.position) * account.entryPrice;
    }
    
    // 根据可用资金计算最大股数，然后乘以比例
    const maxShares = Math.floor(availableFunds / currentPrice);
    const targetShares = Math.floor(maxShares * fraction);
    
    document.getElementById('trade-qty').value = Math.max(1, targetShares);
}

function updateRiskLabels() {
    const mode = document.getElementById('risk-mode').value;
    const lblSl = document.getElementById('lbl-sl');
    const lblTp = document.getElementById('lbl-tp');
    const inputSl = document.getElementById('input-sl');
    const inputTp = document.getElementById('input-tp');

    if (mode === 'atr') {
        lblSl.textContent = '止损 (x ATR)';
        lblTp.textContent = '止盈 (x ATR)';
        // Set default reasonable ATR multiples if switching
        if (inputSl.value == "1.0") inputSl.value = "2.0"; 
        if (inputTp.value == "2.0") inputTp.value = "3.0";
    } else {
        lblSl.textContent = '止损 (%)';
        lblTp.textContent = '止盈 (%)';
        if (inputSl.value == "2.0") inputSl.value = "1.0";
        if (inputTp.value == "3.0") inputTp.value = "2.0";
    }
}

async function initDatasets() {
    try {
        const response = await fetch('/api/datasets');
        const data = await response.json();
        const select = document.getElementById('dataset-select');
        
        data.datasets.forEach(filename => {
            const option = document.createElement('option');
            option.value = filename;
            option.textContent = filename.replace('_US_Min_1_20240101_to_20251020.csv', '').replace('_US_Min_1_20240101_to_20251021.csv', ''); // Simplify name
            select.appendChild(option);
        });

        // Select current if available, or first
        if (data.current) {
            select.value = data.current;
        } else if (data.datasets.length > 0) {
            select.value = data.datasets[0];
            changeDataset(); // Load the first one
        }
        
        // 启动后台预加载（预加载前几个股票的数据）
        startBackgroundPreload(data.datasets.slice(0, 5));
        
    } catch (error) {
        console.error('Error loading datasets:', error);
    }
}

// ==================== 数据预加载功能 ====================
async function startBackgroundPreload(datasets) {
    preloadQueue = datasets.filter(d => !dataCache.has(d));
    if (!isPreloading && preloadQueue.length > 0) {
        isPreloading = true;
        preloadNextDataset();
    }
}

async function preloadNextDataset() {
    if (preloadQueue.length === 0) {
        isPreloading = false;
        console.log('预加载完成，缓存股票数:', dataCache.size);
        return;
    }
    
    const filename = preloadQueue.shift();
    if (dataCache.has(filename)) {
        preloadNextDataset();
        return;
    }
    
    try {
        // 静默预加载，不显示loading
        const response = await fetch(`/api/preload_dataset?filename=${encodeURIComponent(filename)}`);
        const result = await response.json();
        
        if (result.success && result.dates) {
            // 缓存可用日期列表
            dataCache.set(filename, {
                dates: result.dates,
                loadedDays: new Map()  // 已加载的具体日期数据
            });
            console.log(`预加载完成: ${filename}, 可用天数: ${result.dates.length}`);
        }
    } catch (error) {
        console.warn('预加载失败:', filename, error);
    }
    
    // 继续预加载下一个（延迟一下避免占用太多资源）
    setTimeout(preloadNextDataset, 500);
}

// 清理缓存（当缓存过大时）
function cleanupCache() {
    if (dataCache.size > MAX_CACHE_SIZE) {
        const keysToDelete = Array.from(dataCache.keys()).slice(0, dataCache.size - MAX_CACHE_SIZE);
        keysToDelete.forEach(key => dataCache.delete(key));
        console.log('清理缓存，删除:', keysToDelete.length, '个');
    }
}

async function changeDataset() {
    const select = document.getElementById('dataset-select');
    const filename = select.value;
    if (!filename) return;

    // 停止播放
    stopPlayback();
    showLoading('正在加载数据...');
    
    try {
        const response = await fetch(`/api/select_dataset?filename=${encodeURIComponent(filename)}`);
        const result = await response.json();
        
        if (result.success) {
            console.log('Dataset loaded:', filename);
            // 清空当前数据
            fullData = null;
            currentIndex = 0;
            // 清空图表显示并重置图表实例
            const container = document.getElementById('chart-container');
            if (container) {
                Plotly.purge(container);  // 正确清理 Plotly 资源
                container.innerHTML = '';
            }
            chartInstance = null;  // 重置图表实例引用
            // 清空仪表盘数值
            document.getElementById('val-time').textContent = '--:--';
            document.getElementById('val-close').textContent = '--';
            document.getElementById('val-vwap').textContent = '--';
            document.getElementById('val-atr').textContent = '--';
            document.getElementById('val-vol').textContent = '--';
            
            hideLoading();
            showToast(`已切换至 ${filename.replace('_US_Min_1_20240101_to_20251020.csv', '').replace('_US_Min_1_20240101_to_20251021.csv', '')}`, 'success');
            loadRandomDay(); // Automatically load a random day from the new dataset
        } else {
            hideLoading();
            showToast('加载失败: ' + result.error, 'error');
        }
    } catch (error) {
        console.error('Error changing dataset:', error);
        hideLoading();
        showToast('加载出错，请重试', 'error');
    }
}

function changeTimeframe() {
    // 切换时间周期时重新加载数据
    if (fullData) {
        stopPlayback();
        const timeframe = document.getElementById('timeframe-select').value;
        showToast(`切换至 ${timeframe} 周期`, 'info');
        // 保存当前日期，尝试加载相同日期的不同时间周期
        loadRandomDay();
    } else {
        // 如果还没有加载数据，提示用户先选择股票
        showToast('请先选择股票数据', 'warning');
    }
}

async function loadRandomDay() {
    try {
        stopPlayback(); // 停止之前的播放
        showLoading('正在加载交易日...');
        
        const timeframe = document.getElementById('timeframe-select').value;
        const response = await fetch(`/api/random_day?timeframe=${timeframe}`);
        const data = await response.json();

        if (data.error) {
            hideLoading();
            showToast('加载失败: ' + data.error, 'error');
            return;
        }

        fullData = data;
        currentIndex = 0; // 重置索引
        const timeframeText = {
            '1min': '1分钟',
            '2min': '2分钟',
            '5min': '5分钟',
            '15min': '15分钟'
        }[data.timeframe || '1min'];
        document.getElementById('current-date').textContent = `${data.date} [${timeframeText}]`;
        
        // 初始显示前5根K线 (开盘后5分钟)，或者如果没有那么多就显示全部
        currentIndex = Math.min(4, fullData.timestamp.length - 1);
        
        // 如果有持仓，提示用户是否平仓
        if (account.position !== 0) {
            const unrealizedPnL = account.position > 0 
                ? (fullData.close[currentIndex] - account.entryPrice) * Math.abs(account.position)
                : (account.entryPrice - fullData.close[currentIndex]) * Math.abs(account.position);
            
            hideLoading();
            const shouldClose = confirm(
                `当前有持仓:\n` +
                `方向: ${account.position > 0 ? '多头 (Long)' : '空头 (Short)'}\n` +
                `数量: ${Math.abs(account.position)}股\n` +
                `入场价: $${account.entryPrice.toFixed(2)}\n` +
                `浮动盈亏: $${unrealizedPnL.toFixed(2)}\n\n` +
                `是否先平仓？`
            );
            if (shouldClose) {
                closePosition();
            }
        } else {
            hideLoading();
        }
        
        // 加载新的交易日时，清空之前的交易标记
        tradeMarkers = [];
        
        updateAccountDisplay();
        updateChart();
        showToast(`加载 ${data.date} 数据完成`, 'success');
        
    } catch (error) {
        console.error('Error fetching data:', error);
        hideLoading();
        showToast('加载数据失败', 'error');
    }
}

// --- 交易逻辑 ---

function resetAccount() {
    account = {
        balance: INITIAL_BALANCE,
        equity: INITIAL_BALANCE,
        position: 0,
        entryPrice: 0,
        entryIndex: -1,
        realizedPnL: 0,
        trades: [],
        stopLossPrice: null,
        takeProfitPrice: null,
        slMode: 'pct',
        slValue: 0,
        tpValue: 0,
        isTrailingSL: false,
        isTrailingTP: false,
        equityHistory: [INITIAL_BALANCE],
        stats: {
            wins: 0,
            losses: 0,
            totalWinAmt: 0,
            totalLossAmt: 0
        }
    };
    // 清空交易标记
    tradeMarkers = [];
    
    updateAccountDisplay();
    updateStatsDisplay();
    renderEquityCurve();
    updateChart(); // 刷新图表以移除持仓线
    showToast('账户已重置', 'info');
}

function executeTrade(side) {
    if (!fullData || currentIndex < 0) {
        showToast('请先加载数据', 'warning');
        return;
    }
    
    const currentPrice = fullData.close[currentIndex];
    const qtyInput = document.getElementById('trade-qty');
    let qty = parseInt(qtyInput.value);
    
    if (isNaN(qty) || qty <= 0) {
        showToast('请输入有效的数量', 'warning');
        return;
    }

    // 调试：打印交易前状态
    console.log(`[交易前] position=${account.position}, entryPrice=${account.entryPrice}, side=${side}, qty=${qty}`);

    // 确定交易方向：buy 为 +qty, sell 为 -qty
    const tradeQty = side === 'buy' ? qty : -qty;
    
    // 计算新的持仓
    const newPosition = account.position + tradeQty;
    
    // 调试：打印计算值
    console.log(`[计算] tradeQty=${tradeQty}, newPosition=${newPosition}`);
    
    // 情况A: 加仓 (同向交易)
    if ((account.position > 0 && tradeQty > 0) || (account.position < 0 && tradeQty < 0)) {
        console.log('[进入情况A: 加仓]');
        // 检查可用资金（买入做多需要资金）
        const tradeCost = Math.abs(tradeQty) * currentPrice;
        let availableFunds = account.balance - (Math.abs(account.position) * account.entryPrice);
        
        if (side === 'buy' && tradeCost > availableFunds) {
            showToast(`可用资金不足！需要 $${tradeCost.toFixed(2)}，可用 $${availableFunds.toFixed(2)}`, 'error');
            return;
        }
        
        const totalCost = (Math.abs(account.position) * account.entryPrice) + (Math.abs(tradeQty) * currentPrice);
        const totalQty = Math.abs(account.position) + Math.abs(tradeQty);
        account.entryPrice = totalCost / totalQty;
        account.position = newPosition;
        account.entryIndex = currentIndex; // 记录开仓K线索引
        
        // 记录开仓/加仓
        recordTrade(side === 'buy' ? 'Buy' : 'Sell', Math.abs(tradeQty), currentPrice, 0);
        showToast(`${side === 'buy' ? '🟢 买入' : '🔴 卖出'} ${Math.abs(tradeQty)} 股 @ $${currentPrice.toFixed(2)}`, side === 'buy' ? 'success' : 'info');
    }
    // 情况B: 减仓或平仓或反手 (反向交易)
    else if ((account.position > 0 && tradeQty < 0) || (account.position < 0 && tradeQty > 0)) {
        console.log('[进入情况B: 减仓/平仓/反手]');
        // 能够平掉的数量
        const closeQty = Math.min(Math.abs(account.position), Math.abs(tradeQty));
        
        // 计算这部分平仓的盈亏
        let pnl = 0;
        if (account.position > 0) { // 多头卖出
            pnl = (currentPrice - account.entryPrice) * closeQty;
        } else { // 空头买入
            pnl = (account.entryPrice - currentPrice) * closeQty;
        }
        
        account.balance += pnl;
        account.realizedPnL += pnl;
        
        // --- 记录平仓交易和统计 ---
        recordTrade(account.position > 0 ? 'Sell' : 'Buy', closeQty, currentPrice, pnl);

        if (pnl > 0) {
            account.stats.wins++;
            account.stats.totalWinAmt += pnl;
            showToast(`✅ 平仓盈利 +$${pnl.toFixed(2)} (${account.position > 0 ? '多头平仓' : '空头平仓'})`, 'success');
        } else if (pnl < 0) {
            account.stats.losses++;
            account.stats.totalLossAmt += Math.abs(pnl);
            showToast(`❌ 平仓亏损 $${pnl.toFixed(2)} (${account.position > 0 ? '多头平仓' : '空头平仓'})`, 'error');
        } else {
            showToast(`平仓 @ $${currentPrice.toFixed(2)} (${account.position > 0 ? '多头' : '空头'})`, 'info');
        }
        // ---------------------
        
        // 更新持仓
        account.position += tradeQty;
        
        // 如果反手了 (例如多转空)，剩下的数量作为新开仓，价格为当前价
        if ((tradeQty > 0 && account.position > 0) || (tradeQty < 0 && account.position < 0)) {
            account.entryPrice = currentPrice;
            account.entryIndex = currentIndex; // 记录反手开仓K线索引
            // 记录反手开仓部分
            const openQty = Math.abs(tradeQty) - closeQty;
            if (openQty > 0) {
                recordTrade(side === 'buy' ? 'Buy' : 'Sell', openQty, currentPrice, 0);
            }
        } else if (account.position === 0) {
            account.entryPrice = 0;
            account.entryIndex = -1;
        }
    } 
    // 情况C: 空仓开仓
    else {
        console.log('[进入情况C: 空仓开仓]');
        // 检查可用资金是否足够（买入做多需要资金）
        const tradeCost = Math.abs(tradeQty) * currentPrice;
        let availableFunds = account.balance;
        if (account.position !== 0) {
            availableFunds -= Math.abs(account.position) * account.entryPrice;
        }
        
        if (side === 'buy' && tradeCost > availableFunds) {
            showToast(`可用资金不足！需要 $${tradeCost.toFixed(2)}，可用 $${availableFunds.toFixed(2)}`, 'error');
            return;
        }
        
        account.position = tradeQty;
        account.entryPrice = currentPrice;
        account.entryIndex = currentIndex; // 记录开仓K线索引
        
        // 记录开仓
        recordTrade(side === 'buy' ? 'Buy' : 'Sell', Math.abs(tradeQty), currentPrice, 0);
        showToast(`${side === 'buy' ? '🟢 做多' : '🔴 做空'} ${Math.abs(tradeQty)} 股 @ $${currentPrice.toFixed(2)}`, side === 'buy' ? 'success' : 'info');
    }

    // --- 设置止盈止损 ---
    // 只有在持有仓位时才设置/更新
    if (account.position !== 0) {
        const mode = document.getElementById('risk-mode').value;
        const slInputVal = parseFloat(document.getElementById('input-sl').value);
        const tpInputVal = parseFloat(document.getElementById('input-tp').value);
        const isTrailingSL = document.getElementById('chk-trailing-sl').checked;
        const isTrailingTP = document.getElementById('chk-trailing-tp').checked;

        account.slMode = mode;
        account.slValue = slInputVal;
        account.tpValue = tpInputVal;
        account.isTrailingSL = isTrailingSL;
        account.isTrailingTP = isTrailingTP;

        let slDist = 0;
        let tpDist = 0;

        if (mode === 'atr') {
            // ATR Mode
            const currentATR = fullData.atr[currentIndex];
            if (!isNaN(slInputVal) && slInputVal > 0) slDist = slInputVal * currentATR;
            if (!isNaN(tpInputVal) && tpInputVal > 0) tpDist = tpInputVal * currentATR;
        } else {
            // Percentage Mode
            if (!isNaN(slInputVal) && slInputVal > 0) slDist = account.entryPrice * (slInputVal / 100);
            if (!isNaN(tpInputVal) && tpInputVal > 0) tpDist = account.entryPrice * (tpInputVal / 100);
        }

        if (account.position > 0) { // 多头
            account.stopLossPrice = (slDist > 0) ? (account.entryPrice - slDist) : null;
            account.takeProfitPrice = (tpDist > 0) ? (account.entryPrice + tpDist) : null;
        } else { // 空头
            account.stopLossPrice = (slDist > 0) ? (account.entryPrice + slDist) : null;
            account.takeProfitPrice = (tpDist > 0) ? (account.entryPrice - tpDist) : null;
        }
        
        // 调试输出
        console.log(`设置止损止盈: 仓位=${account.position}, 入场价=${account.entryPrice.toFixed(2)}, SL=${account.stopLossPrice?.toFixed(2)}, TP=${account.takeProfitPrice?.toFixed(2)}, 模式=${mode}, SL距离=${slDist.toFixed(2)}, TP距离=${tpDist.toFixed(2)}`);
    } else {
        account.stopLossPrice = null;
        account.takeProfitPrice = null;
    }
    
    updateAccountDisplay();
    updateStatsDisplay();
    renderEquityCurve();
    updateChart(); // 刷新图表显示持仓线
}

function closePosition(price = null, reason = '') {
    if (account.position === 0) {
        showToast('当前无持仓', 'warning');
        return;
    }
    
    // 如果没有指定价格，使用当前K线收盘价
    let executionPrice = price;
    if (executionPrice === null) {
        if (fullData && currentIndex >= 0) {
            executionPrice = fullData.close[currentIndex];
        } else {
            return;
        }
    }

    // 卖出所有多头 或 买入所有空头
    const side = account.position > 0 ? 'sell' : 'buy';
    const closeQty = Math.abs(account.position);
    
    // 计算盈亏
    let pnl = 0;
    if (account.position > 0) { // 多头卖出
        pnl = (executionPrice - account.entryPrice) * closeQty;
    } else { // 空头买入
        pnl = (account.entryPrice - executionPrice) * closeQty;
    }
    
    account.balance += pnl;
    account.realizedPnL += pnl;
    
    // 记录交易
    recordTrade(account.position > 0 ? 'Sell' : 'Buy', closeQty, executionPrice, pnl);

    if (pnl > 0) {
        account.stats.wins++;
        account.stats.totalWinAmt += pnl;
    } else if (pnl < 0) {
        account.stats.losses++;
        account.stats.totalLossAmt += Math.abs(pnl);
    }

    // 清空持仓
    account.position = 0;
    account.entryPrice = 0;
    account.entryIndex = -1;
    account.stopLossPrice = null;
    account.takeProfitPrice = null;

    // 显示通知
    if (reason) {
        console.log(`Position closed by ${reason} at ${executionPrice}`);
        if (reason === 'Stop Loss') {
            showToast(`🛑 止损触发 @ $${executionPrice.toFixed(2)}，盈亏: $${pnl.toFixed(2)}`, pnl >= 0 ? 'warning' : 'error');
        } else if (reason === 'Take Profit') {
            showToast(`🎯 止盈触发 @ $${executionPrice.toFixed(2)}，盈利: +$${pnl.toFixed(2)}`, 'success');
        }
    } else {
        showToast(`平仓完成 @ $${executionPrice.toFixed(2)}，盈亏: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`, pnl >= 0 ? 'success' : 'error');
    }

    updateAccountDisplay();
    updateStatsDisplay();
    updateChart();
}

function recordTrade(side, qty, price, pnl) {
    const timeStr = (fullData && currentIndex >= 0) ? fullData.timestamp[currentIndex].split(' ')[1].substring(0, 5) : '--:--';
    const timestamp = (fullData && currentIndex >= 0) ? fullData.timestamp[currentIndex] : '';
    
    const tradeRecord = {
        time: timeStr,
        side: side,
        qty: qty,
        price: price,
        pnl: pnl
    };
    account.trades.unshift(tradeRecord);
    
    // 添加图表标记
    // 判断交易类型：开仓买入、开仓卖出、平仓
    let markerType = 'buy';
    if (side === 'Buy') {
        markerType = pnl !== 0 ? 'close-buy' : 'buy';  // pnl !== 0 说明是平仓（空头平仓用买入）
    } else {
        markerType = pnl !== 0 ? 'close-sell' : 'sell';  // pnl !== 0 说明是平仓（多头平仓用卖出）
    }
    
    tradeMarkers.push({
        index: currentIndex,
        timestamp: timestamp,
        type: markerType,
        side: side,
        price: price,
        qty: qty,
        pnl: pnl
    });
}

function updateAccountDisplay() {
    // 获取当前价格用于计算浮动盈亏
    let currentPrice = 0;
    if (fullData && currentIndex >= 0) {
        currentPrice = fullData.close[currentIndex];
    }
    
    // 计算浮动盈亏
    let unrealizedPnL = 0;
    if (account.position !== 0 && currentPrice > 0) {
        if (account.position > 0) {
            // 多头：(当前价 - 成本价) * 持仓量
            unrealizedPnL = (currentPrice - account.entryPrice) * Math.abs(account.position);
        } else {
            // 空头：(成本价 - 当前价) * 持仓量
            unrealizedPnL = (account.entryPrice - currentPrice) * Math.abs(account.position);
        }
    }
    
    // 净值 = 总资产 + 浮动盈亏
    account.equity = account.balance + unrealizedPnL;
    
    // 记录净值历史（每次账户状态变化）
    if (account.equityHistory.length === 0 || account.equityHistory[account.equityHistory.length - 1] !== account.equity) {
        account.equityHistory.push(account.equity);
    }
    
    // 计算可用资金
    let availableFunds = account.balance;
    if (account.position !== 0) {
        availableFunds -= Math.abs(account.position) * account.entryPrice;
    }
    
    // 更新DOM
    document.getElementById('acc-initial').textContent = '$' + INITIAL_BALANCE.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    document.getElementById('acc-equity').textContent = '$' + account.equity.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    document.getElementById('acc-balance').textContent = '$' + availableFunds.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    
    const elUnrealized = document.getElementById('acc-unrealized');
    elUnrealized.textContent = unrealizedPnL.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    elUnrealized.className = 'info-value ' + (unrealizedPnL >= 0 ? 'pnl-positive' : 'pnl-negative');
    
    const elRealized = document.getElementById('acc-realized');
    elRealized.textContent = account.realizedPnL.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    elRealized.className = 'info-value ' + (account.realizedPnL >= 0 ? 'pnl-positive' : 'pnl-negative');
    
    // 持仓信息
    let sideText = '--';
    if (account.position > 0) sideText = '多头 (Long)';
    if (account.position < 0) sideText = '空头 (Short)';
    
    document.getElementById('pos-side').textContent = sideText;
    document.getElementById('pos-qty').textContent = Math.abs(account.position);
    document.getElementById('pos-price').textContent = account.entryPrice.toFixed(2);
    
    const elPosPnL = document.getElementById('pos-pnl');
    elPosPnL.textContent = unrealizedPnL.toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    elPosPnL.className = 'info-value ' + (unrealizedPnL >= 0 ? 'pnl-positive' : 'pnl-negative');

    // 盈亏比例
    const elPosPnLPct = document.getElementById('pos-pnl-pct');
    let pnlPct = 0;
    if (account.position !== 0 && account.entryPrice > 0) {
        const totalCost = account.entryPrice * Math.abs(account.position);
        pnlPct = (unrealizedPnL / totalCost) * 100;
    }
    if (elPosPnLPct) {
        elPosPnLPct.textContent = pnlPct.toFixed(2) + '%';
        elPosPnLPct.className = 'info-value ' + (pnlPct >= 0 ? 'pnl-positive' : 'pnl-negative');
    }
}

function updateStatsDisplay() {
    // 1. Win Rate
    const totalTrades = account.stats.wins + account.stats.losses;
    document.getElementById('stat-count').textContent = totalTrades;

    let winRate = 0;
    if (totalTrades > 0) {
        winRate = (account.stats.wins / totalTrades) * 100;
    }
    document.getElementById('stat-winrate').textContent = winRate.toFixed(1) + '%';

    // 2. PnL Ratio (Profit Factor)
    let ratio = 0;
    if (account.stats.totalLossAmt > 0) {
        ratio = account.stats.totalWinAmt / account.stats.totalLossAmt;
    } else if (account.stats.totalWinAmt > 0) {
        ratio = 999; // Infinite
    }
    document.getElementById('stat-ratio').textContent = ratio.toFixed(2);

    // 3. Total Return
    const totalReturn = ((account.equity - INITIAL_BALANCE) / INITIAL_BALANCE) * 100;
    const elReturn = document.getElementById('stat-return');
    elReturn.textContent = totalReturn.toFixed(2) + '%';
    elReturn.className = 'info-value ' + (totalReturn >= 0 ? 'pnl-positive' : 'pnl-negative');

    // 4. Trade List
    const listContainer = document.getElementById('trade-list');
    listContainer.innerHTML = ''; // Clear current list

    // Show last 20 trades
    const displayTrades = account.trades.slice(0, 20);
    
    if (displayTrades.length === 0) {
        listContainer.innerHTML = '<div style="color: #666; text-align: center; margin-top: 10px;">暂无交易</div>';
    } else {
        displayTrades.forEach(trade => {
            const item = document.createElement('div');
            item.className = 'trade-item';
            
            let pnlClass = '';
            let pnlText = '';
            
            if (trade.pnl > 0) {
                pnlClass = 'pnl-positive';
                pnlText = '+' + trade.pnl.toFixed(2);
            } else if (trade.pnl < 0) {
                pnlClass = 'pnl-negative';
                pnlText = trade.pnl.toFixed(2);
            } else {
                pnlClass = '';
                pnlText = '0.00'; // 开仓或平价平仓
            }
            
            item.innerHTML = `
                <span>${trade.time}</span>
                <span>${trade.side}</span>
                <span>${trade.qty}</span>
                <span>${trade.price.toFixed(2)}</span>
                <span class="${pnlClass}">${pnlText}</span>
            `;
            listContainer.appendChild(item);
        });
    }
}

// --- 播放控制 ---

function togglePlay() {
    if (!fullData) return;

    if (isPlaying) {
        stopPlayback();
    } else {
        startPlayback();
    }
}

function startPlayback() {
    if (currentIndex >= fullData.timestamp.length - 1) {
        currentIndex = 0; // 如果已经结束，从头开始
        showToast('从头开始播放', 'info', 1500);
    }
    isPlaying = true;
    document.getElementById('btn-play').innerHTML = '<span class="btn-icon">⏸</span> 暂停';
    timer = setInterval(step, playbackSpeed);
}

function stopPlayback() {
    isPlaying = false;
    document.getElementById('btn-play').innerHTML = '<span class="btn-icon">▶</span> 播放';
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

function changeSpeed() {
    const select = document.getElementById('speed-select');
    playbackSpeed = parseInt(select.value);
    if (isPlaying) {
        stopPlayback();
        startPlayback();
    }
}

function step() {
    if (currentIndex < fullData.timestamp.length - 1) {
        currentIndex++;
        updateChart();
    } else {
        stopPlayback();
    }
}

function updateChart() {
    if (!fullData || !fullData.timestamp || fullData.timestamp.length === 0) {
        console.warn('No data available to update chart');
        return;
    }

    // 确保索引有效
    if (currentIndex < 0) currentIndex = 0;
    if (currentIndex >= fullData.timestamp.length) {
        currentIndex = fullData.timestamp.length - 1;
    }

    // 切片数据
    const slicedData = {
        date: fullData.date,
        timestamp: fullData.timestamp.slice(0, currentIndex + 1),
        open: fullData.open.slice(0, currentIndex + 1),
        high: fullData.high.slice(0, currentIndex + 1),
        low: fullData.low.slice(0, currentIndex + 1),
        close: fullData.close.slice(0, currentIndex + 1),
        volume: fullData.volume.slice(0, currentIndex + 1),
        vwap: fullData.vwap.slice(0, currentIndex + 1),
        atr: fullData.atr.slice(0, currentIndex + 1),
        ema9: fullData.ema9 ? fullData.ema9.slice(0, currentIndex + 1) : [],
        ema20: fullData.ema20 ? fullData.ema20.slice(0, currentIndex + 1) : [],
        sma50: fullData.sma50 ? fullData.sma50.slice(0, currentIndex + 1) : [],
        sma200: fullData.sma200 ? fullData.sma200.slice(0, currentIndex + 1) : []
    };

    // 更新仪表盘数值
    const lastIdx = slicedData.timestamp.length - 1;
    if (lastIdx >= 0) {
        const timeStr = slicedData.timestamp[lastIdx].split(' ')[1].substring(0, 5);
        document.getElementById('val-time').textContent = timeStr;
        document.getElementById('val-close').textContent = slicedData.close[lastIdx].toFixed(2);
        document.getElementById('val-vwap').textContent = slicedData.vwap[lastIdx].toFixed(2);
        document.getElementById('val-atr').textContent = slicedData.atr[lastIdx].toFixed(2);
        document.getElementById('val-vol').textContent = slicedData.volume[lastIdx].toLocaleString();
    }
    
    // 实时更新账户显示（浮动盈亏）
    updateAccountDisplay();

    // --- 检查止盈止损 ---
    // 只有在持有仓位且不是开仓的那根K线时才检查止损
    // 这样可以避免开仓时当前K线的高低点立即触发止损
    if (account.position !== 0 && lastIdx >= 0 && currentIndex > account.entryIndex) {
        const currentHigh = slicedData.high[lastIdx];
        const currentLow = slicedData.low[lastIdx];
        const currentClose = slicedData.close[lastIdx];
        const currentATR = slicedData.atr[lastIdx];
        
        let triggered = false;
        let executePrice = 0;
        let reason = '';

        // 1. 检查是否触发止损/止盈 (Check Exit First)
        if (account.position > 0) { // 多头
            // 止损：如果最低价触及止损价
            if (account.stopLossPrice && currentLow <= account.stopLossPrice) {
                triggered = true;
                executePrice = account.stopLossPrice;
                reason = 'Stop Loss';
            } 
            // 止盈：如果最高价触及止盈价
            else if (account.takeProfitPrice && currentHigh >= account.takeProfitPrice) {
                triggered = true;
                executePrice = account.takeProfitPrice;
                reason = 'Take Profit';
            }
        } else { // 空头
            // 止损：如果最高价触及止损价
            if (account.stopLossPrice && currentHigh >= account.stopLossPrice) {
                triggered = true;
                executePrice = account.stopLossPrice;
                reason = 'Stop Loss';
            }
            // 止盈：如果最低价触及止盈价
            else if (account.takeProfitPrice && currentLow <= account.takeProfitPrice) {
                triggered = true;
                executePrice = account.takeProfitPrice;
                reason = 'Take Profit';
            }
        }

        if (triggered) {
            // 暂停播放以便用户查看
            if (isPlaying) stopPlayback();
            closePosition(executePrice, reason);
            return; // 交易后会再次调用 updateChart，所以这里直接返回
        }

        // 2. 更新移动止损 (Update Trailing Stop)
        if (account.isTrailingSL && account.stopLossPrice !== null) {
            let slDist = 0;
            if (account.slMode === 'atr') {
                slDist = account.slValue * currentATR;
            } else {
                slDist = currentClose * (account.slValue / 100); 
            }

            if (account.position > 0) { // Long
                const potentialSL = currentHigh - slDist;
                if (potentialSL > account.stopLossPrice) {
                    account.stopLossPrice = potentialSL;
                }
            } else { // Short
                const potentialSL = currentLow + slDist;
                if (potentialSL < account.stopLossPrice) {
                    account.stopLossPrice = potentialSL;
                }
            }
        }

        // 3. 更新移动止盈 (Update Trailing Take Profit)
        if (account.isTrailingTP && account.takeProfitPrice !== null) {
            let tpDist = 0;
            if (account.slMode === 'atr') {
                tpDist = account.tpValue * currentATR;
            } else {
                tpDist = currentClose * (account.tpValue / 100);
            }

            if (account.position > 0) { // Long
                // TP 应该跟随价格上涨而提高，但保持与当前价的固定距离
                const potentialTP = currentClose + tpDist;
                if (potentialTP > account.takeProfitPrice) {
                    account.takeProfitPrice = potentialTP;
                }
            } else { // Short
                // TP 应该跟随价格下跌而降低，但保持与当前价的固定距离
                const potentialTP = currentClose - tpDist;
                if (potentialTP < account.takeProfitPrice) {
                    account.takeProfitPrice = potentialTP;
                }
            }
        }
    }

    renderChart(slicedData);
}

function renderChart(data) {
    const lastClose = data.close[data.close.length - 1];
    
    // 计算成交量颜色 (涨红跌绿，或者涨绿跌红，这里跟随K线颜色：涨绿跌红)
    const volumeColors = data.close.map((c, i) => {
        if (i === 0) return '#00FF00';
        return c >= data.close[i - 1] ? '#00FF00' : '#FF0000';
    });

    const traceCandle = {
        x: data.timestamp,
        close: data.close,
        high: data.high,
        low: data.low,
        open: data.open,
        increasing: { line: { color: '#00FF00' } },
        decreasing: { line: { color: '#FF0000' } },
        type: 'candlestick',
        name: 'Price',
        xaxis: 'x',
        yaxis: 'y'
    };

    const traceVWAP = {
        x: data.timestamp,
        y: data.vwap,
        type: 'scatter',
        mode: 'lines',
        line: { color: '#FFA500', width: 1.5 }, // 橙色 VWAP
        name: 'VWAP',
        xaxis: 'x',
        yaxis: 'y'
    };

    const traceVolume = {
        x: data.timestamp,
        y: data.volume,
        type: 'bar',
        marker: { color: volumeColors },
        name: 'Volume',
        xaxis: 'x',
        yaxis: 'y2'
    };

    const traceATR = {
        x: data.timestamp,
        y: data.atr,
        type: 'scatter',
        mode: 'lines',
        line: { color: '#00FFFF', width: 1.5 }, // 青色 ATR
        name: 'ATR',
        xaxis: 'x',
        yaxis: 'y3'
    };
    
    const traces = [traceCandle, traceVWAP, traceVolume, traceATR];

    // --- 添加均线 ---
    if (document.getElementById('chk-ema9').checked && data.ema9.length > 0) {
        traces.push({
            x: data.timestamp,
            y: data.ema9,
            type: 'scatter',
            mode: 'lines',
            line: { color: '#FFFF00', width: 1 }, // Yellow
            name: 'EMA 9',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    if (document.getElementById('chk-ema20').checked && data.ema20.length > 0) {
        traces.push({
            x: data.timestamp,
            y: data.ema20,
            type: 'scatter',
            mode: 'lines',
            line: { color: '#FF00FF', width: 1 }, // Magenta
            name: 'EMA 20',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    if (document.getElementById('chk-sma50').checked && data.sma50.length > 0) {
        traces.push({
            x: data.timestamp,
            y: data.sma50,
            type: 'scatter',
            mode: 'lines',
            line: { color: '#00BFFF', width: 1.5 }, // Deep Sky Blue
            name: 'SMA 50',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    if (document.getElementById('chk-sma200').checked && data.sma200.length > 0) {
        traces.push({
            x: data.timestamp,
            y: data.sma200,
            type: 'scatter',
            mode: 'lines',
            line: { color: '#FFFFFF', width: 2 }, // White
            name: 'SMA 200',
            xaxis: 'x',
            yaxis: 'y'
        });
    }

    // --- 添加交易标记 (买卖点) ---
    const buyMarkers = { x: [], y: [], text: [], customdata: [] };
    const sellMarkers = { x: [], y: [], text: [], customdata: [] };
    const closeBuyMarkers = { x: [], y: [], text: [], customdata: [] };  // 平空（买入平仓）
    const closeSellMarkers = { x: [], y: [], text: [], customdata: [] }; // 平多（卖出平仓）
    
    // 筛选出当前显示范围内的交易标记
    tradeMarkers.forEach(marker => {
        if (marker.index <= currentIndex) {
            const markerData = {
                x: marker.timestamp,
                y: marker.price,
                text: `${marker.side} ${marker.qty}股 @ $${marker.price.toFixed(2)}${marker.pnl !== 0 ? '<br>盈亏: $' + marker.pnl.toFixed(2) : ''}`,
                customdata: marker
            };
            
            if (marker.type === 'buy') {
                buyMarkers.x.push(markerData.x);
                buyMarkers.y.push(markerData.y);
                buyMarkers.text.push(markerData.text);
            } else if (marker.type === 'sell') {
                sellMarkers.x.push(markerData.x);
                sellMarkers.y.push(markerData.y);
                sellMarkers.text.push(markerData.text);
            } else if (marker.type === 'close-buy') {
                closeBuyMarkers.x.push(markerData.x);
                closeBuyMarkers.y.push(markerData.y);
                closeBuyMarkers.text.push(markerData.text);
            } else if (marker.type === 'close-sell') {
                closeSellMarkers.x.push(markerData.x);
                closeSellMarkers.y.push(markerData.y);
                closeSellMarkers.text.push(markerData.text);
            }
        }
    });
    
    // 买入开仓标记 (绿色向上三角)
    if (buyMarkers.x.length > 0) {
        traces.push({
            x: buyMarkers.x,
            y: buyMarkers.y,
            text: buyMarkers.text,
            type: 'scatter',
            mode: 'markers',
            marker: {
                symbol: 'triangle-up',
                size: 14,
                color: '#00FF00',
                line: { color: '#008800', width: 2 }
            },
            name: '买入开仓',
            hovertemplate: '%{text}<extra></extra>',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    
    // 卖出开仓标记 (红色向下三角)
    if (sellMarkers.x.length > 0) {
        traces.push({
            x: sellMarkers.x,
            y: sellMarkers.y,
            text: sellMarkers.text,
            type: 'scatter',
            mode: 'markers',
            marker: {
                symbol: 'triangle-down',
                size: 14,
                color: '#FF0000',
                line: { color: '#880000', width: 2 }
            },
            name: '卖出开仓',
            hovertemplate: '%{text}<extra></extra>',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    
    // 平空标记 (蓝色方块 - 买入平仓)
    if (closeBuyMarkers.x.length > 0) {
        traces.push({
            x: closeBuyMarkers.x,
            y: closeBuyMarkers.y,
            text: closeBuyMarkers.text,
            type: 'scatter',
            mode: 'markers',
            marker: {
                symbol: 'square',
                size: 12,
                color: '#2196F3',
                line: { color: '#1565C0', width: 2 }
            },
            name: '平空',
            hovertemplate: '%{text}<extra></extra>',
            xaxis: 'x',
            yaxis: 'y'
        });
    }
    
    // 平多标记 (橙色方块 - 卖出平仓)
    if (closeSellMarkers.x.length > 0) {
        traces.push({
            x: closeSellMarkers.x,
            y: closeSellMarkers.y,
            text: closeSellMarkers.text,
            type: 'scatter',
            mode: 'markers',
            marker: {
                symbol: 'square',
                size: 12,
                color: '#FF9800',
                line: { color: '#E65100', width: 2 }
            },
            name: '平多',
            hovertemplate: '%{text}<extra></extra>',
            xaxis: 'x',
            yaxis: 'y'
        });
    }

    const shapes = [
        {
            type: 'line',
            xref: 'paper',
            x0: 0,
            x1: 1,
            yref: 'y',
            y0: lastClose,
            y1: lastClose,
            line: {
                color: '#888',
                width: 1,
                dash: 'dot'
            }
        }
    ];

    // --- 绘制持仓线和止盈止损线 ---
    if (account.position !== 0) {
        // 持仓均价线 (多头绿色，空头红色)
        shapes.push({
            type: 'line',
            xref: 'paper', // 延伸到整个图表宽度
            x0: 0,
            x1: 1,
            yref: 'y',
            y0: account.entryPrice,
            y1: account.entryPrice,
            line: {
                color: account.position > 0 ? '#00FF00' : '#FF0000',
                width: 2,
                dash: 'solid'
            }
        });

        // 止损线 (红色虚线)
        if (account.stopLossPrice !== null && account.stopLossPrice !== undefined) {
            shapes.push({
                type: 'line',
                xref: 'paper',
                x0: 0,
                x1: 1,
                yref: 'y',
                y0: account.stopLossPrice,
                y1: account.stopLossPrice,
                line: {
                    color: '#FF0000',
                    width: 1.5,
                    dash: 'dashdot'
                }
            });
        }

        // 止盈线 (黄色虚线)
        if (account.takeProfitPrice !== null && account.takeProfitPrice !== undefined) {
            shapes.push({
                type: 'line',
                xref: 'paper',
                x0: 0,
                x1: 1,
                yref: 'y',
                y0: account.takeProfitPrice,
                y1: account.takeProfitPrice,
                line: {
                    color: '#FFFF00',
                    width: 1.5,
                    dash: 'dashdot'
                }
            });
        }
    }

    const layout = {
        dragmode: 'zoom',
        hovermode: 'x', // 启用悬停模式
        showlegend: true,
        legend: {
            x: 0,
            y: 1,
            orientation: 'h',
            font: { color: 'white' }
        },
        xaxis: {
            rangeslider: { visible: false },
            showgrid: false,
            zeroline: false,
            color: 'white',
            gridcolor: '#444',
            anchor: 'y3', // x轴对齐到底部图表
            // 十字光标 (垂直线)
            showspikes: true,
            spikemode: 'across',
            spikesnap: 'cursor',
            spikecolor: '#00FF00',
            spikethickness: 1,
            spikedash: 'solid',
            showspikelabels: true // 显示X轴标签
        },
        // 主图 (价格 + VWAP)
        yaxis: {
            domain: [0.4, 1],
            showgrid: false,
            zeroline: false,
            color: 'white',
            title: 'Price',
            // 十字光标 (水平线)
            showspikes: true,
            spikemode: 'across',
            spikesnap: 'cursor',
            spikecolor: '#00FF00',
            spikethickness: 1,
            spikedash: 'solid',
            showspikelabels: true // 显示Y轴价格标签
        },
        // 成交量图
        yaxis2: {
            domain: [0.2, 0.4],
            showgrid: false,
            zeroline: false,
            color: 'white',
            title: 'Vol',
            // 十字光标 (水平线)
            showspikes: true,
            spikemode: 'across',
            spikesnap: 'cursor',
            spikecolor: '#00FF00',
            spikethickness: 1,
            spikedash: 'solid',
            showspikelabels: true
        },
        // ATR图
        yaxis3: {
            domain: [0, 0.2],
            showgrid: false,
            zeroline: false,
            color: 'white',
            title: 'ATR',
            // 十字光标 (水平线)
            showspikes: true,
            spikemode: 'across',
            spikesnap: 'cursor',
            spikecolor: '#00FF00',
            spikethickness: 1,
            spikedash: 'solid',
            showspikelabels: true
        },
        paper_bgcolor: '#353535',
        plot_bgcolor: '#353535',
        margin: {
            l: 50,
            r: 60, // 右侧留出空间给价格标签
            b: 40,
            t: 40
        },
        title: {
            text: `${data.date} - ${fullData.timeframe || '1min'}`,
            font: { color: 'white' }
        },
        // 绘制当前价格水平线
        shapes: shapes,
        // 标注当前价格
        annotations: [
            {
                xref: 'paper',
                x: 1,
                yref: 'y',
                y: lastClose,
                text: lastClose.toFixed(2),
                showarrow: false,
                xanchor: 'left',
                yanchor: 'middle',
                font: {
                    color: 'black',
                    size: 12
                },
                bgcolor: 'white',
                bordercolor: 'white',
                borderwidth: 1,
                borderpad: 2
            }
        ]
    };
    
    // 如果有持仓，添加持仓价格标签
    if (account.position !== 0) {
        layout.annotations.push({
            xref: 'paper',
            x: 1,
            yref: 'y',
            y: account.entryPrice,
            text: (account.position > 0 ? 'LONG ' : 'SHORT ') + account.entryPrice.toFixed(2),
            showarrow: false,
            xanchor: 'left',
            yanchor: 'middle',
            font: {
                color: 'white',
                size: 11
            },
            bgcolor: account.position > 0 ? '#008800' : '#880000',
            bordercolor: 'white',
            borderwidth: 0,
            borderpad: 2
        });
    }

    const config = {
        responsive: true
    };

    // ==================== 图表渲染优化 ====================
    // 使用 Plotly.react 进行增量更新，比 newPlot 快很多
    const chartContainer = document.getElementById('chart-container');
    
    if (chartInstance && chartContainer.data) {
        // 图表已存在，使用 react 进行快速更新
        Plotly.react(chartContainer, traces, layout, config);
    } else {
        // 首次渲染，使用 newPlot
        Plotly.newPlot(chartContainer, traces, layout, config);
        chartInstance = chartContainer;
    }
}

// 页面加载时自动加载一天
document.addEventListener('DOMContentLoaded', loadRandomDay);

// 监听键盘事件
document.addEventListener('keydown', function(event) {
    // 忽略在输入框中的按键
    if (event.target.tagName === 'INPUT' || event.target.tagName === 'SELECT') return;

    switch(event.code) {
        case 'Space':
            event.preventDefault();
            if (fullData) togglePlay();
            break;
        case 'KeyB': // Buy
            if (fullData) executeTrade('buy');
            break;
        case 'KeyS': // Sell
            if (fullData) executeTrade('sell');
            break;
        case 'KeyC': // Close
            if (fullData && account.position !== 0) closePosition();
            break;
        case 'KeyH': // Help - 切换快捷键帮助
            event.preventDefault();
            toggleShortcutHelp();
            break;
        case 'KeyR': // Reload Random Day
            if (fullData) {
                event.preventDefault();
                loadRandomDay();
            }
            break;
        case 'ArrowRight': // Step forward
            event.preventDefault();
            if (fullData && !isPlaying && currentIndex < fullData.timestamp.length - 1) {
                step();
            }
            break;
        case 'ArrowLeft': // Step back (如果允许)
            event.preventDefault();
            if (fullData && !isPlaying && currentIndex > 0) {
                currentIndex--;
                updateChart();
            }
            break;
        case 'ArrowUp': // Speed Up
            {
                event.preventDefault();
                const select = document.getElementById('speed-select');
                if (select.selectedIndex < select.options.length - 1) {
                    select.selectedIndex++;
                    changeSpeed();
                    showToast(`播放速度: ${select.options[select.selectedIndex].text}`, 'info', 1500);
                }
            }
            break;
        case 'ArrowDown': // Speed Down
            {
                event.preventDefault();
                const select = document.getElementById('speed-select');
                if (select.selectedIndex > 0) {
                    select.selectedIndex--;
                    changeSpeed();
                    showToast(`播放速度: ${select.options[select.selectedIndex].text}`, 'info', 1500);
                }
            }
            break;
        case 'Digit1':
            setQuickQty(0.25);
            showToast('数量设为25%仓位', 'info', 1500);
            break;
        case 'Digit2':
            setQuickQty(0.5);
            showToast('数量设为50%仓位', 'info', 1500);
            break;
        case 'Digit3':
            setQuickQty(0.75);
            showToast('数量设为75%仓位', 'info', 1500);
            break;
        case 'Digit4':
            setQuickQty(1);
            showToast('数量设为100%仓位', 'info', 1500);
            break;
        case 'Escape':
            // 关闭帮助面板
            if (shortcutHelpVisible) {
                toggleShortcutHelp();
            }
            break;
    }
});

function renderEquityCurve() {
    const container = document.getElementById('equity-chart');
    if (!container) return;

    // 创建简单的线图
    const equityData = account.equityHistory;
    const indices = equityData.map((_, i) => i);

    const trace = {
        x: indices,
        y: equityData,
        type: 'scatter',
        mode: 'lines',
        line: {
            color: equityData[equityData.length - 1] >= INITIAL_BALANCE ? '#00FF00' : '#FF0000',
            width: 2
        },
        fill: 'tozeroy',
        fillcolor: equityData[equityData.length - 1] >= INITIAL_BALANCE ? 'rgba(0, 255, 0, 0.1)' : 'rgba(255, 0, 0, 0.1)'
    };

    const layout = {
        margin: { l: 40, r: 20, t: 10, b: 30 },
        paper_bgcolor: '#2a2a2a',
        plot_bgcolor: '#2a2a2a',
        xaxis: {
            showgrid: false,
            zeroline: false,
            showticklabels: false,
            color: 'white'
        },
        yaxis: {
            showgrid: true,
            gridcolor: '#444',
            zeroline: true,
            zerolinecolor: '#666',
            color: 'white',
            tickformat: '$,.0f'
        },
        showlegend: false,
        hovermode: 'x'
    };

    const config = { displayModeBar: false, responsive: true };

    Plotly.newPlot(container, [trace], layout, config);
}

// ==================== 用户系统功能 ====================

let currentUser = null;

async function checkUserLogin() {
    try {
        const response = await fetch('/api/current_user');
        const result = await response.json();
        
        if (result.logged_in) {
            currentUser = result;
            document.getElementById('user-display').textContent = '👤 ' + result.username;
            document.getElementById('user-display').onclick = () => logout();
            document.getElementById('save-session-btn').style.display = 'inline-block';
        } else {
            currentUser = null;
            document.getElementById('user-display').textContent = '未登录';
            document.getElementById('user-display').onclick = () => window.location.href = 'login.html';
            document.getElementById('save-session-btn').style.display = 'none';
        }
    } catch (error) {
        console.error('检查登录状态失败:', error);
    }
}

async function logout() {
    if (confirm('确定要登出吗？')) {
        try {
            await fetch('/api/logout', { method: 'POST' });
            window.location.href = 'login.html';
        } catch (error) {
            console.error('登出失败:', error);
        }
    }
}

async function saveSession() {
    if (!currentUser) {
        showToast('请先登录才能保存记录', 'warning');
        window.location.href = 'login.html';
        return;
    }
    
    // 检查是否有交易
    if (account.trades.length === 0) {
        showToast('还没有完成任何交易，无法保存记录', 'warning');
        return;
    }
    
    showLoading('正在保存交易记录...');
    
    // 获取当前数据集名称
    const datasetSelect = document.getElementById('dataset-select');
    const dataset = datasetSelect.options[datasetSelect.selectedIndex].text;
    const timeframe = document.getElementById('timeframe-select').value;
    
    const totalTrades = account.stats.wins + account.stats.losses;
    const winRate = totalTrades > 0 ? (account.stats.wins / totalTrades) * 100 : 0;
    
    let profitFactor = 0;
    if (account.stats.totalLossAmt > 0) {
        profitFactor = account.stats.totalWinAmt / account.stats.totalLossAmt;
    } else if (account.stats.totalWinAmt > 0) {
        profitFactor = 999;
    }
    
    const totalReturn = ((account.equity - INITIAL_BALANCE) / INITIAL_BALANCE) * 100;
    
    const sessionData = {
        dataset: dataset,
        timeframe: timeframe,
        initial_balance: INITIAL_BALANCE,
        final_equity: account.equity,
        total_return: totalReturn,
        total_trades: totalTrades,
        wins: account.stats.wins,
        losses: account.stats.losses,
        win_rate: winRate,
        profit_factor: profitFactor
    };
    
    try {
        const response = await fetch('/api/save_session', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(sessionData)
        });
        
        const result = await response.json();
        hideLoading();
        
        if (result.success) {
            showToast(`✅ 记录已保存！收益: ${totalReturn.toFixed(2)}%`, 'success', 4000);
            // 询问是否查看记录
            setTimeout(() => {
                if (confirm(`交易记录已保存成功！\n\n收益率: ${totalReturn.toFixed(2)}%\n胜率: ${winRate.toFixed(1)}%\n盈亏比: ${profitFactor.toFixed(2)}\n\n是否前往排行榜查看？`)) {
                    window.location.href = 'leaderboard.html';
                }
            }, 500);
        } else {
            showToast('保存失败: ' + result.error, 'error');
        }
    } catch (error) {
        console.error('保存交易记录失败:', error);
        hideLoading();
        showToast('保存失败，请检查网络连接', 'error');
    }
}

// 添加全局错误处理
window.addEventListener('error', function(event) {
    console.error('Global error:', event.error);
    // 不打扰用户，只在控制台记录
});

// 页面卸载前的提示
window.addEventListener('beforeunload', function(event) {
    if (account.position !== 0 || account.trades.length > 0) {
        // 有持仓或交易记录时提示保存
        const message = '你有未保存的交易记录，确定要离开吗？';
        event.returnValue = message;
        return message;
    }
});

// Initialize
console.log('初始化交易训练器...');
checkUserLogin();
initDatasets();
console.log('初始化完成，请选择股票数据开始训练');

// 显示欢迎提示
setTimeout(() => {
    showToast('💡 按 H 键查看快捷键帮助', 'info', 4000);
}, 1500);
