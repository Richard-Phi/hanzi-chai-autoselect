import { bisectLeft, bisectRight } from "d3-array";
import { isEqual, range } from "lodash-es";
import { 图形盒子 } from "./affine.js";
import {
  type 分析执行环境,
  字根存在,
  推导动态分析,
  选择分析,
} from "./analysis-execution.js";
import { 区间, 拓扑, 笔画图形 } from "./bezier.js";
import { type 分类器, type 笔画名称, 默认分类器 } from "./classifier.js";
import type { 条件, 退化配置 } from "./config.js";
import type { 基本部件数据, 矢量图形数据, 结构描述字符 } from "./data.js";
import { 二笔, type 元素, 未知元素, 笔画 } from "./element.js";
import { 格式化字形ID } from "./glyph-id.js";
import { 排序, 是共线, 是小于 } from "./math.js";
import { 获取注册表 } from "./registry.js";
import type { 字形分析配置 } from "./repertoire.js";
import type { 拆分方式, 拆分环境 } from "./selector.js";
import {
  default_err,
  ok,
  type Result,
  优先表,
  type 字根,
  存在,
  type 强类型安排描述,
  type 强类型条件,
  是强类型归并,
  部件字根,
} from "./utils.js";

export interface 基本部件分析 {
  字根序列: 字根[];
  部件: 部件;
}

export const 默认退化配置: 退化配置 = {
  feature: {
    提: "横",
    捺: "点",
  } as Record<笔画名称, 笔画名称>,
  no_cross: false,
  // 文档写的是「缺省 true」，但这儿以前没写，于是方案里带了个不含该字段的
  // degenerator（例如 CLI 导出时丢字段）就变成「没开」，拆分会和网页不一致。
  不分平笔: true,
  散件不隔: true,
};

/**
 * 方案里写了 degenerator、但没写 `散件不隔` 时，按缺省补上。
 *
 * 不能整体 `{ ...默认退化配置, ...degenerator }` —— 那会把默认 feature（提→横、捺→点）
 * 也塞进本来不带的方案里，改变拆分结果。只补「缺省开」的这一项。
 */
export const 补全退化配置 = (退化配置?: 退化配置): 退化配置 => {
  if (!退化配置) return 默认退化配置;
  const 旧名 = (退化配置 as 退化配置 & { 上下不隔?: boolean }).上下不隔;
  return {
    ...退化配置,
    散件不隔: 退化配置.散件不隔 ?? 旧名 ?? 默认退化配置.散件不隔,
  };
};

/** 切一刀的方向：投影方向向量（法向），笔画在这条法向上的投影区间决定它落在线哪一侧 */
type 切向 = readonly [number, number];

/**
 * 判「散件」时试的切向：横线切（法向竖直）和竖线切（法向水平）都认。
 * 两种切法逻辑完全一样，只是坐标系互换：横切时看每笔的横向范围，竖切时看每笔的纵向范围。
 *
 * 以前还试过两条斜切向，结论是斜切太容易误伤，不如只留横竖两种最直观的切法。
 */
const 切向列表: 切向[] = [
  [0, 1],
  [1, 0],
];

/** 一条笔画在某个切向上的投影区间（用各段曲线的控制点，凸包性质保证不漏） */
const 投影区间 = (笔画: 笔画图形, 切向: 切向): [number, number] => {
  let 小 = Infinity;
  let 大 = -Infinity;
  for (const 曲线 of 笔画.curveList) {
    for (const [x, y] of 曲线._controls()) {
      const 投影 = x * 切向[0] + y * 切向[1];
      if (投影 < 小) 小 = 投影;
      if (投影 > 大) 大 = 投影;
    }
  }
  return [小, 大];
};

/**
 * 笔画的**真实**轴范围（轴 0 是横轴 x，轴 1 是纵轴 y）：沿曲线采样，不用控制点凸包。
 * 三次曲线的控制点会外扩到笔画之外，拿它判「有没有落进某个区间」会把没碰到算成碰到。
 */
const 轴范围 = (笔画: 笔画图形, 轴: 0 | 1): [number, number] => {
  let 小 = Infinity;
  let 大 = -Infinity;
  const 采样数 = 16;
  for (const 曲线 of 笔画.curveList) {
    for (let k = 0; k <= 采样数; k++) {
      const 值 = 曲线.求值(k / 采样数)[轴];
      if (值 < 小) 小 = 值;
      if (值 > 大) 大 = 值;
    }
  }
  return [小, 大];
};

/**
 * 判接缝的墨迹栅格：把每一笔按真实墨迹画进一格一格的网格里（格子 1 个单位，笔画宽 7，
 * 所以一笔大约铺 7 格宽）。判「接缝里有没有别的笔」就在这张图上逐格看，不看投影。
 */
const 栅格格宽 = 1;
/** 笔画半宽（笔画宽 7），铺墨迹用。 */
const 笔画半宽 = 3.5;
/** 栅格四周留的余量，保证墨迹不出界。 */
const 栅格余量 = 笔画半宽 + 1;

interface 墨迹栅格 {
  左: number;
  上: number;
  宽: number;
  高: number;
  /** 每行要几个 32 位字才装得下所有列 */
  列字数: number;
  /**
   * 行位图[笔][行] = 这一行被这一笔覆盖的列（第 c 列 = 第 c>>5 个字的第 c&31 位）。
   * 按行存，是因为判缝时缝总是一条横带或一条竖带：横带只需扫那几行，竖带只需和一条列掩码相与。
   */
  行位图: Uint32Array[][];
}

/** 点到线段的最短距离平方 */
const 点线距平方 = (
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const 长平方 = dx * dx + dy * dy;
  let t = 长平方 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / 长平方;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = x1 + t * dx - px;
  const cy = y1 + t * dy - py;
  return cx * cx + cy * cy;
};

const 包围盒缓存 = new WeakMap<笔画图形, [number, number, number, number]>();

/** 笔画中心线采样点的包围盒，只用来缩小扫描范围，不参与判定。 */
const 笔画包围盒 = (笔画: 笔画图形): [number, number, number, number] => {
  let 盒 = 包围盒缓存.get(笔画);
  if (!盒) {
    let 左 = Infinity,
      右 = -Infinity,
      上 = Infinity,
      下 = -Infinity;
    for (const 曲线 of 笔画.curveList) {
      const 每段 = 16;
      for (let k = 0; k <= 每段; k++) {
        const [x, y] = 曲线.求值(k / 每段);
        if (x < 左) 左 = x;
        if (x > 右) 右 = x;
        if (y < 上) 上 = y;
        if (y > 下) 下 = y;
      }
    }
    盒 = [左, 右, 上, 下];
    包围盒缓存.set(笔画, 盒);
  }
  return 盒;
};

const 造墨迹栅格 = (笔画列表: 笔画图形[]): 墨迹栅格 => {
  const 折线: [number, number][][] = [];
  let 左 = Infinity,
    右 = -Infinity,
    上 = Infinity,
    下 = -Infinity;
  for (const 笔 of 笔画列表) {
    const 点: [number, number][] = [];
    for (const 曲线 of 笔.curveList) {
      const 每段 = 32;
      for (let k = 0; k <= 每段; k++) 点.push(曲线.求值(k / 每段));
    }
    for (const [x, y] of 点) {
      if (x < 左) 左 = x;
      if (x > 右) 右 = x;
      if (y < 上) 上 = y;
      if (y > 下) 下 = y;
    }
    折线.push(点);
  }
  左 -= 栅格余量;
  上 -= 栅格余量;
  const 宽 = Math.max(1, Math.ceil((右 + 栅格余量 - 左) / 栅格格宽));
  const 高 = Math.max(1, Math.ceil((下 + 栅格余量 - 上) / 栅格格宽));
  const 列字数 = Math.max(1, Math.ceil(宽 / 32));
  const 行位图: Uint32Array[][] = 笔画列表.map(() =>
    Array.from({ length: 高 }, () => new Uint32Array(列字数)),
  );
  const 半宽平方 = 笔画半宽 * 笔画半宽;
  for (const [i, 点] of 折线.entries()) {
    const 本笔 = 行位图[i]!;
    for (let k = 1; k < 点.length; k++) {
      const [x1, y1] = 点[k - 1]!;
      const [x2, y2] = 点[k]!;
      const 列起 = Math.max(0, Math.floor((Math.min(x1, x2) - 笔画半宽 - 左) / 栅格格宽));
      const 列止 = Math.min(宽 - 1, Math.floor((Math.max(x1, x2) + 笔画半宽 - 左) / 栅格格宽));
      const 行起 = Math.max(0, Math.floor((Math.min(y1, y2) - 笔画半宽 - 上) / 栅格格宽));
      const 行止 = Math.min(高 - 1, Math.floor((Math.max(y1, y2) + 笔画半宽 - 上) / 栅格格宽));
      for (let r = 行起; r <= 行止; r++) {
        const cy = 上 + (r + 0.5) * 栅格格宽;
        const 行 = 本笔[r]!;
        for (let c = 列起; c <= 列止; c++) {
          const cx = 左 + (c + 0.5) * 栅格格宽;
          if (点线距平方(cx, cy, x1, y1, x2, y2) <= 半宽平方) 行[c >> 5]! |= 1 << (c & 31);
        }
      }
    }
  }
  return { 左, 上, 宽, 高, 列字数, 行位图 };
};

/**
 * 一条笔画**真正落进某个空隙**的那几段，其在**正交轴**（横切时是 x，竖切时是 y）上的范围。
 *
 * 空隙是「沿切向的投影 ∈ (缝上, 缝下)」的那一层。判「有没有伸进空隙」不能拿整笔的正交轴范围：
 * 斜撇在空隙两侧的正交轴坐标可以差几十个单位。兆、脊 里的撇（捺、竖弯钩）整体 x 范围
 * 跨进了飞无折（冫）的横向范围，但在缝那一层它已经从旁边过去了，人眼看着并没有插进去。
 *
 * 沿曲线参数采样找缝内的段；采样点跨过缝边界时二分细化，很薄的缝也不会漏。
 * 整笔没有任何一点落进缝里时返回 undefined。
 */
