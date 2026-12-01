import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyTrade,
  cancelOrder,
  createD1Repo,
  freezeForBuy,
  settlePositions,
  submitOrder,
  tryMatch,
  type MatchRepo,
  type OrderRow,
  type TradeRow,
} from '../functions/lib/matching';
import type { Quote, Symbol as StockSymbol } from '../shared/types';
import { beijingToTs } from '../shared/trading-calendar';
import { toCents } from '../shared/money';

// ---------------- 内存 Repo（模拟 D1 行为子集） ----------------

interface MockState {
  orders: Map<number, OrderRow>;
  nextOrderId: number;
  trades: TradeRow[];
  nextTradeId: number;
  cash: Map<number, { cash_available: number; frozen_cash: number }>;
  positions: Map<string, {
    symbol_name: string;
    qty: number;
    available_qty: number;
    frozen_qty: number;
    avg_cost: number;
    settled_date: string;
  }>;
  cashFlows: Array<{ account_id: number; type: string; amount: number; balance_after: number }>;
}

const ACCOUNT_ID = 1;
const USER_ID = 100;

function makeRepo(state: MockState): MatchRepo {
  const posKey = (accountId: number, symbol: string) => `${accountId}:${symbol}`;
  return {
    async getOrder(id) {
      return state.orders.get(id) ?? null;
    },
    async listOpenOrders(accountId) {
      return Array.from(state.orders.values()).filter(
        (o) => o.account_id === accountId && (o.status === 'pending' || o.status === 'partial'),
      );
    },
    async insertOrder(o) {
      const id = state.nextOrderId++;
      state.orders.set(id, { ...o, id });
      return id;
    },
    async updateOrder(id, patch) {
      const cur = state.orders.get(id);
      if (cur) {
        state.orders.set(id, { ...cur, ...patch });
      }
    },
    async getAccountCash(accountId) {
      const c = state.cash.get(accountId);
      return c ? { id: accountId, ...c } : null;
    },
    async tryFreezeCash(accountId, amount) {
      const c = state.cash.get(accountId);
      if (!c || c.cash_available < amount) {
        return false;
      }
      c.cash_available -= amount;
      c.frozen_cash += amount;
      return true;
    },
    async adjustCash(accountId, cashDelta, frozenDelta) {
      const c = state.cash.get(accountId);
      if (c) {
        c.cash_available += cashDelta;
        c.frozen_cash += frozenDelta;
      }
    },
    async updateOrderGuarded(id, patch, fromStatuses) {
      const cur = state.orders.get(id);
      if (!cur || !fromStatuses.includes(cur.status)) {
        return false;
      }
      state.orders.set(id, { ...cur, ...patch });
      return true;
    },
    async getPosition(accountId, symbol) {
      const p = state.positions.get(posKey(accountId, symbol));
      return p ? { id: 0, symbol, ...p } : null;
    },
    async upsertPosition(p) {
      state.positions.set(posKey(p.accountId, p.symbol), {
        symbol_name: p.symbolName,
        qty: p.qty,
        available_qty: p.availableQty,
        frozen_qty: p.frozenQty,
        avg_cost: p.avgCost,
        settled_date: p.settledDate,
      });
    },
    async insertTrade(t) {
      const id = state.nextTradeId++;
      state.trades.push({ ...t, id });
      return id;
    },
    async insertCashFlow(f) {
      state.cashFlows.push({ account_id: f.account_id, type: f.type, amount: f.amount, balance_after: f.balance_after });
    },
    async settleTradeAtomic({ trade, position, accountId, cashDelta, frozenDelta, cashFlow }) {
      // 内存实现：顺序执行等价（测试无并发场景）
      const id = state.nextTradeId++;
      state.trades.push({ ...trade, id });
      state.positions.set(posKey(position.accountId, position.symbol), {
        symbol_name: position.symbolName,
        qty: position.qty,
        available_qty: position.availableQty,
        frozen_qty: position.frozenQty,
        avg_cost: position.avgCost,
        settled_date: position.settledDate,
      });
      const c = state.cash.get(accountId);
      if (c) {
        c.cash_available += cashDelta;
        c.frozen_cash += frozenDelta;
      }
      state.cashFlows.push({
        account_id: cashFlow.account_id,
        type: cashFlow.type,
        amount: cashFlow.amount,
        balance_after: cashFlow.balance_after,
      });
      return id;
    },
    async freezeSellAtomic(position, order) {
      state.positions.set(posKey(position.accountId, position.symbol), {
        symbol_name: position.symbolName,
        qty: position.qty,
        available_qty: position.availableQty,
        frozen_qty: position.frozenQty,
        avg_cost: position.avgCost,
        settled_date: position.settledDate,
      });
      const id = state.nextOrderId++;
      state.orders.set(id, { ...order, id });
      return id;
    },
    async countOrdersToday() {
      return state.orders.size;
    },
    async listPositionsBelowSettle(accountId, today) {
      void accountId;
      // 与 D1 版条件保持一致：仅结算日早于今日的持仓进入常规日切路径
      return Array.from(state.positions.entries())
        .filter(([, p]) => p.qty > 0 && p.settled_date !== '' && p.settled_date < today)
        .map(([k, p]) => ({
          symbol: k.split(':')[1],
          symbol_name: p.symbol_name,
          qty: p.qty,
          available_qty: p.available_qty,
          frozen_qty: p.frozen_qty,
          avg_cost: p.avg_cost,
          settled_date: p.settled_date,
        }));
    },
    async listUnsettledPositions(accountId) {
      // 与 D1 版条件一致：settled_date = '' 的存量死锁数据（qty > 0）
      return Array.from(state.positions.entries())
        .filter(([, p]) => p.qty > 0 && p.settled_date === '')
        .map(([k, p]) => ({
          symbol: k.split(':')[1],
          symbol_name: p.symbol_name,
          qty: p.qty,
          available_qty: p.available_qty,
          frozen_qty: p.frozen_qty,
          avg_cost: p.avg_cost,
          settled_date: p.settled_date,
        }));
    },
    async getBuyTradeSummary(accountId, symbol, dayStartIso) {
      // 与 D1 版语义一致：traded_at 为 TEXT ISO，按字符串比较（绑定参数也是 ISO 字符串）
      const buys = state.trades.filter(
        (t) => t.account_id === accountId && t.symbol === symbol && t.side === 'buy',
      );
      const todayQty = buys
        .filter((t) => t.traded_at >= dayStartIso)
        .reduce((sum, t) => sum + t.quantity, 0);
      let lastTradedAt: string | null = null;
      for (const t of buys) {
        if (lastTradedAt === null || t.traded_at > lastTradedAt) {
          lastTradedAt = t.traded_at;
        }
      }
      return { todayQty, lastTradedAt };
    },
    async markPositionSettled(p) {
      // 与 D1 条件更新语义一致：行状态（qty / frozen / settled_date）未变才写入
      const k = posKey(p.accountId, p.symbol);
      const cur = state.positions.get(k);
      if (
        !cur ||
        cur.qty <= 0 ||
        cur.qty !== p.expectedQty ||
        cur.frozen_qty !== p.expectedFrozenQty ||
        cur.settled_date !== p.expectedSettledDate
      ) {
        return false;
      }
      state.positions.set(k, { ...cur, available_qty: p.availableQty, settled_date: p.settledDate });
      return true;
    },
  };
}

