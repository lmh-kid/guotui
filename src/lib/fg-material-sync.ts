import { getSupabaseAdminClient } from "@/storage/database/supabase-client";
import { FG_MATERIAL_MODELS, naturalCompare } from "@/lib/fg-material-models";
import { getFangguoApiKey } from "@/lib/fangguo";

/**
 * 「材质 → 型号」数据的运行时同步。
 *
 * 背景：方果 `combobox/modelsV3`（材质下已启用型号）是网页后台登录态接口，需要浏览器
 * session token；OpenAPI 没有等价接口（`/basic/models/v1` 参数未知，30+ 组合均报错）。
 * 所以做成快照：管理员在后台点「同步」时用 token 全量抓一次，结果存 system_configs，
 * 业务侧读库优先、静态快照兜底。这样线上不依赖 token 常驻，也不会因 token 过期而失效。
 *
 * 存储：
 *   system_configs.fangguo_fgapp_token       方果后台登录 token（敏感，脱敏展示）
 *   system_configs.fangguo_fgapp_tenant_id   方果租户 ID（默认 5249955）
 *   system_configs.fangguo_factory_tenant_id 工厂租户 ID（默认 3012383）
 *   system_configs.fangguo_material_models   { syncedAt, models: { 材质: [型号...] } }
 */

const OPENAPI_BASE = "https://open.fangguo.com/fgapp/openapi";
const FGAPP_BASE = "https://fangguo.com/fgapp";

const CFG_TOKEN = "fangguo_fgapp_token";
const CFG_TENANT = "fangguo_fgapp_tenant_id";
const CFG_FACTORY = "fangguo_factory_tenant_id";
const CFG_SNAPSHOT = "fangguo_material_models";

const DEFAULT_TENANT_ID = "5249955";
const DEFAULT_FACTORY_TENANT_ID = "3012383";

/** 单次同步的并发数，避免把方果接口打满 */
const SYNC_CONCURRENCY = 5;
/** 业务侧读取快照的内存缓存时长 */
const CACHE_TTL_MS = 10 * 60_000;

export interface MaterialModelSyncStatus {
  /** 是否已配置方果后台登录 token */
  tokenConfigured: boolean;
  tokenMasked: string | null;
  tenantId: string;
  factoryTenantId: string;
  /** db = 后台同步过；snapshot = 用代码内置快照 */
  source: "db" | "snapshot";
  syncedAt: string | null;
  materialCount: number;
  modelCount: number;
}

export interface MaterialModelSyncResult {
  syncedAt: string;
  materialCount: number;
  modelCount: number;
  failedMaterials: string[];
}

const g = globalThis as unknown as {
  __fgMaterialModelCache?: { ts: number; data: Record<string, string[]> };
};

async function getConfig(key: string): Promise<string | null> {
  const supabase = await getSupabaseAdminClient();
  const { data, error } = await supabase
    .from("system_configs")
    .select("value")
    .eq("key", key)
    .maybeSingle();
  if (error || !data?.value) return null;
  return data.value as string;
}