const 缝内轴范围 = (
  笔画: 笔画图形,
  切向: 切向,
  轴: 0 | 1,
  缝上: number,
  缝下: number,
): [number, number] | undefined => {
  let 小 = Infinity;
  let 大 = -Infinity;
  const 记录 = (值: number) => {
    if (值 < 小) 小 = 值;
    if (值 > 大) 大 = 值;
  };
  const 采样数 = 32;
  const 迭代 = 20;
  for (const 曲线 of 笔画.curveList) {
    const 投影 = (t: number) => {
      const [x, y] = 曲线.求值(t);
      return x * 切向[0] + y * 切向[1];
    };
    const 缝内 = (t: number) => {
      const p = 投影(t);
      return p > 缝上 && p < 缝下;
    };
    /** 二分求「缝内 / 缝外」的分界参数；a 在缝外、b 在缝内 */
    const 边界 = (a: number, b: number) => {
      for (let n = 0; n < 迭代; n++) {
        const m = (a + b) / 2;
        if (缝内(m)) b = m;
        else a = m;
      }
      return b;
    };
    /** 二分求 f(t)=0 的根；a、b 两端异号 */
    const 零点 = (f: (t: number) => number, a: number, b: number) => {
      let fa = f(a);
      for (let n = 0; n < 迭代; n++) {
        const m = (a + b) / 2;
        const fm = f(m);
        if (fa === 0 || Math.sign(fm) === Math.sign(fa)) {
          a = m;
          fa = fm;
        } else {
          b = m;
        }
      }
      return (a + b) / 2;
    };
    let 上个t = 0;
    let 上个投影 = 投影(0);
    let 上个内 = 上个投影 > 缝上 && 上个投影 < 缝下;
    if (上个内) 记录(曲线.求值(0)[轴]);
    for (let k = 1; k <= 采样数; k++) {
      const t = k / 采样数;
      const p = 投影(t);
      const 内 = p > 缝上 && p < 缝下;
      if (上个内 && 内) {
        // 相邻两点都在缝里
        记录(曲线.求值(t)[轴]);
      } else if (上个内 !== 内) {
        // 这一小段穿过一条缝边界
        const t边 = 上个内 ? 边界(t, 上个t) : 边界(上个t, t);
        记录(曲线.求值(t边)[轴]);
        // 从缝外进来时，缝内的这个端点也要算（只在缝里停一个采样点时尤其重要）
        if (内) 记录(曲线.求值(t)[轴]);
      } else if (
        (上个投影 < 缝上 && p > 缝下) ||
        (上个投影 > 缝下 && p < 缝上)
      ) {
        // 两端都在缝外、但投影跨过了整条缝：这一小段里穿过了空隙
        if (上个投影 < p) {
          const t入 = 零点((u) => 投影(u) - 缝上, 上个t, t);
          const t出 = 零点((u) => 投影(u) - 缝下, 上个t, t);
          记录(曲线.求值(t入)[轴]);
          记录(曲线.求值(t出)[轴]);
          记录(曲线.求值((t入 + t出) / 2)[轴]);
        } else {
          const t入 = 零点((u) => 投影(u) - 缝下, 上个t, t);
          const t出 = 零点((u) => 投影(u) - 缝上, 上个t, t);
          记录(曲线.求值(t入)[轴]);
          记录(曲线.求值(t出)[轴]);
          记录(曲线.求值((t入 + t出) / 2)[轴]);
        }
      }
      上个t = t;
      上个投影 = p;
      上个内 = 内;
    }
  }
  return 小 <= 大 ? [小, 大] : undefined;
};

/**
 * 「散件」的切法：能被一条**横线或竖线**把各笔切成两半 —— 每一笔都整笔落在线的这一侧或那一侧。
 *
 * 所以 吕 是散件。反过来，**能切开不等于它就能跨笔** —— 心 的左点单独在一边，竖线就切得开，
 * 但 必 拆 心 时接缝在「首点 | 其余三笔」之间，丿 在整个 2 部内部，本来就不跨笔。
 * 横竖都切不开的（人、口、土、日）才不是散件。
 */
const 求切法 = (
  笔画列表: 笔画图形[],
  切向们: 切向[] = 切向列表,
): { 切向: 切向; 组一: number[]; 组二: number[] }[] => {
  const 切法列表: { 切向: 切向; 组一: number[]; 组二: number[] }[] = [];
  for (const 切向 of 切向们) {
    const 项 = 笔画列表
      .map((笔画, index) => {
        const [小, 大] = 投影区间(笔画, 切向);
        return { index, 小, 大 };
      })
      .sort((a, b) => a.小 - b.小);
    const 组一: number[] = [项[0]!.index];
    let 组一上界 = 项[0]!.大;
    for (let k = 1; k < 项.length; k++) {
      if (组一上界 < 项[k]!.小) {
        // 这里切得开一刀：这一侧一组、那一侧一组
        切法列表.push({
          切向,
          组一: [...组一],
          组二: 项.slice(k).map((x) => x.index),
        });
      }
      组一.push(项[k]!.index);
      组一上界 = Math.max(组一上界, 项[k]!.大);
    }
  }
  return 切法列表;
};

/**
 * 判「散件隔开」要用的几何量，按根缓存：根自己的切法、部件每一笔在横/纵轴上的真实范围、
 * 以及按切向缓存的投影区间。同一部件里同一个根的多个切片共用这一套。
 */
interface 散件不隔判据 {
  切法列表: { 切向: 切向; 组一: number[]; 组二: number[] }[];
  /** 下标 0 是横轴 x 范围，下标 1 是纵轴 y 范围（竖切时用纵轴）。 */
  轴区间: [[number, number][], [number, number][]];
  取投影: (切向: 切向) => [number, number][];
}

/**
 * 相离笔画投影判定的「重叠」门槛：两条投影交叠至少 1 个单位才算重叠，
 * 不足（只是擦边、或干脆分离）一律按上下/左右判错开。
 * 1 和原版的 `连接容差` 同尺度。
 */
const 重合最小长度 = 1;

const 笔画名称等价 = (退化器: 退化配置, s1: 笔画名称, s2: 笔画名称) => {
  const 合并 = 退化器.feature ?? ({} as Record<笔画名称, 笔画名称>);
  const d1 = 合并[s1] ?? s1;
  const d2 = 合并[s2] ?? s2;
  return d1 === d2;
};

type 曲线位置 = [笔画索引: number, 曲线索引: number];
type 穿心区域 = [上横: 曲线位置, 下横: 曲线位置, 连笔: 曲线位置];
const 穿心区域缓存 = new WeakMap<部件, 穿心区域[]>();

function 获取穿心区域(字根: 部件) {
  const 缓存 = 穿心区域缓存.get(字根);
  if (缓存) return 缓存;
  const 曲线列表 = 字根.笔画列表.flatMap((笔画, i) =>
    笔画.curveList.map((曲线, j) => {
      const [x, y] = 曲线.获取区间();
      return {
        曲线,
        位置: [i, j] as 曲线位置,
        是横画:
          x.长度() > y.长度() &&
          (曲线.获取类型() === "linear" || 笔画.feature === "平撇"),
      };
    }),
  );
  const 横画列表 = 曲线列表.filter((x) => x.是横画);
  const 区域: 穿心区域[] = [];
  for (const 连笔 of 曲线列表.filter((x) => !x.是横画)) {
    // 框边只连横画的端点，和孤立横画一样，不构成穿心位置。
    const 相连横画 = 横画列表.filter((横画) => {
      const 关系 = 横画.曲线.计算关系(连笔.曲线);
      return 关系.type === "交" || (关系.type === "连" && 关系.first === "中");
    });
    for (const [i, a] of 相连横画.entries()) {
      for (const b of 相连横画.slice(i + 1)) {
        if (a.位置[0] !== b.位置[0]) 区域.push([a.位置, b.位置, 连笔.位置]);
      }
    }
  }
  穿心区域缓存.set(字根, 区域);
  return 区域;
}

/**
 * 试验开关：判「接缝里有没有剩下的笔」时，只数笔顺上夹在一部末笔和二部首笔之间的笔。
 * 关掉＝整字都数（「只看接缝有没有笔画」的字面读法）；打开＝保留老规则的笔顺夹层限制。
 */
const 只在笔顺夹层里看 = false;

/**
 * 计算后的部件
 *
 * 在基本部件 BasicComponent 的基础上，将 SVG 命令转换为参数曲线
 * 再基于参数曲线计算拓扑
 */
class 部件 {
  public readonly type = "component";
  public id: number;
  public name: string | undefined;
  public 笔画列表: 笔画图形[];
  public 矢量图形: 矢量图形数据;
  public 拓扑: 拓扑;
  private 图形盒子缓存?: 图形盒子;
  public 标准笔顺: string;
  /** `切片被散件隔开` 的缓存：同一根的判据、同一组切片的结论在多个拆法里会重复问。 */
  private readonly 散件不隔判据缓存 = new WeakMap<
    部件字根,
    散件不隔判据 | null
  >();
  private readonly 散件不隔结果缓存 = new WeakMap<
    部件字根,
    Map<string, boolean>
  >();
  /** `散件被隔开`（墨迹栅格版）的缓存：同一个根 + 同一批笔画会被上百个候选拆法重复问到。 */
  private readonly 散件被隔开缓存 = new WeakMap<
    部件字根,
    Map<string, boolean>
  >();

  /** `二进制转索引` 的缓存：同一个根的字根二进制在一整个部件里反复出现。 */
  private readonly 二进制索引缓存 = new Map<number, number[]>();

  constructor(数据: 基本部件数据) {
    this.id = 数据.id;
    this.name = 数据.name;
    this.矢量图形 = 数据.strokes;
    this.笔画列表 = 数据.strokes.map((x) => new 笔画图形(x));
    this.拓扑 = new 拓扑(this.笔画列表);
    this.标准笔顺 = this.获取笔画序列(默认分类器).join("");
  }

  get 图形盒子(): 图形盒子 {
    this.图形盒子缓存 ??= 图形盒子.从笔画列表构建(this.矢量图形);
    return this.图形盒子缓存;
  }

  获取名称() {
    return `字形-${格式化字形ID(this.id)}`;
  }

  /** 判接缝用的墨迹栅格，整个部件只画一次。 */
  private 墨迹栅格: 墨迹栅格 | undefined;
  private 取墨迹栅格() {
    return (this.墨迹栅格 ??= 造墨迹栅格(this.笔画列表));
  }

  _笔画列表() {
    return this.笔画列表;
  }

  _拓扑() {
    return this.拓扑;
  }

  笔画数() {
    return this.笔画列表.length;
  }

  获取笔画序列(classifier: 分类器): number[] {
    return this.笔画列表.map((stroke) => classifier[stroke.feature]);
  }

  查询拓扑关系(i: number, j: number) {
    if (i <= j) {
      return this.拓扑.关系矩阵[j]?.[i];
    } else {
      return this.拓扑.关系矩阵[i]?.[j];
    }
  }

  具有同向笔画(i: number, j: number) {
    const [smaller, larger] = 排序(i, j);
    return this.拓扑.同向笔画对.some((x) => isEqual(x, [larger, smaller]));
  }

