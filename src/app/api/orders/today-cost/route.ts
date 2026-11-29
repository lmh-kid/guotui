import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-utils";
import { getSupabaseAdminClient } from "@/storage/database/supabase-client";
import {
  buildUserLedger,
  getSettlementStartDate,
  shanghaiDateStr,
} from "@/lib/daily-settlement";
import { PUSH_FEE } from "@/lib/billing";

export const dynamic = "force-dynamic";

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * 今日花费（当天账期实时汇总）
 *
 * 口径与日结、资金明细完全一致（复用 buildUserLedger）：
 *   今日应付 = Σ(材料费 max(预扣,实扣) − 材料退费 + 运费等实扣 − 运费退费 + 0.5×推单数)
 * 归属日 = 订单推送日，因此跨日单的滞后运费不计入今天。
 * 今日推单若方果流水尚未同步，按 push_records 兜底计 0.5 服务费。
 *
 * 注意：当天账期不在定时任务里结算（settleCutoff = 昨天），
 * 这里返回的是「今天已产生 / 预计产生」的应付，实际扣款在次日首次执行时发生。
 */
export async function GET(req: NextRequest) {
  const token = req.headers.get("x-session");
  const { user, error: authError } = await getCurrentUser(token);

  if (authError || !user) {
    return NextResponse.json({ error: authError || "认证失败" }, { status: 401 });
  }

  try {
    const today = shanghaiDateStr(Date.now());
    const startDate = await getSettlementStartDate();
    const ledger = await buildUserLedger(user.id, startDate);

    let material = 0;
    let materialRefund = 0;
    let freight = 0;
    let freightRefund = 0;
    let pushFee = 0;
    let pushCount = 0;
    const ledgerTids = new Set<string>();

    for (const row of ledger) {
      if (row.date !== today) continue;
      ledgerTids.add(row.order_no);
      material += row.materialGross;
      materialRefund += row.materialRefund;
      freight += row.freightGross;
      freightRefund += row.freightRefund;
      if (row.pushFee > 0) {
        pushFee += row.pushFee;
        pushCount += 1;
      }
    }

    // 今日推单但流水尚未同步：服务费兜底（与 settleUserDay 同一逻辑）
    const supabase = await getSupabaseAdminClient();
    const { data: pushes, error: pushErr } = await supabase
      .from("push_records")
      .select("order_no")
      .eq("user_id", user.id)
      .eq("push_date", today);
    if (pushErr) throw new Error(`读取今日推单失败: ${pushErr.message}`);

    for (const p of pushes ?? []) {
      const orderNo = (p.order_no as string) ?? "";
      if (!orderNo || ledgerTids.has(orderNo)) continue;
      pushFee += PUSH_FEE;
      pushCount += 1;
    }

    const materialFreight = round2(material - materialRefund + freight - freightRefund);

    return NextResponse.json({
      date: today,
      total: round2(materialFreight + pushFee),
      pushFee: round2(pushFee),
      materialFreight,
      pushCount,
      material: round2(material),
      materialRefund: round2(materialRefund),
      freight: round2(freight),
      freightRefund: round2(freightRefund),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "今日花费计算失败" },
      { status: 500 }
    );
  }
}
