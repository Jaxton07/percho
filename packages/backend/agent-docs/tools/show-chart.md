# 聊天内图表：`show_chart`

用 `show_chart({option, palette?})` 在聊天中展示交互图表，不要把 ECharts 代码块当成已绘图。必须传纯 JSON 对象，不能传序列化成字符串的 `option`。工具成功返回 `Chart ready.` 与 `details.chart`，表示数据已通过校验，**不表示窗口已渲染或已保存文件**。图表卡片由 Percho 显示，用户可切换图例、「放大图表」或「查看图表参数」后「复制图表参数」；悬停提示由应用提供，不传自定义 `tooltip`。

## 四种可直接调用的示例

**折线 `line`：**适合有顺序的类别或日期。一个类目轴和一个数值轴，每条系列的数据与类目一一对应，`null` 表示断点，`0` 是有效值。`smooth` 和 `lineStyle` 仅用于折线。

<!-- example: line -->
```json
{
  "option": {
    "title": {"text":"练习用时", "subtext":"示意数据"},
    "xAxis": {"type":"category", "data":["周一","周二","周三"]},
    "yAxis": {"type":"value", "name":"分钟", "min":0, "max":60},
    "series": [{"type":"line", "name":"练习", "data":[30,null,45], "smooth":false,
                "lineStyle":{"color":"#2563eb", "width":2, "opacity":0.8, "type":"dashed"}}]
  }
}
```

**柱状 `bar`：**适合比较类别；例子把类目放在 `yAxis` 画横条。一个类目轴和一个数值轴，长度须一致；数值允许负数和零，缺失用 `null`。`barWidth` 仅用于柱状。

<!-- example: bar -->
```json
{
  "palette":"berry",
  "option": {
    "xAxis":{"type":"value", "name":"项"},
    "yAxis":{"type":"category", "data":["甲组","乙组"]},
    "series":[
      {"type":"bar", "name":"方案一", "data":[4,8], "barWidth":"35%",
       "itemStyle":{"color":"rgba(120,40,160,80%)", "opacity":0.9, "borderColor":"#421", "borderWidth":1}},
      {"type":"bar", "name":"方案二", "data":[0,-2], "color":"teal"}
    ],
    "legend":{"selected":{"方案二":false}}
  }
}
```

**饼图 `pie`：**用于正量的占比；只允许一个系列，不设轴。每项是 `{name,value,itemStyle?}`，其名称非空且互异，值为非负数。双元素 `radius` 可做环形；`dimensions` 是两个文本标签，第二个可为提示内容补充单位。交互图例按扇区名称切换，可见占比按当前可见扇区计算。

<!-- example: pie -->
```json
{
  "palette":"lagoon",
  "option":{"color":["#0891b2","#38bdf8"], "series":[
    {"type":"pie", "name":"分类", "radius":["40%","72%"], "dimensions":["类别","项"],
     "data":[{"name":"甲类", "value":6}, {"name":"乙类", "value":4, "itemStyle":{"color":"navy"}}]}
  ], "legend":{"selected":{"乙类":true}}}
}
```

**散点 `scatter`：**用于两项数字的关系；两个轴都是 `value`，每个点是有限数字对 `[x,y]`，不是 `{x,y}`，也不接受缺一项或 `null`。`dimensions` 标记两个坐标的含义，`symbolSize` 仅用于散点。

<!-- example: scatter -->
```json
{
  "palette":"sunny",
  "option": {
    "xAxis":{"type":"value", "name":"小时"},
    "yAxis":{"type":"value", "name":"分"},
    "series":[{"type":"scatter", "name":"样本", "dimensions":["练习时间","测验成绩"],
               "symbolSize":9, "data":[[1,4],[2,6],[3,8]]}]
  }
}
```

## 支持字段与限制

只允许下表中的字段，不是完整 ECharts 配置；各行列出的字段仍受结构限制。