function freshState(cashYuan = 1_000_000): MockState {
  return {
    orders: new Map(),
    nextOrderId: 1,
    trades: [],
    nextTradeId: 1,
    cash: new Map([[ACCOUNT_ID, { cash_available: toCents(String(cashYuan)), frozen_cash: 0 }]]),
    positions: new Map(),
    cashFlows: [],
  };
}

function makeOrder(partial: Partial<OrderRow>): OrderRow {
  return {
    id: 1,
    account_id: ACCOUNT_ID,
    user_id: USER_ID,
    symbol: 'sh600519',
    symbol_name: '贵州茅台',
    side: 'buy',
    order_type: 'limit',
    price: toCents('1680.00'),
    quantity: 100,
    frozen_cash: 0,
    filled_qty: 0,
    avg_price: null,
    status: 'pending',
    reject_reason: null,
    last_check_at: null,
    created_at: '2026-11-03T02:00:00.000Z',
    updated_at: '2026-11-03T02:00:00.000Z',
    ...partial,
  };
}

function makeQuote(priceYuan: number, prevCloseYuan = 1680): Quote {
  return {
    symbol: 'sh600519',
    name: '贵州茅台',
    price: toCents(String(priceYuan)),
    prevClose: toCents(String(prevCloseYuan)),
    open: toCents(String(prevCloseYuan)),
    high: toCents(String(priceYuan)),
    low: toCents(String(prevCloseYuan)),
    volume: 10000,
    amount: 1000000000,
    changePct: 0,
    fetchedAt: '2026-11-03T02:00:00.000Z',
  };
}