  /**
   * 这个切片（`笔画索引`：本根的每一笔对应部件里的哪一笔）是否被散件隔开。
   *
   * 散件不隔：横着切、竖着切都判。
   * 散件＝能被一条**水平或竖直直线**切开（每笔整笔在线一侧）的字根，见 `切向列表`。
   * 这种字根落到部件里，每一刀都把根分成两侧两组，沿切向算出两组的空隙，
   * 然后**查部件里的每一笔**：只要有一笔有一段落在空隙里，这个切片就算「被隔开」。
   * 横切时看每笔的横向范围，竖切时把横纵坐标互换、看每笔的纵向范围，其余逻辑完全一样。
   *
   * 连续笔画（在部件里占一段连续的下标）不查：没有跨笔，谈不上被隔开。
   * 其余只查笔顺上夹在某刀「一部末笔 → 二部首笔」之间的笔画；
   * 若根在这两部的笔顺上交错，这一刀不成立。
   *
   * 给「字根认同」的 `散件不隔` 硬约束用，也供「拆分方式筛选」里的同名规则做软排序。
   * 判据和早年匹配阶段的预筛完全一样，用的是拆分主路径那张 `新关系矩阵`。
   */
  切片被散件隔开(字根: 部件字根, 笔画索引: number[]): boolean {
    const 键 = 笔画索引.join();
    let 缓存 = this.散件不隔结果缓存.get(字根);
    if (!缓存) {
      缓存 = new Map();
      this.散件不隔结果缓存.set(字根, 缓存);
    }
    const 已有 = 缓存.get(键);
    if (已有 !== undefined) return 已有;
    const 判据 = this.取散件不隔判据(字根);
    const 被隔 = 判据 ? this.判散件隔开(判据, 笔画索引) : false;
    缓存.set(键, 被隔);
    return 被隔;
  }

  /**
   * 这条拆法里有没有散件被隔开。
   *
   * 只判各个**散件根**自己的接缝：只要这个根在本部件里的**笔顺不连续**，就对着**所有其他笔画**
   * （不分笔顺前后、不给谁留豁免、也不把已经取走的根摘掉）查它的**任意一个接缝**：
   * 有一笔写进任意一条接缝，整条拆法作废。连续笔顺的根中间没有跨笔，谈不上被隔，直接不查。
   *
   * 接缝＝两半之间**逐格的真实空隙**：两半之间那几格里只要写着一笔别的笔（1 个像素就够）就算隔。
   * 不用坐标投影：斜撇、弯钩的投影一摊开就跨出去几十个单位，会把旁边掠过的笔当成插进去。
   */
  拆法被散件隔开(拆分方式: 拆分方式): boolean {
    for (const 项 of 拆分方式) {
      if (项.字根 instanceof 部件字根 && this.散件被隔开(项.字根, 项.笔画索引)) return true;
    }
    return false;
  }

  /**
   * 这个散件的任意一个接缝里，有没有别的笔。
   *
   * 几何口径（上下散件 / 左右散件两套，只是轴换一下）：
   * - 缝：两半沿**分开方向**之间的那条带，取**闭区间** —— 压着两条沿的也算在缝里；
   *   但只算**笔画不连续**的缝，两半笔顺首尾相接的那条不算（那是正常的笔间交界）。
   * - 根范围：这个散件**所有笔画**在**正交方向**上的范围取并集，不缩格。
   * - 取样：每笔的**全部墨迹**都算（首末端点不例外）。
   * - 查谁：所有**不属于这个散件**的笔，不管笔顺在第几位。
   */
  private 散件被隔开(字根: 部件字根, 笔画索引: number[]): boolean {
    // 同一个根、同一批笔画会被上百个候选拆法反复问到，结果缓存起来
    let 本根缓存 = this.散件被隔开缓存.get(字根);
    if (!本根缓存) {
      本根缓存 = new Map();
      this.散件被隔开缓存.set(字根, 本根缓存);
    }
    const 键 = 笔画索引.join(",");
    const 已算 = 本根缓存.get(键);
    if (已算 !== undefined) return 已算;
    const 结果 = this.算散件被隔开(字根, 笔画索引);
    本根缓存.set(键, 结果);
    return 结果;
  }

  private 算散件被隔开(字根: 部件字根, 笔画索引: number[]): boolean {
    // 连续笔顺：根在部件里占一段连续的笔画，中间没有跨笔，谈不上被隔开
    const 升序 = [...笔画索引].sort((a, b) => a - b);
    if (升序.every((x, i) => i === 0 || x === 升序[i - 1]! + 1)) return false;
    const 切法列表 = 求切法(字根.获取部件().笔画列表);
    if (!切法列表.length) return false;
    const 栅格 = this.取墨迹栅格();
    const { 上, 高, 宽, 列字数, 行位图 } = 栅格;
    const 本根 = new Set(笔画索引);
    const 全部笔画 = this.笔画列表;
    /** 格中心落在 [低,高] 里的行范围（闭区间），没有就返回 null */
    const 行范围 = (低: number, 高: number): [number, number] | null => {
      const 起 = Math.max(0, Math.ceil(低 - 上 - 0.5));
      const 止 = Math.min(高 - 1, Math.floor(高 - 上 - 0.5));
      return 起 <= 止 ? [起, 止] : null;
    };
    const 列掩码 = new Uint32Array(列字数);
    /** 把几段区间覆盖到的列写进列掩码，返回有没有任何列 */
    const 置列掩码 = (区间们: [number, number][]) => {
      列掩码.fill(0);
      let 有 = false;
      for (const [低, 高] of 区间们) {
        const 起 = Math.max(0, Math.ceil(低 - 栅格.左 - 0.5));
        const 止 = Math.min(宽 - 1, Math.floor(高 - 栅格.左 - 0.5));
        for (let c = 起; c <= 止; c++) {
          列掩码[c >> 5]! |= 1 << (c & 31);
          有 = true;
        }
      }
      return 有;
    };
    /** 这一笔在 [行起,行止] 里，有没有墨迹落在列掩码上 */
    const 行内有墨 = (j: number, 行起: number, 行止: number) => {
      const 笔行 = 行位图[j]!;
      for (let r = 行起; r <= 行止; r++) {
        const 行 = 笔行[r]!;
        for (let w = 0; w < 列字数; w++) if ((行[w]! & 列掩码[w]!) !== 0) return true;
      }
      return false;
    };
    for (const { 切向, 组一, 组二 } of 切法列表) {
      const 一 = 组一.map((k) => 笔画索引[k]!);
      const 二 = 组二.map((k) => 笔画索引[k]!);
      // 只查**笔画不连续**的缝：两半在笔顺上首尾相接（一的最大 +1 就是二的最小），说明这条缝
      // 只是笔尖从这一笔挪到下一笔的正常交界，不是被别的笔切开的空隙，不算缝。
      const 一最大 = Math.max(...一);
      const 二最小 = Math.min(...二);
      if (二最小 === 一最大 + 1) continue;
      // 分开方向（缝）与正交方向：横切时缝沿 y、根范围取 x；竖切时反过来
      const 横切 = 切向[0] === 0;
      const 缝轴: 0 | 1 = 横切 ? 1 : 0;
      const 正轴: 0 | 1 = 横切 ? 0 : 1;
      // 缝：一在低侧、二在高侧，闭区间
      const 缝上 = Math.max(...一.map((i) => 轴范围(全部笔画[i]!, 缝轴)[1]));
      const 缝下 = Math.min(...二.map((i) => 轴范围(全部笔画[i]!, 缝轴)[0]));
      if (缝下 < 缝上) continue;
      // 根范围：所有散件笔在正交方向上取并集，不缩格
      const 并集 = [...一, ...二].map((i) => 轴范围(全部笔画[i]!, 正轴));
      // 横切：缝是横带 → 扫缝那几行，列掩码取根范围的并集
      // 竖切：缝是竖带 → 列掩码取缝那几列，只需看根范围覆盖的那几行
      let 行段: ([number, number] | null)[] = [];
      if (横切) {
        // 缝是横带：只扫缝那几行，列掩码取根范围的并集
        const 段 = 行范围(缝上, 缝下);
        if (!段) continue;
        if (!置列掩码(并集)) continue;
        行段 = [段];
      } else {
        // 缝是竖带：列掩码取缝那几列，行只看根范围覆盖到的那几段
        if (!置列掩码([[缝上, 缝下]])) continue;
        行段 = 并集.map(([低, 高]) => 行范围(低, 高));
        if (行段.every((段) => 段 === null)) continue;
      }
      for (let j = 0; j < 全部笔画.length; j++) {
        if (本根.has(j)) continue;
        for (const 段 of 行段) if (段 && 行内有墨(j, 段[0], 段[1])) return true;
      }
    }
    return false;
  }

  /** 同一部件里同一个根的多个切片共用这套几何量，只算一次。根切不开时返回 null。 */
  private 取散件不隔判据(根: 部件字根): 散件不隔判据 | null {
    const 已有 = this.散件不隔判据缓存.get(根);
    if (已有 !== undefined) return 已有;
    const 切法列表 = 求切法(根.获取部件().笔画列表);
    if (!切法列表.length) {
      this.散件不隔判据缓存.set(根, null);
      return null;
    }
    const 部件笔画列表 = this.笔画列表;
    const 轴区间: [
      [number, number][],
      [number, number][],
    ] = [
      部件笔画列表.map((笔画) => 轴范围(笔画, 0)),
      部件笔画列表.map((笔画) => 轴范围(笔画, 1)),
    ];
    const 投影缓存 = new Map<切向, [number, number][]>();
    const 取投影 = (切向: 切向): [number, number][] => {
      let 投影 = 投影缓存.get(切向);
      if (!投影) {
        投影 = 部件笔画列表.map((笔画) => 投影区间(笔画, 切向));
        投影缓存.set(切向, 投影);
      }
      return 投影;
    };
    const 判据: 散件不隔判据 = { 切法列表, 轴区间, 取投影 };
    this.散件不隔判据缓存.set(根, 判据);
    return 判据;
  }

