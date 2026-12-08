import { describe, expect, it } from "bun:test";
import {
  部件,
  部件字根,
  补全退化配置,
  默认退化配置,
  type 矢量笔画数据,
} from "../src/index.js";
import { 字符 } from "../src/unicode.js";

const 占位字符 = (() => {
  const r = 字符.从码位创建(0x4e00);
  if (!r.ok) throw r.error;
  return r.value;
})();

let 序号 = 900;
const 造 = (笔画列表: 矢量笔画数据[]) =>
  new 部件({
    id: ++序号,
    type: "component",
    operator: undefined,
    references: undefined,
    strokes: 笔画列表,
  });

const 作根 = (笔画列表: 矢量笔画数据[]) =>
  new 部件字根(占位字符, 造(笔画列表));

const 横 = (x0: number, x1: number, y: number): 矢量笔画数据 => ({
  feature: "横",
  start: [x0, y],
  curveList: [{ command: "h", parameterList: [x1 - x0] }],
});

const 竖 = (x: number, y0: number, y1: number): 矢量笔画数据 => ({
  feature: "竖",
  start: [x, y0],
  curveList: [{ command: "v", parameterList: [y1 - y0] }],
});

/** 一个开口框：三笔互相连着，自身切不开；两个上下叠起来就是 吕 那种散件 */
const 框 = (y: number): 矢量笔画数据[] => [
  竖(10, y, y + 20),
  横(10, 40, y + 20),
  竖(40, y, y + 20),
];

/**
 * 两个入口都得走同一套散件判定：`生成二进制切片列表` 给智能选根用，
 * `生成新二进制切片列表` 是拆分主路径（`生成二进制字根映射` → `给出部件分析`，
 * repertoire 的静态试算缓存也直接调它）。2026-12-03 之前后者漏了这段，
 * 网页拆分里「上下不隔」整个不生效。
 */
const 入口们 = [
  ["生成二进制切片列表", (容器: 部件, 根: 部件字根, 退化: 未知) => 容器.生成二进制切片列表(根, 退化 as never)],
  ["生成新二进制切片列表", (容器: 部件, 根: 部件字根, 退化: 未知) => 容器.生成新二进制切片列表(根, 退化 as never)],
] as const;

type 未知 = Record<string, unknown>;

const 切 = (
  入口: (typeof 入口们)[number][1],
  容器: 部件,
  根: 部件字根,
  退化: 未知,
) => 入口(容器, 根, 退化).map((b) => 容器.二进制转索引(b));

describe("补全退化配置：方案里只写了部分字段", () => {
  it("没写 上下不隔 → 按缺省补成 true（双乱.yaml 就是这种）", () => {
    expect(补全退化配置({ no_cross: false }).上下不隔).toBe(true);
  });

  it("明确关掉就尊重", () => {
    expect(补全退化配置({ 上下不隔: false }).上下不隔).toBe(false);
  });

  it("没有 degenerator → 整套默认", () => {
    expect(补全退化配置(undefined)).toBe(默认退化配置);
  });

  it("不往方案里塞默认 feature（否则拆分口径会变）", () => {
    expect(补全退化配置({ no_cross: false }).feature).toBeUndefined();
  });
});

