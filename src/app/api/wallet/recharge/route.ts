import { NextResponse } from 'next/server';

/**
 * 个人自助充值入口已关闭
 *
 * 充值统一由管理员在后台「用户管理 → 调整余额」操作（POST /api/admin/adjust-balance）。
 * 保留该路由仅为返回明确提示，避免前端残留调用出现 404。
 */
export async function POST() {
  return NextResponse.json(
    { error: '个人充值入口已关闭，请联系管理员充值', code: 'RECHARGE_DISABLED' },
    { status: 403 }
  );
}
