# 多语种翻译门禁（可解锁扩展模块）

> **加载触发条件**：仅当任务明确涉及多语种网站适配、文章/产品页翻译、Polylang/WPML 多语言交付或 `hreflang` 校验时，才读取本文件并启用 `--mode multilingual`。单语种 SEO 任务无需加载。

本模块将经过实测的多语种安全上线机制（术语库、禁用词、英文残留门禁、数字/型号/URL 守恒、结构对齐、`hreflang` 互指）封装为确定性检查，避免因机翻直挂或大量未翻重复页触发 Google「滥用规模化内容（Scaled content abuse）」。

---

## 一、运行方式

### 1. 单篇源文 vs 译文比对
```bash
node /Users/ahao/.agents/skills/seo-verify/scripts/verify-content.mjs \
  --mode multilingual \
  --source <英文源文.md|html|json> \
  --target <小语种译文.md|html|json> \
  --target-lang es \
  [--glossary <术语库.json>] \
  [--max-source-ratio 0.15] \
  [--format summary|json]
```

### 2. 多语种批量交付包验证
```bash
node /Users/ahao/.agents/skills/seo-verify/scripts/verify-content.mjs \
  --mode multilingual \
  --input <translation-batch.json> \
  [--glossary <术语库.json>] \
  [--hreflang-map <hreflang-map.json>] \
  [--max-source-ratio 0.15] \
  [--format summary|json]
```

批量输入 JSON 结构（字段精简，无需额外 Manifest）：
```json
{
  "site": "https://example.com",
  "items": [
    {
      "id": "post-1137-es",
      "target_lang": "es",
      "source_url": "https://example.com/guide/",
      "target_url": "https://example.com/es/guide/",
      "source_title": "...",
      "target_title": "...",
      "source_content": "<p>...</p>",
      "target_content": "<p>...</p>"
    }
  ]
}
```

### 3. 术语库与保护词 JSON 格式（可选）
```json
{
  "do_not_translate": ["Hengsheng Packaging", "SidePouch", "Autobag", "LDPE", "HDPE"],
  "terms": [
    {
      "en": "poly bag",
      "es": "bolsa de polietileno",
      "de": "Polybeutel",
      "pt": "saco de polietileno",
      "vi": "túi nilon PE",
      "forbid": {
        "de": ["Riemen", "Gurt"],
        "pt": ["fitilho"]
      }
    }
  ]
}
```

---

## 二、多语种确定性规则码表

### 硬门禁（`HARD_FAIL` — 仅阻断对应语种/条目，不阻断其他合格语种）

| 规则码 | 检查内容 | 默认阈值与设计细节 |
| --- | --- | --- |
| `SOURCE_RESIDUAL_EXCEEDED` | 目标语种正文残留过多未翻译的源语言（英文）文字 | 默认 `> 15%` 拒发（`--max-source-ratio` 可调）。自动剔除受保护品牌、型号、URL、化学/材质缩写（`LDPE`/`HDPE`/`PP`/`ISO`/`EN`/`ASTM`）与单位；拉丁语系按英文停用词 + 未翻 3-gram 片段精准判定，非拉丁语系（日/韩/阿/俄/泰等）按非保护拉丁词占比判定，避免误伤正常西/德/葡/越词汇 |
| `PROTECTED_NUMBER_DRIFT` | 源文中的关键数字、规格尺寸、型号编号、标准编号或金额在译文中丢失或被篡改 | 自动兼容欧陆小数点/千位格式（如 `3.5` ↔ `3,5`），严防把 `8 μm` 改错或吞掉型号 |
| `PROTECTED_URL_DRIFT` | 源文中的链接被删改、破坏或数量失衡 | 允许同站合法添加目标语种目录前缀（如 `/es/`），拦截空链/断链/篡改域名 |
| `BRAND_TRANSLATED_AWAY` | 术语库 `do_not_translate` 中在源文出现过的品牌/公司名在译文中被翻没 | 保证品牌实体与 GEO 识别一致 |
| `FORBIDDEN_TERM_HIT` | 译文命中术语库 `forbid[target_lang]` 中的行业易错机翻词 | 返回命中词、所在位置及术语库推荐替换词 |
| `HTML_STRUCTURE_DRIFT` | 译文丢失关键 HTML 结构块（如标题 `h2`/`h3`、表格行 `tr`、链接数、图片数严重缺失） | 贯彻“链接和格式不交给模型，模型只翻字” |
| `SEVERE_TRUNCATION` | 译文句数或长度相对源文断崖式缺失（> 30% 漏翻） | 拦截大模型偷懒跳过后半段 |
| `HREFLANG_INVALID` | （提供 `--hreflang-map` 或页面源码时）缺少自指、缺 `x-default`、多语种共用同一 URL、或两页未双向互指 | Google 明确说明两页不互指将忽略标记 |

### 复核提醒（`REVIEW_NEEDED` — 不阻断，但建议快速看一眼）

| 规则码 | 检查内容 | 说明 |
| --- | --- | --- |
| `SOURCE_RESIDUAL_WARNING` | 残留源语言占比介于 `5%–15%` | 提醒检查是否漏翻表格表头、按钮或某段 FAQ |
| `SENTENCE_COUNT_DRIFT` | 句数偏差在 `15%–30%` 之间（已自动忽略 `in.`、`e.g.`、`Ltd.`、小数点等缩写点） | 排查是否吞句或把缩写点误拆（类似 `in.` 的点被译掉的真实坑） |
| `GLOSSARY_TERM_MISSED` | 源文包含某核心术语，但译文未命中术语库推荐译法（兼容词形变化前缀） | 提醒核对是否混用了非行业叫法 |

---

## 三、翻译提示与上线前节奏建议（供人工决策，不构成脚本阻断）

1. **Prompt 拆分技巧**：把“**意思不许改**”与“**句式必须符合目标市场地道 B2B 表达**”分成两条独立要求，避免模型只顾直译变生硬。
2. **上线前节奏（参考经验线，非强制脚本阻塞）**：
   - 主站英文在 GSC 最近 28 天日均展示站稳（参考经验线 ≥ 1,000）后再启动小语种；
   - 首批选 **2–5 个**真实高需求语种（用目标国当地行业说法查量，剔除歧义假需求，越南语等带声调语种务必核对声调差异）；
   - 新语种在 WordPress（如 Polylang）先保持**停用/隐藏**，待译文覆盖 ≥ 80%、语言首页与菜单配好、并且本门禁跑通后再正式对外开放；
   - 前台提供手动语言切换器，**不按浏览器语言自动跳转**。
3. **独立复核与 Liveness 同样适用**：若某单一语种未过门禁（如西语/德语全过，仅法语英文残留 18%），**只隔离法语退回重翻（最多 2 轮），其余合格语种正常放行**。