const marketOf = (priceYuan: number) => ({ fetchQuotes: async () => [makeQuote(priceYuan)] });

// ---------------- 用例 ----------------

let state: MockState;
let repo: MatchRepo;

beforeEach(() => {
  state = freshState();
  repo = makeRepo(state);
});

describe('freezeForBuy 冻结金额', () => {
  it('冻结 = 成交额 + 佣金(≥5元) + 过户费', () => {
    const freeze = freezeForBuy(200, toCents('1688.00'));
    const amount = 200 * toCents('1688.00');
    const commission = Math.max(Math.ceil((amount * 25) / 100000), 500);
    const transfer = Math.ceil(amount / 100000);
    expect(freeze).toBe(amount + commission + transfer);
  });
});

describe('tryMatch 限价单', () => {
  it('限价买：最新价 ≤ 限价时按最新价成交', async () => {
    const order = makeOrder({ price: toCents('1688.00') });
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, marketOf(1685), order);
    expect(r.matched).toBe(true);
    expect(r.trade?.price).toBe(toCents('1685.00'));
    expect(state.orders.get(1)?.status).toBe('filled');
  });

  it('限价买：最新价 > 限价不成交（挂单等待）', async () => {
    const order = makeOrder({ price: toCents('1680.00') });
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, marketOf(1685), order);
    expect(r.matched).toBe(false);
    expect(state.orders.get(1)?.status).toBe('pending');
  });

  it('限价卖：最新价 ≥ 限价时成交', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 200,
      available_qty: 200,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-03',
    });
    const order = makeOrder({ side: 'sell', price: toCents('1670.00') });
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, marketOf(1685), order);
    expect(r.matched).toBe(true);
    expect(state.positions.get(`${ACCOUNT_ID}:sh600519`)?.qty).toBe(100);
  });

  it('标的封涨停时买单不成交', async () => {
    // 昨收 1680 → 涨停 1848；最新价 = 1848（封板）
    const order = makeOrder({ price: toCents('1848.00') });
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, marketOf(1848), order);
    expect(r.matched).toBe(false);
  });

  it('标的封跌停时卖单不成交', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 100,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-03',
    });
    const order = makeOrder({ side: 'sell', price: toCents('1512.00') });
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, marketOf(1512), order);
    expect(r.matched).toBe(false);
  });

  it('行情不可用时保单不成交', async () => {
    const order = makeOrder({});
    state.orders.set(order.id, order);
    const r = await tryMatch(repo, { fetchQuotes: async () => [] }, order);
    expect(r.matched).toBe(false);
    expect(state.orders.get(1)?.status).toBe('pending');
  });
});

