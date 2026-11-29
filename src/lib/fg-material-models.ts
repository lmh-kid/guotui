import rawMaterialModels from "@/data/fg-material-models.json";

/**
 * 方果「材质 → 该材质可用型号」精确快照。
 *
 * 数据来源（两步拼装，均为方果权威数据）：
 *  1. OpenAPI `GET /fgapp/openapi/basic/materialColors/v1?factoryId=3012383`
 *     取每个材质的 `id` / `factoryMaterialId`，以及颜色 `id` / `factoryColorId`。
 *  2. fgapp `POST /fgapp/warehouse/shop/encode/combobox/modelsV3`
 *     按 `factoryMaterialId` + `factoryColorId` 取该材质该颜色下启用的型号。
 *
 * ⚠️ 实测结论：modelsV3 只按 `factoryMaterialId` 过滤，`materialId` 与 `materialCode`
 *    传任何值都不影响结果；`factoryMaterialId` 缺失或为 null 会报「缺少商家或工厂id」。
 *    所以材质与型号的绑定关系必须走 factoryMaterialId，不能靠 materialId 猜。
 *
 * 抓取时间：2026-11-29。120 个材质全部命中、0 失败，去重后共 82 个型号。
 * 刷新方式：`scripts/refresh-fg-material-models.ps1`（需方果网页后台登录 token）。
 */
export const FG_MATERIAL_MODELS: Readonly<Record<string, readonly string[]>> =
  rawMaterialModels as Record<string, string[]>;

/** 该材质在方果启用的型号；材质未收录时返回 null（调用方自行兜底） */
export function modelsForMaterial(
  materialCode: string | null | undefined
): readonly string[] | null {
  if (!materialCode) return null;
  const hit = FG_MATERIAL_MODELS[materialCode];
  return hit && hit.length > 0 ? hit : null;
}

/** 所有材质型号的并集，自然排序，用于未选材质时的全量候选 */
export const ALL_MATERIAL_MODELS: readonly string[] = materialModelsUnion(FG_MATERIAL_MODELS);

/** 给定「材质→型号」映射，取全部型号并集（自然排序） */
export function materialModelsUnion(
  map: Readonly<Record<string, readonly string[]>> | null | undefined
): string[] {
  const set = new Set<string>();
  for (const list of Object.values(map ?? {})) {
    for (const m of list) {
      const v = (m ?? "").trim();
      if (v) set.add(v);
    }
  }
  return [...set].sort(naturalCompare);
}

/**
 * 合并「材质→型号」映射：快照（后台同步结果）优先，商品库聚合只补快照缺失的部分。
 * 同一材质下，快照型号在前，聚合中快照没有的型号追加在后。
 */
export function mergeMaterialModelMap(
  snapshot: Readonly<Record<string, readonly string[]>> | null | undefined,
  aggregated: Record<string, string[]> | null | undefined
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const keys = new Set<string>([
    ...Object.keys(snapshot ?? {}),
    ...Object.keys(aggregated ?? {}),
  ]);
  for (const key of keys) {
    const base = snapshot?.[key] ?? [];
    const extra = aggregated?.[key] ?? [];
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const m of [...base, ...extra]) {
      const v = (m ?? "").trim();
      if (!v || seen.has(v)) continue;
      seen.add(v);
      merged.push(v);
    }
    if (merged.length > 0) out[key] = merged;
  }
  return out;
}

/** 自然排序：先按开头的数字比大小，再按字符串兜底（90X200 < 100X200） */
export function naturalCompare(a: string, b: string): number {
  const na = /^(\d+)/.exec(a)?.[1];
  const nb = /^(\d+)/.exec(b)?.[1];
  if (na && nb) {
    const d = Number(na) - Number(nb);
    if (d !== 0) return d;
  } else if (na) {
    return -1;
  } else if (nb) {
    return 1;
  }
  return a.localeCompare(b);
}
