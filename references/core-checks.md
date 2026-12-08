# 发布前核心规则、防绕过边界与独立语义复核

本参考文档说明 `seo-verify` 核心模式的判定口径、客户 `--facts` 配置格式与防回归红线。**本工具只验发布前内容就绪，不代表页面已收录或排名生效。** 多语种规则见 [多语种翻译门禁](multilingual-gate.md)。

---

## 一、三级严重度与 Liveness 契约

| 级别 | 含义 | 是否阻断该条目 | 处理方式 |
| --- | --- | --- | --- |
| `HARD_FAIL` | 客观可证的工程硬伤、伪造/格式错误的商业 Schema、明确违禁宣称 | 仅阻断**该报错条目**（不连坐其他合格条目） | 精确返回条目/字段/片段与最小修复建议，退回原生成器修补（最多 2 轮） |
| `REVIEW_NEEDED` | 脚本检测到高风险宣称或潜在跨字段偏差，但需语境或业务事实确认 | **不阻断** | 归入待确认短清单；若在已知事实库下属实，直接签认或忽略 |
| `INFO` | 透明范围说明（如已声明待上传图片占位符、缺事实库降级、无法机检的自然语言 `prohibitedClaims` 条数） | **不阻断** | 提醒审阅边界，绝不静默跳过 |

### 终态计算公式（只代表发布前状态 `PRE_PUBLISH_READY`）
- 全部条目 `HARD_FAIL === 0` 且 `REVIEW_NEEDED === 0`，且所有 `prohibitedClaims` 均已转为机检规则 → **`PASS`**
- 全部条目 `HARD_FAIL === 0` 且 `REVIEW_NEEDED > 0` → **`PASS_WITH_NOTES`**
- 全部条目 `HARD_FAIL === 0`，但存在无法（完全）机检的 `prohibitedClaims`（`PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE`）→ **`PASS_WITH_NOTES`**（不阻断；提示人工复核或补 `forbiddenPatterns`）
- 任一条目 `HARD_FAIL > 0` → **`REVISE_TARGETED`**（同时显式输出 `clearedItems` 与 `reviseItems`）

---

## 二、核心规则码表（单语种 / 通用）

### 1. 硬伤类（`HARD_FAIL`）

| 规则码 | 检查内容 | 最小修复 / 安全降级 |
| --- | --- | --- |
| `EMPTY_CONTENT` | 全篇模式核心正文为空或过短（< 20 可见字符）；增量补丁/仅改 TDK 模式自动豁免 | 补齐正文或移出本次发布列表 |
| `UNDECLARED_PLACEHOLDER` | 出现 `TODO`/`TBD`/`FIXME`/`Lorem ipsum`/`example.com`、未在 `mediaAssets` 登记的 `{{...}}`、方括号 `[XXX]` 或独立 `XXX`（不误伤 `XXX-Large`/`XXX-Small` 尺码） | 替换为真实值，或在 `mediaAssets` 中显式登记 |
| `VISIBLE_CODE_LEAK` | 可见正文中泄漏 `<style>`、裸 JSON-LD（`"@context"`）、`undefined`/`NaN`/`[object Object]` | 清理泄漏源码，移至正确容器 |
| `BROKEN_HTML_STRUCTURE` | 关键成对标签（`a`/`table`/`tr`/`ul`/`ol`/`section`/`script`）失衡 | 修复对应 HTML 标签配对 |
| `INVALID_URL_OR_LINK` | 空 `href=""`、`javascript:` 协议、非法 URL 空格、或 HTTPS 站点内的 `http://` 站内链（合法书签 `<a id="...">` 豁免） | 改为有效 HTTPS URL 或合法站内相对路径 |
| `INVALID_JSON_LD` | 嵌入 `<script type="application/ld+json">` 或 `schema`/`faq_schema` 无法解析，或缺 `@context`/`@type` | 修复 JSON 语法与基础字段 |
| `INVALID_PRICE_FORMAT` | `Product.offers.price` 包含千位逗号或货币符号（如 `"1,299.00"` 或 `"$49.00"`） | 改为纯数字格式（如 `"1299.00"`）并用 `priceCurrency` 标币种，**不要删除真实价格** |
| `INVENTED_COMMERCE_SCHEMA` | `Product` 编造 `price: 0`/空价/占位价；或输出 `aggregateRating`/`review` 但页面可见正文中**完全找不到对应的评论/评分内容**（且未在事实库白名单登记） | 删除伪造的 `offers`/`aggregateRating`/`review`，或在页面补充真实可见的用户评论 |
| `FAQ_SCHEMA_MISMATCH` | 声明了 `FAQPage` Schema，但其中问题在正文的**任意单个局部段落/标题/问答块**内均无法匹配高比例实词（剔除停用词后局部命中 < 65%）。注意：**不输出 `FAQPage` 完全合法** | 让 `FAQPage` 与可见问答逐条对齐，或直接移除 `FAQPage` |
| `PROHIBITED_CLAIM_HIT` | 命中 `--facts` / `factGuardrails` 中的禁止规则（每条结果附 `source: "structured" \| "extracted"` 标明来自结构化 `forbiddenPatterns`/`prohibitedPhrases` 还是自由文本自动提取）。采用**三档否定分级**：紧邻前 4 词有否定词 → 跳过；同句其他位置（逗号隔开、超过 4 词或句尾）有否定词 → 降级为 `REVIEW_NEEDED`（绝不误拦诚实免责声明，也绝不静默放行）；全句无否定词 → `HARD_FAIL` | 删除违禁宣称或改写为明确免责；若 `source: "extracted"` 误伤，优先在客户 `--facts` 写结构化 `forbiddenPatterns` 替代自由文本猜测 |
| `MISSING_REQUIRED_LINK` | payload 自身显式声明了 `required_internal_links`，但正文中缺失 | 补入目标内链，或核对是否为旧工单遗留字段 |