  private 判散件隔开(判据: 散件不隔判据, indices: number[]) {
    const 部件笔画列表 = this.笔画列表;
    const { 切法列表, 轴区间, 取投影 } = 判据;
    // 逐笔相邻：根在部件里占的是一段连续笔画，中间没有跨笔，谈不上被隔开。
    const 升序 = [...indices].sort((a, b) => a - b);
    if (升序.every((x, i) => i === 0 || x === 升序[i - 1]! + 1)) {
      return false;
    }
    const 已取 = new Set(indices);
    for (const { 切向, 组一, 组二 } of 切法列表) {
      const 一索引 = 组一.map((i) => indices[i]!);
      const 二索引 = 组二.map((i) => indices[i]!);
      const 一末 = Math.max(...一索引);
      const 二首 = Math.min(...二索引);
      if (二首 <= 一末) continue; // 两部分在笔顺上交错，这一刀不成立
      const 投影 = 取投影(切向);
      const 缝上 = Math.max(...一索引.map((i) => 投影[i]![1]));
      const 缝下 = Math.min(...二索引.map((i) => 投影[i]![0]));
      if (缝下 <= 缝上) continue; // 两部分在这条法向上分不开，这一刀不成立
      // 与切向正交的轴：横切（法向竖直）时取横轴 x，竖切（法向水平）时取纵轴 y。
      const 轴: 0 | 1 = 切向[0] === 0 ? 0 : 1;
      const 区间 = 轴区间[轴];
      // 禁止区：散件**每一笔自己的**正交轴范围，两端各收窄 1 格（开区间），取并集。
      // 不能先用整体范围（min~max）——那会把笔与笔之间的空白也算进散件，氺 这种中间有缝的就拆不出来了。
      const 散件笔 = [...一索引, ...二索引];
      const 禁止区: [number, number][] = [];
      for (const i of 散件笔) {
        const [小, 大] = 区间[i]!;
        if (小 + 1 < 大 - 1) 禁止区.push([小 + 1, 大 - 1]);
      }
      if (!禁止区.length) continue; // 每笔都窄到收窄后没剩，这个散件不可能被隔开
      // 只看笔顺上夹在一部末笔和二部首笔之间的笔画
      for (let j = 一末 + 1; j < 二首; j++) {
        if (已取.has(j)) continue;
        const [小, 大] = 区间[j]!;
        // 整笔正交轴范围先粗筛：连范围都不沾，缝里更不可能沾
        if (!禁止区.some(([低, 高]) => 大 > 低 && 小 < 高)) continue;
        // 沿切向：投影只要和缝有交集就算（碰到缝的边界也算），不是「跨过去」才算。
        // 长 里 飞无折 的捺（点）正好起笔在上横上，横的投影 [46,46] 与缝的下界重合；
        // 用开区间会把它漏过去，横明明夹在撇和捺之间却能拆出 飞无折。
        const [投影小, 投影大] = 投影[j]!;
        if (!(投影小 <= 缝下 && 投影大 >= 缝上)) continue;
        // 正交轴收紧：只看**真正落在缝那一层**的那一段的正交轴范围。
        // 整笔正交轴范围会骗人——斜撇在缝两侧可以差几十个单位，
        // 兆、脊 里的撇整体跨进飞无折的横向范围，但在缝那一层已经从旁边过去了。
        // 整笔都在缝这一层（缝上下界之间，含正好压着边界的）用整笔范围。
        // 长 的上横投影 [46,46] 贴死在缝下界，缝内采样一点都取不到；
        // 但它整笔摊在缝上，人眼看就是它把散件隔开的。
        const 整笔在缝里 = 投影小 >= 缝上 && 投影大 <= 缝下;
        const 缝内区间 = 整笔在缝里
          ? 区间[j]!
          : 缝内轴范围(部件笔画列表[j]!, 切向, 轴, 缝上, 缝下);
        if (!缝内区间) continue;
        // 正交轴范围只要落进任意一段禁止区（开区间）就算
        if (
          !禁止区.some(
            ([低, 高]) => 缝内区间[1] > 低 && 缝内区间[0] < 高,
          )
        )
          continue;
        return true;
      }
    }
    return false;
  }

  /**
   * 给定一个部件和一个字根，找出这个部件所有包含这个字根的方式
   * 如果部件不包含这个字根，就返回空列表
   *
   * @param 字根 - 字根
   * @param 退化配置 - 退化器
   */
  生成二进制切片列表(字根: 部件字根, 退化配置: 退化配置) {
    const { 笔画列表: 部件笔画列表, 拓扑: 部件拓扑 } = this;
    const { 笔画列表: 字根笔画列表, 拓扑: 字根拓扑 } = 字根.获取部件();
    if (部件笔画列表.length < 字根笔画列表.length) return [];
    let 切片队列: number[][] = [[]];
    for (const [字根索引, 字根笔画] of 字根笔画列表.entries()) {
      const 字根笔画前向关系列表 = 字根拓扑.关系矩阵[字根索引]?.slice(
        0,
        字根索引,
      );
      const 搜索终止 = 部件笔画列表.length - 字根笔画列表.length + 字根索引 + 1;
      for (let _ = 切片队列.length; _ !== 0; --_) {
        const 切片 = 切片队列.shift()!;
        const 搜索起始 = 切片.length ? 切片.at(-1)! + 1 : 0;
        for (const [部件索引, 部件笔画] of 部件笔画列表.entries()) {
          if (部件索引 < 搜索起始 || 部件索引 >= 搜索终止) continue;
          if (!笔画名称等价(退化配置, 部件笔画.feature, 字根笔画.feature))
            continue;
          const 部件笔画前向关系列表 = 部件拓扑.关系矩阵[部件索引]?.filter(
            (_, i) => 切片.includes(i),
          );
          if (!isEqual(部件笔画前向关系列表, 字根笔画前向关系列表)) continue;
          切片队列.push(切片.concat(部件索引));
        }
      }
      if (切片队列.length === 0) return [];
    }
    if (退化配置.no_cross) {
      const allindices = [...Array(部件笔画列表.length).keys()];
      切片队列 = 切片队列.filter((indices) => {
        const others = allindices.filter((x) => !indices.includes(x));
        const allCombinations = indices.flatMap((x) =>
          others.map((y) => 排序(x, y)),
        );
        return allCombinations.every(([x, y]) => {
          const relation = 部件拓扑.关系矩阵[y]![x]!;
          return relation.every((cr) => cr.type !== "交");
        });
      });
    }
    let 通过 = 切片队列.filter((x) =>
      this.验证特殊字根(字根, x, 退化配置),
    );
    return 通过.map(this.索引转二进制.bind(this));
  }

  /**
   * 给定一个部件和一个字根，找出这个部件所有包含这个字根的方式
   * 如果部件不包含这个字根，就返回空列表
   *
   * @param 字根 - 字根
   * @param 退化配置 - 退化器
   */
  生成新二进制切片列表(
    字根: 部件字根,
    退化配置: 退化配置,
    /** 忽略笔顺时回填：掩码 → 这次匹配是否「顺序一致」（映射恰好递增）。 */
    顺序标记?: Map<number, boolean>,
  ) {
    const { 笔画列表: 部件笔画列表, 拓扑: 部件拓扑 } = this;
    const { 笔画列表: 字根笔画列表, 拓扑: 字根拓扑 } = 字根.获取部件();
    if (部件笔画列表.length < 字根笔画列表.length) return [];
    const 顺序表 = new Map<string, boolean>();
    /** 部件笔画下标串 → 映射（字根第 k 笔 → 部件第 映射[k] 笔）。有序模式下切片即映射。 */
    const 映射表 = new Map<string, number[]>();
    let 切片队列: number[][];
    if (退化配置.忽略笔顺) {
      const 结果 = this.生成任意顺序切片(
        字根笔画列表,
        字根拓扑,
        部件笔画列表,
        部件拓扑,
        退化配置,
      );
      for (const x of 结果) {
        顺序表.set(x.切片.join(), x.顺序一致);
        映射表.set(x.切片.join(), x.映射);
      }
      切片队列 = 结果.map((x) => x.切片);
    } else {
      切片队列 = this.生成有序切片(
        字根笔画列表,
        字根拓扑,
        部件笔画列表,
        部件拓扑,
        退化配置,
      );
      for (const x of 切片队列) 映射表.set(x.join(), x);
    }
    if (切片队列.length === 0) return [];
    if (退化配置.no_cross) {
      const allindices = [...Array(部件笔画列表.length).keys()];
      切片队列 = 切片队列.filter((indices) => {
        const others = allindices.filter((x) => !indices.includes(x));
        const allCombinations = indices.flatMap((x) =>
          others.map((y) => 排序(x, y)),
        );
        return allCombinations.every(([x, y]) => {
          const relation = 部件拓扑.新关系矩阵[y]![x]!;
          return relation?.type !== "交";
        });
      });
    }
    let 通过 = 切片队列.filter((x) =>
      this.验证特殊字根(字根, x, 退化配置),
    );
    const 掩码们 = 通过.map(this.索引转二进制.bind(this));
    if (顺序标记) {
      通过.forEach((x, i) =>
        顺序标记.set(掩码们[i]!, 顺序表.get(x.join()) ?? true),
      );
    }
    return 掩码们;
  }

  /**
   * 一对笔画的关系压成可比较的字符串：
   * 「连」只看**谁的端点在连谁**——接触点落在本笔/对方的是「端」（前或后）还是「中」，
   * 不分前/后（同一个字形拉伸一下，前/后会翻，端/中不会）；
   * 「交 / 平行 / 垂直」只留类型。方向按 (a 是行, b 是列) 对齐：a < b 时两端互换。
   */
  private 关系键(
    拓扑: 拓扑,
    a: number,
    b: number,
    跳过离散 = false,
  ): string {
    const 正向 = a > b;
    const 端 = (位置: "前" | "中" | "后") =>
      位置 === "中" ? "中" : 位置 === "前" ? "首" : "尾";
    const 行 = 拓扑.关系矩阵[Math.max(a, b)]?.[Math.min(a, b)] ?? [];
    return 行
      .map((关系) => {
        if (关系.type === "连")
          return `连|${端(正向 ? 关系.first : 关系.second)}|${端(正向 ? 关系.second : 关系.first)}`;
        if (关系.type === "交") return "交";
        // 两边都被「交/连」绑在同一分量里时，离散关系不参与（原版子图校验的口径）。
        if (跳过离散) return "";
        // 跨分量的离散关系按原五类比（先于/部分先于/重叠/部分后于/后于）。
        if (关系.type === "平行")
          return `平行|${关系.mainAxis}|${关系.crossAxis}`;
        return `垂直|${关系.x}|${关系.y}`;
      })
      .sort()
      .join("+");
  }

  private 分量缓存 = new WeakMap<拓扑, number[]>();

  /** 每个笔画所属的连通分量号（按「交/连」并查集，与 `拓扑.划分` 同源）。 */
  private 分量号(拓扑: 拓扑): number[] {
    let 表 = this.分量缓存.get(拓扑);
    if (!表) {
      表 = new Array<number>(拓扑.关系矩阵.length).fill(-1);
      拓扑.划分.forEach((组, k) => 组.forEach((i) => (表![i] = k)));
      this.分量缓存.set(拓扑, 表);
    }
    return 表;
  }

  /**
   * 这两笔要不要参与「离散关系」的比对。
   * 原版 `验证子图关系` 只比**分量之间**的包络关系，同一分量内部（已被交/连绑住）
   * 的平行/垂直/先于后于根本不判——这里沿用同一口径。
   */
  private 需要比离(拓扑: 拓扑, a: number, b: number): boolean {
    const 表 = this.分量号(拓扑);
    return 表[a] !== 表[b];
  }

  /**
   * 严格拓扑的逐对校验：第 字根索引 笔 对第 p 笔。
   *
   * 两边都落在各自「交/连」连通分量的内部时跳过离散关系——原版 `验证子图关系`
   * 只比分量之间的包络，分量内部本就不判平行/垂直。这一条是 `戈` 能匹配上的关键。
   */
  private 严格相符(
    字根笔画列表: 笔画图形[],
    字根拓扑: 拓扑,
    字根索引: number,
    部件笔画列表: 笔画图形[],
    部件拓扑: 拓扑,
    部件索引: number,
    切片: number[],
  ): boolean {
    for (let p = 0; p < 字根索引; p++) {
      const 部笔 = 切片[p];
      if (部笔 === undefined) return false;
      const 跳过离散 =
        !this.需要比离(字根拓扑, 字根索引, p) &&
        !this.需要比离(部件拓扑, 部件索引, 部笔);
      if (
        this.关系键(字根拓扑, 字根索引, p, 跳过离散) !==
        this.关系键(部件拓扑, 部件索引, 部笔, 跳过离散)
      )
        return false;
      // 相离笔画再比一层投影：先纵轴（上下），再横轴（左右）。
      // 只用笔画包络区间，不用中点——字根一变形中点就飘，位置全错也认得出。
      if (
        !this.投影相符(
          字根笔画列表,
          字根拓扑,
          字根索引,
          部件笔画列表,
          部件拓扑,
          部件索引,
          切片,
        )
      )
        return false;
    }
    return true;
  }

