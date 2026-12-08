#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const verifierScript = path.join(root, "scripts/verify-content.mjs");

const required = [
  "SKILL.md",
  "agents/openai.yaml",
  "references/core-checks.md",
  "references/multilingual-gate.md",
  "scripts/verify-content.mjs",
];

const errors = [];

for (const relative of required) {
  try {
    const stat = await fs.stat(path.join(root, relative));
    if (!stat.isFile()) errors.push(`${relative} is not a file`);
  } catch {
    errors.push(`missing ${relative}`);
  }
}

const skill = (await fs.readFile(path.join(root, "SKILL.md"), "utf8")).replace(/\r\n/g, "\n");
if (!skill.startsWith("---\n")) errors.push("SKILL.md is missing YAML frontmatter");
if (!/^name:\s*seo-verify\s*$/m.test(skill)) errors.push("SKILL.md name is invalid");
if (!/^description:\s*.+/m.test(skill)) errors.push("SKILL.md description is missing");

for (const docFile of ["SKILL.md", "references/core-checks.md", "references/multilingual-gate.md"]) {
  const docText = await fs.readFile(path.join(root, docFile), "utf8");
  if (/\/Users\/[^/\s]+/.test(docText) || /[A-Za-z]:\\Users\\/.test(docText)) {
    errors.push(`${docFile} contains hardcoded local user path`);
  }
}

const requiredGuardrails = [
  ["Pre-publish scope boundary (not ranking)", /PRE_PUBLISH_READY|不代表.*排名/],
  ["No BLOCKED deadlock", /无\s*`BLOCKED`\s*死锁/],
  ["Anti-template / anti-bloat", /严禁干涉模型表达与页面创意/],
  ["Bounded loop <= 2", /最多跑\s*\*\*2\s*轮\*\*|最多\s*2\s*轮/],
  ["Progressive multilingual disclosure", /multilingual-gate\.md/],
  ["Decoupled from existing SEO skills", /不修改、不约束、不替代/],
  ["No silent drop of uncheckable prohibitedClaims", /PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE/],
];

for (const [label, pattern] of requiredGuardrails) {
  if (!pattern.test(skill)) errors.push(`SKILL.md missing guardrail: ${label}`);
}

const syntax = spawnSync(process.execPath, ["--check", verifierScript], { encoding: "utf8" });
if (syntax.status !== 0) errors.push(`verify-content.mjs syntax error: ${syntax.stderr.trim()}`);

if (errors.length) {
  console.error("Static validation failed:\n" + errors.join("\n"));
  process.exit(1);
}

function runVerifier(args) {
  const res = spawnSync(process.execPath, [verifierScript, ...args], { encoding: "utf8" });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json: (() => {
      try {
        return JSON.parse(res.stdout);
      } catch {
        return null;
      }
    })(),
  };
}

const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "seo-verify-test-"));
const failures = [];
const assert = (cond, msg) => {
  if (!cond) failures.push(msg);
};