describe('applyTrade 买成交结算', () => {
  it('资金多退少补 + 摊薄成本 + 流水', async () => {
    const price = toCents('1680.00');
    const freeze = freezeForBuy(200, price);
    // 模拟下单冻结后的真实状态：可用资金已扣减、frozen_cash 已挂账
    state.cash.set(ACCOUNT_ID, { cash_available: toCents('1000000') - freeze, frozen_cash: freeze });
    const order = makeOrder({ quantity: 200, price, frozen_cash: freeze });
    state.orders.set(order.id, order);

    const trade = await applyTrade(repo, order, toCents('1670.00'));
    expect(trade.amount).toBe(200 * toCents('1670.00'));

    const cash = state.cash.get(ACCOUNT_ID)!;
    // 实际扣款 = 成交额 + 三费；冻结多退少补（总额恰为实际扣款）
    const fees = {
      commission: Math.max(Math.ceil((trade.amount * 25) / 100000), 500),
      stamp: 0,
      transfer: Math.ceil(trade.amount / 100000),
    };
    const actualCost = trade.amount + fees.commission + fees.transfer;
    expect(cash.cash_available).toBe(toCents('1000000') - actualCost);
    expect(cash.frozen_cash).toBe(0);

    // 摊薄成本 = (0×0 + 成交额+费) / 200，保留万分位精度（不取整）
    expect(state.positions.get(`${ACCOUNT_ID}:sh600519`)?.avg_cost).toBe(Number((actualCost / 200).toFixed(4)));
    // T+1：当日买入 available 不增加
    expect(state.positions.get(`${ACCOUNT_ID}:sh600519`)?.available_qty).toBe(0);
    // 流水净额为负（流出）
    expect(state.cashFlows[0].amount).toBeLessThan(0);
    expect(state.cashFlows[0].balance_after).toBe(cash.cash_available);
  });
});

describe('applyTrade 卖成交结算', () => {
  it('资金入账 + 持仓扣减 + 解冻 + 流水', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 300,
      available_qty: 200,
      frozen_qty: 100,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-03',
    });
    const order = makeOrder({ side: 'sell', quantity: 100, price: toCents('1680.00') });
    state.orders.set(order.id, order);
    const cashBefore = state.cash.get(ACCOUNT_ID)!.cash_available;

    const trade = await applyTrade(repo, order, toCents('1685.00'));
    const cash = state.cash.get(ACCOUNT_ID)!;
    expect(cash.cash_available).toBe(cashBefore + trade.net_amount);
    expect(trade.fee_stamp).toBeGreaterThan(0); // 卖出收印花税

    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.qty).toBe(200);
    expect(pos.frozen_qty).toBe(0);
    expect(state.cashFlows[0].amount).toBeGreaterThan(0);
  });
});

describe('cancelOrder 撤单', () => {
  it('买单撤单退回冻结资金', async () => {
    const price = toCents('1680.00');
    const freeze = freezeForBuy(100, price);
    state.cash.set(ACCOUNT_ID, { cash_available: toCents('1000000') - freeze, frozen_cash: freeze });
    const order = makeOrder({ frozen_cash: freeze });
    state.orders.set(order.id, order);

    const cancelled = await cancelOrder(repo, order.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.frozen_cash).toBe(0);
    const cash = state.cash.get(ACCOUNT_ID)!;
    expect(cash.cash_available).toBe(toCents('1000000'));
    expect(cash.frozen_cash).toBe(0);
  });

  it('卖单撤单解冻持仓', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 200,
      available_qty: 100,
      frozen_qty: 100,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-03',
    });
    const order = makeOrder({ side: 'sell', quantity: 100, price: toCents('1680.00') });
    state.orders.set(order.id, order);

    await cancelOrder(repo, order.id);
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.frozen_qty).toBe(0);
    expect(pos.available_qty).toBe(200);
  });

  it('已成交委托不可撤', async () => {
    const order = makeOrder({ status: 'filled' });
    state.orders.set(order.id, order);
    await expect(cancelOrder(repo, order.id)).rejects.toMatchObject({ code: 3007 });
  });
});