  /**
   * 逐对比「相离笔画」的投影关系：字根第 p 笔 vs 切片第 p 笔（部件侧）。
   * 只比不同连通分量的笔画对——同一分量已经被交/连绑住。
   */
  private 投影相符(
    字根笔画列表: 笔画图形[],
    字根拓扑: 拓扑,
    字根索引: number,
    部件笔画列表: 笔画图形[],
    部件拓扑: 拓扑,
    部件索引: number,
    切片: number[],
  ): boolean {
    for (let p = 0; p < 字根索引; p++) {
      const 部笔 = 切片[p];
      if (部笔 === undefined) return false;
      if (
        this.直接相离(字根拓扑, 字根索引, p) &&
        this.直接相离(部件拓扑, 部件索引, 部笔) &&
        this.投影关系(字根笔画列表, 字根索引, p) !==
          this.投影关系(部件笔画列表, 部件索引, 部笔)
      )
        return false;
    }
    return true;
  }

  /**
   * 一对相离笔画的投影关系：纵轴有交叠先判「重叠」，否则判上下；横轴同理判左右。
   * 交叠不足 1 个单位就不算重叠，避免擦边被当成同一种关系。
   */
  private 投影关系(
    笔画列表: 笔画图形[],
    a: number,
    b: number,
  ): string {
    const 包络 = (i: number) => {
      let x: 区间 | undefined;
      let y: 区间 | undefined;
      for (const curve of 笔画列表[i]!.curveList) {
        const [cx, cy] = curve.获取区间();
        x = x === undefined ? cx : x.取并集(cx);
        y = y === undefined ? cy : y.取并集(cy);
      }
      return [x!, y!] as [区间, 区间];
    };
    const [ax, ay] = 包络(a);
    const [bx, by] = 包络(b);
    const 关系 = (ra: 区间, rb: 区间, 前: string, 后: string) => {
      const 交集 =
        Math.min(ra.终点(), rb.终点()) - Math.max(ra.起点(), rb.起点());
      if (交集 >= 重合最小长度) return "重叠";
      // 不足 1 个单位的擦边不算重叠，按起点先后判上下/左右
      return ra.起点() <= rb.起点() ? 前 : 后;
    };
    return `${关系(ay, by, "上", "下")}|${关系(ax, bx, "左", "右")}`;
  }

  /** 按笔顺匹配：部件下标必须递增（下标顺序 = 字根笔顺）。 */
  private 生成有序切片(
    字根笔画列表: 笔画图形[],
    字根拓扑: 拓扑,
    部件笔画列表: 笔画图形[],
    部件拓扑: 拓扑,
    退化配置: 退化配置,
  ) {
    const 切片队列: number[][] = [[]];
    for (const [字根索引, 字根笔画] of 字根笔画列表.entries()) {
      const 字根笔画前向关系列表 = 字根拓扑.新关系矩阵[字根索引]?.slice(
        0,
        字根索引,
      );
      const 字根串 = "";
      const 搜索终止 = 部件笔画列表.length - 字根笔画列表.length + 字根索引 + 1;
      for (let _ = 切片队列.length; _ !== 0; --_) {
        const 切片 = 切片队列.shift()!;
        const 搜索起始 = 切片.length ? 切片.at(-1)! + 1 : 0;
        for (const [部件索引, 部件笔画] of 部件笔画列表.entries()) {
          if (部件索引 < 搜索起始 || 部件索引 >= 搜索终止) continue;
          if (!笔画名称等价(退化配置, 部件笔画.feature, 字根笔画.feature))
            continue;
          // 先粗查位置（相离笔画的两两投影），再比交连关系
          if (
            退化配置.严格拓扑 &&
            !this.投影相符(
              字根笔画列表,
              字根拓扑,
              字根索引,
              部件笔画列表,
              部件拓扑,
              部件索引,
              切片,
            )
          )
            continue;
          const 部件笔画前向关系列表 = 部件拓扑.新关系矩阵[部件索引]?.filter(
            (_, i) => 切片.includes(i),
          );
          if (!isEqual(部件笔画前向关系列表, 字根笔画前向关系列表)) continue;
          if (
            退化配置.严格拓扑 &&
            !this.严格相符(
              字根笔画列表,
              字根拓扑,
              字根索引,
              部件笔画列表,
              部件拓扑,
              部件索引,
              切片,
            )
          )
            continue;
          切片队列.push(切片.concat(部件索引));
        }
      }
      if (切片队列.length === 0) return [];
    }
    return 切片队列.filter((indices) =>
      字根拓扑.验证子图关系(部件笔画列表, 部件拓扑, indices),
    );
  }

  /**
   * 不看笔顺的匹配：字根第 k 笔可以落到部件里**任意**未被占用的同名字笔画上，
   * 只要求两两关系一致、整体子图同构（按字根笔顺摆好再比）。
   *
   * 返回的仍是**升序**下标：下游按笔顺编码，这里只放宽"能不能匹配"。
   * 同时给出「顺序一致」——映射本身恰好递增（等于按笔顺匹配），用于多根同掩码时择优。
   */
  private 生成任意顺序切片(
    字根笔画列表: 笔画图形[],
    字根拓扑: 拓扑,
    部件笔画列表: 笔画图形[],
    部件拓扑: 拓扑,
    退化配置: 退化配置,
  ): { 切片: number[]; 顺序一致: boolean; 映射: number[] }[] {
    const 候选 = 字根笔画列表.map((字根笔画) =>
      部件笔画列表
        .map((部件笔画, index) => ({ 部件笔画, 部件笔画索引: index }))
        .filter(({ 部件笔画 }) =>
          笔画名称等价(退化配置, 部件笔画.feature, 字根笔画.feature),
        )
        .map(({ 部件笔画索引 }) => 部件笔画索引),
    );
    if (候选.some((列表) => 列表.length === 0)) return [];
    const 取关系 = (拓扑: 拓扑, a: number, b: number, 跳过离散: boolean) =>
      退化配置.严格拓扑
        ? this.关系键(拓扑, a, b, 跳过离散)
        : (拓扑.新关系矩阵[Math.max(a, b)]?.[Math.min(a, b)]?.type ?? "?");
    const 映射: number[] = [];
    const 已用 = new Set<number>();
    const 结果 = new Map<
      string,
      { 切片: number[]; 顺序一致: boolean; 映射: number[] }
    >();
    // 防爆：根和部件笔画多时回溯可能爆炸，超预算就放弃这一对（宁可少几个切片）。
    let 预算 = 100_000;
    const 搜索 = (k: number): void => {
      if (--预算 < 0) return;
      if (k === 字根笔画列表.length) {
        if (字根拓扑.验证子图关系按映射(部件笔画列表, 部件拓扑, 映射)) {
          const 升序 = [...映射].sort((a, b) => a - b);
          const 顺序一致 = 映射.every((x, i) => i === 0 || x > 映射[i - 1]!);
          const 已有 = 结果.get(升序.join());
          if (!已有)
            结果.set(升序.join(), {
              切片: 升序,
              顺序一致,
              映射: [...映射],
            });
          else if (!已有.顺序一致 && 顺序一致) {
            已有.顺序一致 = true;
            已有.映射 = [...映射];
          }
        }
        return;
      }
      for (const b of 候选[k]!) {
        if (已用.has(b)) continue;
        映射[k] = b;
        let 符合 = true;
        for (let p = 0; p < k; p++) {
          // 先粗查位置（相离笔画的两两投影），再比交连关系
          if (
            Boolean(退化配置.严格拓扑) &&
            this.直接相离(字根拓扑, k, p) &&
            this.直接相离(部件拓扑, b, 映射[p]!) &&
            this.投影关系(字根笔画列表, k, p) !==
              this.投影关系(部件笔画列表, b, 映射[p]!)
          ) {
            符合 = false;
            break;
          }
          const 跳过离散 =
            Boolean(退化配置.严格拓扑) &&
            !this.需要比离(字根拓扑, k, p) &&
            !this.需要比离(部件拓扑, b, 映射[p]!);
          if (
            取关系(字根拓扑, k, p, 跳过离散) !==
            取关系(部件拓扑, b, 映射[p]!, 跳过离散)
          ) {
            符合 = false;
            break;
          }
        }
        if (符合) {
          已用.add(b);
          搜索(k + 1);
          已用.delete(b);
        }
      }
      映射.length = k;
    };
    搜索(0);
    return [...结果.values()];
  }

  /**
   * 根据一个部件中包含的所有字根的情况，导出所有可能的拆分方案
   *
   * @param 全部字根二进制列表 - 部件包含的字根列表，其中每个字根用二进制表示
   * @param 必要字根二进制集合 - 部件必须包含的字根列表，其中每个字根用二进制表示
   * @param 二进制字根映射 - 从二进制表示到字根名称的映射
   *
   * 函数通过递归的方式，每次选取剩余部分的第一笔，然后在字根列表中找到包含这个笔画的所有字根
   * 将这些可能性与此前已经拆分的部分组合，得到新的拆分方案
   * 直到所有的笔画都使用完毕
   */
  生成拆分列表(
    全部字根二进制列表: number[],
    必要字根二进制集合: Set<number>,
    二进制字根映射: Map<number, 字根>,
    剪枝 = false,
  ) {
    const 拆分方式列表: 拆分方式[] = [];
    const 全部二进制 = (1 << this.笔画数()) - 1;
    const 区间和 = this.生成区间和(必要字根二进制集合);
    const 寻找下一个字根 = (
      部分和: number,
      拆分方式: number[],
      逆向累积和: number[],
    ) => {
      const 剩余和 = 全部二进制 - 部分和;
      const 剩余部分第一笔 = 1 << (31 - Math.clz32(剩余和));
      const 起始 = bisectLeft(全部字根二进制列表, 剩余部分第一笔);
      const 终止 = bisectRight(全部字根二进制列表, 剩余和);
      for (let t = 起始; t < 终止; t++) {
        const 字根 = 全部字根二进制列表[t]!;
        if ((部分和 & 字根) !== 0) continue;
        const 新部分和 = 部分和 + 字根;
        const 新逆向累积和 = 逆向累积和.map((x) => x + 字根);
        const 新拆分方式 = 拆分方式.concat(字根);
        if (剪枝 && 新逆向累积和.some((x) => 区间和.has(x))) {
          continue;
        }
        新逆向累积和.push(字根);
        if (新部分和 === 全部二进制) {
          const res = 新拆分方式.map((v) => ({
            字根: 二进制字根映射.get(v)!,
            笔画索引: this.二进制转索引(v),
            笔画二进制表示: v,
          }));
          拆分方式列表.push(res);
        } else {
          寻找下一个字根(新部分和, 新拆分方式, 新逆向累积和);
        }
      }
    };
    寻找下一个字根(0, [], []);
    return 拆分方式列表;
  }

