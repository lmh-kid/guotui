import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-utils";
import {
  fetchFangguoOrderDetail,
  fetchFangguoMaterialColors,
  getCachedFactoryModelPicOptions,
  getGoodsSnByOriginIds,
  warmFactoryModelPicOptions,
  saveFangguoProduct,
  isVoidedOrder,
  FangguoApiError,
  type FangguoMaterialColor,
  type SaveProductItemInput,
} from "@/lib/fangguo";
import { getUserShopNames } from "@/lib/push-billing";
import { refreshLiveOrder } from "@/lib/fangguo-live";
import { mergeModelOptions } from "@/lib/fg-model-library";
import { mergeMaterialModelMap, materialModelsUnion } from "@/lib/fg-material-models";
import { getMaterialModelMap } from "@/lib/fg-material-sync";

/**
 * 修改订单商家编码（材质-颜色-型号-图号 四要素）
 * 路由参数 id = 方果平台订单号 tid
 *
 * GET  : 返回订单商品明细（含现有编码）+ 可选项（材质/颜色、型号、图号）
 * POST : 保存修改（POST /order/saveProduct 透传），成功后刷新实时缓存
 *
 * 仅「待整理 / 已反审 / 待推送」（dfStatus 0/2/1）且未作废、未发货的订单可改码
 */

interface EditableItem {
  id: string;
  oid: string;
  sysOid: string;
  num: number;
  title: string;
  spec: string | null;
  image: string | null;
  currentSku: string | null; // 现有商家编码（如 90克磨毛布被套三件套-混合色-220X230-28810029）
  skuNo: string | null; // SKU 货号（原商家编码，如 2816041310048-ln1）
  goodsNo: string | null; // 货号（商品维度，来自商品库 productSn，如 2816041110005-cd）
  materialCode: string | null;
  colorCode: string | null;
  modelCode: string | null;
  pictureCode: string | null;
}

/** 校验登录 + 店铺归属 + 订单可改码状态，返回 detail 或错误响应 */
async function validateEditableOrder(
  token: string | null,
  tid: string
): Promise<
  | { ok: true; detail: Awaited<ReturnType<typeof fetchFangguoOrderDetail>> }
  | { ok: false; response: NextResponse }