async function setConfig(key: string, value: string, remark: string): Promise<void> {
  const supabase = await getSupabaseAdminClient();
  const { error } = await supabase.from("system_configs").upsert({
    key,
    value,
    remark,
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(`保存 ${key} 失败: ${error.message}`);
}

function maskToken(token: string | null): string | null {
  if (!token) return null;
  if (token.length <= 10) return "*".repeat(token.length);
  return `${token.slice(0, 4)}${"*".repeat(token.length - 8)}${token.slice(-4)}`;
}

export async function setFgappToken(token: string): Promise<void> {
  await setConfig(CFG_TOKEN, token.trim(), "方果后台登录 token（材质型号同步用）");
}

interface StoredSnapshot {
  syncedAt?: string;
  models?: Record<string, string[]>;
}

async function readStoredSnapshot(): Promise<StoredSnapshot | null> {
  const raw = await getConfig(CFG_SNAPSHOT).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredSnapshot;
    if (parsed?.models && Object.keys(parsed.models).length > 0) return parsed;
    return null;
  } catch {
    return null;
  }
}

/**
 * 业务侧读取「材质 → 型号」映射。
 * 优先用后台同步到数据库的结果，没有则回退代码内置静态快照。
 */
export async function getMaterialModelMap(): Promise<Record<string, string[]>> {
  const cached = g.__fgMaterialModelCache;
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const stored = await readStoredSnapshot();
  const data: Record<string, string[]> = stored?.models
    ? stored.models
    : (FG_MATERIAL_MODELS as unknown as Record<string, string[]>);

  g.__fgMaterialModelCache = { ts: Date.now(), data };
  return data;
}

/** 后台展示用的同步状态 */
export async function getMaterialModelSyncStatus(): Promise<MaterialModelSyncStatus> {
  const [token, tenantCfg, factoryCfg, stored] = await Promise.all([
    getConfig(CFG_TOKEN).catch(() => null),
    getConfig(CFG_TENANT).catch(() => null),
    getConfig(CFG_FACTORY).catch(() => null),
    readStoredSnapshot(),
  ]);

  const models = stored?.models ?? (FG_MATERIAL_MODELS as unknown as Record<string, string[]>);
  const keys = Object.keys(models);
  const distinct = new Set<string>();
  for (const list of Object.values(models)) {
    for (const m of list) distinct.add(m);
  }

  return {
    tokenConfigured: !!token,
    tokenMasked: maskToken(token),
    tenantId: tenantCfg || DEFAULT_TENANT_ID,
    factoryTenantId: factoryCfg || DEFAULT_FACTORY_TENANT_ID,
    source: stored ? "db" : "snapshot",
    syncedAt: stored?.syncedAt ?? null,
    materialCount: keys.length,
    modelCount: distinct.size,
  };
}

interface OpenApiMaterialColor {
  id: number;
  materialCode: string;
  factoryMaterialId?: number | null;
  colors?: Array<{ id: number; colorCode: string; factoryColorId?: number | null }>;
}

/** token 失效的特征，命中就立即中止整次同步 */
const AUTH_FAIL_PATTERN = /登录|登陆|token|未授权|无权限|认证|401|403/i;

/**
 * 全量同步「材质 → 型号」。
 * 两步：OpenAPI 拉材质拿 factoryMaterialId/factoryColorId → fgapp modelsV3 按材质拉型号。
 */
export async function syncMaterialModels(opts?: {
  token?: string;
  tenantId?: string;
  factoryTenantId?: string;
}): Promise<MaterialModelSyncResult> {
  const apiKey = await getFangguoApiKey();
  if (!apiKey) throw new Error("方果开放平台 API KEY 未配置，请先在「方果平台 API KEY」中保存");

  const explicitToken = opts?.token?.trim();
  const token = explicitToken || (await getConfig(CFG_TOKEN))?.trim();
  if (!token) throw new Error("未配置方果后台登录 token，请先填写后同步");

  const tenantId = opts?.tenantId?.trim() || (await getConfig(CFG_TENANT)) || DEFAULT_TENANT_ID;
  const factoryTenantId =
    opts?.factoryTenantId?.trim() || (await getConfig(CFG_FACTORY)) || DEFAULT_FACTORY_TENANT_ID;

  // 1. 材质 + 颜色 + factoryMaterialId
  const mResp = await fetch(
    `${OPENAPI_BASE}/basic/materialColors/v1?factoryId=${encodeURIComponent(factoryTenantId)}`,
    {
      headers: { Authorization: `Bearer ${apiKey}`, accept: "application/json" },
      cache: "no-store",
    }
  );
  if (!mResp.ok) throw new Error(`拉取材质列表失败：HTTP ${mResp.status}`);
  const mJson = (await mResp.json()) as {
    code?: number;
    msg?: string;
    data?: OpenApiMaterialColor[];
  };
  if (mJson.code !== 0 && mJson.code !== undefined) {
    throw new Error(`拉取材质列表失败：${mJson.msg ?? "未知错误"}`);
  }
  const materials = mJson.data ?? [];
  if (materials.length === 0) throw new Error("材质列表为空，请检查工厂租户 ID 是否正确");

  // 2. 逐材质拉型号（并发 SYNC_CONCURRENCY）
  const models: Record<string, string[]> = {};
  const failed: string[] = [];
  let cursor = 0;
  let authError: string | null = null;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= materials.length) return;
      const m = materials[i];
      const code = (m.materialCode ?? "").trim();
      if (!code) continue;

      const fmid = m.factoryMaterialId;
      if (fmid == null) {
        failed.push(code);
        continue;
      }

      const collected = new Set<string>();
      let anyOk = false;
      for (const c of m.colors ?? []) {
        if (authError) break;
        const body = {
          factoryTenantId: Number(factoryTenantId),
          materialCode: "",
          materialId: m.id,
          factoryMaterialId: fmid,
          colorCode: "",
          colorId: c.id,
          factoryColorId: c.factoryColorId ?? null,
          pageNo: 1,
          modelCode: "",
          pageSize: 300,
          shopTenantId: "",
        };
        try {
          const r = await fetch(`${FGAPP_BASE}/warehouse/shop/encode/combobox/modelsV3`, {
            method: "POST",
            headers: {
              accept: "application/json, text/plain, */*",
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
              "tenant-id": tenantId,
              "fg-release": "stable",
              "from-client": "0",
              origin: "https://fangguo.com",
              referer: "https://fangguo.com/business/order",
              "x-timezone-offset": "Asia/Shanghai",
            },
            body: JSON.stringify(body),
            cache: "no-store",
          });
          const j = (await r.json()) as {
            code?: number;
            msg?: string;
            data?: { models?: { list?: Array<{ code?: string }> } };
          };
          if (j.code === 0) {
            anyOk = true;
            for (const item of j.data?.models?.list ?? []) {
              const v = (item?.code ?? "").trim();
              if (v) collected.add(v);
            }
          } else {
            const msg = j.msg ?? "";
            if (r.status === 401 || r.status === 403 || AUTH_FAIL_PATTERN.test(msg)) {
              authError = msg || `HTTP ${r.status}`;
            }
          }
        } catch {
          // 单个颜色失败不影响整体，记为未取到
        }
      }

      if (anyOk) models[code] = [...collected].sort(naturalCompare);
      else if (!authError) failed.push(code);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(SYNC_CONCURRENCY, materials.length) }, () => worker())
  );

  if (authError) {
    throw new Error(`方果后台 token 无效或已过期（${authError}），请重新登录方果后台复制最新 token`);
  }
  if (Object.keys(models).length === 0) {
    throw new Error("同步结果为空，未取到任何材质型号，请检查 token 与工厂租户 ID");
  }

  // 3. 落库 + 失效缓存
  const syncedAt = new Date().toISOString();
  await setConfig(
    CFG_SNAPSHOT,
    JSON.stringify({ syncedAt, models }),
    "方果材质型号快照（后台同步生成）"
  );
  if (explicitToken) await setFgappToken(explicitToken);
  g.__fgMaterialModelCache = undefined;

  const distinct = new Set<string>();
  for (const list of Object.values(models)) for (const v of list) distinct.add(v);

  return {
    syncedAt,
    materialCount: Object.keys(models).length,
    modelCount: distinct.size,
    failedMaterials: failed,
  };
}
