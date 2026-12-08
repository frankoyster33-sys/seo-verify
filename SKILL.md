---
name: seo-verify
description: 发布前检查草稿、HTML、WordPress payload 或多语种译文，拦截违禁宣称、伪造 Schema、孤儿占位符、坏链接与翻译硬伤（只验发布前内容是否可安全上线，不代表已收录、排名提升或 SEO 生效）。适用于 check draft before publish、verify WP payload、发稿前核验、检查多语种翻译与 hreflang 互指。与现有 seo-geo / google-search-content-workflow / evidence-seo-audit / hs-seo-geo-acceptance-gate 完全解耦互不约束。
---

# SEO Verify（发布前内容核验）

本技能是独立的**发布前只读核验工具**，负责在内容写入网站前拦截客观硬伤与明确违禁宣称。

> **定位边界**：本技能的 `PASS` 只代表 **`PRE_PUBLISH_READY`（发布前内容就绪，无明显工程与事实护栏硬伤）**，**绝不代表**页面已被收录、排名提升、流量增长或被 AI 搜索引用。上线后的可抓取/可索引体检交给 `evidence-seo-audit`，上线 28 天后的 GSC 曝光/点击效果复查交给 `seo-geo`（`gsc-review.mjs`）。

本技能**不修改、不约束、不替代**现有任何 SEO skill；仅在需要给草稿、WordPress 交付包或多语种译文把关时按需调用。

## 核心不变量（安全底线 + 永不死锁）

### 1. 安全底线：只拦真实硬伤（`HARD_FAIL`）
- **明确违禁与伪造商业证据**：违背 `--facts` 或交付包 `factGuardrails` 中可机检规则的宣称（仅在**紧邻局部否定语境**下放行，绝不因句尾免责词整句跳过）、无可见评论支撑却伪造 `aggregateRating`/编造 `price: 0` Schema、价格格式错误（如含千位逗号 `"1,299.00"`，提示改格式而非判伪造）、无效 JSON-LD 语法、`FAQPage` 问题与正文局部内容脱节。
- **破坏性工程缺陷**：正文为空（尊重增量补丁与仅改 TDK 模式）、HTML 关键标签失衡、可见正文泄漏 `<style>`/JSON-LD/`undefined`/`NaN`、未声明的孤儿占位符（`TODO`/`TBD`/`FIXME`/`{{UNDECLARED}}`/独立 `XXX`，不误伤 `XXX-Large` 尺码）、空链接或非法 URL 协议。
- **无法机检的禁止项必须显式上报**：若 `prohibitedClaims` 中有复杂自然语言条款无法转为确定性规则，必须输出 `INFO: PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE` 列出条数与原文，**绝不静默跳过**。
- **多语种硬门禁（仅解锁多语种模块时生效）**：正文未翻导致源语言残留超阈值（默认 > 15%）、受保护数字/型号/URL 漂移、命中术语表禁用词、`hreflang` 缺失或未互指。

### 2. 活性保证（Liveness）：严禁死锁与官僚束缚
- **无 `BLOCKED` 死锁，永远输出 3 种可行动终态之一**：
  - `PASS`：发布前 0 硬伤、0 待确认 → 内容就绪，可直接推进。
  - `PASS_WITH_NOTES`：0 硬伤，仅有 `REVIEW_NEEDED` 或 `INFO`，或存在无法完全机检的 `prohibitedClaims` → **不阻断推进**，附短清单提示人工扫一眼。
  - `REVISE_TARGETED`：存在 ≥ 1 条硬伤 → **按条目隔离（Quarantine）**，明确列出已过关可放行的条目，只把报错条目的精确字段和最小修复/安全降级写法返回修复。
- **严禁干涉模型表达与页面创意**：绝不因卡片数量、固定章节模板、字数长短、H2 个数、关键词密度、语气风格、未配 `FAQPage` 或缺少流程文书（Manifest/三端截图）判失败或阻断。
- **有限步收敛（最多跑 **2 轮**）**：`核验 → 精准修报错行 → 复核` 最多 2 轮。第 2 轮后若仍有必须由人拍板的业务事实，**立即终止循环并交付**：放行合格部分 + 输出 ≤ 5 条「业务拍板短清单」+ 给出安全降级表述。
- **缺资料不罢工**：未提供 `--facts` 或 `--glossary` 时，自动降级执行客观结构/格式/Schema/高风险宣称检查，并单行声明核对范围受限。

## 按需加载（Progressive Disclosure）

- **单语种草稿 / HTML / WordPress payload**（默认）：只跑本文件 + `scripts/verify-content.mjs`；需要规则细则、客户 `--facts` 结构化配置格式或独立复核 3 问时，再读 [核心规则与独立复核](references/core-checks.md)。
- **多语言翻译 / 本地化 / `hreflang` 验收**（可解锁模块）：**仅当任务明确涉及翻译或多语种页面时**，才加载 [多语种翻译门禁](references/multilingual-gate.md) 并启用 `--mode multilingual`。

## 执行流程

### 1. 运行发布前确定性校验脚本

```bash
# 单语种草稿 / HTML / WordPress JSON payload
node /Users/ahao/.agents/skills/seo-verify/scripts/verify-content.mjs \
  --input <草稿或payload文件或目录> \
  [--facts <客户事实与禁用规则json或project.md>] \
  [--site https://example.com] \
  [--format summary|json]
```

- 引擎本身**完全行业无关、不硬编码单一客户规则**；特定客户或行业的复杂禁用条件通过 `--facts` JSON 的 `forbiddenPatterns` 配置（见 [core-checks.md](references/core-checks.md)）。
- 自动识别常见交付结构：`posts[]`（含全篇重写与 `prepend_html`/`append_html` 增量补丁）、`post` + `mediaAssets`、`products[]` 及 `.md` / `.html` 文件。
- 退出码：`0` = `PASS` / `PASS_WITH_NOTES`；`2` = `REVISE_TARGETED`（已输出完整隔离报告）；`1` = 参数或文件读取错误。

### 2. 独立上下文语义复核（按需，仅高价值页或存在未机检禁止项时）

日常小改脚本过关即可交付。新建核心页、批量改写、或脚本报告了 `PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE` / 新硬性采购承诺时，另起**干净只读子 Agent**（看不到写稿过程），按 [core-checks.md](references/core-checks.md#四独立上下文语义复核按需启用3-问极简-rubric) 只审 3 个高价值问题。

### 3. 输出精简交付结果

1. **发布前终态**：`PASS` / `PASS_WITH_NOTES` / `REVISE_TARGETED`（明确注明仅代表发布前检查结果，不代表收录或排名效果；标明放行条数、待修条数及核对范围/未机检条款）。
2. **硬伤精确清单（仅当存在时）**：`条目 → 字段 → 规则码 → 最小修复或降级写法`。
3. **待人工拍板短清单（≤ 5 条，仅当存在时）**：只列机器无法替业务拍板的条目及安全改写版。

## 资源目录

```text
seo-verify/
├── SKILL.md
├── agents/
│   └── openai.yaml
├── references/
│   ├── core-checks.md         # 规则码、局部否定窗口、客户 --facts 配置格式与独立复核 3 问
│   └── multilingual-gate.md   # 可解锁模块：多语种翻译门禁、术语库 schema 与上线前节奏
└── scripts/
    ├── verify-content.mjs     # 零依赖发布前确定性验证脚本（支持 core 与 --mode multilingual）
    └── validate-skill.mjs     # 技能结构、护栏与对抗性回归自检脚本
```