| 对象 | 字段 | 限制 |
| --- | --- | --- |
| `request` | `option`, `palette` | `option` 必填；`palette` 可省略。 |
| `result` | `version`, `option`, `palette` | 这是 `details.chart` 的返回结构，不是调用参数；`version` 为 1。 |
| `option` | `title`, `xAxis`, `yAxis`, `legend`, `color`, `series` | `series` 必填、非空，所有系列同一类型；坐标轴规则见四类示例。 |
| `title` | `text`, `subtext` | 可选文本。 |
| `axis` | `type`, `data`, `name`, `min`, `max` | `xAxis`/`yAxis` 都是单个对象。`category` 必须带文本数组 `data`，不设上下界；`value` 不传 `data`，可选有限数上下界，两者都给时 `min < max`。`name` 可说明轴含义或单位。 |
| `series` | `type`, `name`, `data`, `smooth`, `color`, `itemStyle`, `lineStyle`, `barWidth`, `radius`, `dimensions`, `symbolSize` | 前三项必填；系列名非空、互异。仅折线有布尔 `smooth` 和 `lineStyle`；仅柱状有 `barWidth`；仅饼图有 `radius`；仅散点有非负有限数字 `symbolSize`。仅饼图和散点有 `dimensions`，恰好两个文本。 |
| `pieItem` | `name`, `value`, `itemStyle` | 饼图数据项；前两项必填，样式可选。整图总和及初始可见总和须有限；正总和若小到无法计算有限角度也拒绝，不自动缩放。 |
| `itemStyle` | `color`, `opacity`, `borderColor`, `borderWidth` | 颜色见下，透明度为 0–1，边框宽度为非负有限数字。 |
| `lineStyle` | `color`, `width`, `opacity`, `type` | 宽度为非负有限数字，透明度为 0–1，线型为 `solid`、`dashed` 或 `dotted`。 |
| `legend` | `selected` | 对象：已有系列名（饼图为扇区名）映射到布尔值，仅设初始可见性；不写则默认显示。不要用它传 ECharts 的图例位置或布局。 |

- 调色板：`sky`（默认）、`berry`、`lagoon`、`sunny`。
- 可用非空 `option.color` 数组替换配色（最多和系列上限一样多）；显式样式颜色优先。一般 `itemStyle.color` 优先于系列 `color`，折线可用 `lineStyle.color` 单独指定线色，饼图可在数据项进一步指定颜色。
- 安全颜色：`#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa`，基本色名如 `red`、`teal`、`transparent`，或逗号分隔的 `rgb`/`rgba`/`hsl`/`hsla`（分别为三或四个有限十进制分量）。RGB 分量为百分数或带前导数字的十进制数；HSL 色相用数字、饱和度和亮度用百分数；alpha 也可用百分数。不要用 CSS 变量、现代空格分隔写法或 URL。
- `barWidth` 和 `radius` 可用非负的有限像素数字或 0–100% 的百分数字符串；`radius` 还可用内外半径的二元素数组。除这些明确接受字符串的参数外，数字不使用数字字符串。
- `series` 最多 **20** 个；各系列 `data` 共最多 **10,000** 项（连 `null` 也计数，每个散点算一项）。`option` 的 JSON 最多 **131,072** UTF-8 字节、深度 **10**、结构节点 **50,000**。超限时先缩减系列或汇总数据，并说明汇总方式，不假装展示了所有明细。
- 不允许 `tooltip`、`grid`、`graphic`、`toolbox`、`dataset`、回调、脚本、HTML 渲染、链接或外部资源。仅使用白名单，不把其他 ECharts 选项混入请求。

## 无数据与常见错误

空系列数据、全 `null` 的折线/柱状、总和为零的饼图可通过校验；无可绘制数据时会显示「暂无可绘制数据」，饼图总和为零时提示「合计为零，暂无可计算占比」；不是工具失败。仍须提供合法结构（例如折线的空类目与空数据长度一致）；不要把无数据改成假的零值。

<!-- example: no-data -->
```json
{"option":{"series":[{"type":"pie","name":"分类","data":[{"name":"甲类","value":0}]}]}}
```

**以下是会被拒绝的反例，修正后再调用。**

- 数据使用了数字字符串；把 `"4"` 改成数字 `4`。同理，`option` 本身不能用 JSON 字符串传入。

<!-- example: numeric-string -->
```json
{"option":{"xAxis":{"type":"category","data":["甲"]},"yAxis":{"type":"value"},"series":[{"type":"bar","name":"甲组","data":["4"]}]}}
```

- 混用折线与柱状；改成两张图，或经用户同意统一图型。

<!-- example: mixed-types -->
```json
{"option":{"xAxis":{"type":"category","data":["甲"]},"yAxis":{"type":"value"},"series":[{"type":"line","name":"方案一","data":[3]},{"type":"bar","name":"方案二","data":[4]}]}}
```

- 数值轴上下界倒置；改成 `min:0`、`max:10`，或省略边界。

<!-- example: axis-bounds -->
```json
{"option":{"xAxis":{"type":"value","min":10,"max":0},"yAxis":{"type":"value"},"series":[{"type":"scatter","name":"样本","data":[[1,2]]}]}}
```

- `opacity` 不是百分数，也不使用 0–100；例如把 `80` 改为 `0.8`。

<!-- example: bad-opacity -->
```json
{"option":{"series":[{"type":"pie","name":"分类","itemStyle":{"opacity":80},"data":[{"name":"甲类","value":2}]}]}}
```

- 不支持传 `tooltip`；去掉该字段，使用应用内建的悬停提示。

<!-- example: extra-field -->
```json
{"option":{"tooltip":{"show":true},"series":[{"type":"pie","name":"分类","data":[{"name":"甲类","value":2}]}]}}
```