describe('T+1 日切 settlePositions', () => {
  it('昨日持仓日切后获得可卖资格', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 200,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-02',
    });
    // 用固定历史交易日：2026-11-03（周二，非节假日）
    const todayKey = '2026-11-03';
    await settlePositions(repo, ACCOUNT_ID, todayKey);
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.available_qty).toBe(200);
    expect(pos.settled_date).toBe(todayKey);
  });

  it('当日已日切的持仓不重复处理', async () => {
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 200,
      available_qty: 50,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-03',
    });
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.available_qty).toBe(50);
  });

  it('Bug修复回归：当日买入（settled_date=""）不入选日切候选，tick 后仍不可卖', async () => {
    // 模拟 applyTrade 当日买入落库后的持仓形态：settled_date = ''（T+1 未到）
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    // 同日 tick：修复前 '' 被 (settled_date = '' OR settled_date < today) 命中而当日解锁
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.available_qty).toBe(0); // 当日不可卖
    expect(pos.settled_date).toBe(''); // 未被结算
  });

  it('昨日买入次日日切：入选候选并解锁为可卖', async () => {
    // 当日买入
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03'); // 买入当日：不解锁
    expect(state.positions.get(`${ACCOUNT_ID}:sh600519`)?.available_qty).toBe(0);

    // 次日（模拟中改为与真实日切后一致的 settled_date）→ 正常进入 T+1 解锁路径
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '2026-11-03',
    });
    await settlePositions(repo, ACCOUNT_ID, '2026-11-04'); // 次日交易日
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.available_qty).toBe(100);
    expect(pos.settled_date).toBe('2026-11-04');
  });

  it('遗留 "" 持仓（updated_at 早于今日、从未被结算）修复后保持锁定，等待数据修正', async () => {
    // 模拟存量数据：2026-11-05 买入后账号再未触发 tick，settled_date 一直是 ''
    state.positions.set(`${ACCOUNT_ID}:sh600519`, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    // 十九天后的交易日 tick：修复后不再把 '' 当「待结算」，也不会误当日解锁
    await settlePositions(repo, ACCOUNT_ID, '2026-11-24');
    const pos = state.positions.get(`${ACCOUNT_ID}:sh600519`)!;
    expect(pos.available_qty).toBe(0);
    expect(pos.settled_date).toBe('');
    // 该记录需按数据修正方案补写 settled_date 后才能恢复 T+1 正常解锁
  });
});

describe('createD1Repo（结构冒烟）', () => {
  it('工厂函数可用（D1 绑定运行时注入）', () => {
    const stub = {
      prepare: () => ({
        bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) }),
      }),
    } as never;
    expect(typeof createD1Repo(stub).getOrder).toBe('function');
  });
});

describe('交易时段守卫', () => {
  it('beijingToTs 与撮合共用同一日历（一致性冒烟）', () => {
    const ts = beijingToTs('2026-11-03', '09:30');
    expect(new Date(ts).toISOString()).toBe('2026-11-03T01:30:00.000Z');
  });
});

// ---------------- QA 回归：Bug#1/#3/#4 修复 ----------------

const TRADING_NOW = beijingToTs('2026-11-03', '10:00'); // 周二 10:00，交易时段内

describe('submitOrder 市价买单资金校验（Bug#1）', () => {
  it('可用资金不足时市价买单被拒绝为废单，现金不变、不为负', async () => {
    state = freshState(); // 可用 100 万元
    // 把现金压到 1000 分（10 元），市价买 100 股 1688 元必然不足
    state.cash.set(ACCOUNT_ID, { cash_available: 1_000, frozen_cash: 0 });
    repo = makeRepo(state);
    const r = await submitOrder(
      repo,
      marketOf(1688),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'buy', orderType: 'market', price: null, quantity: 100 },
      TRADING_NOW,
    );
    expect(r.order.status).toBe('rejected');
    expect(r.matched).toBe(false);
    const cash = state.cash.get(ACCOUNT_ID)!;
    expect(cash.cash_available).toBe(1_000);
    expect(cash.cash_available).toBeGreaterThanOrEqual(0);
    expect(cash.frozen_cash).toBe(0);
    expect(state.trades.length).toBe(0);
  });

  it('资金充足时市价买单冻结→成交→多退少补，最终恰扣实际成本', async () => {
    state = freshState(); // 100 万元
    repo = makeRepo(state);
    const r = await submitOrder(
      repo,
      marketOf(1685),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'buy', orderType: 'market', price: null, quantity: 100 },
      TRADING_NOW,
    );
    expect(r.matched).toBe(true);
    const cash = state.cash.get(ACCOUNT_ID)!;
    const amount = 100 * toCents('1685.00');
    const commission = Math.max(Math.ceil((amount * 25) / 100_000), 500);
    const transfer = Math.ceil(amount / 100_000);
    expect(cash.cash_available).toBe(toCents('1000000') - amount - commission - transfer);
    expect(cash.frozen_cash).toBe(0);
    // T+1：当日买入不可卖
    expect(state.positions.get(`${ACCOUNT_ID}:sh600519`)?.available_qty).toBe(0);
  });
});