  生成区间和(字根集合: Set<number>) {
    const strokes = this.笔画数();
    const array = range(strokes)
      .map((x) => 1 << x)
      .reverse();
    const intervalSums = new Set<number>();
    for (let start = 0; start !== strokes - 1; ++start) {
      let sum = array[start]!;
      for (let end = start + 1; end !== strokes; ++end) {
        sum += array[end]!;
        if (字根集合.has(sum)) {
          intervalSums.add(sum);
        }
      }
    }
    return intervalSums;
  }

  索引转二进制(indices: number[]) {
    const n = this.笔画数();
    let binaryCode = 0;
    for (const index of indices) {
      binaryCode += 1 << (n - index - 1);
    }
    return binaryCode;
  }

  二进制转索引(binary: number) {
    const 缓存命中 = this.二进制索引缓存.get(binary);
    if (缓存命中) return 缓存命中;
    const n = this.笔画数();
    const indices: number[] = [];
    for (let index = 0; index < n; index++) {
      if (binary & (1 << (n - index - 1))) indices.push(index);
    }
    this.二进制索引缓存.set(binary, indices);
    return indices;
  }

  /**
   * 对于一些特殊的字根，一般性的字根认同规则可能不足以区分它们，需要特殊处理
   * 这里判断了待拆分部件中的某些笔画究竟是不是这个字根
   *
   * @param root - 字根
   * @param indices - 笔画索引列表
   */
  验证特殊字根(root: 部件字根, indices: number[], 配置?: 退化配置) {
    if (
      配置?.no_insert_between_heng &&
      this.有横间穿心(root.获取部件(), indices)
    ) {
      return false;
    }
    const id = root.获取部件().id;
    if ([0x0020e, 0x0020f].includes(id)) {
      const [i1, _, i3] = indices as [number, number, number];
      const upperHeng = this.笔画列表[i1]!.curveList[0]!;
      const lowerHeng = this.笔画列表[i3]!.curveList[0]!;
      // 严格等长判给「上短下长」那个（土、未），与旧chai 的本地补丁同口径。不加容差：
      // 横长是 128 格整数坐标，等长就是精确相等。
      const lowerIsLonger = upperHeng.长度() <= lowerHeng.长度();
      return id === 0x0020e ? lowerIsLonger : !lowerIsLonger;
    }
    if ([0x0040a, 0x0040c].includes(id)) {
      const [i1, i2] = indices as [number, number];
      const upperHeng = this.笔画列表[i1]!.curveList[0]!;
      const lowerHeng = this.笔画列表[i2]!.curveList[0]!;
      // 同上：严格等长判给 未。
      const lowerIsLonger = upperHeng.长度() <= lowerHeng.长度();
      return id === 0x0040a ? lowerIsLonger : !lowerIsLonger;
    }
    if ([0x00258 /* 口 */, 0x00259 /* 囗 */].includes(id)) {
      // 如果大框里面没有东西，理论上无法通过图形来判断。所以这里直接比对部件 id
      if ([0x00259, 0x003a7 /* 囱字框 */].includes(this.id)) {
        return id === 0x00259;
      }
      const [i1, _, i3] = indices as [number, number, number];
      const upperLeft = this.笔画列表[i1]!.curveList[0]!.求值(0);
      const lowerRight = this.笔画列表[i3]!.curveList[0]!.求值(1);
      const xrange = new 区间(upperLeft[0], lowerRight[0]);
      const yrange = new 区间(upperLeft[1], lowerRight[1]);
      const otherStrokes = this.笔画列表.filter(
        (_, index) => !indices.includes(index),
      );
      const containsStroke = otherStrokes.some((stroke) =>
        stroke.isBoundedBy(xrange, yrange),
      );
      return id === 0x00259 ? containsStroke : !containsStroke;
    }
    if ([0x00149 /* 木无十 */, 0x00146 /* 全字头 */].includes(id)) {
      const [i1] = indices as [number];
      const attachPoint = this.笔画列表[i1]!.curveList[0]!.求值(0);
      const otherStrokes = this.笔画列表.filter(
        (_, index) => !indices.includes(index),
      );
      const otherCurves = otherStrokes.flatMap((s) => s.curveList);
      const pieAndNaIsSeparated = otherCurves.some(
        (x) =>
          x.获取类型() === "linear" &&
          是共线(x.求值(0), x.求值(1), attachPoint),
      );
      return id === 0x00149 ? pieAndNaIsSeparated : !pieAndNaIsSeparated;
    }
    return true;
  }

  private 有横间穿心(字根: 部件, 切片: number[]) {
    if (切片.length === this.笔画数()) return false;
    const 查询曲线 = ([i, j]: 曲线位置) =>
      this.笔画列表[切片[i]!]!.curveList[j];
    for (const [a, b, c] of 获取穿心区域(字根)) {
      const 前横 = 查询曲线(a);
      const 后横 = 查询曲线(b);
      const 连笔 = 查询曲线(c);
      if (!前横 || !后横 || !连笔) continue;
      const [ax, ay] = 前横.获取区间();
      const [bx, by] = 后横.获取区间();
      const 左 = Math.max(ax.起点(), bx.起点());
      const 右 = Math.min(ax.终点(), bx.终点());
      const 上 = Math.min(ay.终点(), by.终点());
      const 下 = Math.max(ay.起点(), by.起点());
      if (左 >= 右 || 上 >= 下) continue;
      const 连笔关系 = this.拓扑.关系矩阵[切片[c[0]]!]!;
      for (const [i, 笔画] of this.笔画列表.entries()) {
        if (切片.includes(i)) continue;
        // 每个矩阵单元依次记录连笔各曲线与外笔各曲线的关系。
        const 偏移 = c[1] * 笔画.curveList.length;
        for (const [j, 曲线] of 笔画.curveList.entries()) {
          if (连笔关系[i]![偏移 + j]?.type !== "交") continue;
          const 交点 = 连笔.寻找交点(曲线);
          if (!交点) continue;
          const [x, y] = 交点;
          if (左 < x && x < 右 && 上 < y && y < 下) return true;
        }
      }
    }
    return false;
  }

  生成二进制字根映射(
    部件字根列表: 部件字根[],
    退化配置: 退化配置,
    分类器: 分类器,
    匹配部件字根?: 字形分析配置["匹配部件字根"],
  ) {
    const 二进制字根映射 = new Map<number, 字根>(
      this.笔画列表.map((stroke, index) => {
        const 二进制数 = 1 << (this.笔画数() - 1 - index);
        return [二进制数, 笔画.创建(分类器[stroke.feature])];
      }),
    );
    // 同一掩码被多个根认领时的择优顺序（前面赢）：
    //   ① 笔画名精确相等 —— 不看退化器。开了「提→横」时，「提」开头的根不该被
    //      「横」开头的根抢走同一片笔画，否则两个根都能匹配时只能按字根表顺序乱挑。
    //   ② 按笔顺摆得下 —— 忽略笔顺时，同一形状的两种笔顺（冂/卩）优先顺序一致的。
    //   ③ 前两条打平时沿旧行为：非「忽略笔顺」由字根表里靠后的覆盖，否则先到先得。
    const 掩码优先 = new Map<number, { 精确: boolean; 顺序: boolean }>();
    const 优于 = (
      a: { 精确: boolean; 顺序: boolean },
      b: { 精确: boolean; 顺序: boolean },
    ) => (a.精确 !== b.精确 ? a.精确 : !a.顺序 && b.顺序);
    for (const 字根部件 of 部件字根列表) {
      const 顺序表 = new Map<number, boolean>();
      const 二进制列表 = 匹配部件字根
        ? 匹配部件字根(this, 字根部件)
        : this.生成新二进制切片列表(字根部件, 退化配置, 顺序表);
      // 走缓存（匹配部件字根）时拿不到顺序标记：现算一遍有序匹配，
      // 它能匹配到的掩码就是「按笔顺摆得下」的。
      if (顺序表.size === 0 && 退化配置.忽略笔顺) {
        const { 笔画列表: 根笔画, 拓扑: 根拓扑 } = 字根部件.获取部件();
        if (根笔画.length <= this.笔画列表.length) {
          for (const 切片 of this.生成有序切片(
            根笔画,
            根拓扑,
            this.笔画列表,
            this.拓扑,
            退化配置,
          )) {
            顺序表.set(this.索引转二进制(切片), true);
          }
        }
      }
      const 用择优 = 顺序表.size > 0;
      for (const 二进制数 of 二进制列表) {
        const 顺序 = 顺序表.get(二进制数) ?? true;
        const 新 = {
          精确: 顺序 && this.精确匹配笔画名(二进制数, 字根部件),
          顺序,
        };
        const 已 = 掩码优先.get(二进制数);
        const 同质量 =
          已 !== undefined && 已.精确 === 新.精确 && 已.顺序 === 新.顺序;
        if (已 === undefined || 优于(新, 已) || (同质量 && !用择优)) {
          二进制字根映射.set(二进制数, 字根部件);
          掩码优先.set(二进制数, 新);
        }
      }
    }
    return 二进制字根映射;
  }

  /** 这两笔之间**直接**没有交/连（不靠第三笔传递）。投影判定只对这样的笔画对生效。 */
  private 直接相离(拓扑: 拓扑, a: number, b: number) {
    return 拓扑.新关系矩阵[Math.max(a, b)]?.[Math.min(a, b)] === undefined;
  }

  /** 这个掩码对应的笔画名，与根自身的笔画名是否逐个相等（不经过退化器）。 */
  private 精确匹配笔画名(掩码: number, 字根: 部件字根) {
    const 根笔画 = 字根.获取部件().笔画列表;
    const 索引 = this.二进制转索引(掩码);
    if (索引.length !== 根笔画.length) return false;
    return 索引.every(
      (index, k) => this.笔画列表[index]!.feature === 根笔画[k]!.feature,
    );
  }

  /**
   * 通过自动拆分算法，给定字根列表，对部件进行拆分
   * 如果拆分唯一，则返回拆分结果；否则返回错误
   *
   * @param 配置 - 拆分配置
   *
   * @returns 拆分结果或错误
   */
  给出部件分析(配置: 字形分析配置): Result<默认部件分析, Error> {
    const 当前字根 = new Set(配置.字根决策.keys());
    const 必要字根 = new Set(
      [...当前字根].filter((字根) => !配置.可选字根.has(字根)),
    );
    const 退化配置 = 配置.退化配置;
    const 二进制字根映射 = this.生成二进制字根映射(
      配置.部件字根列表,
      退化配置,
      配置.分类器,
      配置.匹配部件字根,
    );
    const 字根笔画索引映射 = new Map<字根, number[][]>();
    for (const [二进制数, 字根] of 二进制字根映射) {
      const 索引 = this.二进制转索引(二进制数);
      if (索引.length === 1) continue;
      if (!字根笔画索引映射.has(字根)) 字根笔画索引映射.set(字根, [索引]);
      else 字根笔画索引映射.get(字根)!.push(索引);
    }
    const 字根二进制列表 = Array.from(二进制字根映射.keys()).sort(
      (a, b) => a - b,
    );
    const 必要字根二进制集合: Set<number> = new Set();
    for (const [二进制数, 字根] of 二进制字根映射) {
      if (必要字根.has(字根)) 必要字根二进制集合.add(二进制数);
    }
    const 拆分方式列表 = this.生成拆分列表(
      字根二进制列表,
      必要字根二进制集合,
      二进制字根映射,
    ).filter((x) => !退化配置.散件不隔 || !this.拆法被散件隔开(x));
    const 全部拆分方式 = this.选择(
      配置,
      拆分方式列表,
      二进制字根映射,
      必要字根,
    );
    const 当前拆分方式 = 全部拆分方式.find((x) =>
      x.拆分方式.every((y) => 当前字根.has(y.字根)),
    )!;
    if (当前拆分方式 === undefined) {
      return default_err("无法找到符合当前字根集合的拆分方式");
    }
    const 字根序列 = 当前拆分方式.拆分方式.map((x) => x.字根);
    return ok({
      类型: "部件" as const,
      字根序列,
      部件: this,
      字根笔画映射: 字根笔画索引映射,
      当前拆分方式,
      全部拆分方式,
    });
  }