> {
  const { user, error: authError } = await getCurrentUser(token);
  if (authError || !user) {
    return { ok: false, response: NextResponse.json({ error: authError || "认证失败" }, { status: 401 }) };
  }

  const shopNames = await getUserShopNames(user.id);
  if (shopNames.length === 0) {
    return { ok: false, response: NextResponse.json({ error: "您暂未分配店铺，请联系管理员" }, { status: 403 }) };
  }

  let detail: Awaited<ReturnType<typeof fetchFangguoOrderDetail>>;
  try {
    detail = await fetchFangguoOrderDetail(tid);
  } catch (e) {
    const msg = e instanceof FangguoApiError ? e.message : "订单查询失败";
    return { ok: false, response: NextResponse.json({ error: msg }, { status: 502 }) };
  }

  if (!shopNames.includes(detail.storeName ?? "")) {
    return { ok: false, response: NextResponse.json({ error: "订单不存在或不属于您的店铺" }, { status: 404 }) };
  }

  if (isVoidedOrder(detail)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `订单已作废（平台状态「${detail.outerOrderStatusDesc || "交易关闭"}」），无法修改` },
        { status: 400 }
      ),
    };
  }

  if (detail.deliverTime) {
    return { ok: false, response: NextResponse.json({ error: "订单已发货，无法修改商家编码" }, { status: 400 }) };
  }

  if (![0, 1, 2].includes(detail.dfStatus)) {
    const statusText: Record<number, string> = {
      3: "工厂待审（已推送）",
      4: "生产中",
      5: "已打包",
    };
    return {
      ok: false,
      response: NextResponse.json(
        { error: `订单状态为「${statusText[detail.dfStatus] ?? detail.dfStatus}」，仅待整理/待推送状态可修改商家编码与数量（已推单、生产中、已打包、已发货均不可改）` },
        { status: 400 }
      ),
    };
  }

  return { ok: true, detail };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: tid } = await params;
  const result = await validateEditableOrder(req.headers.get("x-session"), tid);
  if (!result.ok) return result.response;
  const detail = result.detail;

  try {
    const factoryId = detail.factoryId;

    // 型号/图号选项：后台异步预热（商品库聚合耗时数十秒，绝不阻塞本次请求）
    warmFactoryModelPicOptions();

    // 材质+颜色：工厂维度实时拉取（10min 缓存，单次请求快）
    let materials: FangguoMaterialColor[] = [];
    let models: string[] = [];
    let pics: string[] = [];
    let modelsByMaterial: Record<string, string[]> = {};
    let optionsReady = true;
    if (factoryId != null) {
      const [materialList, goodsOptions, materialModels] = await Promise.all([
        fetchFangguoMaterialColors(factoryId).catch(() => [] as FangguoMaterialColor[]),
        Promise.resolve(getCachedFactoryModelPicOptions()),
        // 材质→型号：后台同步到数据库的结果优先，没有则用代码内置快照（10 分钟内存缓存）
        getMaterialModelMap().catch(() => ({}) as Record<string, string[]>),
      ]);
      materials = materialList;
      const allMaterialModels = materialModelsUnion(materialModels);
      const opts = goodsOptions.get(factoryId);
      if (opts) {
        // 型号 = 方果材质级快照（每个材质只出它启用的型号）∪ 商品库聚合补漏
        models = mergeModelOptions(opts.models, allMaterialModels);
        pics = opts.pics;
        modelsByMaterial = mergeMaterialModelMap(materialModels, opts.modelsByMaterial);
      } else {
        optionsReady = false; // 首次访问商品库聚合尚未完成，图号先手填（型号仍由方果材质快照提供）
        models = mergeModelOptions(allMaterialModels);
        modelsByMaterial = mergeMaterialModelMap(materialModels, null);
      }
    }

    // 商品货号映射：平台商品 ID → 商品库 productSn（聚合缓存可能未就绪，查不到则不展示）
    const snMap = getGoodsSnByOriginIds((detail.orderItems ?? []).map((it) => it.originalGoodsId));

    const items: EditableItem[] = (detail.orderItems ?? []).map((it) => ({
      id: it.id,
      oid: it.oid,
      sysOid: it.sysOid,
      num: it.num,
      title: it.title,
      spec: it.skuPropertiesName ?? null,
      image: it.merchandisePicPath || null,
      currentSku: it.shopMappingSku || null,
      skuNo: it.outerIid || null,
      goodsNo: (it.originalGoodsId && snMap[String(it.originalGoodsId)]) || null,
      materialCode: it.materialCode ?? null,
      colorCode: it.colorCode ?? null,
      modelCode: it.modelCode ?? null,
      pictureCode: it.pictureCode ?? null,
    }));

    return NextResponse.json({
      order: {
        tid: detail.tid,
        sysTid: detail.sysTid,
        storeName: detail.storeName,
        factoryId: detail.factoryId,
        dfStatus: detail.dfStatus,
      },
      items,
      options: { materials, models, pics, modelsByMaterial },
      optionsReady,
    });
  } catch (err: unknown) {
    if (err instanceof FangguoApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    const message = err instanceof Error ? err.message : "加载编码选项失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: tid } = await params;

  let body: { items?: Array<{ id?: string; num?: number; materialCode?: string; colorCode?: string; modelCode?: string; pictureCode?: string }> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "请求体格式错误" }, { status: 400 });
  }

  const clientItems = Array.isArray(body.items) ? body.items : [];
  if (clientItems.length === 0) {
    return NextResponse.json({ error: "缺少商品编码数据" }, { status: 400 });
  }

  const result = await validateEditableOrder(req.headers.get("x-session"), tid);
  if (!result.ok) return result.response;
  const detail = result.detail;

  // 以服务端 detail 的商品清单为准（id/oid/sysOid 不信任客户端），逐项匹配用户提交的四要素
  const detailItems = detail.orderItems ?? [];
  const byClient = new Map(clientItems.map((c) => [String(c.id ?? ""), c]));

  const missing = detailItems.filter((it) => !byClient.has(it.id));
  if (missing.length > 0) {
    return NextResponse.json(
      { error: `有 ${missing.length} 个商品未填写编码，请为订单内全部商品选择「材质/颜色/型号/图号」` },
      { status: 400 }
    );
  }

  const saveItems = [];
  for (const it of detailItems) {
    const c = byClient.get(it.id);
    const materialCode = String(c?.materialCode ?? "").trim();
    const colorCode = String(c?.colorCode ?? "").trim();
    const modelCode = String(c?.modelCode ?? "").trim();
    const pictureCode = String(c?.pictureCode ?? "").trim();

    // 数量：客户端可调整（1-999 整数），未传则沿用订单原数量
    const itemNum = c?.num === undefined || c?.num === null ? it.num : Number(c.num);
    if (!Number.isInteger(itemNum) || itemNum < 1 || itemNum > 999) {
      return NextResponse.json(
        { error: `商品「${(it.title || it.id).slice(0, 20)}…」数量无效（需为 1-999 的整数）` },
        { status: 400 }
      );
    }

    const missingFields: string[] = [];
    if (!materialCode) missingFields.push("材质");
    if (!colorCode) missingFields.push("颜色");
    if (!modelCode) missingFields.push("型号");
    if (!pictureCode) missingFields.push("图号");
    if (missingFields.length > 0) {
      return NextResponse.json(
        { error: `商品「${(it.title || it.id).slice(0, 20)}…」缺少: ${missingFields.join("/")}` },
        { status: 400 }
      );
    }

    saveItems.push({
      id: it.id,
      oid: it.oid,
      sysOid: it.sysOid,
      num: itemNum, // 数量以客户端为准（已校验 1-999），其余字段仍以服务端 detail 为准
      materialCode,
      colorCode,
      modelCode,
      pictureCode,
      // 图片字段原值回传：saveProduct 是「商品/图片」全量保存接口，
      // 不回传可能清空订单原有图片；原值透传保证改码不动图。
      // diyList 过滤 effectUrl 为空的占位项（picName=默认），方果校验「效果图effectUrl不能为空」会拒绝原值回传
      additionalImg: it.additionalImg ?? undefined,
      diyList: (() => {
        const valid = (it.diyList ?? [])
          .filter((d) => !!d.effectUrl)
          .map((d) => ({
            effectUrl: d.effectUrl as string,
            sort: d.sort ?? 0,
            workUrl: d.workUrl ?? "",
          }));
        return valid.length > 0 ? valid : undefined;
      })(),
    });
  }

  try {
    await saveFangguoProduct({
      sysTid: detail.sysTid,
      factoryId: detail.factoryId,
      orderItems: saveItems,
    });
  } catch (e) {
    const msg = e instanceof FangguoApiError ? e.message : "方果保存接口调用失败";
    return NextResponse.json({ error: `修改商家编码失败: ${msg}` }, { status: 502 });
  }

  // 刷新实时缓存，列表立即反映新编码/新状态
  const fresh = await refreshLiveOrder(tid);

  return NextResponse.json({
    success: true,
    message: "商家编码已保存",
    order: fresh,
  });
}
