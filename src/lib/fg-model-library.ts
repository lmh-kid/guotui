import fgModelLibrary from "@/data/fg-model-library.json";
import { naturalCompare } from "@/lib/fg-material-models";

/**
 * 方果「型号库」全量快照。
 * 来源：POST https://fangguo.com/fgapp/warehouse/shop/encode/combobox/models
 *      body { factoryTenantId, pageNo:1, pageSize:3000 }
 * 抓取时间：2026-11-29，共 112 条（方果网页后台登录态接口，非 OpenAPI）。
 *
 * 用途：最终兜底。材质级精确型号见 `fg-material-models.ts`（120 个材质全覆盖），
 * 这里只在「材质快照未收录该材质」或「聚合/快照都缺某型号」时补位。
 */
export const FG_MODEL_LIBRARY: readonly string[] = fgModelLibrary;

/**
 * 按顺序合并多组型号选项并去重，最后追加方果型号库兜底。
 * 靠前的列表优先级更高（历史高频组合 → 材质精确快照 → 型号库全量）。
 */
export function mergeModelOptions(
  ...lists: Array<readonly string[] | null | undefined>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined) => {
    const v = (raw ?? "").trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  for (const list of lists) {
    for (const raw of list ?? []) push(raw);
  }
  for (const raw of FG_MODEL_LIBRARY) push(raw);
  return out.sort(naturalCompare);
}
