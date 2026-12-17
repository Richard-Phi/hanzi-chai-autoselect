/**
 * 智能选根的**退火搜索**（借鉴 anneal.h / score.h 的搜索策略，挂在现有核心上）。
 *
 * 与 搜索() 的贪心不同：
 *  - 每步不是把所有动作枚举完取最优，而是像 anneal.h 的 chainStep 一样**采样**若干个邻域动作，
 *    先按玻尔兹曼权重 exp(-(E-Emin)/T) 在样本里抽一个，再按 Metropolis 判据决定接不接受；
 *  - 温度 T 从 T0 几何降到 Tmin，高温时接受变差的动作以跳出局部最优；
 *  - 全程保留历史最优解，跑完（或手动停止）回到历史最优，保证结果不劣于起点。
 *
 * 动作（每步按权重随机抽一个）：换1根 = 删一根 + 加一根（等量交换）、加一根、减一根。
 * 评估直接复用核心的 评变体 + 根数罚分（增量重拆分与评分口径与贪心完全一致）。
 * 预置归并 / 相似归并 / 加根数 / 减根数 / 重建加根池这些贪心专属参数在退火模式下不生效。
 */
import { 笔画 } from "hanzi-chai";
import { 按分隔拆分 } from "./分隔";
import { 变体mapping as 构建变体mapping, 根身份集 } from "./变体mapping";
import {
  解析手动指定,
  取手动指定白名单,
  字形同形键,
  部件同形,
  是特殊字根,
  选根字形,
  根优先度,
  根数,
  type 智能选根核心,
  type 搜索参数,
  type 搜索回调,
  type 搜索结果,
  type 轮结果,
} from "./智能选根核心";

export interface 退火参数 extends 搜索参数 {
  /** 开退火模式（缺省由 worker 按此字段分流） */
  退火?: boolean;
  /** 退火步数（缺省 60，对应 anneal.h 的 steps） */
  退火步数?: number;
  /** 每步采样多少个邻域动作（缺省 8，对应 anneal.h 的 samples） */
  退火采样数?: number;
  /** 初始温度（缺省 3000，对应 anneal.h 的 T0） */
  初始温度?: number;
  /** 终止温度（缺省 20，对应 anneal.h 的 Tmin） */
  终止温度?: number;
  /** 随机种子（缺省 1，同种子可复现） */
  退火种子?: number;
}

