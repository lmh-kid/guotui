import { NextRequest, NextResponse } from "next/server";
import { requireAdminRequest } from "@/lib/auth-utils";
import { getMaterialModelSyncStatus, syncMaterialModels } from "@/lib/fg-material-sync";

/**
 * GET  - 材质型号数据同步状态（token 是否配置、当前数据来源、材质/型号数量、上次同步时间）
 * POST - 用方果后台 token 全量同步「材质 → 型号」，结果落 system_configs
 *
 * 同步耗时约 10~40 秒（120 个材质，并发 5）。
 */
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  try {
    const { isAdmin, error } = await requireAdminRequest(request.headers.get("x-session"));
    if (!isAdmin) {
      return NextResponse.json({ error }, { status: error === "请先登录" ? 401 : 403 });
    }
    const status = await getMaterialModelSyncStatus();
    return NextResponse.json(status);
  } catch (err) {
    console.error("[admin/fangguo/model-sync GET] error:", err);
    return NextResponse.json({ error: "服务器错误" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const { isAdmin, error } = await requireAdminRequest(request.headers.get("x-session"));
    if (!isAdmin) {
      return NextResponse.json({ error }, { status: error === "请先登录" ? 401 : 403 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      token?: string;
      tenantId?: string;
      factoryTenantId?: string;
    };

    const result = await syncMaterialModels({
      token: body.token,
      tenantId: body.tenantId,
      factoryTenantId: body.factoryTenantId,
    });

    return NextResponse.json({
      success: true,
      ...result,
      message: `同步完成：${result.materialCount} 个材质、${result.modelCount} 个型号${
        result.failedMaterials.length > 0 ? `，${result.failedMaterials.length} 个材质未取到型号` : ""
      }`,
    });
  } catch (err) {
    console.error("[admin/fangguo/model-sync POST] error:", err);
    const msg = err instanceof Error ? err.message : "同步失败";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
