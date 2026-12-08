import {
  ModalForm,
  ProFormGroup,
  ProFormSelect,
  ProFormSwitch,
} from "@ant-design/pro-components";
import { Button } from "antd";
import { type 笔画名称, 默认分类器 } from "hanzi-chai";
import { useAtom, 退化配置原子 } from "~/atoms";
import ProFormListMovable from "./ProFormListMovable";

export default function Degenerator() {
  const [degenerator, setDegenerator] = useAtom(退化配置原子);
  const initialValue = {
    no_cross: degenerator.no_cross,
    no_insert_between_heng: degenerator.no_insert_between_heng,
    不分平笔: degenerator.不分平笔 ?? true,
    散件不隔开: degenerator.散件不隔开 ?? true,
    严格拓扑: degenerator.严格拓扑 ?? false,
    忽略笔顺: degenerator.忽略笔顺 ?? false,
    feature: Object.entries(degenerator.feature ?? {}).map(([from, to]) => ({
      from,
      to,
    })),
  };
  const options = Object.keys(默认分类器).map((feature) => ({
    label: feature,
    value: feature,
  }));
  return (
    <ModalForm<{
      no_cross: boolean;
      no_insert_between_heng: boolean;
      不分平笔: boolean;
      散件不隔开: boolean;
      严格拓扑: boolean;
      忽略笔顺: boolean;
      feature: { from: 笔画名称; to: 笔画名称 }[];
    }>
      trigger={<Button>配置字根认同规则</Button>}
      title="字根认同"
      initialValues={initialValue}
      layout="horizontal"
      onFinish={async (values) => {
        const acc = {} as Record<笔画名称, 笔画名称>;
        values.feature.forEach(({ from, to }) => {
          acc[from] = to;
        });
        setDegenerator({
          no_cross: values.no_cross,
          no_insert_between_heng: values.no_insert_between_heng,
          不分平笔: values.不分平笔,
          散件不隔开: values.散件不隔开,
          严格拓扑: values.严格拓扑,
          忽略笔顺: values.忽略笔顺,
          feature: acc,
        });
        return true;
      }}
    >
      <ProFormListMovable name="feature" alwaysShowItemLabel>
        <ProFormGroup>
          <ProFormSelect
            name="from"
            label="认为"
            options={options}
            fieldProps={{ style: { width: 100 } }}
          />
          <ProFormSelect
            name="to"
            label="等同于"
            options={options}
            fieldProps={{ style: { width: 100 } }}
          />
        </ProFormGroup>
      </ProFormListMovable>
      <ProFormSwitch name="no_cross" label="相交不拆" />
      <ProFormSwitch name="no_insert_between_heng" label="横间不穿心" />
      <ProFormSwitch
        name="不分平笔"
        label="不分平笔"
        tooltip="平撇、平点、平捺按撇、点、捺处理（底层不再区分这三种平写）"
      />
      <ProFormSwitch
        name="散件不隔开"
        label="上下散件不隔"
        tooltip="只判上下结构：能被**水平直线**切的字根（吕、亘、鳥 的千二），落到不相邻笔画上时，中间夹着不与它相交的笔画就作废；左右结构的散件不拦（拆开往往更对称）"
      />
      <ProFormSwitch
        name="严格拓扑"
        label="严格拓扑"
        tooltip="「连」要看谁的端点在连谁（端点/中段），不再只比交/连/离；关=原来的粗判据"
      />
      <ProFormSwitch
        name="忽略笔顺"
        label="忽略笔顺"
        tooltip="字根匹配不看笔顺：只要求笔画名与拓扑关系一致，部件下标不必递增；码序仍按字面笔顺"
      />
    </ModalForm>
  );
}
