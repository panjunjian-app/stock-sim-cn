/**
 * matching.ts — 撮合引擎（§5）
 * 模型：下单即刻撮合 + 客户端行情轮询驱动的 tick 重试（无 Cron、无服务器常驻进程）。
 * 成交价一律取实时最新价，限价仅作为触发门槛；不做部分成交（字段已预留）。
 * 冻结：买入冻结资金（含预估费用）、卖出冻结可卖股；撤单退回；日切解锁 T+1。
 * 委托效力：**当日有效**——跨交易日（北京日）仍 pending/partial 的委托由
 *          expireStaleOrders 自动失效并释放冻结（见本文件「委托当日失效」小节）。
 */
import { calcBuyFreeze, calcFees, buyNetAmount, sellNetAmount, DAILY_ORDER_LIMIT } from '../../shared/fees';
import { ORDER_EXPIRED_REASON } from '../../shared/order-expiry';
import { beijingDateKey, beijingToTs, isInTradingHours, isTradingDay } from '../../shared/trading-calendar';
import { checkLimitPrice, isStName, priceLimitRange } from '../../shared/validate';
import type { Cents, Quote, Side, Symbol as StockSymbol } from '../../shared/types';
import type { D1Database } from './env';

// ---------------- 仓储接口（便于单测替换内存实现） ----------------

