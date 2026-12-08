import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/storage/database/supabase-client";

/**
 * 运行时健康检查（无需鉴权）。
 *
 * 用途：区分「应用进程本身能否连上数据库」与「浏览器/网络问题」。
 * 常见场景：登录报 `ConnectTimeoutError` 时，先访问 /api/health 判断是
 * 数据库连通性问题，还是账号/密钥问题。
 *
 * 不返回任何密钥，只暴露目标主机与耗时。
 */
export const dynamic = "force-dynamic";

function safeHost(raw: string | undefined): string {
  if (!raw) return "(未配置)";
  try {
    return new URL(raw).host;
  } catch {
    return "(格式非法)";
  }
}

export async function GET() {
  const startedAt = Date.now();
  const host = safeHost(process.env.COZE_SUPABASE_URL);

  try {
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase.from("system_configs").select("key").limit(1);

    if (error) {
      return NextResponse.json(
        {
          ok: false,
          stage: "query",
          dbHost: host,
          latencyMs: Date.now() - startedAt,
          error: error.message,
          details: (error as { details?: string }).details ?? null,
          hint: "已连上数据库但查询失败，通常是 SERVICE_ROLE_KEY 不正确或表不存在",
        },
        { status: 503 }
      );
    }

    return NextResponse.json({
      ok: true,
      stage: "query",
      dbHost: host,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const error = err as Error & { cause?: { message?: string; code?: string } };
    const cause = error.cause?.message ?? "";
    const isTimeout = /timeout|ConnectTimeout|ETIMEDOUT/i.test(`${error.message} ${cause}`);

    return NextResponse.json(
      {
        ok: false,
        stage: "connect",
        dbHost: host,
        latencyMs: Date.now() - startedAt,
        error: error.message,
        cause: cause || null,
        hint: isTimeout
          ? "应用进程无法与数据库建立连接：检查出网/防火墙/代理，或该地址在当前网络不可达"
          : "连接或查询异常，详见 error/cause",
      },
      { status: 503 }
    );
  }
}
