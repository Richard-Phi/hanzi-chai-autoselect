/**
 * 智能选根的**退火搜索**（照 二分工具/选根/src/anneal.h 的算法移植，挂在现有核心上）。
 *
 * 两种算法：
 *  - 退火（多链协同退火）：链数 条链并行（JS 里按链顺序轮转），每步温度按
 *    T(step) = T0 × (Tmin/T0)^(step/steps) 几何下降；每条链做一次 chainStep：
 *    采样 samples 个邻域动作 → 玻尔兹曼加权抽一个 → Metropolis 接受；
 *    每「淘汰间隔」步把最弱的若干条链换成最强链的副本并换随机种子；
 *    支持「早停步数」。
 *  - 平行回火（PT）：副本数 = 链数，固定在几何温度阶梯 T0×(Tmin/T0)^(i/(R−1)) 上
 *    （0 最热）；每轮每个副本恒温走「交换间隔」步，轮间按 Earl & Deem 交替配对交换相邻副本，
 *    判据 min(1, exp[(1/T冷−1/T热)(E冷−E热)])；每「反馈结算」轮按实测交换率在 log 温度空间
 *    调阶梯（Katzgraber，两端固定）；不限轮数，直到被停止。
 *
 * 算子（与 anneal.h 对应，按权重抽）：换1根 / 换2根（各删 k 加 k，等量交换）、加1根、减1根。
 * 这里没有归并变量，所以 anneal.h 的「切一个归并根」算子不适用；固定目标根数也不硬约束，
 * 根数偏好沿用智能选根的「根数罚分 f(n)」。
 * 评估复用核心的 评变体 + 根数罚分，评分口径与贪心完全一致；全程记录全局历史最优，
 * 结束时回到历史最优，保证结果不劣于起点。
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
  /** 算法：缺省 "退火"（多链协同退火）；"平行回火" = PT */
  退火算法?: "退火" | "平行回火";
  /** 退火步数（缺省 60，对应 anneal.h 的 steps；PT 不用） */
  退火步数?: number;
  /** 每步采样多少个邻域动作（缺省 8，对应 anneal.h 的 samples） */
  退火采样数?: number;
  /** 初始温度（缺省 3000，对应 anneal.h 的 T0） */
  初始温度?: number;
  /** 终止温度（缺省 20，对应 anneal.h 的 Tmin） */
  终止温度?: number;
  /** 链数（缺省 4；对应 anneal.h 的 chains，PT 里就是副本数 R） */
  退火链数?: number;
  /** 每多少步淘汰一次弱链（缺省 10，0 = 不淘汰） */
  淘汰间隔?: number;
  /** 每次淘汰几条弱链（缺省 1） */
  淘汰链数?: number;
  /** PT：每轮每个副本走多少步（缺省 200，对应 ptSwapEvery） */
  交换间隔?: number;
  /** PT：每多少轮按交换率反馈调温（缺省 200，0 = 关，对应 ptStatsEvery） */
  反馈结算?: number;
  /** PT：交换判据缩放（缺省 1，对应 ptSwapK） */
  交换缩放?: number;
  /** 连续多少步全局最优不再下降就早停（缺省 0 = 不早停，仅退火） */
  早停步数?: number;
  /** 算子权重：换1根（缺省 0.9）/ 换2根（0.1）/ 加1根（0.2）/ 减1根（0.2） */
  换1权重?: number;
  换2权重?: number;
  加根权重?: number;
  减根权重?: number;
  /** 随机种子（缺省 1，同种子可复现） */
  退火种子?: number;
}

/** 可复现随机数（mulberry32） */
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