describe('submitOrder 限价涨跌停校验（Bug#3）', () => {
  it('限价高于涨停价（昨收1680→涨停1848）时记废单', async () => {
    state = freshState();
    repo = makeRepo(state);
    const r = await submitOrder(
      repo,
      marketOf(1680),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'buy', orderType: 'limit', price: toCents('1850.00'), quantity: 100 },
      TRADING_NOW,
    );
    expect(r.order.status).toBe('rejected');
    expect(r.order.reject_reason).toContain('涨跌停');
    const cash = state.cash.get(ACCOUNT_ID)!;
    expect(cash.cash_available).toBe(toCents('1000000')); // 未冻结
  });

  it('限价低于跌停价（1512）时同样记废单', async () => {
    state = freshState();
    repo = makeRepo(state);
    const r = await submitOrder(
      repo,
      marketOf(1680),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'sell', orderType: 'limit', price: toCents('1500.00'), quantity: 100 },
      TRADING_NOW,
    );
    expect(r.order.status).toBe('rejected');
    expect(r.order.reject_reason).toContain('涨跌停');
  });

  it('涨停价内的正常限价单不受影响', async () => {
    state = freshState();
    repo = makeRepo(state);
    const r = await submitOrder(
      repo,
      marketOf(1680),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'buy', orderType: 'limit', price: toCents('1800.00'), quantity: 100 },
      TRADING_NOW,
    );
    expect(r.order.status).toBe('filled'); // 现价 1680 ≤ 限价 1800 → 即刻成交
    expect(r.matched).toBe(true);
  });
});

describe('原子冻结与乐观锁（Bug#4）', () => {
  it('tryFreezeCash 余额不足时拒绝冻结', async () => {
    state = freshState();
    state.cash.set(ACCOUNT_ID, { cash_available: 500, frozen_cash: 0 });
    repo = makeRepo(state);
    expect(await repo.tryFreezeCash(ACCOUNT_ID, 1_000)).toBe(false);
    expect(state.cash.get(ACCOUNT_ID)!.cash_available).toBe(500);
    expect(await repo.tryFreezeCash(ACCOUNT_ID, 400)).toBe(true);
    expect(state.cash.get(ACCOUNT_ID)).toEqual({ cash_available: 100, frozen_cash: 400 });
  });

  it('已成交委托不可再次乐观锁转移（防并发双成交）', async () => {
    state = freshState();
    repo = makeRepo(state);
    const order = makeOrder({ status: 'filled' });
    state.orders.set(order.id, order);
    const ok = await repo.updateOrderGuarded(order.id, { status: 'cancelled' }, ['pending', 'partial']);
    expect(ok).toBe(false);
    expect(state.orders.get(order.id)?.status).toBe('filled');
  });

  it('applyTrade 对已撤销委托抛 3007，不产生成交', async () => {
    state = freshState();
    repo = makeRepo(state);
    const order = makeOrder({ status: 'cancelled' });
    state.orders.set(order.id, order);
    await expect(applyTrade(repo, order, toCents('1680.00'))).rejects.toMatchObject({ code: 3007 });
    expect(state.trades.length).toBe(0);
  });

  it('cancelOrder 乐观锁竞争时抛 3007', async () => {
    state = freshState();
    repo = makeRepo(state);
    const order = makeOrder({ status: 'filled' });
    state.orders.set(order.id, order);
    await expect(cancelOrder(repo, order.id)).rejects.toMatchObject({ code: 3007 });
  });
});

// ---------------- 回归：T+1 日切死锁（settled_date='' 新建仓永久不可卖） ----------------
//
// 线上事故：买入建仓写 settled_date = ''，而日切候选查询又显式排除 ''，两者叠加后
// '' 再也没有任何路径变回日期 → 持仓永久 available_qty = 0（用户 6 个交易日卖不出）。
// 本组用例锁定修复口径：①源头写今日日期键 ②日切解锁口径 = qty − frozen − 今日买入量
// ③存量 '' 以 trades 买入证据兜底 ④绝不重开 T+0 漏洞 ⑤重复日切幂等。
// 全部使用固定时间戳，不依赖执行当天是否为交易日。

