import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-utils";
import {
  cancelFangguoPush,
  fetchFangguoOrderDetail,
  FangguoApiError,
} from "@/lib/fangguo";
import { getUserShopNames } from "@/lib/push-billing";
import { patchLiveOrderStatus, refreshLiveOrder } from "@/lib/fangguo-live";
import { getSupabaseAdminClient } from "@/storage/database/supabase-client";
import { PUSH_FEE } from "@/lib/billing";

/**
 * 取消推送（实时透传，订单不落库）
 * 路由参数 id = 方果平台订单号 tid
 *
 * 方果限制：仅「工厂待审」(dfStatus=3，即已推单) 可取消；
 * 进入生产中(4)/已打包(5) 后工厂已接单，方果侧不允许撤回。
 *
 * 计费处理：删除 push_records 中该单记录。
 * - 未结算(fee_applied=false)：当天账期重算即排除，不收 0.5 服务费
 * - 已结算(fee_applied=true)：下次日结重算该账期应付少 0.5，差额自动写「补退」流水
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const token = req.headers.get("x-session");
  const { user, error: authError } = await getCurrentUser(token);

  if (authError || !user) {
    return NextResponse.json({ error: authError || "认证失败" }, { status: 401 });
  }

  const { id: tid } = await params;

  try {
    // 1. 店铺归属
    const shopNames = await getUserShopNames(user.id);
    if (shopNames.length === 0) {
      return NextResponse.json({ error: "您暂未分配店铺，请联系管理员" }, { status: 403 });
    }

    // 2. 实时拉取订单详情校验归属与状态
    const detail = await fetchFangguoOrderDetail(tid);
    if (!shopNames.includes(detail.storeName ?? "")) {
      return NextResponse.json({ error: "订单不存在或不属于您的店铺" }, { status: 404 });
    }

    const statusText: Record<number, string> = {
      0: "待整理",
      1: "待推送",
      2: "已反审",
      3: "工厂待审",
      4: "生产中",
      5: "已打包",
    };
    if (detail.dfStatus !== 3) {
      return NextResponse.json(
        {
          error: `方果侧订单状态为「${statusText[detail.dfStatus] ?? detail.dfStatus}」，仅「已推单（工厂待审）」状态可取消推送；生产中/已打包订单工厂已接单，需联系工厂处理`,
        },
        { status: 400 }
      );
    }

    // 3. 调方果取消推送
    try {
      await cancelFangguoPush(tid);
    } catch (e) {
      const msg = e instanceof FangguoApiError ? e.message : "方果取消推送接口调用失败";
      return NextResponse.json({ error: `取消推送失败: ${msg}` }, { status: 400 });
    }

    // 4. 撤销推单计费记录
    const supabase = await getSupabaseAdminClient();
    const { data: rec } = await supabase
      .from("push_records")
      .select("id, push_date, fee_applied")
      .eq("user_id", user.id)
      .eq("order_no", tid)
      .maybeSingle();

    let feeMessage = "";
    if (rec) {
      const { error: delErr } = await supabase
        .from("push_records")
        .delete()
        .eq("id", rec.id);
      if (delErr) {
        console.error("[cancel-push] 删除推单记录失败:", delErr.message);
        feeMessage = `（推单记录清理失败，请联系管理员处理 ¥${PUSH_FEE.toFixed(2)} 服务费）`;
      } else if (rec.fee_applied) {
        feeMessage = `（该单 ${rec.push_date} 已结算，下次日结自动补退 ¥${PUSH_FEE.toFixed(2)}）`;
      } else {
        feeMessage = "（该单未结算，不计服务费）";
      }
    }

    // 5. 先改写缓存（前端立刻看到回到「待推送」，不用等方果）
    //    再后台异步回查方果真实状态（最多 3 次 × 3 秒），拿到后以方果返回为准覆盖缓存
    if (patchLiveOrderStatus(tid, 1)) {
      void refreshLiveOrder(tid, 1).catch(() => {});
    } else {
      await refreshLiveOrder(tid, 1);
    }

    return NextResponse.json({
      success: true,
      message: `已取消推送${feeMessage}`,
      dfStatus: 1,
    });
  } catch (err: unknown) {
    if (err instanceof FangguoApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    const message = err instanceof Error ? err.message : "取消推送失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