interface 链状态 {
  id: number;
  rng: () => number;
  mapping: Record<string, any>;
  score: number;
  best: number;
  bestMapping: Record<string, any>;
  best步: number;
}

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
  const 占位候选 = (() => {
    const 原始 = 参数.占位安排候选;
    const 列 = (typeof 原始 === "string" ? 按分隔拆分(原始) : (原始 ?? []))
      .map((s) => (typeof s === "string" ? s.trim() : ""))
      .filter(Boolean);
    return [...new Set([占位, ...列])];
  })();

  // 保护根 = 用户指定 + 动态笔画根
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

  const 算法: "退火" | "平行回火" =
    参数.退火算法 === "平行回火" ? "平行回火" : "退火";
  const 步数 = Math.max(1, Math.floor(参数.退火步数 ?? 60));
  const 采样数 = Math.max(1, Math.floor(参数.退火采样数 ?? 8));
  const 原始T0 = Number.isFinite(参数.初始温度) ? Number(参数.初始温度) : 3000;
  const 原始Tmin = Number.isFinite(参数.终止温度)
    ? Number(参数.终止温度)
    : 20;
  const T0 = Math.max(1e-6, 原始T0);
  const Tmin = Math.max(1e-6, 原始Tmin);
  const 链数 = Math.max(1, Math.floor(参数.退火链数 ?? 4));
  const 淘汰间隔 = Math.max(0, Math.floor(参数.淘汰间隔 ?? 10));
  const 淘汰链数 = Math.max(1, Math.floor(参数.淘汰链数 ?? 1));
  const 交换间隔 = Math.max(1, Math.floor(参数.交换间隔 ?? 200));
  const 反馈结算 = Math.max(0, Math.floor(参数.反馈结算 ?? 200));
  const 交换缩放 = Number.isFinite(参数.交换缩放)
    ? Number(参数.交换缩放)
    : 1;
  const 早停步数 = Math.max(0, Math.floor(参数.早停步数 ?? 0));
  const 权重表 = [
    Math.max(0, Number(参数.换1权重 ?? 0.9)),
    Math.max(0, Number(参数.换2权重 ?? 0.1)),
    Math.max(0, Number(参数.加根权重 ?? 0.2)),
    Math.max(0, Number(参数.减根权重 ?? 0.2)),
  ];
  const 种子 = 参数.退火种子 ?? 1;

  // ---------- 候选池（与之前相同，照智能选根的规则建池） ----------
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
    ("失败" in 起点评估 ? 0 : 起点评估.总分) + 核心.根数罚分(起始mapping);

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
        if (!字符对象 || 核心.字库.查询字符的字形(字符对象)?.length === 0) {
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
        if (起始根名.has(名)) continue;
        if (!稳定可入池(名)) continue;
        if (!池.includes(名)) 池.push(名);
        计++;
      }
    }
    if (池.length > 1) {
      const 码点 = (名: string) =>
        名.length === 1 ? 名.codePointAt(0)! : 0x10ffff;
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

  const 可加名集 = [...new Set([...池, ...起始根名])].filter(
    (r) => !保护.has(r) && (!加根正则 || 加根正则.test(r) || 起始根名.has(r)),
  );
  const 起始根值 = (r: string) => 起始mapping[r];

  // ---------- 动作与评估 ----------
  let 基准mapping: Record<string, any> | null = null;
  const 设基准 = (m: Record<string, any>) => {
    if (基准mapping === m) return;
    核心.设置基态(m);
    基准mapping = m;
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
  const 取可删 = (mapping: Record<string, any>): string[] =>
    允许减根 && 根身份集(mapping).size > 0
      ? [...根身份集(mapping)].filter(
          (r) => !保护.has(r) && (!减根正则 || 减根正则.test(r)),
        )
      : [];
  const 取可加 = (mapping: Record<string, any>): string[] =>
    允许加根 ? 可加名集.filter((r) => mapping[r] === undefined) : [];
  const 抽码 = (rng: () => number) =>
    占位候选[Math.floor(rng() * 占位候选.length)] ?? 占位;
  const 抽多个 = <T,>(列: T[], k: number, rng: () => number): T[] => {
    const 余 = [...列];
    const 出: T[] = [];
    const n = Math.min(k, 余.length);
    for (let i = 0; i < n; i++) {
      const j = Math.floor(rng() * 余.length);
      出.push(余[j]!);
      余.splice(j, 1);
    }
    return 出;
  };
  /** 删 k 个 + 加 k' 个，生成新 mapping（被删的原有根加回来恢复原安排） */
  const 改mapping = (
    mapping: Record<string, any>,
    删: string[],
    加: string[],
    rng: () => number,
  ): { m: Record<string, any>; 描述: string } => {
    const 码表 = new Map<string, string>();
    for (const c of 加) if (!(c in 起始mapping)) 码表.set(c, 抽码(rng));
    const m = 构建变体mapping(mapping, 加, 删, 占位);
    for (const c of 加) {
      if (c in 起始mapping) m[c] = 起始根值(c);
      else {
        const 码 = 码表.get(c);
        if (码 && 码 !== 占位) m[c] = 码;
      }
    }
    const 段: string[] = [];
    for (const r of 删) 段.push(`-${r}`);
    for (const c of 加) {
      const 码 = c in 起始mapping ? null : 码表.get(c);
      段.push(码 && 码 !== 占位 ? `+${c}=${码}` : `+${c}`);
    }
    return { m, 描述: 段.join(" ") };
  };
  /** 按权重抽算子：0 换1 / 1 换2 / 2 加 / 3 减（availability 决定哪些可抽） */
  const 抽算子 = (
    可删: string[],
    可加: string[],
    rng: () => number,
  ): number => {
    const w = [...权重表];
    if (!(可删.length && 可加.length)) {
      w[0] = 0;
      w[1] = 0;
    }
    if (!可加.length) w[2] = 0;
    if (!可删.length) w[3] = 0;
    const 和 = w[0]! + w[1]! + w[2]! + w[3]!;
    if (!(和 > 0)) return 0;
    let u = rng() * 和;
    for (let i = 0; i < 4; i++) {
      if (u < w[i]!) return i;
      u -= w[i]!;
    }
    return 3;
  };
  /** 在 chain 当前状态上生成一个邻域候选；无可用动作返回 null */
  const 抽邻居 = (
    mapping: Record<string, any>,
    可删: string[],
    可加: string[],
    rng: () => number,
  ): { m: Record<string, any>; 描述: string } | null => {
    if (!可删.length && !可加.length) return null;
    const op = 抽算子(可删, 可加, rng);
    if (op === 0) {
      const r = 可删[Math.floor(rng() * 可删.length)]!;
      const c = 可加[Math.floor(rng() * 可加.length)]!;
      return 改mapping(mapping, [r], [c], rng);
    }
    if (op === 1) {
      const k = Math.min(2, 可删.length, 可加.length);
      const rs = 抽多个(可删, k, rng);
      const cs = 抽多个(可加, k, rng);
      return 改mapping(mapping, rs, cs, rng);
    }
    if (op === 2) {
      const c = 可加[Math.floor(rng() * 可加.length)]!;
      return 改mapping(mapping, [], [c], rng);
    }
    const r = 可删[Math.floor(rng() * 可删.length)]!;
    return 改mapping(mapping, [r], [], rng);
  };

  // ---------- 链状态与全局最优 ----------
  const 新链 = (id: number): 链状态 => ({
    id,
    rng: 建随机数(种子 + id * 7919),
    mapping: { ...起始mapping },
    score: 起点分,
    best: 起点分,
    bestMapping: { ...起始mapping },
    best步: 0,
  });
  const 初始化链 = (id: number, 扰动次数: number): 链状态 => {
    const st = 新链(id);
    if (id > 0 && 扰动次数 > 0) {
      // 等量扰动：随机换根若干次（不评分，最后统一算一次初始分）
      for (let k = 0; k < 扰动次数; k++) {
        for (let 试 = 0; 试 < 25; 试++) {
          const 可删 = 取可删(st.mapping);
          const 可加 = 取可加(st.mapping);
          if (!可删.length || !可加.length) break;
          const r = 可删[Math.floor(st.rng() * 可删.length)]!;
          const c = 可加[Math.floor(st.rng() * 可加.length)]!;
          const { m } = 改mapping(st.mapping, [r], [c], st.rng);
          设基准(st.mapping);
          if (评分(m) === null) continue;
          st.mapping = m;
          break;
        }
      }
    }
    设基准(st.mapping);
    const 初评 = 核心.评变体(st.mapping);
    const 分 =
      ("失败" in 初评 ? 起点分 : 初评.总分) + 核心.根数罚分(st.mapping);
    st.score = 分;
    st.best = 分;
    st.bestMapping = { ...st.mapping };
    return st;
  };

  let 全局最优 = 起点分;
  let 全局最优mapping: Record<string, any> = { ...起始mapping };
  let 全局最优步 = 0;
  let 全局最优链 = 0;
  let 已发分 = 起点分;
  let 已发映射: Record<string, any> = { ...起始mapping };
  const 轮日志: 轮结果[] = [];
  let 轮号 = 0;
  const 取变更 = (目标: Record<string, any>): NonNullable<轮结果["变更"]> => {
    const 设: Record<string, any> = {};
    const 删: string[] = [];
    for (const k of Object.keys(目标))
      if (目标[k] !== 已发映射[k]) 设[k] = 目标[k];
    for (const k of Object.keys(已发映射)) if (!(k in 目标)) 删.push(k);
    已发映射 = { ...目标 };
    return { 设, 删 };
  };
  const 发进度 = (
    动作: string,
    动作数: number,
    耗时: number,
  ): void => {
    const 前分 = 已发分;
    const 分数 = 取整(全局最优);
    const r: 轮结果 = {
      轮: ++轮号,
      动作,
      分数,
      前分: 取整(前分),
      变化: 取整(全局最优 - 前分),
      根数: 根数(全局最优mapping),
      动作数,
      耗时,
      变更: 取变更(全局最优mapping),
    };
    已发分 = 全局最优;
    轮日志.push(r);
    cb.on轮?.(r);
  };
  const 更新全局 = (st: 链状态, 步号: number) => {
    if (st.score < st.best - 1e-9) {
      st.best = st.score;
      st.bestMapping = { ...st.mapping };
      st.best步 = 步号;
    }
    if (st.score < 全局最优 - 1e-9) {
      全局最优 = st.score;
      全局最优mapping = { ...st.mapping };
      全局最优步 = 步号;
      全局最优链 = st.id;
    }
  };
  /** 单链走一步（恒温 T）：采样邻域 → 玻尔兹曼抽一个 → Metropolis 接受。返回评估次数。 */
  const 走一步 = (st: 链状态, T: number, 步号: number): number => {
    设基准(st.mapping);
    const 可删 = 取可删(st.mapping);
    const 可加 = 取可加(st.mapping);
    const 候选: { m: Record<string, any>; 分: number }[] = [];
    let 评估数 = 0;
    for (let k = 0; k < 采样数; k++) {
      if (cb.应停止?.()) break;
      const 邻 = 抽邻居(st.mapping, 可删, 可加, st.rng);
      if (!邻) break;
      评估数++;
      const 分 = 评分(邻.m);
      if (分 === null) continue;
      候选.push({ m: 邻.m, 分 });
    }
    if (!候选.length) return 评估数;
    let 最小分 = 候选[0]!.分;
    for (const x of 候选) if (x.分 < 最小分) 最小分 = x.分;
    const T安 = Math.max(T, 1e-9);
    const 权 = 候选.map((x) => Math.exp(-(x.分 - 最小分) / T安));
    const 权和 = 权.reduce((a, b) => a + b, 0);
    let 抽 = st.rng() * 权和;
    let 入选 = 候选[候选.length - 1]!;
    for (let i = 0; i < 候选.length; i++) {
      抽 -= 权[i]!;
      if (抽 <= 0) {
        入选 = 候选[i]!;
        break;
      }
    }
    if (
      入选.分 <= st.score ||
      st.rng() < Math.exp(-(入选.分 - st.score) / T安)
    ) {
      st.mapping = 入选.m;
      st.score = 入选.分;
      更新全局(st, 步号);
    }
    return 评估数;
  };

  let 已停止 = false;
  const 结算 = (): 搜索结果 => {
    // 保证主线程快照与最终结果一致（正常情况下发进度时已经同步到全局最优）
    const 变 = 取变更(全局最优mapping);
    if (
      Object.keys(变.设 ?? {}).length ||
      (变.删?.length ?? 0) > 0 ||
      轮号 === 0
    ) {
      发进度(
        `结算：回到全局最优（${取整(全局最优)}，第 ${全局最优步} 步，链 ${全局最优链}）`,
        0,
        0,
      );
    }
    return {
      mapping: { ...全局最优mapping },
      总分: 取整(全局最优),
      轮日志,
      收敛: false,
      已停止,
      建议: null,
    };
  };

  // ---------- 算法 0：多链协同退火 ----------
  const 跑退火 = (): 搜索结果 => {
    const 链 = Array.from({ length: 链数 }, (_, i) => i);
    const chains: 链状态[] = 链.map((i) => {
      const 扰动 =
        i > 0
          ? Math.max(1, Math.floor((起始根名.size * i) / (8 * Math.max(1, 链数))))
          : 0;
      return 初始化链(i, 扰动);
    });
    for (const st of chains)
      if (st.best < 全局最优 - 1e-9) {
        全局最优 = st.best;
        全局最优mapping = { ...st.bestMapping };
        全局最优步 = 0;
        全局最优链 = st.id;
      }
    const 报告间隔 = 步数 <= 120 ? 1 : Math.ceil(步数 / 120);
    cb.on阶段?.(
      `多链退火：${链数} 条链 × ${步数} 步，每步采样 ${采样数}，T ${T0} → ${Tmin}，候选根 ${池.length} 个，可加（含可加回）${可加名集.length} 个……`,
    );
    let 最近改进步 = 0;
    let 已见最好 = 全局最优;
    let 早停说明 = "";
    for (let 步 = 1; 步 <= 步数; 步++) {
      if (cb.应停止?.()) {
        已停止 = true;
        break;
      }
      const 温度 = T0 * Math.pow(Tmin / T0, 步 / Math.max(1, 步数));
      const 步开始 = Date.now();
      let 步评估 = 0;
      for (const st of chains) {
        if (cb.应停止?.()) break;
        步评估 += 走一步(st, 温度, 步);
      }
      if (全局最优 < 已见最好 - 1e-9) {
        已见最好 = 全局最优;
        最近改进步 = 步;
      }
      let 淘汰说明 = "";
      if (淘汰间隔 > 0 && 步 % 淘汰间隔 === 0 && 链数 > 1) {
        const idx = chains.map((_, i) => i);
        idx.sort((a, b) => chains[a]!.best - chains[b]!.best);
        const 强 = chains[idx[0]!]!;
        const 淘汰数 = Math.min(淘汰链数, 链数 - 1);
        const 名单: string[] = [];
        for (let k = 0; k < 淘汰数; k++) {
          const 弱id = idx[链数 - 1 - k]!;
          if (弱id === idx[0]) continue;
          const 弱 = chains[弱id]!;
          弱.mapping = { ...强.mapping };
          弱.score = 强.score;
          弱.best = 强.best;
          弱.bestMapping = { ...强.bestMapping };
          弱.best步 = 强.best步;
          弱.rng = 建随机数(种子 + 步 * 104729 + 弱id);
          名单.push(`链${弱id}←链${强.id}`);
        }
        if (名单.length) 淘汰说明 = ` · 淘汰：${名单.join(" ")}`;
      }
      const 该报 =
        报告间隔 === 1 ||
        步 % 报告间隔 === 0 ||
        步 === 1 ||
        步 === 步数 ||
        已停止;
      if (该报)
        发进度(
          `步 ${步}/${步数} · T=${温度.toFixed(1)} · 全局最优（链 ${全局最优链}，第 ${全局最优步} 步）${淘汰说明}`,
          步评估,
          (Date.now() - 步开始) / 1000,
        );
      if (早停步数 > 0 && 步 - 最近改进步 >= 早停步数) {
        早停说明 = `早停：连续 ${早停步数} 步全局最优没再下降（第 ${步} 步）`;
        cb.on阶段?.(早停说明);
        break;
      }
      if (cb.应停止?.()) {
        已停止 = true;
        break;
      }
    }
    void 早停说明;
    return 结算();
  };

  // ---------- 算法 1：平行回火（PT） ----------
  const 跑回火 = (): 搜索结果 => {
    const R = Math.max(2, 链数);
    let 热 = Math.max(T0, 1e-9);
    let 冷 = Math.max(Tmin, 1e-12);
    if (冷 > 热) [热, 冷] = [冷, 热];
    const 阶梯 = Array.from(
      { length: R },
      (_, i) => 热 * Math.pow(冷 / 热, i / (R - 1)),
    );
    const chains: 链状态[] = Array.from({ length: R }, (_, i) => {
      const 扰动 =
        i > 0
          ? Math.max(1, Math.floor((起始根名.size * i) / (8 * R)))
          : 0;
      return 初始化链(i, 扰动);
    });
    for (const st of chains)
      if (st.best < 全局最优 - 1e-9) {
        全局最优 = st.best;
        全局最优mapping = { ...st.bestMapping };
        全局最优步 = 0;
        全局最优链 = st.id;
      }
    const 段 = 交换间隔;
    const sw: [number, number][] = Array.from({ length: R - 1 }, () => [0, 0]);
    const swapRng = 建随机数((种子 ^ 0x9e3779b9) >>> 0);
    cb.on阶段?.(
      `平行回火 ${R} 个副本，每轮每副本 ${段} 步；不限轮数，停止才结束；温度阶梯(热→冷) ${阶梯.map((x) => 取整(x)).join(" ")}……`,
    );
    const 反馈调温 = (): { 文本: string; 已调: boolean } => {
      const np = R - 1;
      if (np <= 0) return { 文本: "", 已调: false };
      const rate: number[] = Array.from({ length: np }, () => -1);
      let 率和 = 0,
        已测 = 0;
      for (let i = 0; i < np; i++) {
        const [试, 成] = sw[i]!;
        if (试 >= 30) {
          rate[i] = 成 / 试;
          率和 += rate[i]!;
          已测++;
        }
      }
      const 统计 = Array.from({ length: np }, (_, i) => {
        const [试, 成] = sw[i]!;
        return `(${i},${i + 1})${Math.round((100 * 成) / Math.max(1, 试))}%`;
      }).join(" ");
      if (已测 === 0)
        return { 文本: `[交换统计] ${统计}（样本不足，本轮不调温）`, 已调: false };
      const 目标 = 率和 / 已测;
      const d = Array.from({ length: np }, (_, i) => {
        let v = Math.max(1e-9, Math.log(阶梯[i]!) - Math.log(阶梯[i + 1]!));
        if (rate[i]! >= 0) {
          const f = Math.min(2, Math.max(0.5, 1 + 0.6 * (rate[i]! - 目标)));
          v *= f;
        }
        return v;
      });
      const 和 = d.reduce((a, b) => a + b, 0);
      const 跨度 = Math.log(阶梯[0]!) - Math.log(阶梯[R - 1]!);
      if (!(和 > 0) || !(跨度 > 0))
        return { 文本: `[交换统计] ${统计}（本轮不调温）`, 已调: false };
      const sc = 跨度 / 和;
      let lg = Math.log(阶梯[0]!);
      for (let i = 0; i < np; i++) {
        lg -= d[i]! * sc;
        阶梯[i + 1] = Math.exp(lg);
      }
      return {
        文本: `[交换统计] ${统计} → 调温后阶梯 ${阶梯.map((x) => 取整(x)).join(" ")}`,
        已调: true,
      };
    };

    let 轮 = 0;
    while (!cb.应停止?.()) {
      轮++;
      const 轮开始 = Date.now();
      let 被中断 = false;
      for (let c = 0; c < R; c++) {
        let 副本评估 = 0;
        for (let k = 0; k < 段; k++) {
          if (cb.应停止?.()) {
            已停止 = true;
            被中断 = true;
            break;
          }
          副本评估 += 走一步(chains[c]!, 阶梯[c]!, 轮 * 段);
        }
        发进度(
          `PT 轮 ${轮} · 副本 ${c}/${R - 1}（T=${阶梯[c]!.toFixed(1)}）走完 ${段} 步 · 全局最优（链 ${全局最优链}）`,
          副本评估,
          (Date.now() - 轮开始) / 1000,
        );
        if (被中断) break;
      }
      if (被中断) break;
      // 轮间交换相邻副本（Earl & Deem 交替配对）
      for (let i = 轮 & 1; i + 1 < R; i += 2) {
        const j = i + 1; // i 热、j 冷
        sw[i]![0] += 1;
        const d =
          交换缩放 *
          (1 / 阶梯[j]! - 1 / 阶梯[i]!) *
          (chains[j]!.score - chains[i]!.score);
        if (d >= 0 || swapRng() < Math.exp(Math.min(0, d))) {
          const 甲 = chains[i]!,
            乙 = chains[j]!;
          const tm = 甲.mapping;
          甲.mapping = 乙.mapping;
          乙.mapping = tm;
          const ts = 甲.score;
          甲.score = 乙.score;
          乙.score = ts;
          sw[i]![1]++;
        }
      }
      if (反馈结算 > 0 && 轮 % 反馈结算 === 0) {
        const r = 反馈调温();
        cb.on阶段?.(`${r.文本}`);
        for (const x of sw) {
          x[0] = 0;
          x[1] = 0;
        }
      }
    }
    return 结算();
  };

  return 算法 === "平行回火" ? 跑回火() : 跑退火();
}