const KEY = `${ACCOUNT_ID}:sh600519`;
const DAY1 = TRADING_NOW; // 2026-11-03（周二）10:00 北京
const DAY2 = beijingToTs('2026-11-04', '10:00'); // 2026-11-04（周三）10:00 北京
const isoOf = (ts: number): string => new Date(ts).toISOString();

/** 补一条历史买入成交（模拟 trades 表的既有记录，用于存量 '' 持仓的判定证据） */
function seedBuyTrade(tradedTs: number, qty: number): void {
  state.trades.push({
    id: state.nextTradeId++,
    order_id: 900,
    account_id: ACCOUNT_ID,
    user_id: USER_ID,
    symbol: 'sh600519',
    symbol_name: '贵州茅台',
    side: 'buy',
    price: toCents('1685.00'),
    quantity: qty,
    amount: qty * toCents('1685.00'),
    fee_commission: 500,
    fee_stamp: 0,
    fee_transfer: Math.ceil((qty * toCents('1685.00')) / 100000),
    net_amount: -(qty * toCents('1685.00') + 500),
    traded_at: isoOf(tradedTs),
  });
}

/** 走真实成交结算路径建仓（注入固定时间戳） */
async function buyThroughTrade(quantity: number, now: number): Promise<void> {
  const price = toCents('1685.00');
  const order = makeOrder({ quantity, price, frozen_cash: 0 });
  state.orders.set(order.id, order);
  await applyTrade(repo, order, price, now);
}

describe('T+1 日切死锁修复：新建仓 settled_date 写今日日期键', () => {
  it('①新建仓当日：settled_date=今日、available=0，同日卖出被拒（T+1 语义不变）', async () => {
    await buyThroughTrade(100, DAY1);
    const pos = state.positions.get(KEY)!;
    expect(pos.settled_date).toBe('2026-11-03'); // 不再写 ''
    expect(pos.qty).toBe(100);
    expect(pos.available_qty).toBe(0); // 当日不可卖

    // 同日日切：today 不 < today → 不解锁
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    expect(state.positions.get(KEY)!.available_qty).toBe(0);
    expect(state.positions.get(KEY)!.settled_date).toBe('2026-11-03');

    // 同日卖出必须被拒
    const sell = await submitOrder(
      repo,
      marketOf(1685),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'sell', orderType: 'market', price: null, quantity: 100 },
      DAY1,
    );
    expect(sell.order.status).toBe('rejected');
    expect(sell.order.reject_reason).toBe('可卖数量不足');
    expect(sell.matched).toBe(false);
  });

  it('②同一持仓「次日」日切后 available=qty、settled_date=today，且能正常卖出', async () => {
    await buyThroughTrade(100, DAY1);
    await settlePositions(repo, ACCOUNT_ID, '2026-11-04');
    const pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(100);
    expect(pos.settled_date).toBe('2026-11-04');

    // 次日卖出成功（端到端：日切解锁后可卖）
    const sell = await submitOrder(
      repo,
      marketOf(1685),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'sell', orderType: 'market', price: null, quantity: 100 },
      DAY2,
    );
    expect(sell.order.status).toBe('filled');
    expect(sell.matched).toBe(true);
    expect(state.positions.get(KEY)!.qty).toBe(0);
  });
});

describe('T+1 日切死锁修复：存量 settled_date="" 自愈', () => {
  it('③存量 "" 且买入在昨日 → 日切解锁（available=qty，settled_date=today）', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    seedBuyTrade(beijingToTs('2026-11-02', '10:00'), 100); // 昨日买入
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    const pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(100);
    expect(pos.settled_date).toBe('2026-11-03');
  });

  it('④存量 "" 且今日有买入成交 → 日切不解锁（不重开 T+0）', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    seedBuyTrade(DAY1, 100); // 今日买入
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    const pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(0);
    expect(pos.settled_date).toBe('');
  });

  it('⑥重复日切幂等：available 不会被二次累加、永不超过 qty', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 100,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '',
    });
    seedBuyTrade(beijingToTs('2026-11-02', '10:00'), 100);
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    await settlePositions(repo, ACCOUNT_ID, '2026-11-04');
    await settlePositions(repo, ACCOUNT_ID, '2026-11-04');
    const pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(100); // 100，不是 200/400
    expect(pos.available_qty).toBeLessThanOrEqual(pos.qty);
    expect(pos.settled_date).toBe('2026-11-04');
  });
});