describe.each(入口们)("上下不隔（%s）", (_, 入口) => {
  // 散件：两横上下叠放
  const 两横根 = 作根([横(10, 90, 0), 横(10, 90, 20)]);
  const 切两横 = (笔画: 矢量笔画数据[], 退化: 未知) =>
    切(入口, 造(笔画), 两横根, 退化);

  it("空隙里夹着一条与根不相交的短竖 → 算隔开，不许跨笔（瓦 里 乓下）", () => {
    const 笔画 = [横(10, 90, 0), 竖(50, 5, 15), 横(10, 90, 20)];
    expect(切两横(笔画, {})).toEqual([[0, 2]]);
    expect(切两横(笔画, { 上下不隔: true })).toEqual([]);
  });

  it("长竖从空隙中穿过去（与两横相交）→ 不算隔开（勤 里 革 的竖穿过 二 的两横）", () => {
    const 笔画 = [横(10, 90, 0), 竖(50, -40, 60), 横(10, 90, 20)];
    expect(切两横(笔画, { 上下不隔: true })).toEqual([[0, 2]]);
  });

  it("只看「有一段落在缝里」，不看整笔是否都在缝里（切向无限长，长笔也算）", () => {
    const 超长 = [横(10, 90, 0), 横(-2000, 2000, 10), 横(10, 90, 20)];
    const 结果 = 切两横(超长, { 上下不隔: true });
    expect(结果.some((x) => x.join() === "0,2")).toBe(false); // [0,2] 仍被拦
    expect(结果.some((x) => x.join() === "0,1")).toBe(true); // 相邻的一对不受影响
  });

  it("只从端点挂下去、不与根相交（连）→ 仍算隔开（瓦 里 乓下：竖提挂在顶横端点上）", () => {
    const 笔画 = [横(10, 90, 0), 竖(10, 0, 60), 横(10, 90, 20)];
    expect(切两横(笔画, { 上下不隔: true })).toEqual([]);
  });

  it("两横落在相邻笔画上 → 照常认", () => {
    expect(切两横([横(10, 90, 0), 横(10, 90, 20)], { 上下不隔: true })).toEqual(
      [[0, 1]],
    );
  });

  it("每一刀都要过：三 的空隙里各夹一条整横 → 拦", () => {
    const 三根 = 作根([横(10, 90, 0), 横(10, 90, 20), 横(10, 90, 40)]);
    const 被隔 = 造([
      横(10, 90, 0),
      竖(50, 5, 15),
      横(10, 90, 20),
      竖(50, 25, 35),
      横(10, 90, 40),
    ]);
    const 含 = (列表: number[][], 目标: number[]) =>
      列表.some((x) => x.join() === 目标.join());
    expect(含(切(入口, 被隔, 三根, {}), [0, 2, 4])).toBe(true);
    expect(含(切(入口, 被隔, 三根, { 上下不隔: true }), [0, 2, 4])).toBe(false);
    const 连续 = 造([横(10, 90, 0), 横(10, 90, 20), 横(10, 90, 40)]);
    expect(切(入口, 连续, 三根, { 上下不隔: true })).toEqual([[0, 1, 2]]);
  });

  it("吕 这种「每块内部都连着」的叠放也算散件：中间插一笔就拦", () => {
    const 吕根 = 作根([...框(0), ...框(40)]);
    const 干净 = 造([...框(0), ...框(40)]);
    const 夹一笔 = 造([...框(0), 横(10, 40, 30), ...框(40)]);
    expect(切(入口, 干净, 吕根, { 上下不隔: true })).toEqual([
      [0, 1, 2, 3, 4, 5],
    ]);
    expect(切(入口, 夹一笔, 吕根, {})).toEqual([[0, 1, 2, 4, 5, 6]]);
    expect(切(入口, 夹一笔, 吕根, { 上下不隔: true })).toEqual([]);
  });

  it("只有斜线切得开的根**不再是**散件（切向只剩水平）→ 跨笔不拦", () => {
    // 两笔都是 45° 斜笔，x、y 范围都交叠，只有 135° 斜线切得开；
    // 斜切已经取消，所以它不算上下散件，中间那笔不拦。
    const 斜甲: 矢量笔画数据 = {
      feature: "撇",
      start: [40, 20],
      curveList: [{ command: "c", parameterList: [10, 10, 30, 30, 40, 40] }],
    };
    const 斜乙: 矢量笔画数据 = {
      feature: "撇",
      start: [10, 40],
      curveList: [{ command: "c", parameterList: [10, 10, 20, 20, 30, 30] }],
    };
    const 根 = 作根([斜甲, 斜乙]);
    const 容器 = 造([斜甲, 竖(50, 44, 56), 斜乙]);
    expect(切(入口, 容器, 根, { 上下不隔: true })).toEqual([[0, 2]]);
  });

  it("切不开的根（人：两笔共用起点）不是散件，跨笔不拦", () => {
    const 撇: 矢量笔画数据 = {
      feature: "撇",
      start: [50, 0],
      curveList: [{ command: "c", parameterList: [-10, 20, -20, 30, -30, 40] }],
    };
    const 捺: 矢量笔画数据 = {
      feature: "捺",
      start: [50, 0],
      curveList: [{ command: "c", parameterList: [10, 20, 20, 30, 30, 40] }],
    };
    const 人根 = 作根([撇, 捺]);
    const 容器 = 造([撇, 横(10, 90, 50), 捺]);
    expect(切(入口, 容器, 人根, { 上下不隔: true })).toEqual([[0, 2]]);
  });
});