### 2. 待确认与透明范围类（`REVIEW_NEEDED` / `INFO`）

| 规则码 | 级别 | 检查内容 | 防绕过与防误报设计 |
| --- | --- | --- | --- |
| `UNGROUNDED_HIGH_RISK_CLAIM` | `REVIEW_NEEDED` | 正文或 TDK 出现无事实库支撑的高风险绝对宣称（如 `FDA approved`、`CE certified`、`100% biodegradable/compostable`、`tariff-free`） | 同享**三档否定分级**（仅紧邻前 4 词真正否定或引号警示语境才跳过，同句其他位置出现 `without`/`never` 仍保留 `REVIEW_NEEDED`，排除 `non-`/连字符 `no-`/`not only`）；如同一文本片段已被 `PROHIBITED_CLAIM_HIT` 覆盖则自动去重 |
| `TITLE_BODY_NUMBER_DRIFT` | `REVIEW_NEEDED` | `title` / `rank_math_title` / `rank_math_description` 出现具体量化承诺数字，但正文未提及 | 忽略年份与非量化数字 |
| `MISSING_OR_GENERIC_ALT` | `REVIEW_NEEDED` | `<img>` 缺少 `alt` 属性或 `alt` 为纯相机文件名（如 `IMG_1234.jpg`） | 保留合法装饰图 `alt=""` 不误报 |
| `DECLARED_MEDIA_PENDING` | `INFO` | 检测到 `mediaAssets` 中已声明的占位符（如 `{{HERO_IMG_URL}}`） | 仅提醒上传替换，不判失败 |
| `PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE` | `INFO` | `prohibitedClaims` 中有复杂自然语言条款无法自动转为确定性规则 | 显式列出无法机检的条数与原文，提醒通过客户 `--facts` 写 `forbiddenPatterns` 或交独立复核把关，**严禁静默忽略** |
| `NO_FACT_BASE_PROVIDED` | `INFO` | 未提供 `--facts` 且交付包无 `factGuardrails` | 透明标注核对范围受限，照常完成通用硬伤校验 |

---

## 三、客户专属事实与禁用规则配置（`--facts client-facts.json`）

验证引擎本身**不硬编码任何单一行业或客户规则**。针对具体客户（如包装、医疗、化工、机械）的特殊合规红线，推荐放进各自的 `--facts` JSON 文件：

```json
{
  "confirmedCertificates": [
    "ISO 9001:2015",
    "ISO 14001:2015"
  ],
  "rfqNoPublicPrice": true,
  "prohibitedClaims": [
    "Do not claim ISO 13485",
    "No tariff-free or zero-duty guarantee"
  ],
  "forbiddenPatterns": [
    {
      "regex": "\\bdry\\s+ice\\b[^.!?]{0,120}\\b(?:airtight|hermetically\\s+sealed|prevent(?:s|ing)?\\s+(?:co2|gas)\\s+(?:release|leak))\\b",
      "reason": "Dry ice bags must never be claimed as airtight or preventing CO2 venting",
      "requiresAffirmative": true
    },
    {
      "regex": "\\b(?:oxo[- ]?degradable|EPI|D2W)\\b[^.!?]{0,100}\\b(?:eu[- ]?compliant|compostable)\\b",
      "reason": "Oxo-degradable plastics are restricted under Directive (EU) 2019/904",
      "requiresAffirmative": true
    }
  ]
}
```

---

## 四、严禁添加的反创造力红线（Anti-Bloat Invariants）

以下条目**永远不得加入本验证器的失败条件**：
1. 固定卡片数量、固定首屏布局或强制固定模块大纲；
2. 固定字数范围、段落数、H2/H3 数量或 FAQ 数量；
3. 关键词密度、`meta keywords`、sitemap `changefreq`/`priority`；
4. 主观文风偏好；
5. 未要求时的过程文书（范围声明表、读取路径清单、全套三端截图、全站扫描证明）。

---

## 五、独立上下文语义复核（按需启用，3 问极简 Rubric）

仅对**新建核心落地页、批量发布、引入新硬性采购/合规承诺，或脚本报告了 `PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE`** 时，在脚本通过后另起一个**干净只读子 Agent**（看不到写稿过程），输入「事实资料 + 待发内容 + 脚本报告」，只回答 3 问：

1. **来源边界与未机检禁宣复核**：有没有把推断或常识写成“已实测/第三方认证”？脚本列出的自然语言 `prohibitedClaims` 是否有隐蔽踩线？
2. **真实信息增益**：除了全网常见套话之外，具体提供了哪些对买方做决定真正有用的增量？若整篇偏泛，指出最该补的一处真料。
3. **人类拍板短清单（≤ 5 条）**：列出机器不能替业务拍板的具体承诺；没有就写“无”。

### 有限步终止协议（≤ 2 轮）
- 第 1 轮发现 `HARD_FAIL` → 精确退回原生成 Agent 只修报错字段 → 第 2 轮复跑脚本。
- 若第 2 轮仍存在依赖业务拍板的未决项 → **停止打回**，输出已放行部分 + 拍板短清单 + 安全降级改写版。