describe('T+1 日切死锁修复：老仓当日加仓不产生 T+0 可卖', () => {  it('⑤老仓 available=qty 当日加仓 500 → 日切后 available 仍为老仓数量，次日前才全部解锁', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 1000,
      available_qty: 1000,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-02', // 已解锁的老仓
    });
    await buyThroughTrade(500, DAY1); // 当日加仓 500
    let pos = state.positions.get(KEY)!;
    expect(pos.qty).toBe(1500);
    expect(pos.available_qty).toBe(1000); // 当日加仓不增加可卖
    expect(pos.settled_date).toBe('2026-11-02'); // 加仓不改写结算日期（否则老仓会重新锁死）

    // 当日日切：候选（settled_date < today），但必须扣掉今日买入量 500
    await settlePositions(repo, ACCOUNT_ID, '2026-11-03');
    pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(1000); // 严格等于老仓数量，不含当日 500
    expect(pos.settled_date).toBe('2026-11-03');

    // 第三个交易日：当日买入部分也过了 T+1 → 全部可卖
    await settlePositions(repo, ACCOUNT_ID, '2026-11-05');
    pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(1500);
    expect(pos.settled_date).toBe('2026-11-05');
  });

  it('⑤b 老仓当日加仓后，当日卖出只能卖老仓部分', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 1000,
      available_qty: 1000,
      frozen_qty: 0,
      avg_cost: toCents('1600.00'),
      settled_date: '2026-11-02',
    });
    await buyThroughTrade(500, DAY1);
    // 卖 1200 > 可卖 1000 → 拒绝
    const reject = await submitOrder(
      repo,
      marketOf(1685),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'sell', orderType: 'market', price: null, quantity: 1200 },
      DAY1,
    );
    expect(reject.order.status).toBe('rejected');
    expect(reject.order.reject_reason).toBe('可卖数量不足');
    // 卖 1000 = 可卖 1000 → 成交，当日 500 仍留在持仓里
    const ok2 = await submitOrder(
      repo,
      marketOf(1685),
      { accountId: ACCOUNT_ID, userId: USER_ID, symbol: 'sh600519', side: 'sell', orderType: 'market', price: null, quantity: 1000 },
      DAY1,
    );
    expect(ok2.order.status).toBe('filled');
    const pos = state.positions.get(KEY)!;
    expect(pos.qty).toBe(500);
    expect(pos.available_qty).toBe(0);
  });
});

describe('T+1 日切死锁修复：日切落库为条件更新（并发安全）', () => {
  it('⑦日切读取后持仓被并发冻结 → 条件更新落败，不覆盖新冻结、不误抬可卖', async () => {
    state.positions.set(KEY, {
      symbol_name: '贵州茅台',
      qty: 200,
      available_qty: 0,
      frozen_qty: 0,
      avg_cost: toCents('1685.00'),
      settled_date: '2026-11-02',
    });
    // 模拟「日切读到 frozen_qty=0 之后，另一请求把 200 股全部冻结」
    const ok = await repo.markPositionSettled({
      accountId: ACCOUNT_ID,
      symbol: 'sh600519',
      expectedQty: 200,
      expectedFrozenQty: 0,
      expectedSettledDate: '2026-11-02',
      availableQty: 200,
      settledDate: '2026-11-03',
    });
    expect(ok).toBe(true);
    // 再以「过期的读取快照」写入：行已变（settled_date 变了）→ 必须落败
    const stale = await repo.markPositionSettled({
      accountId: ACCOUNT_ID,
      symbol: 'sh600519',
      expectedQty: 200,
      expectedFrozenQty: 100,
      expectedSettledDate: '2026-11-02',
      availableQty: 200,
      settledDate: '2026-11-03',
    });
    expect(stale).toBe(false);
    const pos = state.positions.get(KEY)!;
    expect(pos.available_qty).toBe(200);
    expect(pos.settled_date).toBe('2026-11-03');
  });
});

