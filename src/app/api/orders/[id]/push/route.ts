import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-utils";
import {
  pushFangguoOrders,
  fetchFangguoOrderDetail,
  isVoidedOrder,
  isPendingAcceptOrder,
  FangguoApiError,
} from "@/lib/fangguo";
import { getPushBillingStats, recordPushes, getUserShopNames } from "@/lib/push-billing";
import { PUSH_FEE } from "@/lib/billing";
import { refreshLiveOrder } from "@/lib/fangguo-live";

/**
 * 单条订单推单（实时透传，订单不落库）
 * 路由参数 id = 方果平台订单号 tid
 *
 * 流程: 负余额禁推 → 实时校验归属/状态 → 配额预检 → 方果推单 → 记录 push_records
 * （日结由定时任务每天 00:00 执行，见 src/lib/daily-settlement.ts）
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
    // 1. 计费状态
    const billing = await getPushBillingStats(user.id);
    if (billing.blocked) {
      return NextResponse.json(
        { error: `余额为负（¥${billing.balance.toFixed(2)}），请联系管理员补调后再推单` },
        { status: 403 }
      );
    }

    // 2. 店铺归属
    const shopNames = await getUserShopNames(user.id);
    if (shopNames.length === 0) {
      return NextResponse.json({ error: "您暂未分配店铺，请联系管理员" }, { status: 403 });
    }

    // 3. 实时拉取订单详情校验
    const detail = await fetchFangguoOrderDetail(tid);
    if (!shopNames.includes(detail.storeName ?? "")) {
      return NextResponse.json({ error: "订单不存在或不属于您的店铺" }, { status: 404 });
    }

    // 3.5 已作废拦截（平台交易关闭的单 dfStatus 可能仍为 1，必须显式拦截）
    if (isVoidedOrder(detail)) {
      return NextResponse.json(
        { error: `订单已作废（平台状态「${detail.outerOrderStatusDesc || "交易关闭"}」），无法推送` },
        { status: 400 }
      );
    }

    // 3.6 平台「待接单」拦截
    // 方果对「待接单」状态的 Temu 备货单会在异步任务里拒绝，而 /order/push 接口本身返回成功，
    // 只能事后回查才发现。这里前置拦截，用户不用点了才失败。
    if (isPendingAcceptOrder(detail)) {
      return NextResponse.json(
        {
          error: `该订单平台状态为「${detail.outerOrderStatusDesc}」，方果不允许推送「待接单」状态的 Temu 备货单，请等仓库接单（状态变为「待发货」）后再推送`,
        },
        { status: 400 }
      );
    }

    if (detail.dfStatus !== 1) {
      const statusText: Record<number, string> = {
        0: "待整理",
        1: "待推送",
        2: "已反审",
        3: "工厂待审",
        4: "生产中",
        5: "已打包",
      };
      return NextResponse.json(
        { error: `方果侧订单状态为「${statusText[detail.dfStatus] ?? detail.dfStatus}」，仅「待推送」状态可推送` },
        { status: 400 }
      );
    }

    // 4. 配额预检
    if (billing.availableQuota < 1) {
      return NextResponse.json(
        {
          error: `今日可推单数已用尽（余额 ¥${billing.balance.toFixed(2)}，今日已推 ${billing.todayPushed} 单未结算 ¥${billing.unsettledAmount.toFixed(2)}），请联系管理员充值或明日结算后再推`,
        },
        { status: 400 }
      );
    }

    // 5. 调方果推单
    try {
      await pushFangguoOrders([tid]);
    } catch (e) {
      const msg = e instanceof FangguoApiError ? e.message : "方果推单接口调用失败";
      return NextResponse.json({ error: `方果推单失败: ${msg}` }, { status: 400 });
    }

    // 6. 同步回查方果真实状态：方果推单是异步任务，接口返回成功 ≠ 实际推单成功
    //    （例：平台「待接单」状态的 Temu 备货单会被方果拒绝，但 /order/push 本身仍返回 code=0）
    //    因此以「detail 的 dfStatus 变为 3（工厂待审）」作为唯一成功判据，未确认即判失败，
    //    绝不做乐观兜底——否则会出现「我方提示成功、方果侧实际失败」的误导。
    const fresh = await refreshLiveOrder(tid, 3);
    if (!fresh) {
      console.error(`[OrderPush] 推单未生效 tid=${tid}：方果 detail 未变更为待工厂审核状态`);
      return NextResponse.json(
        {
          error:
            "推单未生效：方果侧订单状态未变更为「已推单」。常见原因是订单处于「待接单」等不允许推送的状态，请到方果后台「订单推送」任务结果中查看失败原因后重试。",
          tid,
        },
        { status: 400 }
      );
    }

    // 7. 仅在确认推单生效后才记录计费（避免未推成功却产生 0.5 元服务费）
    await recordPushes(user.id, [tid]);

    const newBilling = await getPushBillingStats(user.id);

    return NextResponse.json({
      success: true,
      message: `推单成功（今日已推 ${newBilling.todayPushed} 单，费用 ¥${(newBilling.todayPushed * PUSH_FEE).toFixed(2)} 将于次日结算）`,
      stateSyncing: false,
      billing: newBilling,
    });
  } catch (err: unknown) {
    console.error(`[OrderPush] 推单异常 tid=${tid}:`, err);
    if (err instanceof FangguoApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    const message = err instanceof Error ? err.message : "推单失败";
    return NextResponse.json({ error: `推单失败：${message}` }, { status: 500 });
  }
}