try {
  // Fixture 1: Clean payload with local negation + declared media placeholder + confirmed ISO cert + client forbiddenPatterns
  const f1Path = path.join(tmpBase, "clean-payload.json");
  await fs.writeFile(
    f1Path,
    JSON.stringify({
      site: "https://example-mfg.com/",
      factGuardrails: {
        confirmedCertificates: ["ISO 9001:2015"],
        prohibitedClaims: ["No fabricated 50kg burst strength"],
        forbiddenPatterns: [
          {
            regex: "\\bdry\\s+ice\\b[^.!?]{0,120}\\b(?:airtight|hermetically\\s+sealed)\\b",
            reason: "Dry ice bags must never be described as airtight",
            requiresAffirmative: true,
          },
        ],
      },
      mediaAssets: [
        { placeholder: "{{HERO_IMG_URL}}", filename: "hero.jpg", alt: "Custom poly bag scale benchmark" },
      ],
      post: {
        id: "clean-1",
        post_title: "Custom HDPE Poly Bag Inspection Checklist",
        rank_math_title: "Custom HDPE Poly Bag Inspection Checklist | Brand",
        rank_math_description: "Verify film thickness in microns, seals, and safe dry ice venting.",
        post_content:
          '<p><img src="{{HERO_IMG_URL}}" alt="Bench scale check of 35 micron HDPE bag" /></p>' +
          "<p>Our facility maintains ISO 9001:2015 management certification. Management certificates do not replace order-specific resin declarations when food contact applies.</p>" +
          '<p>Never enclose dry ice inside an airtight, hermetically sealed plastic bag because trapped CO2 gas builds pressure. Review <a href="https://example-mfg.com/quote/">request a quote</a>.</p>',
      },
    }),
    "utf8"
  );

  const r1 = runVerifier(["--input", f1Path, "--format", "json"]);
  assert(r1.status === 0, `Fixture 1 expected exit 0, got ${r1.status}: ${r1.stderr}`);
  assert(r1.json?.verdict === "PASS", `Fixture 1 expected PASS, got ${r1.json?.verdict}`);
  assert(
    r1.json?.items?.[0]?.findings?.some((f) => f.code === "DECLARED_MEDIA_PENDING" && f.severity === "INFO"),
    "Fixture 1 should report declared media placeholder as INFO"
  );

  // Fixture 2: Mixed batch (1 clean + 1 defective) -> Quarantine & Safety
  const f2Path = path.join(tmpBase, "mixed-batch.json");
  await fs.writeFile(
    f2Path,
    JSON.stringify({
      site: "https://example-mfg.com/",
      factGuardrails: {
        prohibitedClaims: ["No fabricated 50kg burst strength"],
        forbiddenPatterns: [
          {
            regex: "\\bdry\\s+ice\\b[^.!?]{0,120}\\b(?:airtight|hermetically\\s+sealed)\\b",
            reason: "Dry ice bags must never be described as airtight",
            requiresAffirmative: true,
          },
        ],
      },
      posts: [
        {
          id: "ok-post",
          post_title: "Clean Poly Bag Guide",
          post_content: "<p>Specify single-layer thickness in microns or mils and confirm samples before bulk production.</p>",
        },
        {
          id: "bad-post",
          post_title: "Broken Draft",
          post_content:
            '<p>Our dry ice bags are airtight with 50kg burst strength. See {{UNDECLARED_VAR}} and <a href="">empty link</p>',
          schema: {
            "@context": "https://schema.org",
            "@type": "Product",
            name: "Demo Bag",
            offers: { "@type": "Offer", price: 0, priceCurrency: "USD" },
          },
        },
      ],
    }),
    "utf8"
  );

  const r2 = runVerifier(["--input", f2Path, "--format", "json"]);
  assert(r2.status === 2, `Fixture 2 expected exit 2, got ${r2.status}`);
  assert(r2.json?.verdict === "REVISE_TARGETED", `Fixture 2 expected REVISE_TARGETED, got ${r2.json?.verdict}`);
  assert(r2.json?.clearedItems?.includes("ok-post"), "Fixture 2 must isolate and clear ok-post (Liveness)");
  assert(r2.json?.reviseItems?.includes("bad-post"), "Fixture 2 must flag bad-post");
  const badCodes = new Set((r2.json?.items?.find((i) => i.id === "bad-post")?.findings || []).map((f) => f.code));
  for (const expectedCode of [
    "UNDECLARED_PLACEHOLDER",
    "BROKEN_HTML_STRUCTURE",
    "INVALID_URL_OR_LINK",
    "INVENTED_COMMERCE_SCHEMA",
    "PROHIBITED_CLAIM_HIT",
  ]) {
    assert(badCodes.has(expectedCode), `Fixture 2 missing expected defect code: ${expectedCode}`);
  }

  // Fixture 3: Graceful degradation (plain Markdown, no --facts)
  const f3Path = path.join(tmpBase, "plain.md");
  await fs.writeFile(
    f3Path,
    "# Custom Gusseted Poly Bags\n\nSpecify lay-flat width, open gusset depth, and single-layer thickness in microns before tooling.\n",
    "utf8"
  );
  const r3 = runVerifier(["--input", f3Path, "--format", "json"]);
  assert(r3.status === 0, `Fixture 3 expected exit 0, got ${r3.status}`);
  assert(r3.json?.verdict === "PASS", `Fixture 3 expected PASS, got ${r3.json?.verdict}`);
  assert(
    r3.json?.coverageNotes?.some((n) => n.includes("No --facts")),
    "Fixture 3 should transparently report graceful degradation when no fact base provided"
  );

  // Fixture 4: Unlockable Multilingual Mode (clean ES + bad DE + untranslated FR + broken hreflang)
  const glossaryPath = path.join(tmpBase, "glossary.json");
  await fs.writeFile(
    glossaryPath,
    JSON.stringify({
      do_not_translate: ["Hengsheng Packaging"],
      terms: [
        {
          en: "strapping",
          es: "fleje",
          de: "Umreifungsband",
          forbid: { de: ["Riemen", "Gurt"] },
        },
      ],
    }),
    "utf8"
  );

  const mlBatchPath = path.join(tmpBase, "ml-batch.json");
  await fs.writeFile(
    mlBatchPath,
    JSON.stringify({
      site: "https://example-mfg.com",
      items: [
        {
          id: "post-es-clean",
          target_lang: "es",
          source_title: "Polypropylene Strapping Guide",
          target_title: "Guía de fleje de polipropileno",
          source_content:
            '<p>Hengsheng Packaging supplies 80 μm strapping (model SP-450) under ISO 9001:2015. Check <a href="https://example-mfg.com/specs/">specifications</a> before ordering.</p>',
          target_content:
            '<p>Hengsheng Packaging suministra fleje de 80 μm (modelo SP-450) bajo ISO 9001:2015. Revise las <a href="https://example-mfg.com/es/specs/">especificaciones</a> antes de ordenar.</p>',
        },
        {
          id: "post-de-bad-term-and-num",
          target_lang: "de",
          source_title: "Polypropylene Strapping Guide",
          target_title: "Anleitung für Riemen",
          source_content:
            '<p>Hengsheng Packaging supplies 80 μm strapping (model SP-450). See <a href="https://example-mfg.com/specs/">specs</a>.</p>',
          target_content:
            '<p>Hengsheng Packaging liefert 50 μm Riemen (Modell SP-405). Siehe <a href="https://example-mfg.com/de/specs/">Daten</a>.</p>',
        },
        {
          id: "post-fr-untranslated",
          target_lang: "fr",
          source_title: "Polypropylene Strapping Guide",
          target_title: "Guide de cerclage",
          source_content:
            "<p>Comparing custom plastic bag manufacturers on headline promises rarely predicts how bags will behave on your packing line or during shipping.</p>",
          target_content:
            "<p>Comparing custom plastic bag manufacturers on headline promises rarely predicts how bags will behave on your packing line ou pendant la livraison.</p>",
        },
      ],
      hreflang_pages: [
        {
          url: "https://example-mfg.com/specs/",
          lang: "en",
          hreflang: [
            { lang: "en", href: "https://example-mfg.com/specs/" },
            { lang: "es", href: "https://example-mfg.com/es/specs/" },
            { lang: "x-default", href: "https://example-mfg.com/specs/" },
          ],
        },
        {
          url: "https://example-mfg.com/es/specs/",
          lang: "es",
          hreflang: [
            { lang: "es", href: "https://example-mfg.com/es/specs/" },
            { lang: "x-default", href: "https://example-mfg.com/specs/" },
          ],
        },
      ],
    }),
    "utf8"
  );

  const r4 = runVerifier(["--mode", "multilingual", "--input", mlBatchPath, "--glossary", glossaryPath, "--format", "json"]);
  assert(r4.status === 2, `Fixture 4 expected exit 2, got ${r4.status}`);
  assert(r4.json?.clearedItems?.includes("post-es-clean"), "Fixture 4 must clear clean Spanish translation");
  assert(r4.json?.reviseItems?.includes("post-de-bad-term-and-num"), "Fixture 4 must flag German item");
  assert(r4.json?.reviseItems?.includes("post-fr-untranslated"), "Fixture 4 must flag French item");

  const deCodes = new Set((r4.json?.items?.find((i) => i.id === "post-de-bad-term-and-num")?.findings || []).map((f) => f.code));
  assert(deCodes.has("FORBIDDEN_TERM_HIT"), "Fixture 4 DE must catch FORBIDDEN_TERM_HIT (Riemen)");
  assert(deCodes.has("PROTECTED_NUMBER_DRIFT"), "Fixture 4 DE must catch PROTECTED_NUMBER_DRIFT (80 μm / SP-450)");

  const frCodes = new Set((r4.json?.items?.find((i) => i.id === "post-fr-untranslated")?.findings || []).map((f) => f.code));
  assert(frCodes.has("SOURCE_RESIDUAL_EXCEEDED"), "Fixture 4 FR must catch SOURCE_RESIDUAL_EXCEEDED (>15%)");

  const globalCodes = new Set((r4.json?.globalFindings || []).map((f) => f.code));
  assert(globalCodes.has("HREFLANG_INVALID"), "Fixture 4 must catch non-reciprocal HREFLANG_INVALID");

  // Fixture 5: Incremental patch mode (prepend_html + append_html)
  const f5Path = path.join(tmpBase, "patch-mode.json");
  await fs.writeFile(
    f5Path,
    JSON.stringify({
      site: "https://example-mfg.com/",
      posts: [
        {
          id: "patch-ok",
          mode: "prepend_and_append",
          post_title: "Updated Municipal Tender Reference",
          prepend_html: '<div class="notice"><p>Archive update notice for reference.</p></div>',
          append_html: '<div><p>Explore <a href="https://example-mfg.com/liners/">industrial liners</a>.</p></div>',
        },
        {
          id: "patch-broken",
          mode: "append_commercial_bridge",
          append_html: '<div><p>See <a href="">broken link</p></div>',
        },
      ],
    }),
    "utf8"
  );
  const r5 = runVerifier(["--input", f5Path, "--format", "json"]);
  assert(r5.status === 2, `Fixture 5 expected exit 2, got ${r5.status}`);
  assert(r5.json?.clearedItems?.includes("patch-ok"), "Fixture 5 must clear valid incremental patch item");
  assert(r5.json?.reviseItems?.includes("patch-broken"), "Fixture 5 must flag broken incremental patch item");

  // -------------------------------------------------------------------------
  // Adversarial Regression Suite (Fixtures 6-11)
  // -------------------------------------------------------------------------

  // Fixture 6 (Adversarial #1): Trailing cautionary words ("without", "subject to") MUST NOT bypass claim checks
  const f6Path = path.join(tmpBase, "adv-negation-smuggling.json");
  await fs.writeFile(
    f6Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: ["No tariff-free guarantee"],
      },
      posts: [
        {
          id: "smuggle-without",
          post_content: "<p>Our mailers are FDA approved and 100% compostable, made without BPA.</p>",
        },
        {
          id: "smuggle-subject-to",
          post_content: "<p>Ship tariff-free to the US, subject to our standard terms.</p>",
        },
        {
          id: "true-local-negation",
          post_content:
            "<p>Our standard liners are not FDA approved and never claim 100% compostable status; we do not offer tariff-free guarantees.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r6 = runVerifier(["--input", f6Path, "--format", "json"]);
  assert(r6.status === 2, `Fixture 6 expected exit 2, got ${r6.status}`);
  const f6Without = r6.json?.items?.find((i) => i.id === "smuggle-without")?.findings || [];
  assert(
    f6Without.filter((f) => f.code === "UNGROUNDED_HIGH_RISK_CLAIM").length === 2,
    `Fixture 6 smuggle-without must catch BOTH FDA approved and 100% compostable, got ${f6Without.length}`
  );
  const f6SubjectTo = r6.json?.items?.find((i) => i.id === "smuggle-subject-to")?.findings || [];
  assert(
    f6SubjectTo.some((f) => f.code === "PROHIBITED_CLAIM_HIT" && f.severity === "HARD_FAIL"),
    "Fixture 6 smuggle-subject-to must catch prohibited tariff-free despite trailing 'subject to'"
  );
  assert(
    !f6SubjectTo.some((f) => f.code === "UNGROUNDED_HIGH_RISK_CLAIM"),
    "Fixture 6 smuggle-subject-to must deduplicate REVIEW_NEEDED when HARD_FAIL already covers tariff-free"
  );
  assert(
    r6.json?.clearedItems?.includes("true-local-negation") &&
      (r6.json?.items?.find((i) => i.id === "true-local-negation")?.findings || []).length === 0,
    "Fixture 6 true-local-negation must pass cleanly when negation directly precedes each claim"
  );

  // Fixture 7 (Adversarial #2): Generic prohibitedClaims ("Do not claim ISO 13485") + non-silent uncheckable reporting
  const f7Path = path.join(tmpBase, "adv-generic-prohibited.json");
  await fs.writeFile(
    f7Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: [
          "Do not claim ISO 13485",
          "Never imply exclusive government endorsement in marketing copy",
        ],
      },
      post: {
        id: "iso-13485-violation",
        post_content: "<p>All our clinical pouches are produced in an ISO 13485 certified facility.</p>",
      },
    }),
    "utf8"
  );
  const r7 = runVerifier(["--input", f7Path, "--format", "json"]);
  assert(r7.status === 2, `Fixture 7 expected exit 2, got ${r7.status}`);
  assert(
    r7.json?.items?.[0]?.findings?.some((f) => f.code === "PROHIBITED_CLAIM_HIT" && f.message.includes("ISO 13485")),
    "Fixture 7 must catch generic prohibited standard ISO 13485"
  );
  assert(
    r7.json?.globalFindings?.some((f) => f.code === "PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE" && f.severity === "INFO"),
    "Fixture 7 must report uncheckable prose prohibitedClaims via INFO instead of silently ignoring"
  );

  // Fixture 8 (Adversarial #3): Comma in Schema price -> INVALID_PRICE_FORMAT (NOT INVENTED_COMMERCE_SCHEMA)
  const f8Path = path.join(tmpBase, "adv-comma-price.json");
  await fs.writeFile(
    f8Path,
    JSON.stringify({
      post: {
        id: "comma-price",
        post_content: "<p>Industrial tabletop auto bagger listed at 1299 USD ex-works for reference.</p>",
        schema: {
          "@context": "https://schema.org",
          "@type": "Product",
          name: "Tabletop Auto Bagger",
          offers: { "@type": "Offer", price: "1,299.00", priceCurrency: "USD" },
        },
      },
    }),
    "utf8"
  );
  const r8 = runVerifier(["--input", f8Path, "--format", "json"]);
  assert(r8.status === 2, `Fixture 8 expected exit 2, got ${r8.status}`);
  const f8Findings = r8.json?.items?.[0]?.findings || [];
  assert(
    f8Findings.some((f) => f.code === "INVALID_PRICE_FORMAT" && f.fix.includes("1299.00")),
    "Fixture 8 must report INVALID_PRICE_FORMAT suggesting 1299.00"
  );
  assert(
    !f8Findings.some((f) => f.code === "INVENTED_COMMERCE_SCHEMA"),
    "Fixture 8 must NOT misclassify comma-formatted real price as INVENTED_COMMERCE_SCHEMA"
  );

  // Fixture 9 (Adversarial #4): XXX-Large sizing passes; standalone XXX / [XXX] fails
  const f9Path = path.join(tmpBase, "adv-xxx-size.json");
  await fs.writeFile(
    f9Path,
    JSON.stringify({
      posts: [
        {
          id: "apparel-sizing-ok",
          post_content: "<p>Custom poly mailers sized for Small, Medium, Large, and XXX-Large garment packs.</p>",
        },
        {
          id: "real-xxx-placeholder",
          post_content: "<p>Carton packing is XXX pieces per box and [XXX] lead time.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r9 = runVerifier(["--input", f9Path, "--format", "json"]);
  assert(r9.status === 2, `Fixture 9 expected exit 2, got ${r9.status}`);
  assert(r9.json?.clearedItems?.includes("apparel-sizing-ok"), "Fixture 9 must NOT flag XXX-Large as a placeholder");
  assert(
    r9.json?.items?.find((i) => i.id === "real-xxx-placeholder")?.findings?.some((f) => f.code === "UNDECLARED_PLACEHOLDER"),
    "Fixture 9 must still catch standalone XXX / [XXX] placeholders"
  );

  // Fixture 10 (Adversarial #5): Fake aggregateRating with no visible reviews -> HARD_FAIL; with visible reviews -> not HARD_FAIL
  const f10Path = path.join(tmpBase, "adv-fake-rating.json");
  await fs.writeFile(
    f10Path,
    JSON.stringify({
      posts: [
        {
          id: "invisible-rating",
          post_content: "<p>Custom flat LDPE poly bags in 2 mil to 6 mil thicknesses for warehouse fulfillment.</p>",
          schema: {
            "@context": "https://schema.org",
            "@type": "Product",
            name: "Flat LDPE Bag",
            aggregateRating: { "@type": "AggregateRating", ratingValue: 4.9, reviewCount: 212 },
          },
        },
        {
          id: "visible-rating",
          post_content: "<p>Custom flat LDPE poly bags. Rated 4.9 out of 5 based on 212 verified customer reviews.</p>",
          schema: {
            "@context": "https://schema.org",
            "@type": "Product",
            name: "Flat LDPE Bag",
            aggregateRating: { "@type": "AggregateRating", ratingValue: 4.9, reviewCount: 212 },
          },
        },
      ],
    }),
    "utf8"
  );
  const r10 = runVerifier(["--input", f10Path, "--format", "json"]);
  assert(r10.status === 2, `Fixture 10 expected exit 2, got ${r10.status}`);
  assert(
    r10.json?.items?.find((i) => i.id === "invisible-rating")?.findings?.some(
      (f) => f.code === "INVENTED_COMMERCE_SCHEMA" && f.severity === "HARD_FAIL"
    ),
    "Fixture 10 must raise HARD_FAIL INVENTED_COMMERCE_SCHEMA when aggregateRating has no visible review content"
  );
  assert(
    r10.json?.clearedItems?.includes("visible-rating"),
    "Fixture 10 must not HARD_FAIL when visible review content matches aggregateRating"
  );

  // Fixture 11 (Adversarial #6): Loose scattered-word FAQPage mismatch MUST fail
  const f11Path = path.join(tmpBase, "adv-loose-faq.json");
  await fs.writeFile(
    f11Path,
    JSON.stringify({
      post: {
        id: "loose-faq",
        post_content:
          "<p>We offer custom LDPE gusseted liners for industrial warehouses.</p>" +
          "<p>Specify carton dimensions before shipping pallets overseas.</p>" +
          "<p>Request a free physical sample pack from our team.</p>",
        faq_schema: {
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: [
            {
              "@type": "Question",
              name: "Do you offer free next-day air shipping to Alaska?",
              acceptedAnswer: { "@type": "Answer", text: "Yes, free overnight air shipping to Alaska." },
            },
          ],
        },
      },
    }),
    "utf8"
  );
  const r11 = runVerifier(["--input", f11Path, "--format", "json"]);
  assert(r11.status === 2, `Fixture 11 expected exit 2, got ${r11.status}`);
  assert(
    r11.json?.items?.[0]?.findings?.some((f) => f.code === "FAQ_SCHEMA_MISMATCH" && f.severity === "HARD_FAIL"),
    "Fixture 11 must catch FAQ question that only shares scattered words across unrelated paragraphs"
  );

  // Fixture 12 (Adversarial #7): Contractions ("Don't say we're medical grade") must NOT break quote parsing; must fail on medical grade
  const f12Path = path.join(tmpBase, "adv-contraction-medical-grade.json");
  await fs.writeFile(
    f12Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: ["Don't say we're medical grade"],
      },
      post: {
        id: "medical-grade-violation",
        post_content: "<p>These are medical grade bags for every hospital and outpatient clinic.</p>",
      },
    }),
    "utf8"
  );
  const r12 = runVerifier(["--input", f12Path, "--format", "json"]);
  assert(r12.status === 2, `Fixture 12 expected exit 2, got ${r12.status}`);
  assert(
    r12.json?.items?.[0]?.findings?.some((f) => f.code === "PROHIBITED_CLAIM_HIT" && /medical grade/i.test(f.message)),
    "Fixture 12 must catch prohibited 'medical grade' even when claim uses contractions Don't/we're"
  );

  // Fixture 13 (Adversarial #8): Allowed clause ("Only claim ISO 9001; never claim ISO 13485") & conditional ("BPA-free may only be stated when...")
  const f13Path = path.join(tmpBase, "adv-allowed-and-conditional.json");
  await fs.writeFile(
    f13Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: [
          "Only claim ISO 9001; never claim ISO 13485",
          "BPA-free may only be stated when lab report is attached",
        ],
      },
      posts: [
        {
          id: "iso-9001-and-bpa-ok",
          post_content:
            "<p>Our Dongguan factory operates an ISO 9001 quality system and supplies BPA-free pouches, verified by the attached SGS lab report.</p>",
        },
        {
          id: "iso-13485-bad",
          post_content: "<p>Our Dongguan factory also holds ISO 13485 medical device certification.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r13 = runVerifier(["--input", f13Path, "--format", "json"]);
  assert(r13.status === 2, `Fixture 13 expected exit 2, got ${r13.status}`);
  assert(
    r13.json?.clearedItems?.includes("iso-9001-and-bpa-ok") &&
      (r13.json?.items?.find((i) => i.id === "iso-9001-and-bpa-ok")?.findings || []).length === 0,
    "Fixture 13 must PASS legitimate ISO 9001 and verified conditional BPA-free copy"
  );
  assert(
    r13.json?.items?.find((i) => i.id === "iso-13485-bad")?.findings?.some((f) => f.code === "PROHIBITED_CLAIM_HIT"),
    "Fixture 13 must still catch forbidden ISO 13485 from the ban clause"
  );
  assert(
    r13.json?.globalFindings?.some(
      (f) => f.code === "PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE" && f.message.includes("BPA-free")
    ),
    "Fixture 13 must surface conditional BPA-free claim as INFO instead of false-blocking"
  );

  // Fixture 14 (Adversarial #9): "Do not claim FDA approval" allows legitimate "FDA 21 CFR 177.1520 compliance letters" but blocks "FDA approved"
  const f14Path = path.join(tmpBase, "adv-fda-cfr-vs-approval.json");
  await fs.writeFile(
    f14Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: ["Do not claim FDA approval"],
      },
      posts: [
        {
          id: "fda-cfr-ok",
          post_content: "<p>Resin suppliers provide FDA 21 CFR 177.1520 compliance letters upon project request.</p>",
        },
        {
          id: "fda-approved-bad",
          post_content: "<p>All our stock mailers are FDA approved for direct clinical packaging.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r14 = runVerifier(["--input", f14Path, "--format", "json"]);
  assert(r14.status === 2, `Fixture 14 expected exit 2, got ${r14.status}`);
  assert(
    r14.json?.clearedItems?.includes("fda-cfr-ok") &&
      (r14.json?.items?.find((i) => i.id === "fda-cfr-ok")?.findings || []).length === 0,
    "Fixture 14 must PASS legitimate 'FDA 21 CFR 177.1520 compliance letters' copy"
  );
  assert(
    r14.json?.items?.find((i) => i.id === "fda-approved-bad")?.findings?.some((f) => f.code === "PROHIBITED_CLAIM_HIT"),
    "Fixture 14 must still HARD_FAIL 'FDA approved'"
  );

  // Fixture 15 (Adversarial #10): Non-toxic, No-MOQ, and "Not only ... but also ..." must NOT suppress claim checks
  const f15Path = path.join(tmpBase, "adv-non-nomoq-notonly.json");
  await fs.writeFile(
    f15Path,
    JSON.stringify({
      posts: [
        {
          id: "non-toxic-fda",
          post_content: "<p>Non-toxic gloves that are FDA approved for food service.</p>",
        },
        {
          id: "no-moq-compostable",
          post_content: "<p>No-MOQ mailers that are 100% compostable for small brands.</p>",
        },
        {
          id: "not-only-both",
          post_content: "<p>Our pouches are not only FDA approved but also CE certified.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r15 = runVerifier(["--input", f15Path, "--format", "json"]);
  assert(r15.status === 0, `Fixture 15 expected exit 0 (PASS_WITH_NOTES), got ${r15.status}`);
  assert(
    r15.json?.items?.find((i) => i.id === "non-toxic-fda")?.findings?.some(
      (f) => f.code === "UNGROUNDED_HIGH_RISK_CLAIM" && /FDA approved/i.test(f.message)
    ),
    "Fixture 15 must flag FDA approved after 'Non-toxic gloves that are'"
  );
  assert(
    r15.json?.items?.find((i) => i.id === "no-moq-compostable")?.findings?.some(
      (f) => f.code === "UNGROUNDED_HIGH_RISK_CLAIM" && /100% compostable/i.test(f.message)
    ),
    "Fixture 15 must flag 100% compostable after 'No-MOQ mailers that are'"
  );
  const f15NotOnly = r15.json?.items?.find((i) => i.id === "not-only-both")?.findings || [];
  assert(
    f15NotOnly.some((f) => /FDA approved/i.test(f.message)) && f15NotOnly.some((f) => /CE certified/i.test(f.message)),
    `Fixture 15 must flag BOTH FDA approved and CE certified in 'not only ... but also ...', got ${f15NotOnly.length}`
  );

  // Fixture 16 (Adversarial #11): Three-level negation for honest disclaimers (e2, e4, e5 -> REVIEW_NEEDED; local -> skip),
  // rule provenance (source: structured | extracted), and EU 10/2011 uncheckable transparency
  const f16Path = path.join(tmpBase, "adv-three-level-negation-and-source.json");
  await fs.writeFile(
    f16Path,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: [
          "Do not claim FDA approval",
          "Do not claim compliance with EU 10/2011",
        ],
        forbiddenPatterns: [
          {
            regex: "\\bleak[-\\s]?proof\\s+guarantee\\b",
            reason: "No leak-proof guarantee",
            requiresAffirmative: true,
          },
        ],
      },
      posts: [
        {
          id: "e2-parenthetical-disclaimer",
          post_content: "<p>Our bags are not, and have never been, FDA approved.</p>",
        },
        {
          id: "e4-distant-negation",
          post_content: "<p>We do not currently market these as FDA approved products.</p>",
        },
        {
          id: "e5-trailing-negation",
          post_content: "<p>Competitors say FDA approved; we never make that claim.</p>",
        },
        {
          id: "e-local-neither-nor",
          post_content: "<p>These pouches are neither tested nor FDA approved.</p>",
        },
        {
          id: "structured-hit",
          post_content: "<p>Every carton ships with a 100% leak-proof guarantee worldwide.</p>",
        },
      ],
    }),
    "utf8"
  );
  const r16 = runVerifier(["--input", f16Path, "--format", "json"]);
  assert(r16.status === 2, `Fixture 16 expected exit 2 (structured-hit HARD_FAIL), got ${r16.status}`);

  for (const disclaimerId of ["e2-parenthetical-disclaimer", "e4-distant-negation", "e5-trailing-negation"]) {
    const it = r16.json?.items?.find((i) => i.id === disclaimerId);
    assert(
      it?.status === "PASS_WITH_NOTES",
      `Fixture 16 ${disclaimerId} must be PASS_WITH_NOTES (REVIEW_NEEDED, not HARD_FAIL and not silent PASS), got ${it?.status}`
    );
    assert(
      it?.findings?.length === 1 &&
        it.findings[0].severity === "REVIEW_NEEDED" &&
        it.findings[0].code === "PROHIBITED_CLAIM_HIT" &&
        it.findings[0].source === "extracted",
      `Fixture 16 ${disclaimerId} must emit single deduplicated REVIEW_NEEDED PROHIBITED_CLAIM_HIT with source="extracted"`
    );
  }

  const eLocal = r16.json?.items?.find((i) => i.id === "e-local-neither-nor");
  assert(
    eLocal?.status === "PASS" && (eLocal?.findings || []).length === 0,
    "Fixture 16 e-local-neither-nor ('neither tested nor FDA approved') must pass cleanly"
  );

  const structItem = r16.json?.items?.find((i) => i.id === "structured-hit");
  assert(
    structItem?.findings?.some(
      (f) => f.code === "PROHIBITED_CLAIM_HIT" && f.severity === "HARD_FAIL" && f.source === "structured"
    ),
    "Fixture 16 structured-hit must report HARD_FAIL PROHIBITED_CLAIM_HIT with source='structured'"
  );

  assert(
    r16.json?.globalFindings?.some(
      (f) => f.code === "PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE" && f.message.includes("EU 10/2011")
    ),
    "Fixture 16 must report 'Do not claim compliance with EU 10/2011' as uncheckable INFO"
  );

  // Fixture 17 (Real-payload regression, wo16 mutation test 2026-12-06):
  // (a) banned percentages followed by a space/end must match (old trailing \b after "%" never matched);
  // (b) a clean run with uncheckable prose guardrails must be PASS_WITH_NOTES, never a bare PASS.
  const f17aPath = path.join(tmpBase, "percent-metrics.json");
  await fs.writeFile(
    f17aPath,
    JSON.stringify({
      factGuardrails: {
        prohibitedClaims: ["No fabricated 85% leakage reduction, 30% time saving, or 99.9% sterilization accuracy"],
      },
      posts: [
        { id: "pct-30", post_content: "<p>Customers report a 30% time saving after switching lines.</p>" },
        { id: "pct-999-end", post_content: "<p>The sealing process reaches sterilization accuracy of 99.9%</p>" },
        { id: "pct-85", post_content: "<p>Expect 85% leakage reduction with the new film structure.</p>" },
        { id: "pct-clean", post_content: "<p>Customers report faster packing after switching to pre-opened bags.</p>" },
      ],
    }),
    "utf8"
  );
  const r17a = runVerifier(["--input", f17aPath, "--format", "json"]);
  for (const id of ["pct-30", "pct-999-end", "pct-85"]) {
    const it = r17a.json?.items?.find((i) => i.id === id);
    assert(
      it?.findings?.some((f) => f.code === "PROHIBITED_CLAIM_HIT" && f.severity === "HARD_FAIL"),
      `Fixture 17 ${id} must HARD_FAIL on a banned percentage metric`
    );
  }
  assert(r17a.json?.clearedItems?.includes("pct-clean"), "Fixture 17 pct-clean must be cleared");

  const f17bPath = path.join(tmpBase, "uncheckable-clean.json");
  await fs.writeFile(
    f17bPath,
    JSON.stringify({
      factGuardrails: { prohibitedClaims: ["Do not claim compliance with EU 10/2011"] },
      posts: [{ id: "clean", post_content: "<p>Our bags are produced in Dongguan with documented batch records.</p>" }],
    }),
    "utf8"
  );
  const r17b = runVerifier(["--input", f17bPath, "--format", "json"]);
  assert(r17b.status === 0, `Fixture 17b expected exit 0, got ${r17b.status}`);
  assert(
    r17b.json?.verdict === "PASS_WITH_NOTES",
    `Fixture 17b: uncheckable guardrails must yield PASS_WITH_NOTES, not bare PASS (got ${r17b.json?.verdict})`
  );

  if (failures.length > 0) {
    console.error("Self-test failures:\n- " + failures.join("\n- "));
    process.exit(1);
  }

  console.log("PASS: seo-verify structure, guardrails, 5 core suites, and all 12 adversarial regression suites passed.");
} finally {
  await fs.rm(tmpBase, { recursive: true, force: true });
}
