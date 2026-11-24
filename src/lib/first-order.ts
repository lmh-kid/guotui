import { getSupabaseAdminClient } from "@/storage/database/supabase-client";
import { LiveOrder } from "@/lib/fangguo-live";

/**
 * 商品首单标记
 *
 * 口径（业务确认）：某商品（平台商品 ID 优先，缺失时回退货号）在**该店铺**第一次出单，
 * 该单打「首单」标签，之后同商品同店铺的订单都是「返单」。
 *
 * 为什么需要本地表：方果 order/detail 不返回任何首单/买家字段（实测 24 个顶层字段无
 * first/new 类标识），且 tidList 只能查 7 天窗口，无法靠拉历史推算，只能本地持久化
 * 「某组合第一次被看见时是哪一单」。
 *
 * 基线机制（解决冷启动误标）：
 * 系统第一次运行时，窗口内的商品组合全部是「未见过」，若直接当首单会把上百个老商品
 * 全标成首单。故首次运行只做基线登记（baseline=true，不打标），此后新出现的组合才
 * 算真首单。基线只覆盖 7 天窗口，落在 7 天外且之后没再出单的老商品仍可能被误标，但
 * 误差会随运行时间自动收敛为 0（组合只要在窗口内出现过一次就被登记）。
 *
 * 表：first_order_marks (store_name, product_key) UNIQUE
 * 开关：system_configs.first_order_seed_at 存在即表示基线已建立
 */

const SEED_KEY = "first_order_seed_at";
const SEP = "\u0000";
const PAGE = 1000;
const UPSERT_CHUNK = 500;

export interface FirstOrderMark {
  store_name: string;
  product_key: string;
  first_tid: string;
  baseline: boolean;
}

export type OrderWithFirst = LiveOrder & { is_first_order: boolean };

function pairId(store: string, key: string): string {
  return store + SEP + key;
}

/**
 * 给订单打首单标记（返回新数组，不修改入参）
 * 任何失败都降级为「全部非首单」，绝不阻断订单列表主流程
 */
export async function markFirstOrders(orders: LiveOrder[]): Promise<OrderWithFirst[]> {
  const plain: OrderWithFirst[] = orders.map((o) => ({ ...o, is_first_order: false }));
  if (orders.length === 0) return plain;

  try {
    const supabase = await getSupabaseAdminClient();

    // 1. 基线是否已建立
    const { data: cfg } = await supabase
      .from("system_configs")
      .select("key")
      .eq("key", SEED_KEY)
      .maybeSingle();
    const seeded = !!cfg;

    // 2. 聚合本次窗口内每个 (店铺, 商品) 组合的最早订单
    const pairs = new Map<
      string,
      { store: string; key: string; name: string; tid: string; ts: number }
    >();
    for (const o of orders) {
      const ts = o.pay_time ? Date.parse(o.pay_time) : 0;
      for (const key of o.product_keys ?? []) {
        const id = pairId(o.store_name, key);
        const cur = pairs.get(id);
        if (!cur || ts < cur.ts) {
          pairs.set(id, {
            store: o.store_name,
            key,
            name: o.product_name ?? "",
            tid: o.order_no,
            ts,
          });
        }
      }
    }
    if (pairs.size === 0) return plain;

    // 3. 读已有标记
    const stores = Array.from(new Set(orders.map((o) => o.store_name)));
    const existing = new Map<string, FirstOrderMark>();
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("first_order_marks")
        .select("store_name,product_key,first_tid,baseline")
        .in("store_name", stores)
        .range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      if (!data || data.length === 0) break;
      for (const r of data) {
        existing.set(pairId(r.store_name as string, r.product_key as string), {
          store_name: r.store_name as string,
          product_key: r.product_key as string,
          first_tid: r.first_tid as string,
          baseline: !!r.baseline,
        });
      }
      if (data.length < PAGE) break;
    }

    // 4. 判定首单 + 收集待登记组合
    const firstTids = new Set<string>();
    const toInsert: Array<{
      store_name: string;
      product_key: string;
      product_name: string;
      first_tid: string;
      first_pay_time: string | null;
      baseline: boolean;
    }> = [];

    for (const [id, p] of pairs) {
      const hit = existing.get(id);
      if (!hit) {
        // 系统首次见到该组合：基线建立前只登记不标；之后出现即真首单
        if (seeded) firstTids.add(p.tid);
        toInsert.push({
          store_name: p.store,
          product_key: p.key,
          product_name: p.name.slice(0, 500),
          first_tid: p.tid,
          first_pay_time: p.ts ? new Date(p.ts).toISOString() : null,
          baseline: !seeded,
        });
      } else if (!hit.baseline && hit.first_tid === p.tid) {
        firstTids.add(p.tid);
      }
    }

    // 5. 登记新组合（并发下先到先得）
    for (let i = 0; i < toInsert.length; i += UPSERT_CHUNK) {
      const chunk = toInsert.slice(i, i + UPSERT_CHUNK);
      const { error } = await supabase
        .from("first_order_marks")
        .upsert(chunk, { onConflict: "store_name,product_key", ignoreDuplicates: true });
      if (error) {
        console.error("[first-order] 登记商品组合失败:", error.message);
      }
    }

    // 6. 首次运行建立基线
    if (!seeded) {
      const { error } = await supabase.from("system_configs").upsert(
        {
          key: SEED_KEY,
          value: new Date().toISOString(),
          remark: "商品首单基线时间：此前的商品组合不打首单标签（见 src/lib/first-order.ts）",
        },
        { onConflict: "key" }
      );
      if (error) console.error("[first-order] 写入基线时间失败:", error.message);
      console.log(
        `[first-order] 已建立商品首单基线，登记 ${toInsert.length} 个商品组合（本次不打标）`
      );
      return plain;
    }

    return plain.map((o) => ({ ...o, is_first_order: firstTids.has(o.order_no) }));
  } catch (err) {
    console.error("[first-order] 首单标记失败，降级为全部非首单:", err);
    return plain;
  }
}