export interface OrderRow {
  id: number;
  account_id: number;
  user_id: number;
  symbol: StockSymbol;
  symbol_name: string;
  side: Side;
  order_type: 'limit' | 'market';
  price: Cents | null;
  quantity: number;
  frozen_cash: number;
  filled_qty: number;
  avg_price: number | null;
  status: 'pending' | 'partial' | 'filled' | 'cancelled' | 'rejected';
  reject_reason: string | null;
  last_check_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TradeRow {
  id: number;
  order_id: number;
  account_id: number;
  user_id: number;
  symbol: StockSymbol;
  symbol_name: string;
  side: Side;
  price: Cents;
  quantity: number;
  amount: Cents;
  fee_commission: Cents;
  fee_stamp: Cents;
  fee_transfer: Cents;
  net_amount: Cents;
  traded_at: string;
}

export interface CashFlowInsert {
  account_id: number;
  type: 'deposit' | 'buy' | 'sell';
  amount: number;
  balance_after: number;
  ref_id: number | null;
  remark: string;
  created_at: string;
}

export interface AccountCash {
  id: number;
  cash_available: number;
  frozen_cash: number;
}

export interface MatchRepo {
  getOrder(id: number): Promise<OrderRow | null>;
  listOpenOrders(accountId: number): Promise<OrderRow[]>;
  insertOrder(o: Omit<OrderRow, 'id'>): Promise<number>; // 返回新 id
  updateOrder(id: number, patch: Partial<Omit<OrderRow, 'id'>>): Promise<void>;
  getAccountCash(accountId: number): Promise<AccountCash | null>;
  /** 原子条件冻结：cash_available >= amount 时扣减并转入 frozen_cash，返回是否成功（并发安全） */
  tryFreezeCash(accountId: number, amount: number): Promise<boolean>;
  /** 增量调整资金（delta 语义，SQL 侧原子计算，避免读改写丢更新） */
  adjustCash(accountId: number, cashDelta: number, frozenDelta: number): Promise<void>;
  /** 乐观锁状态转移：仅当当前 status ∈ fromStatuses 时应用 patch，返回是否成功 */
  updateOrderGuarded(id: number, patch: Partial<Omit<OrderRow, 'id'>>, fromStatuses: string[]): Promise<boolean>;
  getPosition(accountId: number, symbol: StockSymbol): Promise<{
    id: number;
    symbol_name: string;
    qty: number;
    available_qty: number;
    frozen_qty: number;
    avg_cost: number;
    settled_date: string;
  } | null>;
  upsertPosition(p: {
    accountId: number;
    symbol: StockSymbol;
    symbolName: string;
    qty: number;
    availableQty: number;
    frozenQty: number;
    avgCost: number;
    settledDate: string;
  }): Promise<void>;
  insertTrade(t: Omit<TradeRow, 'id'>): Promise<number>;
  insertCashFlow(f: CashFlowInsert): Promise<void>;
  /**
   * 原子成交结算（持久层安全）：成交记录 + 持仓 + 资金 + 流水 在同一事务内
   * （D1 batch 隐式事务：全部成功或全部回滚，杜绝「订单已成交但资金/持仓没更新」的错乱）。
   * 返回生成的 tradeId。流水 ref_id 用委托 id（trade 表自身有 order_id 关联，可追溯）。
   */
  settleTradeAtomic(payload: {
    trade: Omit<TradeRow, 'id'>;
    position: {
      accountId: number;
      symbol: StockSymbol;
      symbolName: string;
      qty: number;
      availableQty: number;
      frozenQty: number;
      avgCost: number;
      settledDate: string;
    };
    accountId: number;
    cashDelta: number;
    frozenDelta: number;
    cashFlow: CashFlowInsert;
  }): Promise<number>;
  /** 原子卖单冻结：冻结持仓 + 落委托单同一事务，返回 orderId（防止「股被冻住但单没立上」） */
  freezeSellAtomic(
    position: {
      accountId: number;
      symbol: StockSymbol;
      symbolName: string;
      qty: number;
      availableQty: number;
      frozenQty: number;
      avgCost: number;
      settledDate: string;
    },
    order: Omit<OrderRow, 'id'>,
  ): Promise<number>;
  /** 当日（北京时间）该账户委托数（含废单），防刷用 */
  countOrdersToday(accountId: number, dayStartIso: string): Promise<number>;
  /** 日切候选（常规）：settled_date 非空且 < today 的持仓（T+1 解锁） */
  listPositionsBelowSettle(accountId: number, today: string): Promise<SettleCandidateRow[]>;
  /**
   * 日切候选（历史死锁数据）：settled_date = '' 的持仓。
   * 旧版本买入建仓会写 ''，而候选查询又显式排除 ''，导致这些持仓永远无法解锁（永久不可卖）。
   * 新版建仓已改写今日日期键，'' 只可能来自存量数据；本方法把它们交给 settlePositions 判定转正。
   */
  listUnsettledPositions(accountId: number): Promise<SettleCandidateRow[]>;
  /**
   * 该标的买入成交汇总（日切用）：
   * - todayQty：今日（北京日）买入股数——日切时必须继续锁住，避免把当日买入抬成可卖（T+0）
   * - lastTradedAt：最近一次买入成交时间（ISO UTC 文本）；无买入成交为 null
   * ⚠️ dayStartIso 必须绑 ISO 字符串：trades.traded_at 是 TEXT 列，绑数字毫秒会因 TEXT 亲和
   *    转成数字字符串做字典序比较而恒真（返回全历史数据）。
   */
  getBuyTradeSummary(accountId: number, symbol: StockSymbol, dayStartIso: string): Promise<BuyTradeSummary>;
  /**
   * 日切落库（条件更新）：仅当持仓行仍是日切**读到时的状态**（qty / frozen_qty / settled_date 都未变）
   * 才写入 available_qty 与 settled_date，返回是否写入成功。
   *
   * 用条件更新而非 upsertPosition（整行读改写），是因为日切现在也会在卖出/下单路径上并发触发：
   * 整行覆盖会把「日切读完之后才冻结的股数」抹掉，导致同一批股可被重复卖出（数据错乱）。
   * 并发落败时直接跳过——日切幂等，下次 tick 会重新计算。
   */
  markPositionSettled(p: {
    accountId: number;
    symbol: StockSymbol;
    expectedQty: number;
    expectedFrozenQty: number;
    expectedSettledDate: string;
    availableQty: number;
    settledDate: string;
  }): Promise<boolean>;
}

/** 日切候选行（positions 表子集） */
export interface SettleCandidateRow {
  symbol: StockSymbol;
  symbol_name: string;
  qty: number;
  available_qty: number;
  frozen_qty: number;
  avg_cost: number;
  settled_date: string;
}

/** 单标的买入成交汇总（见 MatchRepo.getBuyTradeSummary） */
export interface BuyTradeSummary {
  todayQty: number;
  lastTradedAt: string | null;
}

export interface MarketQuerier {
  fetchQuotes(symbols: StockSymbol[]): Promise<Quote[]>;
}

// ---------------- D1 仓储实现 ----------------

export function createD1Repo(db: D1Database): MatchRepo {
  const nowIso = () => new Date().toISOString();

  return {
    async getOrder(id) {
      return db.prepare('SELECT * FROM orders WHERE id = ?1').bind(id).first<OrderRow>();
    },
    async listOpenOrders(accountId) {
      const r = await db
        .prepare("SELECT * FROM orders WHERE account_id = ?1 AND status IN ('pending','partial') ORDER BY id ASC")
        .bind(accountId)
        .all<OrderRow>();
      return r.results ?? [];
    },
    async insertOrder(o) {
      const r = await db
        .prepare(
          `INSERT INTO orders
             (account_id, user_id, symbol, symbol_name, side, order_type, price, quantity,
              frozen_cash, filled_qty, avg_price, status, reject_reason, last_check_at, created_at, updated_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)`,
        )
        .bind(
          o.account_id, o.user_id, o.symbol, o.symbol_name, o.side, o.order_type,
          o.price, o.quantity, o.frozen_cash, o.filled_qty, o.avg_price,
          o.status, o.reject_reason, o.last_check_at, o.created_at,
        )
        .run();
      return (r.meta?.row_id ?? r.meta?.last_row_id) as number;
    },
    async updateOrder(id, patch) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      const allow = new Set([
        'status', 'filled_qty', 'avg_price', 'frozen_cash', 'reject_reason', 'last_check_at', 'updated_at',
      ]);
      const full = { ...patch, updated_at: patch.updated_at ?? nowIso() };
      for (const [k, v] of Object.entries(full)) {
        if (!allow.has(k)) continue;
        sets.push(`${k} = ?${vals.length + 2}`);
        vals.push(v);
      }
      await db
        .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?1`)
        .bind(id, ...vals)
        .run();
    },
    async getAccountCash(accountId) {
      return db
        .prepare('SELECT id, cash_available, frozen_cash FROM trade_accounts WHERE id = ?1')
        .bind(accountId)
        .first<AccountCash>();
    },
    async tryFreezeCash(accountId, amount) {
      const r = await db
        .prepare(
          'UPDATE trade_accounts SET cash_available = cash_available - ?2, frozen_cash = frozen_cash + ?3 WHERE id = ?1 AND cash_available >= ?2',
        )
        .bind(accountId, amount, amount)
        .run();
      return (r.meta?.changes ?? 0) === 1;
    },
    async adjustCash(accountId, cashDelta, frozenDelta) {
      await db
        .prepare('UPDATE trade_accounts SET cash_available = cash_available + ?2, frozen_cash = frozen_cash + ?3 WHERE id = ?1')
        .bind(accountId, cashDelta, frozenDelta)
        .run();
    },
    async updateOrderGuarded(id, patch, fromStatuses) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      const allow = new Set(['status', 'filled_qty', 'avg_price', 'frozen_cash', 'reject_reason', 'last_check_at', 'updated_at']);
      const full = { ...patch, updated_at: patch.updated_at ?? nowIso() };
      for (const [k, v] of Object.entries(full)) {
        if (!allow.has(k)) continue;
        sets.push(`${k} = ?${vals.length + 2}`);
        vals.push(v);
      }
      const placeholders = fromStatuses.map((_, i) => `?${vals.length + 2 + i}`).join(',');
      const r = await db
        .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?1 AND status IN (${placeholders})`)
        .bind(id, ...vals, ...fromStatuses)
        .run();
      return (r.meta?.changes ?? 0) === 1;
    },
    async getPosition(accountId, symbol) {
      return db
        .prepare('SELECT * FROM positions WHERE account_id = ?1 AND symbol = ?2')
        .bind(accountId, symbol)
        .first<{
          id: number;
          symbol_name: string;
          qty: number;
          available_qty: number;
          frozen_qty: number;
          avg_cost: number;
          settled_date: string;
        }>();
    },
    async upsertPosition(p) {
      await db
        .prepare(
          `INSERT INTO positions (account_id, symbol, symbol_name, qty, available_qty, frozen_qty, avg_cost, settled_date, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT (account_id, symbol) DO UPDATE SET
             symbol_name = excluded.symbol_name,
             qty = excluded.qty,
             available_qty = excluded.available_qty,
             frozen_qty = excluded.frozen_qty,
             avg_cost = excluded.avg_cost,
             settled_date = excluded.settled_date,
             updated_at = excluded.updated_at`,
        )
        .bind(p.accountId, p.symbol, p.symbolName, p.qty, p.availableQty, p.frozenQty, p.avgCost, p.settledDate, nowIso())
        .run();
    },
    async insertTrade(t) {
      const r = await db
        .prepare(
          `INSERT INTO trades
             (account_id, order_id, user_id, symbol, symbol_name, side, price, quantity, amount,
              fee_commission, fee_stamp, fee_transfer, net_amount, traded_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`,
        )
        .bind(
          t.account_id, t.order_id, t.user_id, t.symbol, t.symbol_name, t.side,
          t.price, t.quantity, t.amount, t.fee_commission, t.fee_stamp, t.fee_transfer,
          t.net_amount, t.traded_at,
        )
        .run();
      return (r.meta?.row_id ?? r.meta?.last_row_id) as number;
    },
    async insertCashFlow(f) {
      await db
        .prepare(
          `INSERT INTO cash_flows (account_id, type, amount, balance_after, ref_id, remark, created_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7)`,
        )
        .bind(f.account_id, f.type, f.amount, f.balance_after, f.ref_id, f.remark, f.created_at)
        .run();
    },
    async settleTradeAtomic({ trade, position, accountId, cashDelta, frozenDelta, cashFlow }) {
      // D1 batch = 隐式事务：任一语句失败全部回滚，资金/持仓/成交/流水永不错乱
      const res = await db.batch([
        db
          .prepare(
            `INSERT INTO trades
               (account_id, order_id, user_id, symbol, symbol_name, side, price, quantity, amount,
                fee_commission, fee_stamp, fee_transfer, net_amount, traded_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`,
          )
          .bind(
            trade.account_id, trade.order_id, trade.user_id, trade.symbol, trade.symbol_name, trade.side,
            trade.price, trade.quantity, trade.amount, trade.fee_commission, trade.fee_stamp,
            trade.fee_transfer, trade.net_amount, trade.traded_at,
          ),
        db
          .prepare(
            `INSERT INTO positions (account_id, symbol, symbol_name, qty, available_qty, frozen_qty, avg_cost, settled_date, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (account_id, symbol) DO UPDATE SET
               symbol_name = excluded.symbol_name,
               qty = excluded.qty,
               available_qty = excluded.available_qty,
               frozen_qty = excluded.frozen_qty,
               avg_cost = excluded.avg_cost,
               settled_date = excluded.settled_date,
               updated_at = excluded.updated_at`,
          )
          .bind(
            position.accountId, position.symbol, position.symbolName, position.qty, position.availableQty,
            position.frozenQty, position.avgCost, position.settledDate, nowIso(),
          ),
        db
          .prepare('UPDATE trade_accounts SET cash_available = cash_available + ?2, frozen_cash = frozen_cash + ?3 WHERE id = ?1')
          .bind(accountId, cashDelta, frozenDelta),
        db
          .prepare(
            `INSERT INTO cash_flows (account_id, type, amount, balance_after, ref_id, remark, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)`,
          )
          .bind(cashFlow.account_id, cashFlow.type, cashFlow.amount, cashFlow.balance_after, cashFlow.ref_id, cashFlow.remark, cashFlow.created_at),
      ]);
      return (res[0]?.meta?.row_id ?? res[0]?.meta?.last_row_id) as number;
    },
    async freezeSellAtomic(position, order) {
      const res = await db.batch([
        db
          .prepare(
            `INSERT INTO positions (account_id, symbol, symbol_name, qty, available_qty, frozen_qty, avg_cost, settled_date, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (account_id, symbol) DO UPDATE SET
               symbol_name = excluded.symbol_name,
               qty = excluded.qty,
               available_qty = excluded.available_qty,
               frozen_qty = excluded.frozen_qty,
               avg_cost = excluded.avg_cost,
               settled_date = excluded.settled_date,
               updated_at = excluded.updated_at`,
          )
          .bind(
            position.accountId, position.symbol, position.symbolName, position.qty, position.availableQty,
            position.frozenQty, position.avgCost, position.settledDate, nowIso(),
          ),
        db
          .prepare(
            `INSERT INTO orders
               (account_id, user_id, symbol, symbol_name, side, order_type, price, quantity,
                frozen_cash, filled_qty, avg_price, status, reject_reason, last_check_at, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)`,
          )
          .bind(
            order.account_id, order.user_id, order.symbol, order.symbol_name, order.side, order.order_type,
            order.price, order.quantity, order.frozen_cash, order.filled_qty, order.avg_price,
            order.status, order.reject_reason, order.last_check_at, order.created_at,
          ),
      ]);
      return (res[1]?.meta?.row_id ?? res[1]?.meta?.last_row_id) as number;
    },
    async countOrdersToday(accountId, dayStartIso) {
      const r = await db
        .prepare('SELECT COUNT(*) AS c FROM orders WHERE account_id = ?1 AND created_at >= ?2')
        .bind(accountId, dayStartIso)
        .first<{ c: number }>();
      return r?.c ?? 0;
    },
    async listPositionsBelowSettle(accountId, today) {
      // 仅「结算日期早于今日交易日」的持仓进入常规日切路径。
      // settled_date = '' 的存量数据不在此列，由 listUnsettledPositions 单独兜底（见 settlePositions）。
      const r = await db
        .prepare("SELECT * FROM positions WHERE account_id = ?1 AND qty > 0 AND settled_date != '' AND settled_date < ?2")
        .bind(accountId, today)
        .all<SettleCandidateRow>();
      return r.results ?? [];
    },
    async listUnsettledPositions(accountId) {
      // 存量死锁数据：旧版本建仓写 ''，候选查询又排除 ''，两者叠加导致永久不可卖（本次修复的重点）
      const r = await db
        .prepare("SELECT * FROM positions WHERE account_id = ?1 AND qty > 0 AND settled_date = ''")
        .bind(accountId)
        .all<SettleCandidateRow>();
      return r.results ?? [];
    },
    async getBuyTradeSummary(accountId, symbol, dayStartIso) {
      // ⚠️ ?3 绑定 ISO 字符串（与 traded_at 同为 TEXT 列）；绑数字毫秒时间戳会因 TEXT 亲和恒真
      const r = await db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN traded_at >= ?3 THEN quantity ELSE 0 END), 0) AS today_qty,
                  MAX(traded_at) AS last_traded_at
             FROM trades
            WHERE account_id = ?1 AND symbol = ?2 AND side = 'buy'`,
        )
        .bind(accountId, symbol, dayStartIso)
        .first<{ today_qty: number | null; last_traded_at: string | null }>();
      return { todayQty: r?.today_qty ?? 0, lastTradedAt: r?.last_traded_at ?? null };
    },
    async markPositionSettled(p) {
      // 条件更新（乐观锁）：qty / frozen_qty / settled_date 与读取时一致才写入，
      // 避免整行覆盖并发成交或冻结造成的行变更（见 MatchRepo.markPositionSettled 注释）
      const r = await db
        .prepare(
          `UPDATE positions
              SET available_qty = ?5, settled_date = ?6, updated_at = ?7
            WHERE account_id = ?1 AND symbol = ?2 AND qty = ?3 AND frozen_qty = ?4
              AND settled_date = ?8 AND qty > 0`,
        )
        .bind(
          p.accountId, p.symbol, p.expectedQty, p.expectedFrozenQty,
          p.availableQty, p.settledDate, nowIso(), p.expectedSettledDate,
        )
        .run();
      return (r.meta?.changes ?? 0) === 1;
    },
  };
}

// ---------------- 撮合核心 ----------------

export interface SubmitOrderInput {
  accountId: number;
  userId: number;
  symbol: StockSymbol;
  side: Side;
  orderType: 'limit' | 'market';
  price: Cents | null;
  quantity: number;
}

export interface SubmitOrderResult {
  order: OrderRow;
  matched: boolean;
  trade?: TradeRow;
}

export class MatchError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** 计算买单冻结金额（限价单） */
export function freezeForBuy(quantity: number, price: Cents): Cents {
  return calcBuyFreeze(quantity, price);
}

/**
 * 释放委托占用的冻结资源（撤单与「自动失效」共用同一套语义，禁止另写一份）：
 * - 买单：冻结资金退回可用（cash_available += frozen_cash, frozen_cash -= frozen_cash）
 * - 卖单：冻结股数解冻（frozen_qty -= 未成交股数），同时把可卖数量还回去并封顶 qty
 *   （封顶防止 available_qty 超过持仓的「虚高」，例如冻结前后均写 available 的存量不一致状态）
 * 注意：只释放**未成交**部分（quantity − filled_qty），已成交部分不重复退回。
 */
async function releaseOrderFreeze(repo: MatchRepo, order: OrderRow): Promise<void> {
  const unfilled = Math.max(order.quantity - (order.filled_qty ?? 0), 0);
  if (order.side === 'buy') {
    if (order.frozen_cash > 0) {
      // 增量退回冻结资金（SQL 侧原子计算，避免读改写丢更新）
      await repo.adjustCash(order.account_id, order.frozen_cash, -order.frozen_cash);
    }
    return;
  }
  if (unfilled <= 0) {
    return; // 已全部成交：无可解冻股数
  }
  const pos = await repo.getPosition(order.account_id, order.symbol);
  if (!pos) {
    return; // 持仓已被清空（并发撤单/成交）：无可解冻
  }
  const frozenQty = Math.max(pos.frozen_qty - unfilled, 0);
  await repo.upsertPosition({
    accountId: order.account_id,
    symbol: order.symbol,
    symbolName: order.symbol_name,
    qty: pos.qty,
    // 已日切持仓的恒等式是 available = qty − frozen，故解冻后即可卖全部结算股；
    // 封顶 qty 避免历史不一致数据把 available 抬到超过持仓（可卖 > 持仓会错卖 T+1 锁定股）
    availableQty: Math.min(pos.available_qty + unfilled, pos.qty),
    frozenQty,
    avgCost: pos.avg_cost,
    settledDate: pos.settled_date,
  });
}

/** 撤单：退回冻结资金/持仓，置 cancelled（乐观锁防并发双撤） */
export async function cancelOrder(repo: MatchRepo, orderId: number): Promise<OrderRow> {
  const order = await repo.getOrder(orderId);
  if (!order) {
    throw new MatchError(4004, '委托不存在');
  }
  if (order.status !== 'pending' && order.status !== 'partial') {
    throw new MatchError(3007, '该委托当前状态不可撤销');
  }
  // 先乐观锁占位状态，防止与 tick 撮合并发双释放
  const guarded = await repo.updateOrderGuarded(
    order.id,
    { status: 'cancelled', frozen_cash: order.side === 'buy' ? 0 : order.frozen_cash, updated_at: new Date().toISOString() },
    ['pending', 'partial'],
  );
  if (!guarded) {
    throw new MatchError(3007, '该委托刚被处理（成交或撤销），请刷新查看');
  }
  await releaseOrderFreeze(repo, order);
  const updated = await repo.getOrder(orderId);
  return updated as OrderRow;
}

/**
 * 委托当日失效：把「创建日（北京）早于今日北京日」且仍 pending/partial 的委托置为终态，
 * 并释放其冻结的股数 / 资金（复用 releaseOrderFreeze）。
 *
 * 规则细节：
 * - 判定口径为**北京交易日日期键**（beijingDateKey），与 T+1 日切、当日盈亏口径一致；
 *   不使用 isTradingDay 门禁——周五的委托在周六访问时同样必须失效（它已无当日效力）。
 * - 状态复用 `cancelled` + reject_reason 标记（DB CHECK 约束无法扩展枚举，见 shared/order-expiry.ts）。
 * - 幂等 + 并发安全：以 `WHERE id=? AND status IN ('pending','partial')` 乐观锁占位，
 *   未抢到即说明已被并发 tick / 用户撤单处理，**不重试、不二次释放**。
 * - tick 未跑也不会让用户永久卡死：读持仓、委托列表、下单前置校验都会惰性调用本函数。
 *
 * @returns 本次实际失效的委托笔数
 */
export async function expireStaleOrders(repo: MatchRepo, accountId: number, now: number = Date.now()): Promise<number> {
  const todayKey = beijingDateKey(now);
  const open = await repo.listOpenOrders(accountId);
  let expired = 0;
  for (const o of open) {
    if (o.status !== 'pending' && o.status !== 'partial') {
      continue;
    }
    const createdTs = Date.parse(o.created_at);
    if (!Number.isFinite(createdTs)) {
      continue; // created_at 异常：宁可不失效，也不误伤当日新单
    }
    if (beijingDateKey(createdTs) >= todayKey) {
      continue; // 当日（北京日）委托仍有效
    }
    const guarded = await repo.updateOrderGuarded(
      o.id,
      {
        status: 'cancelled',
        reject_reason: ORDER_EXPIRED_REASON,
        frozen_cash: o.side === 'buy' ? 0 : o.frozen_cash,
        updated_at: new Date(now).toISOString(),
      },
      ['pending', 'partial'],
    );
    if (!guarded) {
      continue; // 并发落败：交由抢到的那一方释放冻结，绝不二次释放
    }
    await releaseOrderFreeze(repo, o);
    expired++;
  }
  return expired;
}

/**
 * T+1 日切：把「买入日已过」的持仓解锁为可卖，并写入今日结算日期。
 *
 * 候选有两类：
 * 1. 常规：settled_date 非空且 < today（买入日已过 T+1）；
 * 2. 存量死锁数据：settled_date = ''（旧版本建仓写入的空串，见下方「历史 '' 兜底」）。
 *
 * 解锁值恒等式：available = qty − frozen − 今日买入量。
 * 减去「今日买入量」是 T+0 防线的关键：老仓当日加仓时 settled_date 仍是历史日期（不能被改写，
 * 否则已解锁股会重新锁死），若直接写 qty − frozen 就会把当日新买的股一起抬成可卖（T+0 漏洞）。
 *
 * 幂等：解锁后 settled_date = today，不再是候选；重复调用不会把 available 累加超过 qty。
 *
 * 历史 '' 兜底：'' 既可能是「今天刚买的新仓」，也可能是「旧版本写坏的死仓」，仅凭字段无法区分。
 * 因此以 trades 的买入成交为证据——只有最近一次买入成交的北京日**早于**今日才允许转正；
 * 无任何买入成交记录（无法证明）则保持锁定，宁可不解锁也不制造 T+0。
 *
 * @param todayKey 可注入的北京日键（缺省取当前时间），便于单测脱离真实日历
 */
export async function settlePositions(repo: MatchRepo, accountId: number, todayKey?: string): Promise<void> {
  const today = todayKey ?? beijingDateKey();
  // 非交易日不日切：用注入的日期键判定（生产环境 today 来自 now，语义与真实时钟一致，
  // 同时让单测不再依赖「执行当天是不是交易日」）
  if (!isTradingDay(today)) {
    return;
  }
  // 今日北京 00:00 对应的 UTC ISO 字符串（trades.traded_at 为 TEXT，必须绑同构字符串）
  const dayStartIso = new Date(beijingToTs(today, '00:00')).toISOString();

  const rows: SettleCandidateRow[] = [
    ...(await repo.listPositionsBelowSettle(accountId, today)),
    ...(await repo.listUnsettledPositions(accountId)),
  ];

  for (const p of rows) {
    const summary = await repo.getBuyTradeSummary(accountId, p.symbol, dayStartIso);
    if (p.settled_date === '') {
      // 存量 '' 兜底：需有「更早日期的买入成交」作为证据，证明该持仓早已过 T+1
      if (!summary.lastTradedAt) {
        continue; // 无买入成交记录：无法证明，保持锁定（不冒险解锁）
      }
      const lastTs = Date.parse(summary.lastTradedAt);
      if (!Number.isFinite(lastTs)) {
        continue; // 时间戳异常：宁可不解锁，也不误判为已过 T+1
      }
      if (beijingDateKey(lastTs) >= today) {
        continue; // 最近买入就在今天 → 当日买入，T+1 未到
      }
    }
    // 当日买入部分必须继续锁住（老仓当日加仓场景），且夹到 >= 0
    const buyQtyToday = Math.max(summary.todayQty, 0);
    const availableQty = Math.max(p.qty - p.frozen_qty - buyQtyToday, 0);
    // 条件更新：若期间发生成交/冻结/其它日切，则本次跳过（幂等，下次重算）
    await repo.markPositionSettled({
      accountId,
      symbol: p.symbol,
      expectedQty: p.qty,
      expectedFrozenQty: p.frozen_qty,
      expectedSettledDate: p.settled_date,
      availableQty,
      settledDate: today,
    });
  }
}

/**
 * 尝试撮合一笔委托。
 * 可成交条件（§5.2）：行情可用且 price>0；市价单直接按最新价；
 * 限价买单 最新价 ≤ 限价；限价卖单 最新价 ≥ 限价；且未封板。
 * 成交后：写成交、更新委托/持仓/资金/流水。
 *
 * @param now 可注入的时间戳（缺省当前时间），透传给 applyTrade 决定持仓结算日期
 */
export async function tryMatch(
  repo: MatchRepo,
  market: MarketQuerier,
  order: OrderRow,
  now: number = Date.now(),
): Promise<{ matched: boolean; trade?: TradeRow }> {
  if (order.status !== 'pending' && order.status !== 'partial') {
    return { matched: false };
  }
  let quotes: Quote[];
  try {
    quotes = await market.fetchQuotes([order.symbol]);
  } catch {
    return { matched: false }; // 行情不可用：保单重试
  }
  const quote = quotes.find((q) => q.symbol === order.symbol);
  if (!quote || quote.price <= 0) {
    return { matched: false };
  }
  await repo.updateOrder(order.id, { last_check_at: new Date(now).toISOString() });

  const { limitUp, limitDown } = priceLimitRange(quote.prevClose, isStName(quote.name));

  let fillPrice: Cents | null = null;
  if (order.order_type === 'market') {
    fillPrice = quote.price; // 市价：直接按最新价成交（不设滑点）
  } else if (order.side === 'buy' && quote.price <= (order.price ?? 0)) {
    if (quote.price < limitUp) {
      fillPrice = quote.price; // 未封涨停才可买
    }
  } else if (order.side === 'sell' && quote.price >= (order.price ?? Number.MAX_SAFE_INTEGER)) {
    if (quote.price > limitDown) {
      fillPrice = quote.price; // 未封跌停才可卖
    }
  }
  if (fillPrice === null) {
    return { matched: false };
  }
  try {
    const trade = await applyTrade(repo, order, fillPrice, now);
    return { matched: true, trade };
  } catch (e) {
    // 并发下委托已被其他请求成交/撤销：保本单不重复结算
    if (e instanceof MatchError && e.code === 3007) {
      return { matched: false };
    }
    throw e;
  }
}

/**
 * 成交结算：写成交单 + 乐观锁完结委托 + 持仓 + 资金（多退少补，增量原子）+ 流水
 *
 * T+1 写入规则（务必保持）：
 * - 新建仓：settled_date 写**今日北京日键**。同日不会被日切命中（today 不 < today）→ 当日依然不可卖；
 *   次日 settled_date < today 成为常规候选 → 正常解锁。
 *   （历史 bug：此处写过 ''，而候选查询又排除 ''，'' 一旦写入就没有任何路径变回日期，持仓永久锁死。）
 * - 已有持仓加仓：settled_date 保持原值不动。若改写成今日，会把已解锁的老仓重新锁住（available 不匹配）。
 *   当日新买的部分由日切时的「available = qty − frozen − 今日买入量」保证继续锁定。
 *
 * @param now 可注入的时间戳（缺省当前时间），便于单测构造确定日期
 */
export async function applyTrade(
  repo: MatchRepo,
  order: OrderRow,
  fillPrice: Cents,
  now: number = Date.now(),
): Promise<TradeRow> {
  const acc = await repo.getAccountCash(order.account_id);
  if (!acc) {
    throw new MatchError(4004, '账户不存在');
  }
  const nowIso = new Date(now).toISOString();
  const todayKey = beijingDateKey(now);
  const amount = fillPrice * order.quantity;
  const fees = calcFees(amount, order.side);

  // 0. 乐观锁占位：仅 pending/partial 可完结（防 tick 与撤单并发双花）
  const guarded = await repo.updateOrderGuarded(
    order.id,
    { status: 'filled', filled_qty: order.quantity, avg_price: fillPrice, updated_at: nowIso },
    ['pending', 'partial'],
  );
  if (!guarded) {
    throw new MatchError(3007, '委托状态已变更，无法重复成交');
  }

  const pos = await repo.getPosition(order.account_id, order.symbol);

  // 1~4. 原子结算：成交记录 + 持仓 + 资金 + 流水 同一事务（任一步失败全部回滚，杜绝错乱）
  const netAmount = order.side === 'buy' ? -buyNetAmount(amount, fees) : sellNetAmount(amount, fees);
  const remark =
    order.side === 'buy'
      ? `买入 ${order.symbol_name} ${order.quantity}股 @${(fillPrice / 100).toFixed(2)} 佣金${(fees.commission / 100).toFixed(2)} 过户费${(fees.transfer / 100).toFixed(2)}`
      : `卖出 ${order.symbol_name} ${order.quantity}股 @${(fillPrice / 100).toFixed(2)} 佣金${(fees.commission / 100).toFixed(2)} 印花税${(fees.stamp / 100).toFixed(2)} 过户费${(fees.transfer / 100).toFixed(2)}`;

  let cashDelta: number;
  let frozenDelta = 0;
  if (order.side === 'buy') {
    // 实际扣款 = 成交额 + 实际费用；冻结多退少补（delta = actualCost - frozen）
    const actualCost = buyNetAmount(amount, fees);
    cashDelta = -(actualCost - order.frozen_cash);
    frozenDelta = -order.frozen_cash;
  } else {
    cashDelta = sellNetAmount(amount, fees);
  }

  // 持仓目标值（T+1：买入当日不可卖；成本摊薄含费用）
  const oldQty = pos?.qty ?? 0;
  const positionPayload =
    order.side === 'buy'
      ? {
          accountId: order.account_id,
          symbol: order.symbol,
          symbolName: order.symbol_name,
          qty: oldQty + order.quantity,
          availableQty: pos?.available_qty ?? 0, // 当日买入不可卖；已有持仓次日日切解锁
          frozenQty: pos?.frozen_qty ?? 0,
          // 摊薄成本保留万分位精度（SQLite NUMERIC 亲和可存 REAL）：
          // 取整会导致 Σ(qty×avg_cost) 与净买入总额产生每股最多 0.5 分的累计偏差，账户级盈亏对不上账
          avgCost: Number((((pos?.avg_cost ?? 0) * oldQty + buyNetAmount(amount, fees)) / (oldQty + order.quantity)).toFixed(4)),
          // 新建仓 → 今日日期键（次日即可被日切解锁）；加仓 → 保留原结算日期（见上方 T+1 写入规则）
          settledDate: pos?.settled_date ?? todayKey,
        }
      : {
          accountId: order.account_id,
          symbol: order.symbol,
          symbolName: order.symbol_name,
          qty: oldQty - order.quantity,
          availableQty: Math.max((pos?.available_qty ?? 0) - order.quantity, 0),
          frozenQty: Math.max((pos?.frozen_qty ?? 0) - order.quantity, 0),
          avgCost: pos?.avg_cost ?? 0,
          settledDate: pos?.settled_date ?? '',
        };

  const tradeId = await repo.settleTradeAtomic({
    trade: {
      account_id: order.account_id,
      order_id: order.id,
      user_id: order.user_id,
      symbol: order.symbol,
      symbol_name: order.symbol_name,
      side: order.side,
      price: fillPrice,
      quantity: order.quantity,
      amount,
      fee_commission: fees.commission,
      fee_stamp: fees.stamp,
      fee_transfer: fees.transfer,
      net_amount: netAmount,
      traded_at: nowIso,
    },
    position: positionPayload,
    accountId: order.account_id,
    cashDelta,
    frozenDelta,
    cashFlow: {
      account_id: order.account_id,
      type: order.side,
      amount: netAmount,
      balance_after: acc.cash_available + cashDelta,
      ref_id: order.id, // 关联委托（trade 表自带 order_id 双向可追溯）
      remark,
      created_at: nowIso,
    },
  });

  const trade = await (repo as MatchRepo & { getTrade?: (id: number) => Promise<TradeRow | null> }).getTrade?.(tradeId);
  if (trade) {
    return trade;
  }
  return {
    id: tradeId,
    order_id: order.id,
    account_id: order.account_id,
    user_id: order.user_id,
    symbol: order.symbol,
    symbol_name: order.symbol_name,
    side: order.side,
    price: fillPrice,
    quantity: order.quantity,
    amount,
    fee_commission: fees.commission,
    fee_stamp: fees.stamp,
    fee_transfer: fees.transfer,
    net_amount: netAmount,
    traded_at: nowIso,
  };
}

/** 下单入口：校验（时段/防刷/涨跌停/冻结）→ 原子冻结 → 落库 → 即刻撮合（now 可注入便于测试） */
export async function submitOrder(
  repo: MatchRepo,
  market: MarketQuerier,
  input: SubmitOrderInput,
  now: number = Date.now(),
): Promise<SubmitOrderResult> {
  // 1. 交易时段守卫
  if (!isInTradingHours(now)) {
    throw new MatchError(3001, '当前非交易时段（9:30-11:30 / 13:00-15:00）');
  }
  // 1.5 惰性结算：先让跨日未成交委托失效并释放冻结，
  //     否则陈旧挂单会永久占用可卖股数 / 可用资金（用户看得到持仓却永远卖不出）
  await expireStaleOrders(repo, input.accountId, now);
  // 2. 防刷：当日委托 < 200 笔
  const todayStartIso = new Date(beijingDateKey(now) + 'T00:00:00+08:00').toISOString();
  const todayCount = await repo.countOrdersToday(input.accountId, todayStartIso);
  if (todayCount >= DAILY_ORDER_LIMIT) {
    throw new MatchError(3005, '今日委托笔数已达上限（200 笔）');
  }
  // 3. 行情可用（未停牌）
  let quotes: Quote[];
  try {
    quotes = await market.fetchQuotes([input.symbol]);
  } catch {
    throw new MatchError(3006, '行情暂不可用，无法委托（可能停牌）');
  }
  const quote = quotes.find((q) => q.symbol === input.symbol);
  if (!quote || quote.price <= 0) {
    throw new MatchError(3006, '行情暂不可用，无法委托（可能停牌）');
  }
  const nowIso = new Date(now).toISOString();

  const baseRow: Omit<OrderRow, 'id'> = {
    account_id: input.accountId,
    user_id: input.userId,
    symbol: input.symbol,
    symbol_name: quote.name,
    side: input.side,
    order_type: input.orderType,
    price: input.orderType === 'limit' ? input.price : null,
    quantity: input.quantity,
    frozen_cash: 0,
    filled_qty: 0,
    avg_price: null,
    status: 'pending',
    reject_reason: null,
    last_check_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  // 4. 账户存在性 + 涨跌停校验（废单不落冻结/不占持仓，但计入防刷额度）
  const acc = await repo.getAccountCash(input.accountId);
  if (!acc) {
    throw new MatchError(4004, '账户不存在');
  }
  // Known Issue#1：限价单买卖两方向统一校验涨跌停（架构 §4.3），越界记 rejected
  if (input.orderType === 'limit') {
    const priceCheck = checkLimitPrice(input.price as Cents, quote.prevClose, isStName(quote.name));
    if (!priceCheck.ok) {
      const rejRow: Omit<OrderRow, 'id'> = { ...baseRow, status: 'rejected', reject_reason: priceCheck.reason ?? '委托价格超出涨跌停范围' };
      const id = await repo.insertOrder(rejRow);
      return { order: { ...rejRow, id } as OrderRow, matched: false };
    }
  }
  if (input.side === 'buy') {
    // Bug#1：市价单与限价单统一走「按最新价预估冻结」路径，杜绝现金买成负数
    const freezePrice = input.orderType === 'limit' ? (input.price as Cents) : quote.price;
    const need = freezeForBuy(input.quantity, freezePrice);
    // Bug#4：原子条件冻结（cash_available >= need 才扣减），并发安全
    const frozen = await repo.tryFreezeCash(input.accountId, need);
    if (!frozen) {
      const rejRow: Omit<OrderRow, 'id'> = { ...baseRow, status: 'rejected', reject_reason: '可用资金不足' };
      const id = await repo.insertOrder(rejRow);
      return { order: { ...rejRow, id } as OrderRow, matched: false };
    }
    const id = await repo.insertOrder({ ...baseRow, frozen_cash: need });
    const order = await repo.getOrder(id);
    const r = await tryMatch(repo, market, order as OrderRow, now);
    return { order: (await repo.getOrder(id)) as OrderRow, matched: r.matched, trade: r.trade };
  }

  // 卖出：校验可卖数量（available - frozen）并冻结
  // 惰性日切（幂等）：跨日后若 tick 尚未跑到，available_qty 还没解锁，
  // 用户点「卖出」会直接被误拒为「可卖数量不足」；这里先日切一次再判可卖。
  await settlePositions(repo, input.accountId, beijingDateKey(now));
  const pos = await repo.getPosition(input.accountId, input.symbol);
  const sellable = (pos?.available_qty ?? 0) - (pos?.frozen_qty ?? 0);
  if (!pos || sellable < input.quantity) {
    const rejRow: Omit<OrderRow, 'id'> = { ...baseRow, status: 'rejected', reject_reason: '可卖数量不足' };
    const id = await repo.insertOrder(rejRow);
    return { order: { ...rejRow, id } as OrderRow, matched: false };
  }
  // 原子：冻结持仓 + 落委托单同一事务（防「股被冻住但单没立上」）
  const id = await repo.freezeSellAtomic(
    {
      accountId: input.accountId,
      symbol: input.symbol,
      symbolName: pos.symbol_name,
      qty: pos.qty,
      availableQty: pos.available_qty,
      frozenQty: pos.frozen_qty + input.quantity,
      avgCost: pos.avg_cost,
      settledDate: pos.settled_date,
    },
    baseRow,
  );
  const order = await repo.getOrder(id);
  const r = await tryMatch(repo, market, order as OrderRow, now);
  return { order: (await repo.getOrder(id)) as OrderRow, matched: r.matched, trade: r.trade };
}

/** tick：处理账户全部未成交委托（幂等：无 open 委托返回 0）
 *  顺序：①跨交易日委托失效（释放冻结）→ ②T+1 日切解锁 → ③重试撮合当日剩余委托 */
export async function runTick(
  repo: MatchRepo,
  market: MarketQuerier,
  accountId: number,
  now: number = Date.now(),
): Promise<number> {
  const todayKey = beijingDateKey(now);
  // 委托当日有效：先失效跨日挂单，再日切（日切按 qty − frozen_qty 重算可卖，顺序不能反）
  await expireStaleOrders(repo, accountId, now);
  // 日切结算（T+1 解锁）
  await settlePositions(repo, accountId, todayKey);
  const open = await repo.listOpenOrders(accountId);
  let matchedCount = 0;
  for (const o of open) {
    const fresh = await repo.getOrder(o.id);
    if (!fresh) continue;
    const r = await tryMatch(repo, market, fresh, now);
    if (r.matched) {
      matchedCount++;
    }
  }
  return matchedCount;
}