  /**
   * 选择最优的拆分方案
   *
   * @param 配置 - 配置
   * @param 拆分方式列表 - 拆分方案列表
   * @param 二进制字根映射 - 字根映射，从切片的二进制表示到字根名称的映射
   */
  选择(
    配置: 字形分析配置,
    拆分方式列表: 拆分方式[],
    二进制字根映射: Map<number, 字根>,
    必要字根: Set<字根>,
  ): 拆分方式与评价[] {
    const environment: 拆分环境 = {
      部件图形: this,
      二进制字根映射,
      ...配置,
    };
    const 拆分方式与评价列表 = 拆分方式列表.map((拆分方式) => {
      const 评价: Map<string, number[]> = new Map();
      for (const [name, 筛选器] of 配置.筛选器列表) {
        const 取值 = 筛选器.评价(拆分方式, environment);
        评价.set(name, 取值);
      }
      return { 拆分方式, 评价, 可用: false };
    });
    拆分方式与评价列表.sort((a, b) => {
      for (const [name, _] of 配置.筛选器列表) {
        const aValue = a.评价.get(name)!;
        const bValue = b.评价.get(name)!;
        if (是小于(aValue, bValue)) return -1;
        if (是小于(bValue, aValue)) return 1;
      }
      return 0;
    });
    const 包含可选字根列表 = 拆分方式与评价列表.map((x) =>
      x.拆分方式.map((y) => y.字根).filter((y) => !必要字根.has(y)),
    );
    for (const [index, 拆分方式与评价] of 拆分方式与评价列表.entries()) {
      拆分方式与评价.可用 = true;
      for (let prevIndex = 0; prevIndex !== index; ++prevIndex) {
        const current = 包含可选字根列表[index]!;
        const previous = 包含可选字根列表[prevIndex]!;
        if (previous.every((x) => current.includes(x))) {
          拆分方式与评价.可用 = false;
          break;
        }
      }
      if (拆分方式与评价.拆分方式.every((x) => 必要字根.has(x.字根))) {
        break;
      }
    }
    return 拆分方式与评价列表;
  }
}

interface 拆分方式与评价 {
  拆分方式: 拆分方式;
  评价: Map<string, number[]>;
  可用: boolean;
}

abstract class 部件分析器<部件分析 extends 基本部件分析 = 基本部件分析> {
  constructor(protected 配置: 字形分析配置) {}

  protected 基本分析(部件: 部件, 环境?: 分析执行环境) {
    return new 默认部件分析器(this.配置).分析(部件, 环境);
  }

  分析(_: 部件, _环境?: 分析执行环境): Result<部件分析, Error> {
    return default_err("分析未实现");
  }

  动态分析(部件: 部件): Result<优先表<部件分析>, Error> {
    return 推导动态分析((环境) => this.分析(部件, 环境));
  }
}

/**
 * 部件通过自动拆分算法分析得到的拆分结果的全部细节
 */
interface 默认部件分析 extends 基本部件分析 {
  字根笔画映射: Map<字根, number[][]>;
  当前拆分方式: 拆分方式与评价;
  全部拆分方式: 拆分方式与评价[];
  // 用于存储因为自定义而被覆盖的拆分方式
  被覆盖拆分方式?: 拆分方式与评价;
}

function 伪造拆分方式(字根序列: 字根[]): 拆分方式与评价 {
  return {
    拆分方式: 字根序列.map((字根) => ({
      字根,
      笔画索引: [0], // 自定义拆分没有笔画对应，用首笔位置兼容复合体笔顺。
      笔画二进制表示: 0,
    })),
    评价: new Map(),
    可用: true,
  };
}

class 默认部件分析器 extends 部件分析器<默认部件分析> {
  static readonly type = "默认";

  覆盖自定义(分析: 默认部件分析, 字根序列: 字根[]): 默认部件分析 {
    const 当前拆分方式 =
      分析.全部拆分方式.find((x) =>
        isEqual(
          x.拆分方式.map((y) => y.字根.获取名称()),
          字根序列.map((y) => y.获取名称()),
        ),
      ) ?? 伪造拆分方式(字根序列);
    return { ...分析, 当前拆分方式, 字根序列 };
  }

  分析(部件: 部件, 环境?: 分析执行环境): Result<默认部件分析, Error> {
    if (环境) {
      const 候选 = 环境.缓存(this.配置, 部件, () => this.动态分析(部件));
      if (!候选.ok) return 候选;
      const { 条件列表, ...分析 } = 选择分析(候选.value, 环境);
      return ok(分析);
    }
    const 如分析 = 部件.给出部件分析(this.配置);
    if (!如分析.ok) return 如分析;
    const 分析 = 如分析.value;
    const 自定义 = this.配置.自定义分析映射.get(部件);
    return ok(
      自定义 === undefined
        ? 分析
        : {
            ...this.覆盖自定义(分析, 自定义),
            被覆盖拆分方式: 分析.当前拆分方式,
          },
    );
  }

  动态分析(部件: 部件): Result<优先表<默认部件分析>, Error> {
    const 如分析 = 部件.给出部件分析(this.配置);
    if (!如分析.ok) return 如分析;
    const 分析 = 如分析.value;
    const 静态自定义 = this.配置.自定义分析映射.get(部件);
    const 自定义 =
      this.配置.动态自定义分析映射.get(部件) ??
      (静态自定义 ? [静态自定义] : undefined);
    const 候选 = 自定义
      ? 自定义.map((序列) => this.覆盖自定义(分析, 序列))
      : 分析.全部拆分方式
          .filter((x) => x.可用)
          .map((当前拆分方式) => ({
            ...分析,
            当前拆分方式,
            字根序列: 当前拆分方式.拆分方式.map((x) => x.字根),
          }));
    return ok(
      new 优先表(
        候选.map((分析) => ({
          ...分析,
          条件列表: [...new Set(分析.字根序列)]
            .filter((根) => this.配置.可选字根.has(根))
            .map(存在),
        })),
      ),
    );
  }
}

interface 首末取大部件分析 extends 基本部件分析 {
  正序取大字根序列: 字根[];
  逆序取大字根序列: 字根[];
}

class 首末取大部件分析器 extends 部件分析器<首末取大部件分析> {
  static readonly type = "首末取大";
  private 正序取大分析器: 默认部件分析器;
  private 逆序取大分析器: 默认部件分析器;

  constructor(配置: 字形分析配置) {
    super(配置);
    const 注册表 = 获取注册表();
    const 正序取大配置: 字形分析配置 = {
      ...配置,
      筛选器列表: 配置.筛选器列表.map(([name, 筛选器]) => {
        if (name === "首末取大")
          return ["取大优先", 注册表.创建筛选器("取大优先")!];
        return [name, 筛选器];
      }),
    };
    const 逆序取大配置: 字形分析配置 = {
      ...配置,
      筛选器列表: 配置.筛选器列表.map(([name, 筛选器]) => {
        if (name === "首末取大")
          return ["倒序取大", 注册表.创建筛选器("倒序取大")!];
        return [name, 筛选器];
      }),
    };
    this.正序取大分析器 = new 默认部件分析器(正序取大配置);
    this.逆序取大分析器 = new 默认部件分析器(逆序取大配置);
  }

  分析(部件: 部件, 环境?: 分析执行环境) {
    const 如结果 = this.基本分析(部件, 环境);
    if (!如结果.ok) return 如结果;
    const 分析 = 如结果.value;
    const 如正序取大分析 = this.正序取大分析器.分析(部件, 环境);
    if (!如正序取大分析.ok) return 如正序取大分析;
    const 如逆序取大分析 = this.逆序取大分析器.分析(部件, 环境);
    if (!如逆序取大分析.ok) return 如逆序取大分析;
    const 结果: 首末取大部件分析 = {
      ...分析,
      正序取大字根序列: 如正序取大分析.value.字根序列,
      逆序取大字根序列: 如逆序取大分析.value.字根序列,
    };
    return ok(结果);
  }
}

class 二笔部件分析器 extends 部件分析器<基本部件分析> {
  static readonly type = "二笔";

  前两笔和末笔(部件: 部件) {
    const 笔画列表 = 部件.获取笔画序列(this.配置.分类器);
    const [第一笔, 第二笔] = 笔画列表;
    if (!第一笔) return default_err("部件没有笔画，无法进行二笔分析");
    const 字根序列: 字根[] = [二笔.创建(第一笔, 第二笔 ?? 0)];
    if (笔画列表.length > 2) {
      const 末笔 = 笔画列表.at(-1)!;
      字根序列.push(笔画.创建(末笔));
    }
    return ok(字根序列);
  }

  分析(部件: 部件, 环境?: 分析执行环境) {
    const 静态自定义 = this.配置.自定义分析映射.get(部件);
    if (!环境 && 静态自定义) {
      return ok({ 部件, 字根序列: 静态自定义 });
    }
    const 自定义 =
      this.配置.动态自定义分析映射.get(部件) ??
      (静态自定义 ? [静态自定义] : undefined);
    if (环境 && 自定义) {
      const { 字根序列 } = 选择分析(
        自定义.map((字根序列) => ({
          字根序列,
          条件列表: [...new Set(字根序列)]
            .filter((根) => this.配置.可选字根.has(根))
            .map(存在),
        })),
        环境,
      );
      return ok({ 部件, 字根序列 });
    }
    const 根 = this.配置.部件字根列表.find((x) => x.获取部件() === 部件);
    if (根 && 字根存在(this.配置, 根, 环境)) {
      return ok({ 部件, 字根序列: [根] });
    }
    const 序列 = this.前两笔和末笔(部件);
    return 序列.ok ? ok({ 部件, 字根序列: 序列.value }) : 序列;
  }
}

