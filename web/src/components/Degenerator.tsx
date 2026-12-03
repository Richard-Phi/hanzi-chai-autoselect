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
        label="散件不隔开"
        tooltip="能被一条直线切开的字根（吕、彡、爻），落到部件里不相邻的笔画上时，跨进那道缝的笔画会让这个切片作废"
      />
    </ModalForm>
  );
}