/** 简单可复现随机数（mulberry32） */
function 建随机数(种子: number) {
  let a = (种子 >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const 取整 = (v: number) => Math.round(v * 100) / 100;

export function 退火搜索(
  核心: 智能选根核心,
  起始mapping: Record<string, any>,
  原始参数: 退火参数,
  cb: 搜索回调 = {},
): 搜索结果 {
  const 参数 = 原始参数;
  const 占位 =
    参数.占位安排 ||
    (核心.配置0.form.alphabet?.[0] ?? "a").repeat(
      核心.配置0.form.mapping_type ?? 2,
    );
  // 候选安排：与 搜索() 同一口径（默认码永远参与）
  const 占位候选 = (() => {
    const 原始 = 参数.占位安排候选;
    const 列 = (typeof 原始 === "string" ? 按分隔拆分(原始) : (原始 ?? []))
      .map((s) => (typeof s === "string" ? s.trim() : ""))
      .filter(Boolean);
    return [...new Set([占位, ...列])];
  })();

  // 保护根 = 用户指定 + 动态笔画根（名称映射中身份为笔画的根）
  const 笔画根集 = new Set<string>();
  for (const [名, e] of 核心.名称映射 as Map<string, any>)
    if (e instanceof 笔画) 笔画根集.add(名);
  const 保护 = new Set([...(参数.保护根 ?? []), ...笔画根集]);

  const 编译正则 = (文本: string | undefined, 名: string) => {
    const t = (文本 ?? "").trim();
    if (!t) return null;
    try {
      return new RegExp(t, "u");
    } catch {
      throw new Error(`${名}「${t}」不是有效正则`);
    }
  };
  const 加根正则 = 编译正则(参数.加根范围, "加根范围");
  const 减根正则 = 编译正则(参数.减根范围, "减根范围");
  const 允许加根 = 参数.允许加根 !== false;
  const 允许减根 = 参数.允许减根 !== false;

  const 步数 = Math.max(1, Math.floor(参数.退火步数 ?? 60));
  const 采样数 = Math.max(1, Math.floor(参数.退火采样数 ?? 8));
  const 原始T0 = Number.isFinite(参数.初始温度) ? Number(参数.初始温度) : 3000;
  const 原始Tmin = Number.isFinite(参数.终止温度)
    ? Number(参数.终止温度)
    : 20;
  const T0 = Math.max(1e-6, 原始T0);
  const Tmin = Math.max(1e-6, 原始Tmin);
  const rng = 建随机数(参数.退火种子 ?? 1);
  const 取随机整数 = (n: number) => Math.floor(rng() * n);

  // ---------- 候选池 ----------
  const 规则列表 =
    参数.字根表列表 ?? [
      { 类型: "字频范围" as const, 起: 1, 止: 参数.高频字数 ?? 200 },
    ];
  const 白名单 = 取手动指定白名单(规则列表);
  核心.设置强制独立根(白名单);

  // 基态先设好：重码组挖掘规则依赖基态词序列
  核心.设置基态(起始mapping);
  const 起点评估 = 核心.评变体(起始mapping);
  const 起点分 =
    ("失败" in 起点评估 ? 0 : 起点评估.总分) +
    核心.根数罚分(起始mapping);

  const 手动指定问题: string[] = [];
  const 各规则候选: { 规则: (typeof 规则列表)[number]; 名单: string[] }[] = [];
  const 已报挖掘 = new Set<string>();
  for (const 规则 of 规则列表) {
    if (规则.类型 === "重码组挖掘") {
      const 完整 = 核心.重码组挖掘(
        参数.表列表,
        {
          应停止: () => cb.应停止?.() ?? false,
          on阶段: (文本) => cb.on阶段?.(文本),
        },
        规则.允许复合体 !== false,
      );
      const 模式 = 规则.允许复合体 !== false ? "复" : "叶";
      if (!已报挖掘.has(`组:${模式}`)) {
        已报挖掘.add(`组:${模式}`);
        cb.on组挖掘结果?.(`${各规则候选.length}:${模式}`, 完整);
      }
      各规则候选.push({ 规则, 名单: 完整.根.map((x) => x.名) });
    } else if (规则.类型 === "字频范围") {
      const 名单: string[] = [];
      const 按频 = [...核心.频率表.entries()]
        .filter(([w]) => [...w].length === 1)
        .sort((a, b) => b[1] - a[1]);
      for (const [w] of 按频) {
        if (!核心.字库.校验字符(w)?.final_glyphs.length) continue;
        名单.push(w);
      }
      各规则候选.push({ 规则, 名单 });
    } else if (规则.类型 === "字内部件") {
      const 候选 = 核心.挖掘切片候选(
        {
          on进度: (已完成: number, 总数: number) =>
            cb.on阶段?.(`字内部件扫描 ${已完成}/${总数} 位置……`),
          应停止: () => cb.应停止?.() ?? false,
        },
        规则.允许复合体 !== false,
      );
      const 模式 = 规则.允许复合体 !== false ? "复" : "叶";
      if (!已报挖掘.has(`挖:${模式}`)) {
        已报挖掘.add(`挖:${模式}`);
        cb.on挖掘结果?.(模式, 候选);
      }
      各规则候选.push({ 规则, 名单: 候选.map((c) => c.名) });
    } else {
      const 名单: string[] = [];
      for (const w of 解析手动指定(规则.字根)) {
        const 字符对象 = 核心.字符对象映射.get(w);
        if (
          !字符对象 ||
          核心.字库.查询字符的字形(字符对象)?.length === 0
        ) {
          if (!核心.名称映射.has(w)) {
            手动指定问题.push(w);
            continue;
          }
        }
        名单.push(w);
      }
      各规则候选.push({ 规则, 名单 });
    }
  }
  if (手动指定问题.length)
    cb.on手动指定问题?.(
      `手动指定失败：${手动指定问题.join("，")}（不是字库中的合法元素）`,
    );

  // 同形去重（与 搜索() 建池同一套判据：字形同形键 快筛 + 部件同形 定案）
  const 名到字形 = new Map<string, any>();
  for (const { 字符, 字形列表 } of 选根字形(核心.字库)) {
    const n = 字符.获取名称();
    if (!名到字形.has(n)) 名到字形.set(n, 字形列表?.[0]);
  }
  const 退化器 = 核心.退化器;
  const 豁免 = (名: string) =>
    是特殊字根(名到字形.get(名)) || 白名单.has(名);
  const 起始根名 = new Set(Object.keys(起始mapping));
  const 已有按签名 = new Map<string, { 名: string; 字形: any }[]>();
  for (const 名 of 起始根名) {
    const 字形 = 名到字形.get(名);
    const 签名 = 字形同形键(字形);
    if (!签名 || 豁免(名)) continue;
    const e = 已有按签名.get(签名);
    if (e) e.push({ 名, 字形 });
    else 已有按签名.set(签名, [{ 名, 字形 }]);
  }
  const 稳定可入池 = (w: string) => {
    if (保护.has(w)) return false;
    if (加根正则 && !加根正则.test(w)) return false;
    if (豁免(w)) return true;
    const 字形 = 名到字形.get(w);
    const 签名 = 字形同形键(字形);
    if (!签名) return true;
    const 同签名已有 = 已有按签名.get(签名);
    if (!同签名已有) return true;
    return !同签名已有.some((x) => 部件同形(x.字形, 字形, 退化器));
  };

  const 池: string[] = [];
  if (允许加根) {
    for (const { 规则, 名单 } of 各规则候选) {
      const 起 =
        规则.类型 === "重码组挖掘"
          ? Math.max(1, Math.floor(规则.根起 ?? 1))
          : 规则.类型 === "手动指定"
            ? 1
            : Math.max(1, Math.floor(规则.起 ?? 1));
      const 数 =
        规则.类型 === "手动指定"
          ? Number.POSITIVE_INFINITY
          : Math.max(
              0,
              Math.max(
                起,
                Math.floor(
                  (规则.类型 === "重码组挖掘" ? 规则.根止 : 规则.止) ??
                    Number.MAX_SAFE_INTEGER,
                ),
              ) -
                起 +
                1,
            );
      let 计 = 0;
      for (let i = 起 - 1; i < 名单.length && 计 < 数; i++) {
        const 名 = 名单[i]!;
        if (起始根名.has(名)) continue; // 已在方案的根单独放进「可加回」集合，不占规则名额
        if (!稳定可入池(名)) continue;
        if (!池.includes(名)) 池.push(名);
        计++;
      }
    }
    // 池内同形去重（代表按 根优先度 选）
    if (池.length > 1) {
      const 码点 = (名: string) => (名.length === 1 ? 名.codePointAt(0)! : 0x10ffff);
      const 按优先 = [...池].sort(
        (a, b) =>
          根优先度(a, 核心.频率表) - 根优先度(b, 核心.频率表) ||
          (核心.频率表.get(b) ?? -1) - (核心.频率表.get(a) ?? -1) ||
          码点(a) - 码点(b),
      );
      const 保留 = new Set<string>();
      const 代表按签名 = new Map<string, { 名: string; 字形: any }[]>();
      for (const 名 of 按优先) {
        const 字形 = 名到字形.get(名);
        const 签名 = 字形同形键(字形);
        if (!签名 || 豁免(名)) {
          保留.add(名);
          continue;
        }
        const 同类 = 代表按签名.get(签名) ?? [];
        if (同类.some((r) => 部件同形(r.字形, 字形, 退化器))) continue;
        同类.push({ 名, 字形 });
        代表按签名.set(签名, 同类);
        保留.add(名);
      }
      for (let i = 池.length - 1; i >= 0; i--)
        if (!保留.has(池[i]!)) 池.splice(i, 1);
    }
  }
  if (允许加根 && 池.length === 0 && (参数.字根表列表 ?? []).length === 0)
    cb.on可加根为空?.(
      "还没有配置候选字根，退火只能减根。在「候选字根」里添加一条规则后再重新开始。",
    );
  else if (允许加根 && 池.length === 0)
    cb.on可加根为空?.(
      "字根表挖到的候选都已在方案里，或被保护根、同形、加根范围挡掉，退火只能减根。",
    );

  // 可加回集合 = 新候选 + 起点方案的根（被删的原有根可以再加回来，恢复原安排）
  const 可加名集 = [...new Set([...池, ...起始根名])].filter(
    (r) => !保护.has(r) && (!加根正则 || 加根正则.test(r) || 起始根名.has(r)),
  );
  const 起始根值 = (r: string) => 起始mapping[r];

  // ---------- 退火主循环 ----------
  let mapping: Record<string, any> = { ...起始mapping };
  let 当前分 = 起点分;
  let 已发映射: Record<string, any> = { ...起始mapping };
  const 取变更 = (): NonNullable<轮结果["变更"]> => {
    const 设: Record<string, any> = {};
    const 删: string[] = [];
    for (const k of Object.keys(mapping))
      if (mapping[k] !== 已发映射[k]) 设[k] = mapping[k];
    for (const k of Object.keys(已发映射)) if (!(k in mapping)) 删.push(k);
    已发映射 = { ...mapping };
    return { 设, 删 };
  };

  const 轮日志: 轮结果[] = [];
  let best分 = 起点分;
  let bestmapping: Record<string, any> = { ...起始mapping };
  let best步 = 0;
  /** 当前状态是否已经偏离历史最优（接受过非最优的移动）——决定收尾要不要回退 */
  let 偏离最优 = false;
  let 已停止 = false;
  let 已记录轮数 = 0;
  const 发出轮 = (r: 轮结果) => {
    轮日志.push(r);
    cb.on轮?.(r);
  };
  const 评分 = (m: Record<string, any>): number | null => {
    try {
      const r = 核心.评变体(m);
      if ("失败" in r) return null;
      const 罚 = 核心.根数罚分(m);
      const 总 = r.总分 + 罚;
      return Number.isFinite(总) ? 总 : null;
    } catch {
      return null;
    }
  };
  const 抽码 = () => 占位候选[取随机整数(占位候选.length)] ?? 占位;

  cb.on阶段?.(`退火搜索：${步数} 步 × 每步采样 ${采样数} 个，T ${T0} → ${Tmin}……`);

  for (let 步 = 1; 步 <= 步数; 步++) {
    if (cb.应停止?.()) {
      已停止 = true;
      break;
    }
    const 进度 = 步数 <= 1 ? 1 : (步 - 1) / (步数 - 1);
    const T = T0 * Math.pow(Tmin / T0, 进度);
    const 前分 = 当前分;
    const 步开始 = Date.now();
    cb.on阶段?.(
      `退火 第 ${步}/${步数} 步，T=${T.toFixed(1)}，当前分 ${取整(当前分)}（历史最优 ${取整(best分)}）……`,
    );

    const 可删 =
      允许减根 && 根身份集(mapping).size > 0
        ? [...根身份集(mapping)].filter(
            (r) => !保护.has(r) && (!减根正则 || 减根正则.test(r)),
          )
        : [];
    const 可加 = 允许加根
      ? 可加名集.filter((r) => mapping[r] === undefined)
      : [];

    const 候选: { m: Record<string, any>; 描述: string; 分: number }[] = [];
    const 去重 = new Set<string>();
    const 尝试上限 = 采样数 * 6;
    for (let 尝试 = 0; 尝试 < 尝试上限 && 候选.length < 采样数; 尝试++) {
      if (cb.应停止?.()) {
        已停止 = true;
        break;
      }
      // 按权重抽算子：换1根 0.4 / 加1根 0.3 / 减1根 0.3
      const 权重换 = 可删.length && 可加.length ? 0.4 : 0;
      const 权重加 = 可加.length ? 0.3 : 0;
      const 权重减 = 可删.length ? 0.3 : 0;
      const 总权 = 权重换 + 权重加 + 权重减;
      if (总权 <= 0) break;
      let u = rng() * 总权;
      let op = "换";
      if (u < 权重换) op = "换";
      else if ((u -= 权重换) < 权重加) op = "加";
      else op = "减";

      let m: Record<string, any>;
      let 描述: string;
      if (op === "加") {
        const c = 可加[取随机整数(可加.length)]!;
        const 码 = c in 起始mapping ? 起始根值(c) : 抽码();
        m = 构建变体mapping(mapping, [c], [], 码);
        // 被删的原有根加回来时恢复它原来的安排，不降级成占位码
        if (c in 起始mapping) m[c] = 起始根值(c);
        描述 =
          typeof 码 === "string" && 码 !== 占位 ? `+${c}=${码}` : `+${c}`;
      } else if (op === "减") {
        const r = 可删[取随机整数(可删.length)]!;
        m = 构建变体mapping(mapping, [], [r], 占位);
        描述 = `-${r}`;
      } else {
        const r = 可删[取随机整数(可删.length)]!;
        const c = 可加[取随机整数(可加.length)]!;
        const 码 = c in 起始mapping ? 起始根值(c) : 抽码();
        m = 构建变体mapping(mapping, [c], [r], 码);
        if (c in 起始mapping) m[c] = 起始根值(c);
        描述 =
          typeof 码 === "string" && 码 !== 占位
            ? `-${r} +${c}=${码}`
            : `-${r} +${c}`;
      }
      if (去重.has(描述)) continue;
      去重.add(描述);
      const 分 = 评分(m);
      if (分 === null) continue; // 拆不开 / 非法安排：这个邻域直接丢弃
      候选.push({ m, 描述, 分 });
    }

    if (候选.length === 0) {
      if (!已停止)
        cb.on阶段?.(`退火第 ${步} 步：没有可用动作（候选池为空或全部动作都拆不开），提前结束`);
      break;
    }

    // 玻尔兹曼加权在样本里抽一个（相对样本最小值，避免指数溢出）
    let 最小分 = 候选[0]!.分;
    for (const x of 候选) if (x.分 < 最小分) 最小分 = x.分;
    const 权 = 候选.map((x) => Math.exp(-(x.分 - 最小分) / Math.max(T, 1e-9)));
    const 权和 = 权.reduce((a, b) => a + b, 0);
    let 抽 = rng() * 权和;
    let 入选 = 候选[候选.length - 1]!;
    for (let i = 0; i < 候选.length; i++) {
      抽 -= 权[i]!;
      if (抽 <= 0) {
        入选 = 候选[i]!;
        break;
      }
    }
    // Metropolis 接受
    const 接受 =
      入选.分 <= 当前分 ||
      rng() < Math.exp(-(入选.分 - 当前分) / Math.max(T, 1e-9));

    if (接受) {
      mapping = 入选.m;
      当前分 = 入选.分;
      核心.设置基态(mapping);
      if (当前分 < best分 - 1e-9) {
        best分 = 当前分;
        bestmapping = { ...mapping };
        best步 = 步;
        偏离最优 = false;
      } else {
        偏离最优 = true;
      }
    }

    const 轮r: 轮结果 = {
      轮: 步,
      动作: `${接受 ? "接受" : "未接受"}：${入选.描述}（T=${T.toFixed(1)}，采 ${候选.length}）`,
      分数: 取整(当前分),
      前分: 取整(前分),
      变化: 取整(当前分 - 前分),
      根数: 根数(mapping),
      动作数: 候选.length,
      耗时: (Date.now() - 步开始) / 1000,
      变更: 取变更(),
    };
    已记录轮数 = 步;
    发出轮(轮r);
  }

  // 回到历史最优（保证结果不劣于起点）
  if (偏离最优) {
    const 前分 = 当前分;
    mapping = { ...bestmapping };
    当前分 = best分;
    try {
      核心.设置基态(mapping);
    } catch {
      // 理论上不会失败（bestmapping 是评估过的合法状态）
    }
    const 轮r: 轮结果 = {
      轮: 已记录轮数 + 1,
      动作: `结算：回到历史最优（第 ${best步} 步，${取整(best分)}）`,
      分数: 取整(当前分),
      前分: 取整(前分),
      变化: 取整(当前分 - 前分),
      根数: 根数(mapping),
      动作数: 0,
      耗时: 0,
      变更: 取变更(),
    };
    发出轮(轮r);
  }

  const 最终分 = Math.min(当前分, best分);
  return {
    mapping: { ...mapping },
    总分: 取整(最终分),
    轮日志,
    收敛: false,
    已停止,
    建议: null,
  };
}