function 计算张码补码(
  字根序列: 字根[],
  分类器: 分类器,
  结构符?: 结构描述字符,
): 二笔 {
  // 在补码时，竖钩视为竖，横折弯钩视为折
  const 笔画合并 = [0, 1, 2, 3, 4, 5, 2, 5];
  const 首根笔顺 = 字根序列[0]!.获取笔画序列(分类器);
  const 末根笔顺 = 字根序列.at(-1)!.获取笔画序列(分类器);
  const 首根首笔 = 笔画合并[首根笔顺[0]!]!;
  const 末根末笔 = 笔画合并[末根笔顺.at(-1)!]!;
  // 单笔画补码用 61 表示
  if (字根序列.length === 1 && 首根笔顺.length === 1) {
    return 二笔.创建(6, 1);
  }
  // 并型和左下围，首 + 末；其他情况，末 + 首
  const 补码顺取 = /[⿰⿲⿺]/.test(结构符 ?? "");
  return 补码顺取
    ? 二笔.创建(首根首笔, 末根末笔)
    : 二笔.创建(末根末笔, 首根首笔);
}

interface 张码部件分析 extends 默认部件分析 {
  补码: 二笔;
  准码元: 未知元素;
}

class 张码部件分析器 extends 部件分析器<张码部件分析> {
  static readonly type = "张码";

  添加张码特殊分析(分析: 默认部件分析) {
    const 补码 = 计算张码补码(分析.字根序列, this.配置.分类器);
    const 存在相交 = 分析.当前拆分方式.评价.get("能连不交")?.[0] ?? 0;
    const 准码元 = 分析.当前拆分方式.拆分方式.length === 2 && 存在相交 > 0;
    return ok({
      ...分析,
      补码,
      准码元: 准码元 ? new 未知元素("true") : new 未知元素("false"),
    });
  }

  分析(部件: 部件, 环境?: 分析执行环境) {
    const 分析 = this.基本分析(部件, 环境);
    return 分析.ok ? this.添加张码特殊分析(分析.value) : 分析;
  }
}

interface 逸码拆分方式 {
  字根: 字根[];
  补码: 字根[];
}

interface 逸码部件分析 extends 基本部件分析 {
  余二拆分方式: 逸码拆分方式;
  余一拆分方式: 逸码拆分方式;
  笔画拆分方式: 逸码拆分方式;
}

class 逸码部件分析器 extends 部件分析器<逸码部件分析> {
  static readonly type = "逸码";

  private 限制字根数量(拆分方式: 拆分方式, n: number, 图形: 部件) {
    const get = (i: number) =>
      二笔.创建(this.配置.分类器[图形._笔画列表()[i]!.feature]!, 0);
    const 新拆分方式 = {
      字根: 拆分方式.slice(0, n).map((x) => x.字根),
      补码: [] as 字根[],
    };
    if (拆分方式.length <= n) {
      for (const 笔画 of 拆分方式.at(-1)!.笔画索引) {
        新拆分方式.补码.push(get(笔画));
      }
      while (新拆分方式.补码.length < 6) {
        新拆分方式.补码.push(新拆分方式.补码.at(-1)!);
      }
    } else {
      const 全部笔画 = range(图形.笔画数());
      const 已用笔画 = new Set(拆分方式.slice(0, n).flatMap((x) => x.笔画索引));
      const 未用笔画 = 全部笔画.filter((x) => !已用笔画.has(x));
      未用笔画.map((x) => 新拆分方式.字根.push(get(x)));
      while (新拆分方式.补码.length < 6) {
        新拆分方式.补码.push(新拆分方式.字根.at(-1)!);
      }
    }
    return 新拆分方式;
  }

  private 自定义限制字根数量(字根序列: 字根[], n: number) {
    const 新拆分方式 = {
      字根: 字根序列.slice(0, n),
      补码: [] as 字根[],
    };
    if (字根序列.length <= n) {
      for (const 笔画 of 字根序列.at(-1)!.获取笔画序列(this.配置.分类器)) {
        新拆分方式.补码.push(二笔.创建(笔画, 0));
      }
      while (新拆分方式.补码.length < 6) {
        新拆分方式.补码.push(新拆分方式.补码.at(-1)!);
      }
    } else {
      const 未用笔画 = 字根序列
        .slice(n)
        .flatMap((x) => x.获取笔画序列(this.配置.分类器));
      未用笔画.map((x) => 新拆分方式.字根.push(二笔.创建(x, 0)));
      while (新拆分方式.补码.length < 6) {
        新拆分方式.补码.push(新拆分方式.字根.at(-1)!);
      }
    }
    return 新拆分方式;
  }

  分析(部件: 部件, 环境?: 分析执行环境) {
    const 可选分析 = this.基本分析(部件, 环境);
    if (!可选分析.ok) return 可选分析;
    const 分析 = 可选分析.value;
    let 余二拆分方式: 逸码拆分方式,
      余一拆分方式: 逸码拆分方式,
      笔画拆分方式: 逸码拆分方式;
    const 拆分方式 = 分析.当前拆分方式.拆分方式;
    if (
      isEqual(
        拆分方式.map((x) => x.字根),
        分析.字根序列,
      )
    ) {
      余二拆分方式 = this.限制字根数量(拆分方式, 2, 部件);
      余一拆分方式 = this.限制字根数量(拆分方式, 1, 部件);
      笔画拆分方式 = this.限制字根数量(拆分方式, 0, 部件);
    } else {
      余二拆分方式 = this.自定义限制字根数量(分析.字根序列, 2);
      余一拆分方式 = this.自定义限制字根数量(分析.字根序列, 1);
      笔画拆分方式 = this.自定义限制字根数量(分析.字根序列, 0);
    }
    const result = {
      ...分析,
      字根序列: 余二拆分方式.字根.concat(余二拆分方式.补码),
      余二拆分方式,
      余一拆分方式,
      笔画拆分方式,
    };
    return ok(result);
  }
}

interface 冰雪飞花部件分析 extends 默认部件分析 {
  全集合当前拆分方式: 拆分方式与评价;
  全集合字根序列: 字根[];
}

class 冰雪飞花分析器 {
  public 可选字根与必要一般字根 = new Set<字根>();
  public 小集合 = /^[eiuoav;/]$/;

  证明该字根只会出现在小集合(元素: 元素) {
    const 全部安排列表: 强类型安排描述[] = [];
    全部安排列表.push(...(this.配置.决策空间.get(元素) ?? []));
    const 当前安排 = this.配置.决策.get(元素);
    if (当前安排)
      全部安排列表.push({ value: 当前安排, score: 0, condition: [] });
    for (const { condition, value } of 全部安排列表) {
      if (typeof value === "string") {
        if (!this.小集合.test(value)) return false;
      } else if (是强类型归并(value)) {
        const 归并字根 = value.element;
        const 归并限制 =
          condition?.some((x) =>
            isEqual(x, {
              element: value.element,
              op: "是",
              value: "a",
            } satisfies 强类型条件),
          ) ?? false;
        if (!归并限制 && !this.证明该字根只会出现在小集合(归并字根))
          return false;
      } else if (Array.isArray(value)) {
        const c1 = value[0]!;
        if (!(typeof c1 === "object" && "variable" in c1)) return false;
        if (c1.variable !== "小集合") return false;
      } else {
        return false;
      }
    }
    return true;
  }

  在小集合(字根: 字根) {
    const 条件: 条件 = {
      element: 字根.获取名称(),
      op: "是" as const,
      value: "a",
    };
    return 条件;
  }

  当前在小集合(字根: 字根, 环境?: 分析执行环境) {
    if (环境) {
      return (
        字根存在(this.配置, 字根, 环境) &&
        (!this.可选字根与必要一般字根.has(字根) ||
          环境.判断(this.在小集合(字根)))
      );
    }
    const 元素 = 字根 instanceof 部件字根 ? 字根.元素 : 字根;
    return this.小集合.test(this.配置.线性化决策.get(元素) ?? "");
  }

  private constructor(private 配置: 字形分析配置) {
    // 小集合判定还要覆盖始终存在、但可能移到一般集合的字根。
    this.可选字根与必要一般字根 = new Set(配置.可选字根);
    for (const [字根] of 配置.字根决策.entries()) {
      const 元素 = 字根 instanceof 部件字根 ? 字根.元素 : 字根;
      if (!this.证明该字根只会出现在小集合(元素)) {
        this.可选字根与必要一般字根.add(字根);
      }
    }
  }

  static 创建(配置: 字形分析配置): 冰雪飞花分析器 {
    return new 冰雪飞花分析器(配置);
  }
}

class 冰雪飞花部件分析器 extends 部件分析器<冰雪飞花部件分析> {
  static readonly type = "冰雪飞花";
  private 分析器: 冰雪飞花分析器;

  constructor(配置: 字形分析配置) {
    super(配置);
    this.分析器 = 冰雪飞花分析器.创建(配置);
  }

  给出真实或自定义分析(部件: 部件) {
    const 如分析 = 部件.给出部件分析({
      ...this.配置,
      可选字根: this.分析器.可选字根与必要一般字根,
    });
    if (!如分析.ok) return 如分析;
    const 分析 = 如分析.value;
    const 自定义字根序列 = this.配置.动态自定义分析映射.get(部件);
    if (自定义字根序列 === undefined) return ok(分析);
    const 新分析: 默认部件分析 = {
      ...分析,
      全部拆分方式: 自定义字根序列.map(伪造拆分方式),
    };
    return ok(新分析);
  }

  分析(部件: 部件, 环境?: 分析执行环境) {
    const 分析 = 环境
      ? 环境.缓存(this.分析器, 部件, () => this.给出真实或自定义分析(部件))
      : this.给出真实或自定义分析(部件);
    if (!分析.ok) return 分析;
    const { 当前拆分方式, 字根序列, ...rest } = 分析.value;
    const 实际拆分方式 = rest.全部拆分方式.find((x) =>
      x.拆分方式.every((y) => this.分析器.当前在小集合(y.字根, 环境)),
    );
    const 全字根当前拆分方式 = rest.全部拆分方式.find(
      (x) =>
        (x.拆分方式.length === 1 &&
          字根存在(this.配置, x.拆分方式[0]!.字根, 环境)) ||
        x.拆分方式.every((y) => this.分析器.当前在小集合(y.字根, 环境)),
    );
    if (!实际拆分方式 || !全字根当前拆分方式) {
      return default_err("无法找到符合当前字根名称的拆分方式");
    }
    const 新分析: 冰雪飞花部件分析 = {
      ...rest,
      当前拆分方式: 实际拆分方式,
      字根序列: 实际拆分方式.拆分方式.map((y) => y.字根).slice(0, 3),
      全集合当前拆分方式: 全字根当前拆分方式,
      全集合字根序列: 全字根当前拆分方式.拆分方式
        .map((y) => y.字根)
        .slice(0, 3),
    };
    return ok(新分析);
  }
}

export type {
  冰雪飞花部件分析,
  张码部件分析,
  拆分方式与评价,
  逸码拆分方式,
  逸码部件分析,
  部件分析器,
  首末取大部件分析,
  默认部件分析,
};
export {
  二笔部件分析器,
  冰雪飞花分析器,
  冰雪飞花部件分析器,
  张码部件分析器,
  计算张码补码,
  逸码部件分析器,
  部件,
  首末取大部件分析器,
  默认部件分析器,
};


