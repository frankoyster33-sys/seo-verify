#!/usr/bin/env node

/**
 * seo-verify — Deterministic Pre-Publish Content & Multilingual Verifier
 *
 * Zero-dependency Node ESM verifier implementing Safety + Liveness guarantees:
 * - Safety: blocks objective defects (invented commerce schema, broken HTML/URLs,
 *   visible code leaks, undeclared placeholders, explicit prohibited claims,
 *   and unlockable multilingual hard gates).
 * - Liveness: never emits deadlocked BLOCKED verdicts; isolates failing items while
 *   passing clean items; degrades gracefully when fact/glossary files are absent;
 *   never enforces rigid templates, card counts, word counts, or keyword density.
 *
 * Exit codes:
 *   0 = PASS or PASS_WITH_NOTES (safe to proceed)
 *   2 = REVISE_TARGETED (isolated hard defects reported with pinpoint fix hints)
 *   1 = CLI argument or I/O error
 */

import fs from "node:fs/promises";
import path from "node:path";

// ---------------------------------------------------------------------------
// Constants & Smart Token Dictionaries
// ---------------------------------------------------------------------------

const PROTECTED_ACRONYMS = new Set([
  "LDPE", "HDPE", "LLDPE", "MDPE", "PP", "OPP", "BOPP", "CPP", "PET", "PE",
  "PVC", "EVA", "EVOH", "PLA", "PBAT", "PCR", "PIR", "PA", "NYLON",
  "ISO", "ASTM", "FDA", "CE", "EN", "EU", "EPR", "PPWR", "ROHS", "REACH",
  "USP", "GMP", "HACCP", "BRC", "BRCGS", "FSC", "GRS", "SGS", "TUV",
  "SKU", "MOQ", "RFQ", "FOB", "CIF", "EXW", "DDP", "DAP", "HS", "B2B", "OEM", "ODM",
  "SEO", "GEO", "GSC", "URL", "HTML", "CSS", "JSON", "LD", "FAQ", "CTA", "PDF", "CSV",
  "RGB", "CMYK", "PMS", "DPI", "UV", "CO2", "ESD", "VCI", "GSM", "MIL", "MM", "CM", "KG", "G", "UM",
  "USD", "EUR", "GBP", "RMB", "CNY", "JPY", "VND", "BRL", "MXN", "IDR", "FBA", "3PL",
]);

const NON_LATIN_LANGS = new Set([
  "zh", "zh-cn", "zh-tw", "zh-hk", "ja", "ko", "ar", "ru", "uk", "th", "he", "el", "hi", "bg", "sr",
]);

// High-precision English words rarely identical to non-English function words
// (intentionally excludes ambiguous cross-lingual tokens like "a", "de", "en", "in", "no", "on", "para", "per", "pro", "si")
const DISTINCTIVE_EN_WORDS = new Set([
  "the", "and", "with", "that", "this", "these", "those", "from", "your", "our", "their",
  "which", "where", "when", "what", "who", "whom", "whose", "while", "whether",
  "should", "would", "could", "must", "shall", "might", "cannot", "does", "doesn", "don",
  "have", "has", "had", "been", "being", "were", "was", "are", "is",
  "because", "before", "after", "between", "through", "during", "without", "within",
  "however", "therefore", "instead", "rather", "already", "always", "never", "often", "usually",
  "about", "above", "below", "under", "over", "into", "onto", "across", "around", "against",
  "each", "every", "both", "either", "neither", "many", "much", "more", "most", "other", "another",
  "only", "also", "just", "very", "well", "still", "such", "same", "than", "then",
  "how", "why", "here", "there", "they", "them", "you", "we", "its", "not", "but", "for", "can", "will",
  "using", "used", "make", "makes", "made", "need", "needs", "help", "helps", "keep", "keeps",
  "check", "verify", "confirm", "choose", "select", "compare", "evaluate", "review", "contact",
  "packaging", "plastic", "bags", "bag", "thickness", "strength", "shipping", "buyers", "supplier",
  "custom", "quality", "printing", "sealing", "manufacturing", "factory", "order", "quote", "sample",
]);

// Strict negation tokens ONLY: excludes "non-" prefixes and hyphenated "no-" compounds (e.g., No-MOQ, Non-toxic)
const TIGHT_NEGATION_RE =
  /\b(?:never|not|no(?!-)|don't|do\s+not|doesn't|does\s+not|cannot|can't|must\s+not|mustn't|aren't|are\s+not|isn't|is\s+not|avoid|prohibit(?:ed)?|ban(?:ned)?|restrict(?:ed)?|without|neither|nor|refrain\s+from|unverified)\b/i;

const QUOTE_CONTEXT_NEGATION_RE =
  /\b(?:cannot\s+rely|can't\s+rely|do\s+not\s+(?:use|rely|claim|label)|never\s+(?:use|claim|rely|label)|avoid\s+(?:broad\s+)?(?:labels|claims|terms))\b/i;

const FAQ_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "you", "our", "are", "can",
  "how", "what", "when", "where", "why", "which", "who", "does", "did", "will", "would",
  "should", "could", "have", "has", "had", "about", "into", "their", "they", "them", "its",
  "any", "all", "more", "most", "some", "other", "than", "then", "also", "just", "only",
  "very", "not", "but", "use", "used", "using", "make", "need", "get", "offer", "provide",
]);

/**
 * Three-level negation classification for a matched claim at `matchIndex` in `sentence`:
 * - "local": genuine negation within the ~4 words immediately preceding the claim in the same
 *   clause (or quoted-label framing like `cannot rely on labels such as "100% biodegradable"`).
 *   -> safe to skip.
 * - "sentence": a strict negation cue appears elsewhere in the same sentence (before or after),
 *   such as parenthetical disclaimers ("are not, and have never been, FDA approved"), longer
 *   prefixes ("do not currently market these as FDA approved"), or trailing negations
 *   ("Competitors say FDA approved; we never make that claim").
 *   -> downgrade prohibited claims from HARD_FAIL to REVIEW_NEEDED (never silent PASS, never false HARD_FAIL).
 * - "none": no genuine negation cue anywhere in the sentence (ignoring "non-", hyphenated "no-",
 *   and emphatic "not only").
 *   -> full severity (HARD_FAIL for prohibited claims, REVIEW_NEEDED for generic high-risk claims).
 */
function classifyNegation(sentence, matchIndex, matchLength = 0) {
  if (!sentence) return "none";

  if (matchIndex > 0) {
    const before = sentence.slice(0, matchIndex);

    // Keep only the current clause before the match; break on punctuation, contrast words, and new affirmative predicates
    const clause =
      before
        .split(
          /[,;—–():]|\b(?:but|however|yet|although|though)\b|\b(?:that|which|who)\s+(?:are|is|were|was|have|has|can|will|offer|provide|deliver|feature)\b|\band\s+(?:are|is|remain|stay|offer|provide|deliver|ship)\b/i
        )
        .pop() || "";

    // Strip emphatic "not only" so it never counts as negation
    const clauseNoNotOnly = clause.replace(/\bnot\s+only\b/gi, " ");
    const words = clauseNoNotOnly.trim().split(/\s+/).filter(Boolean);
    const tightWindow = words.slice(-4).join(" ");
    if (TIGHT_NEGATION_RE.test(tightWindow)) return "local";

    // Quoted-example exception: e.g. `cannot rely on broad labels such as "100% biodegradable"`
    const charBefore = sentence[matchIndex - 1] || "";
    const charAfter = sentence[matchIndex + matchLength] || "";
    const isQuotedMention = /["“'‘]/.test(charBefore) || /["”'’]/.test(charAfter);
    if (isQuotedMention && QUOTE_CONTEXT_NEGATION_RE.test(words.slice(-12).join(" "))) {
      return "local";
    }
  }

  // Level 2: any strict negation word elsewhere in the same sentence (excluding "not only", "non-", and "no-")
  const sentenceCleaned = sentence.replace(/\bnot\s+only\b/gi, " ");
  if (TIGHT_NEGATION_RE.test(sentenceCleaned)) {
    return "sentence";
  }

  return "none";
}

const GENERIC_HIGH_RISK_PATTERNS = [
  {
    id: "fda_approved",
    re: /\bFDA[- ]?(?:approved|certified|compliant|cleared)\b/i,
    label: "Unqualified FDA approval/compliance claim",
  },
  {
    id: "ce_certified",
    re: /\bCE[- ]?(?:certified|approved|compliant|marked)\b/i,
    label: "Unqualified CE certification claim",
  },
  {
    id: "absolute_eco",
    re: /\b100%\s+(?:biodegradable|compostable|eco[- ]?friendly|recyclable|plastic[- ]?free)\b/i,
    label: "Absolute 100% environmental claim",
  },
  {
    id: "absolute_perf",
    re: /\b(?:100%|99\.9+%?)\s+(?:sterile|sterilization|leak[- ]?proof|airtight|puncture[- ]?proof|guaranteed)\b/i,
    label: "Absolute performance/sterility guarantee",
  },
  {
    id: "tariff_free",
    re: /\b(?:zero[- ]?(?:tariff|duty)|tariff[- ]?free|duty[- ]?free\s+guarantee)\b/i,
    label: "Tariff-free / zero-duty guarantee",
  },
];

// ---------------------------------------------------------------------------
// CLI Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    mode: "core",
    input: null,
    source: null,
    target: null,
    targetLang: null,
    facts: null,
    glossary: null,
    hreflangMap: null,
    site: null,
    output: null,
    format: "summary",
    maxSourceRatio: 0.15,
    sentenceWarnRatio: 0.15,
    sentenceFailRatio: 0.30,
  };

  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${k}`);
      return argv[++i];
    };
    switch (k) {
      case "--mode":
        args.mode = next();
        break;
      case "--input":
        args.input = next();
        break;
      case "--source":
        args.source = next();
        break;
      case "--target":
        args.target = next();
        break;
      case "--target-lang":
        args.targetLang = next().toLowerCase();
        break;
      case "--facts":
        args.facts = next();
        break;
      case "--glossary":
        args.glossary = next();
        break;
      case "--hreflang-map":
        args.hreflangMap = next();
        break;
      case "--site":
        args.site = next();
        break;
      case "--output":
        args.output = next();
        break;
      case "--format":
        args.format = next();
        break;
      case "--max-source-ratio":
        args.maxSourceRatio = Number(next());
        break;
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${k}`);
    }
  }

  if (!["core", "multilingual"].includes(args.mode)) {
    throw new Error(`Invalid --mode "${args.mode}". Use "core" or "multilingual".`);
  }
  if (!["summary", "json"].includes(args.format)) {
    throw new Error(`Invalid --format "${args.format}". Use "summary" or "json".`);
  }
  if (Number.isNaN(args.maxSourceRatio) || args.maxSourceRatio <= 0 || args.maxSourceRatio > 1) {
    throw new Error(`Invalid --max-source-ratio: must be between 0 and 1.`);
  }
  return args;
}

function printHelp() {
  console.log(`seo-verify (Safety + Liveness pre-publish verification kernel)

Usage (Core mode - default):
  node verify-content.mjs --input <file-or-dir> [--facts <file>] [--site <url>] [--format summary|json] [--output <file>]

Usage (Unlockable Multilingual mode):
  node verify-content.mjs --mode multilingual --source <file> --target <file> --target-lang <code> [--glossary <file>] [--hreflang-map <file>] [--max-source-ratio 0.15]
  node verify-content.mjs --mode multilingual --input <batch.json> [--glossary <file>] [--hreflang-map <file>] [--max-source-ratio 0.15]

Exit codes:
  0 = PASS or PASS_WITH_NOTES
  2 = REVISE_TARGETED (isolated hard defects found; clean items still listed as pass)
  1 = CLI argument or I/O error`);
}

// ---------------------------------------------------------------------------
// Text / HTML Utilities
// ---------------------------------------------------------------------------

function decodeEntities(str) {
  if (!str) return "";
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&mdash;|&ndash;/gi, "-")
    .replace(/&mu;/gi, "μ")
    .replace(/&times;/gi, "×")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractJsonLdScripts(html) {
  const blocks = [];
  if (!html) return blocks;
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    blocks.push(m[1].trim());
  }
  return blocks;
}

function stripNonVisibleHtml(html) {
  if (!html) return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

function htmlToVisibleText(raw) {
  if (!raw) return "";
  const cleaned = stripNonVisibleHtml(raw)
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|br|caption|th|td)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(cleaned)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function splitSentences(text) {
  if (!text) return [];
  // Protect common abbreviations and decimal numbers from splitting
  const protectedText = text
    .replace(/\b(in|e\.g|i\.e|vs|approx|min|max|no|fig|dr|mr|mrs|ms|ltd|co|inc|corp|dept|est|ref|vol|pt|st)\./gi, "$1<DOT>")
    .replace(/(\d)\.(\d)/g, "$1<DOT>$2");

  const lines = protectedText.split(/\n+/);
  const sentences = [];
  for (const line of lines) {
    const parts = line
      .split(/(?<=[.!?。！？])\s+/)
      .map((s) => s.replace(/<DOT>/g, ".").trim())
      .filter((s) => s.length >= 2);
    sentences.push(...parts);
  }
  return sentences;
}

function hasHtmlTags(str) {
  return /<[a-z][a-z0-9-]*(?:\s[^>]*)?>/i.test(str || "");
}

function normalizeForMatch(str) {
  return decodeEntities(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u00c0-\u024f\u1e00-\u1eff]+/g, " ")
    .trim();
}

function snippet(text, index, radius = 65) {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Fact Base & Guardrails Loader
// ---------------------------------------------------------------------------

async function loadFactBase(factsPath, inlineGuardrails = null) {
  const factBase = {
    provided: false,
    sources: [],
    rawText: "",
    confirmedCerts: [],
    prohibitedClaims: [],
    forbiddenPatterns: [],
    verifiedNumbers: new Set(),
    rfqNoPublicPrice: false,
  };

  if (inlineGuardrails && typeof inlineGuardrails === "object") {
    factBase.provided = true;
    factBase.sources.push("inline:factGuardrails");
    ingestGuardrailObject(factBase, inlineGuardrails);
  }

  if (factsPath) {
    const raw = await fs.readFile(factsPath, "utf8");
    factBase.provided = true;
    factBase.sources.push(factsPath);
    factBase.rawText += "\n" + raw;
    if (factsPath.endsWith(".json")) {
      const parsed = JSON.parse(raw);
      ingestGuardrailObject(factBase, parsed.factGuardrails || parsed);
    } else {
      // Markdown / text fact file (e.g., project.md)
      const certMatches = raw.match(/\b(?:ISO\s*\d+(?::\d{4})?|FDA|CE|EN\s*\d+|ASTM\s*[A-Z]\d+|BRCGS?|HACCP|FSC|GRS)\b/gi) || [];
      factBase.confirmedCerts.push(...certMatches.map((c) => c.toUpperCase().replace(/\s+/g, " ")));
      if (/\b(RFQ|no public price|无公开价|按规格.*报价|quote[- ]only)\b/i.test(raw)) {
        factBase.rfqNoPublicPrice = true;
      }
    }
  }

  return factBase;
}

function ingestGuardrailObject(factBase, obj) {
  if (!obj || typeof obj !== "object") return;
  factBase.rawText += "\n" + JSON.stringify(obj);

  if (Array.isArray(obj.confirmedCertificates)) {
    for (const c of obj.confirmedCertificates) {
      const matches = String(c).match(/\b(?:ISO\s*\d+(?::\d{4})?|FDA|CE|EN\s*\d+|ASTM\s*[A-Z]\d+|BRCGS?|HACCP|FSC|GRS)\b/gi) || [];
      factBase.confirmedCerts.push(...matches.map((m) => m.toUpperCase().replace(/\s+/g, " ")));
    }
  }
  if (Array.isArray(obj.prohibitedClaims)) {
    factBase.prohibitedClaims.push(...obj.prohibitedClaims.map(String));
  }
  if (Array.isArray(obj.prohibitedPhrases)) {
    for (const phrase of obj.prohibitedPhrases) {
      if (typeof phrase !== "string" || !phrase.trim()) continue;
      const esc = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      factBase.forbiddenPatterns.push({
        pattern: new RegExp(`\\b${esc}\\b`, "i"),
        reason: `Explicitly prohibited phrase: "${phrase.trim()}"`,
        requiresAffirmative: true,
        ruleSource: "structured",
      });
    }
  }
  if (Array.isArray(obj.forbiddenPatterns)) {
    for (const fp of obj.forbiddenPatterns) {
      if (typeof fp === "string") {
        factBase.forbiddenPatterns.push({
          pattern: new RegExp(fp, "i"),
          reason: `Matches forbidden pattern: ${fp}`,
          requiresAffirmative: true,
          ruleSource: "structured",
        });
      } else if (fp && fp.regex) {
        factBase.forbiddenPatterns.push({
          pattern: new RegExp(fp.regex, fp.flags || "i"),
          reason: fp.reason || fp.regex,
          requiresAffirmative: fp.requiresAffirmative !== false,
          ruleSource: "structured",
        });
      }
    }
  }
  if (Array.isArray(obj.verifiedSamples)) {
    for (const s of obj.verifiedSamples) {
      for (const v of Object.values(s)) {
        if (typeof v === "number") factBase.verifiedNumbers.add(String(v));
      }
    }
  }
  if (/\b(no hardcoded MOQ|no public price|RFQ|confirmed per project|confirmed per order)\b/i.test(JSON.stringify(obj))) {
    factBase.rfqNoPublicPrice = true;
  }
}

/**
 * Conservative, high-precision compiler for free-text `prohibitedClaims`.
 *
 * Design principle: structured `forbiddenPatterns` / `prohibitedPhrases` in `--facts`
 * are the primary deterministic mechanism. For free-text `prohibitedClaims`, we ONLY
 * extract unambiguous, unconditional bans from clauses containing an explicit ban verb:
 * - Conditional claims ("only when", "may only", "unless", "except when") -> extract NOTHING
 *   and surface transparently as INFO (never false-block legitimate conditional copy).
 * - Multi-clause claims split on `;` -> ignore allowed clauses ("Only claim ISO 9001").
 * - Quotes require whitespace/start-of-string before opening mark (apostrophes like Don't / we're
 *   are NEVER parsed as quotes).
 * - Never turn "Do not claim FDA approval" into a bare ban on "FDA" (preserves FDA 21 CFR citations).
 * - Any claim with 0 extracted rules or complex prose is explicitly reported as INFO.
 */
function buildClaimPhraseRegex(rawPhrase) {
  const cleaned = rawPhrase.trim().replace(/[.?!,:;]+$/, "").trim();
  if (!cleaned) return null;

  // Smart inflection for "<AGENCY/STD> approval|certification|compliance"
  const qualMatch = cleaned.match(/^([A-Za-z0-9-]+)\s+(approval|approved|certification|certified|compliance|compliant)$/i);
  if (qualMatch) {
    const head = qualMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const q = qualMatch[2].toLowerCase();
    const stem = q.startsWith("approv") ? "approv\\w*" : q.startsWith("certif") ? "certif\\w*" : "complian\\w*";
    const flags = qualMatch[1].length <= 2 ? "" : "i";
    return new RegExp(`\\b${head}[-\\s]+${stem}\\b`, flags);
  }

  const esc = cleaned
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[-\s]+/g, "[-\\s]+");
  const flags = cleaned.length <= 2 ? "" : "i";
  return new RegExp(`\\b${esc}\\b`, flags);
}

function deriveProhibitedRulesFromGuardrails(factBase) {
  const rules = [...factBase.forbiddenPatterns];
  const uncheckableClaims = [];
  const confirmedSet = new Set(factBase.confirmedCerts.map((c) => c.toUpperCase().replace(/\s+/g, " ")));
  const seenKeys = new Set();

  const pushRule = (key, pattern, reason, requiresAffirmative = true) => {
    if (!pattern || seenKeys.has(key)) return false;
    seenKeys.add(key);
    rules.push({ pattern, reason, requiresAffirmative, ruleSource: "extracted" });
    return true;
  };

  const CONDITIONAL_CLAIM_RE =
    /\b(?:only\s+(?:when|if|with|after|for|be\s+stated)|may\s+only|unless|except\s+(?:when|if)|provided\s+that|when\s+.{1,40}\s+attached)\b/i;
  const BAN_CLAUSE_CUE_RE =
    /\b(?:never|do\s+not|don't|cannot|can't|must\s+not|forbid(?:den)?|prohibit(?:ed)?|avoid)\b|^\s*no\b/i;

  for (const claim of factBase.prohibitedClaims) {
    // 0. Never heuristically ban conditional claims (e.g. "BPA-free may only be stated when lab report is attached")
    if (CONDITIONAL_CLAIM_RE.test(claim)) {
      uncheckableClaims.push({
        claim,
        status: "uncheckable",
        extractedRules: 0,
      });
      continue;
    }

    let extractedCount = 0;

    // 1. Split on `;` (or `,` before an explicit ban verb) and process ONLY ban clauses (skip allowed clauses like "Only claim ISO 9001")
    const clauses = claim
      .split(/;|,(?=\s*(?:never|do\s+not|don't|must\s+not|avoid|forbid|prohibit)\b)/i)
      .map((c) => c.trim())
      .filter(Boolean);
    const banClauses = clauses.filter((c) => !/^\s*only\b/i.test(c) && BAN_CLAUSE_CUE_RE.test(c));

    for (const clause of banClauses) {
      let matchedDirectTarget = false;

      // 2a. Strict quoted phrases ONLY (never apostrophes inside contractions like Don't / we're)
      const quotePatterns = [
        /(?:^|[\s([,:;])"([^"\n]{2,60})"(?=$|[\s.,;:!?)\]])/g,
        /(?:^|[\s([,:;])“([^”\n]{2,60})”(?=$|[\s.,;:!?)\]])/g,
        /(?:^|[\s([,:;])'([^'\n]{2,60})'(?=$|[\s.,;:!?)\]])/g,
      ];
      for (const qp of quotePatterns) {
        let m;
        while ((m = qp.exec(clause)) !== null) {
          const phrase = m[1].trim();
          const re = buildClaimPhraseRegex(phrase);
          if (pushRule(`quote:${phrase.toLowerCase()}`, re, `Prohibited phrase ("${phrase}"): ${claim}`)) {
            extractedCount++;
          }
        }
      }

      // 2b. Explicit short direct ban target: e.g., "Don't say we're medical grade", "Do not claim FDA approval", "never claim ISO 13485"
      const directMatch = clause.match(
        /^\s*(?:do\s+not|don't|never|must\s+not)\s+(?:claim|say|state|call(?:\s+(?:it|them|us))?|describe(?:\s+(?:it|them|us))?\s+as)\s+(?:that\s+)?(?:(?:we|they|it|our\s+\w+)\s+(?:are|is|'re|'s)\s+|we're\s+|it's\s+)?(.+)$/i
      );
      if (directMatch) {
        const target = directMatch[1].trim().replace(/[.?!,:;]+$/, "").trim();
        const tWords = target.split(/\s+/).filter(Boolean);
        const isCleanDirectTarget =
          tWords.length >= 1 &&
          tWords.length <= 4 &&
          !/[\/()]/.test(target) &&
          !/^(?:any|universal|unverified|exclusive|broad|false|fake|fabricated|compliance\s+with)\b/i.test(target);
        if (isCleanDirectTarget) {
          const normTarget = target.toUpperCase().replace(/\s+/g, " ");
          if (!confirmedSet.has(normTarget)) {
            const re = buildClaimPhraseRegex(target);
            if (pushRule(`direct:${target.toLowerCase()}`, re, `Prohibited claim ("${target}"): ${claim}`)) {
              extractedCount++;
              matchedDirectTarget = true;
            }
          }
        }
      }

      // 2c. Numbered standards inside ban clauses (e.g., ISO 13485, ASTM D6400, EN 13432) — never bare FDA/CE!
      if (!matchedDirectTarget) {
        const numberedStdRe =
          /\b(ISO\s*\d+(?:[-:]\d{4})?|ASTM\s*[A-Z]\d+(?:-\d+)?|EN\s*\d+(?:-\d+)?|IEC\s*\d+|DIN\s*\d+|UL\s*\d+|USP\s*Class\s*[IV]+|SOC\s*2)\b/gi;
        let m;
        while ((m = numberedStdRe.exec(clause)) !== null) {
          const code = m[1].trim();
          const normCode = code.toUpperCase().replace(/\s+/g, " ");
          if (confirmedSet.has(normCode)) continue;
          const re = buildClaimPhraseRegex(code);
          if (pushRule(`std:${normCode}`, re, `Prohibited standard claim (${code}): ${claim}`)) {
            extractedCount++;
          }
        }

        // For FDA / CE in ban clauses (e.g., "No unverified universal FDA/CE/sterility claims"),
        // match ONLY explicit claim forms (FDA approved/certified/compliant/approval), NEVER bare FDA/CE!
        if (/\bFDA\b/i.test(clause) && !confirmedSet.has("FDA")) {
          if (
            pushRule(
              "agency:fda_claim",
              /\bFDA[-\s]+(?:approv\w*|certif\w*|complian\w*|cleared)\b/i,
              `Prohibited FDA approval/compliance claim: ${claim}`
            )
          ) {
            extractedCount++;
          }
        }
        if (/\bCE\b/.test(clause) && !confirmedSet.has("CE")) {
          if (
            pushRule(
              "agency:ce_claim",
              /\bCE[-\s]+(?:certif\w*|approv\w*|complian\w*|marked)\b/,
              `Prohibited CE certification claim: ${claim}`
            )
          ) {
            extractedCount++;
          }
        }
      }

      // 2d. Explicit hyphenated commercial guarantees inside ban clauses (e.g., tariff-free, zero-duty, leak-proof)
      const compoundRe = /\b([a-z]+-(?:free|duty|proof|tariff|sterile|guaranteed))\b/gi;
      let cm;
      while ((cm = compoundRe.exec(clause)) !== null) {
        const comp = cm[1].toLowerCase();
        if (comp === "heavy-duty" || comp === "eu-compliant") continue;
        const esc = comp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[-\\s]?");
        if (pushRule(`comp:${comp}`, new RegExp(`\\b${esc}\\b`, "i"), `Prohibited claim term (${comp}): ${claim}`)) {
          extractedCount++;
        }
      }

      // 2e. Explicit concrete banned metrics inside ban clauses (e.g., 50kg, 0.2mm, 85%, 99.9%, 15-25 days)
      // NOTE: trailing (?!\w) instead of \b — \b never matches after "%" when followed by space/end.
      const bannedNums = clause.match(/\b\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?\s*(?:kg|mm|%|days)(?!\w)/gi) || [];
      for (const bn of bannedNums) {
        const escaped = bn
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\s*[-–]\s*/g, "\\s*[-–]\\s*")
          .replace(/\s+/g, "\\s*");
        if (
          pushRule(
            `num:${bn.toLowerCase().replace(/\s+/g, "")}`,
            new RegExp(`\\b${escaped}(?!\\w)`, "i"),
            `Explicitly prohibited metric (${bn}): ${claim}`
          )
        ) {
          extractedCount++;
        }
      }
    }

    // Transparency accounting: any claim with 0 extracted rules or complex prose (> 9 words) must be reported via INFO
    const wordCount = claim.trim().split(/\s+/).length;
    if (extractedCount === 0 || wordCount > 9) {
      uncheckableClaims.push({
        claim,
        status: extractedCount === 0 ? "uncheckable" : "partially_checkable",
        extractedRules: extractedCount,
      });
    }
  }

  return { rules, uncheckableClaims };
}

// ---------------------------------------------------------------------------
// Input Normalizer (handles real WP payloads, product packs, MD/HTML, dirs)
// ---------------------------------------------------------------------------

async function collectCoreItems(inputPath) {
  const stat = await fs.stat(inputPath);
  const files = [];
  if (stat.isDirectory()) {
    const entries = await fs.readdir(inputPath, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.(json|md|html|htm)$/i.test(e.name)) {
        files.push(path.join(inputPath, e.name));
      }
    }
    files.sort();
  } else {
    files.push(inputPath);
  }

  const items = [];
  let inlineGuardrails = null;
  let detectedSite = null;

  for (const file of files) {
    const raw = await fs.readFile(file, "utf8");
    const base = path.basename(file);

    if (file.endsWith(".json")) {
      const data = JSON.parse(raw);
      if (data.site && !detectedSite) detectedSite = data.site;
      if (data.factGuardrails && !inlineGuardrails) inlineGuardrails = data.factGuardrails;

      const declaredPlaceholders = new Set();
      if (Array.isArray(data.mediaAssets)) {
        for (const a of data.mediaAssets) {
          if (a && typeof a.placeholder === "string") declaredPlaceholders.add(a.placeholder);
        }
      }

      if (Array.isArray(data.posts)) {
        for (const p of data.posts) {
          items.push(normalizeJsonItem(p, file, declaredPlaceholders, data.mediaAssets || []));
        }
      } else if (data.post && typeof data.post === "object") {
        items.push(normalizeJsonItem(data.post, file, declaredPlaceholders, data.mediaAssets || []));
      } else if (Array.isArray(data.products)) {
        for (const p of data.products) {
          items.push(normalizeJsonItem(p, file, declaredPlaceholders, data.mediaAssets || []));
        }
      } else if (Array.isArray(data.items)) {
        for (const p of data.items) {
          items.push(normalizeJsonItem(p, file, declaredPlaceholders, data.mediaAssets || []));
        }
      } else if (Array.isArray(data)) {
        for (const p of data) {
          items.push(normalizeJsonItem(p, file, declaredPlaceholders, []));
        }
      } else {
        items.push(normalizeJsonItem(data, file, declaredPlaceholders, data.mediaAssets || []));
      }
    } else {
      const isHtml = /\.(html|htm)$/i.test(file);
      const titleMatch = isHtml
        ? raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
        : raw.match(/^#\s+(.+)$/m);
      items.push({
        id: base,
        file,
        url: null,
        title: titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, "").trim()) : "",
        metaTitle: "",
        metaDescription: "",
        excerpt: "",
        content: raw,
        schemas: [],
        requiredInternalLinks: [],
        declaredPlaceholders: new Set(),
        mediaAssets: [],
      });
    }
  }

  return { items, inlineGuardrails, detectedSite };
}

function normalizeJsonItem(obj, file, declaredPlaceholders, mediaAssets) {
  const id = String(obj.id ?? obj.slug ?? obj.post_name ?? obj.number ?? path.basename(file));
  const mode = String(obj.mode || "").toLowerCase();
  const title = obj.post_title ?? obj.title ?? "";
  const metaTitle = obj.rank_math_title ?? obj.seo_title ?? obj.meta_title ?? "";
  const metaDescription = obj.rank_math_description ?? obj.meta_description ?? obj.seo_description ?? "";
  const excerpt = obj.post_excerpt_html ?? obj.post_excerpt ?? obj.excerpt ?? "";
  const fullContent = obj.post_content_html ?? obj.post_content ?? obj.content ?? obj.html ?? obj.body ?? obj.markdown ?? "";

  // Capture incremental patch HTML/Markdown fragments (e.g. prepend_html, append_html, insert_before_first_h2_html)
  const patchFields = [];
  const handledKeys = new Set(["post_excerpt_html", "post_content_html", "html"]);
  for (const [k, v] of Object.entries(obj)) {
    if (handledKeys.has(k) || typeof v !== "string" || !v.trim()) continue;
    if (/(?:^|_)(?:html|patch|fragment|section|markdown)$/i.test(k)) {
      patchFields.push([k, v]);
    }
  }

  const content = fullContent || patchFields.map(([, v]) => v).join("\n");
  const isPartialEdit =
    !fullContent &&
    (patchFields.length > 0 ||
      /(?:prepend|append|patch|upgrade|bridge|meta|title|tdk|excerpt)/i.test(mode));

  const schemas = [];
  for (const key of ["faq_schema", "schema", "json_ld", "jsonLd", "structured_data"]) {
    if (obj[key] !== undefined && obj[key] !== null) {
      if (Array.isArray(obj[key])) {
        for (const s of obj[key]) schemas.push({ source: key, value: s });
      } else {
        schemas.push({ source: key, value: obj[key] });
      }
    }
  }

  return {
    id,
    file,
    mode,
    isPartialEdit,
    url: obj.url ?? obj.targetUrl ?? null,
    title: String(title || ""),
    metaTitle: String(metaTitle || ""),
    metaDescription: String(metaDescription || ""),
    excerpt: String(excerpt || ""),
    content: String(content || ""),
    patchFields,
    schemas,
    requiredInternalLinks: Array.isArray(obj.required_internal_links) ? obj.required_internal_links : [],
    declaredPlaceholders: new Set(declaredPlaceholders),
    mediaAssets,
  };
}

// ---------------------------------------------------------------------------
// Core Verification Checks
// ---------------------------------------------------------------------------

function verifyCoreItem(item, factBase, siteUrl) {
  const findings = [];
  const add = (severity, code, field, message, fix, extra = null) => {
    const entry = { severity, code, field, message, fix };
    if (extra && typeof extra === "object") Object.assign(entry, extra);
    findings.push(entry);
  };

  const combinedBody = [item.excerpt, item.content].filter(Boolean).join("\n");
  const visibleBody = htmlToVisibleText(combinedBody);
  const visibleContentOnly = htmlToVisibleText(item.content);
  const fullVisibleAll = [item.title, item.metaTitle, item.metaDescription, visibleBody].filter(Boolean).join("\n");

  // 1. Empty content check (respect meta-only / incremental patch items)
  const hasAnyMetaEdit = Boolean(item.title || item.metaTitle || item.metaDescription || item.excerpt);
  if (visibleContentOnly.length < 20 && !(item.isPartialEdit && hasAnyMetaEdit)) {
    add(
      "HARD_FAIL",
      "EMPTY_CONTENT",
      "content",
      `Publishable body text is empty or too short (${visibleContentOnly.length} visible chars).`,
      "Provide complete publishable body content or exclude this item from the publish batch."
    );
  }

  // 2. Placeholder checks (distinguish declared mediaAssets placeholders vs undeclared orphans!)
  const fieldsToScan = [
    ["title", item.title],
    ["metaTitle", item.metaTitle],
    ["metaDescription", item.metaDescription],
    ["excerpt", item.excerpt],
    ["content", item.content],
  ];

  const foundDeclared = new Set();
  for (const [field, val] of fieldsToScan) {
    if (!val) continue;

    // Curly-brace placeholders {{...}}
    const braceMatches = val.match(/\{\{[^{}\n]{1,60}\}\}/g) || [];
    for (const token of braceMatches) {
      if (item.declaredPlaceholders.has(token)) {
        foundDeclared.add(token);
      } else {
        add(
          "HARD_FAIL",
          "UNDECLARED_PLACEHOLDER",
          field,
          `Undeclared template placeholder "${token}" found in ${field}.`,
          `Replace "${token}" with the real value or register it in mediaAssets before publishing.`
        );
      }
    }

    // Standard draft placeholders (do not flag apparel/bag size names like XXX-Large / XXX-Small)
    const textForPlaceholder = htmlToVisibleText(val);
    const draftPatterns = [
      /\b(?:TODO|TBD|FIXME)\b/,
      /\[XXX[^\]]*\]/,
      /(?<![A-Za-z0-9-])XXX(?![A-Za-z0-9-])(?!\s+(?:Large|Small|L|S)\b)/,
      /\blorem\s+ipsum\b/i,
      /\[(?:INSERT|ADD|FILL|PLACEHOLDER)[^\]]*\]/i,
      /https?:\/\/(?:www\.)?example\.(?:com|org|net)\b/i,
    ];
    for (const dp of draftPatterns) {
      const m = textForPlaceholder.match(dp);
      if (m) {
        add(
          "HARD_FAIL",
          "UNDECLARED_PLACEHOLDER",
          field,
          `Draft placeholder "${m[0]}" left in ${field}: "${snippet(textForPlaceholder, m.index)}"`,
          `Replace "${m[0]}" with finalized copy or remove the unfinished block.`
        );
      }
    }
  }

  if (foundDeclared.size > 0) {
    add(
      "INFO",
      "DECLARED_MEDIA_PENDING",
      "content",
      `Declared media placeholder(s) awaiting upload substitution: ${[...foundDeclared].join(", ")}.`,
      "Confirm uploader replaces declared placeholders with live CDN/WP media URLs on publish."
    );
  }

  // 3. Visible code / CSS / JSON-LD / undefined leakage
  const bodyNoJsonLd = item.content.replace(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, "");
  if (/<style\b[^>]*>[\s\S]*?<\/style>/i.test(bodyNoJsonLd)) {
    add(
      "HARD_FAIL",
      "VISIBLE_CODE_LEAK",
      "content",
      "Raw <style> block embedded inside publishable content body.",
      "Move CSS rules to theme/snippet stylesheet instead of inline body <style> blocks."
    );
  }
  const leakPatterns = [
    { re: /"@context"\s*:\s*"https?:\/\/schema\.org/i, desc: "Raw JSON-LD schema text leaked into visible prose" },
    { re: /\[object Object\]/, desc: "JavaScript [object Object] serialization leaked into visible text" },
    { re: /(?:^|[\s:>])undefined(?=$|[\s<.,;!?])/, desc: "Literal 'undefined' token leaked into visible text" },
    { re: /(?:^|[\s:>])NaN(?=$|[\s<.,;!?])/, desc: "Literal 'NaN' token leaked into visible text" },
  ];
  for (const lp of leakPatterns) {
    const m = visibleBody.match(lp.re);
    if (m) {
      add(
        "HARD_FAIL",
        "VISIBLE_CODE_LEAK",
        "content",
        `${lp.desc}: "${snippet(visibleBody, m.index)}"`,
        "Remove leaked code/serialization artifact from visible content."
      );
    }
  }

  // 4. HTML tag balance (only if content uses HTML; check patch fields individually too)
  const htmlFieldsToCheck = [
    ["excerpt", item.excerpt],
    ...(item.patchFields && item.patchFields.length > 0 ? item.patchFields : [["content", item.content]]),
  ];
  for (const [field, val] of htmlFieldsToCheck) {
    if (!val || !hasHtmlTags(val)) continue;
    const stripped = val.replace(/<!--[\s\S]*?-->/g, "");
    const criticalTags = ["a", "table", "tr", "ul", "ol", "section", "script"];
    for (const tag of criticalTags) {
      const opens = (stripped.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi")) || []).length;
      const closes = (stripped.match(new RegExp(`</${tag}\\s*>`, "gi")) || []).length;
      if (opens !== closes) {
        add(
          "HARD_FAIL",
          "BROKEN_HTML_STRUCTURE",
          field,
          `Unbalanced <${tag}> tags in ${field}: ${opens} opening vs ${closes} closing.`,
          `Fix the mismatched <${tag}>...</${tag}> pair in ${field}.`
        );
      }
    }
  }

  // 5. Links & Images audit
  const siteHost = parseHost(siteUrl || item.url);
  const isHttpsSite = (siteUrl || item.url || "").startsWith("https://");
  const allFoundLinks = [];

  for (const [field, val] of htmlFieldsToCheck) {
    if (!val) continue;

    // HTML <a ...> opening tag href check (catches invalid href even if </a> is missing)
    const aOpenRe = /<a\b([^>]*)>/gi;
    let m;
    while ((m = aOpenRe.exec(val)) !== null) {
      const attrs = m[1];
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const isNamedAnchor = !hrefMatch && /\b(?:id|name)\s*=/i.test(attrs);
      if (isNamedAnchor) continue;
      const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? "").trim() : "";
      if (hrefMatch) allFoundLinks.push(href);

      if (!hrefMatch || !href || /^javascript:/i.test(href) || /^(?:undefined|null|#TODO)$/i.test(href)) {
        add(
          "HARD_FAIL",
          "INVALID_URL_OR_LINK",
          field,
          `Invalid or empty link href="${href}" near "${snippet(val, m.index, 40)}".`,
          "Replace with a valid HTTPS URL or clean site-relative path."
        );
      } else if (/\s/.test(href) && !item.declaredPlaceholders.has(href)) {
        add(
          "HARD_FAIL",
          "INVALID_URL_OR_LINK",
          field,
          `Malformed link URL containing whitespace: "${href}".`,
          "URL-encode or fix the malformed href."
        );
      } else if (isHttpsSite && siteHost && href.startsWith(`http://${siteHost}`)) {
        add(
          "HARD_FAIL",
          "INVALID_URL_OR_LINK",
          field,
          `Insecure http:// internal link on HTTPS site: "${href}".`,
          `Switch internal link to https://${siteHost}...`
        );
      }
    }

    // Markdown [label](url)
    if (!hasHtmlTags(val)) {
      const mdLinkRe = /\[([^\]]+)\]\(([^)]*)\)/g;
      while ((m = mdLinkRe.exec(val)) !== null) {
        const href = m[2].trim();
        allFoundLinks.push(href);
        if (!href || /^javascript:/i.test(href) || /\s/.test(href)) {
          add(
            "HARD_FAIL",
            "INVALID_URL_OR_LINK",
            field,
            `Invalid Markdown link target "(${href})" on "${m[1].slice(0, 40)}".`,
            "Fix the Markdown link URL."
          );
        }
      }
    }

    // HTML <img> alt check (preserve valid alt="" for decorative images!)
    const imgRe = /<img\b([^>]*)>/gi;
    while ((m = imgRe.exec(val)) !== null) {
      const attrs = m[1];
      const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? "").trim() : "";
      if (!src || /^(?:undefined|null)$/i.test(src)) {
        add(
          "HARD_FAIL",
          "INVALID_URL_OR_LINK",
          field,
          `Image tag has empty or invalid src="${src}".`,
          "Provide a valid image URL or declared media placeholder."
        );
      }
      const altMatch = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (!altMatch) {
        add(
          "REVIEW_NEEDED",
          "MISSING_OR_GENERIC_ALT",
          field,
          `<img> (${src.slice(0, 50)}) is missing an alt attribute.`,
          'Add descriptive alt text reflecting actual image content (or explicit alt="" if purely decorative).'
        );
      } else {
        const altVal = (altMatch[1] ?? altMatch[2] ?? "").trim();
        if (altVal && /^(?:img[_-]?\d+|dsc\d+|image\d+|photo\d+|screenshot[^a-z]*)\.(?:jpe?g|png|webp|gif)$/i.test(altVal)) {
          add(
            "REVIEW_NEEDED",
            "MISSING_OR_GENERIC_ALT",
            field,
            `Image alt looks like a raw filename ("${altVal}").`,
            "Replace filename alt with concise description of the actual image."
          );
        }
      }
    }
  }

  // 6. Required internal links (only when payload itself explicitly declares them)
  if (item.requiredInternalLinks.length > 0) {
    const joinedLinks = allFoundLinks.join("\n").toLowerCase();
    for (const reqLink of item.requiredInternalLinks) {
      const normReq = String(reqLink).trim().toLowerCase();
      if (normReq && !joinedLinks.includes(normReq)) {
        add(
          "HARD_FAIL",
          "MISSING_REQUIRED_LINK",
          "content",
          `Declared required_internal_link "${reqLink}" was not found in item links.`,
          `Insert an anchor pointing to "${reqLink}" or remove it from required_internal_links if superseded.`
        );
      }
    }
  }

  // 7. JSON-LD & Schema validation (inline <script> + structured fields)
  const schemaObjects = [];
  const inlineBlocks = extractJsonLdScripts(combinedBody);
  for (let idx = 0; idx < inlineBlocks.length; idx++) {
    try {
      const parsed = JSON.parse(inlineBlocks[idx]);
      schemaObjects.push({ source: `inline_json_ld[${idx}]`, data: parsed });
    } catch (err) {
      add(
        "HARD_FAIL",
        "INVALID_JSON_LD",
        `inline_json_ld[${idx}]`,
        `Invalid JSON-LD syntax: ${err.message}`,
        "Fix JSON syntax inside <script type=\"application/ld+json\">."
      );
    }
  }
  for (const s of item.schemas) {
    if (typeof s.value === "string") {
      try {
        schemaObjects.push({ source: s.source, data: JSON.parse(s.value) });
      } catch (err) {
        add(
          "HARD_FAIL",
          "INVALID_JSON_LD",
          s.source,
          `Invalid JSON in ${s.source}: ${err.message}`,
          `Fix JSON syntax in ${s.source}.`
        );
      }
    } else if (typeof s.value === "object") {
      schemaObjects.push({ source: s.source, data: s.value });
    }
  }

  // Pre-split local blocks for strict FAQPage matching (single lines, sentences, and adjacent pairs)
  const rawLines = visibleBody.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const faqBlocks = [];
  for (let i = 0; i < rawLines.length; i++) {
    faqBlocks.push(normalizeForMatch(rawLines[i]));
    if (i + 1 < rawLines.length) {
      faqBlocks.push(normalizeForMatch(`${rawLines[i]} ${rawLines[i + 1]}`));
    }
  }
  for (const s of splitSentences(visibleBody)) {
    faqBlocks.push(normalizeForMatch(s));
  }

  for (const { source, data } of schemaObjects) {
    const nodes = extractSchemaNodes(data);
    if (!data["@context"] && !nodes.some((n) => n["@context"])) {
      add(
        "HARD_FAIL",
        "INVALID_JSON_LD",
        source,
        `Schema object in ${source} is missing "@context".`,
        'Add "@context": "https://schema.org".'
      );
    }
    for (const node of nodes) {
      const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]].filter(Boolean);
      if (types.length === 0) {
        add(
          "HARD_FAIL",
          "INVALID_JSON_LD",
          source,
          `Schema node in ${source} is missing "@type".`,
          'Declare a truthful "@type" matching the visible page subject.'
        );
        continue;
      }

      // Product commerce fabrication & price-format check
      if (types.includes("Product")) {
        if (node.offers) {
          const offers = Array.isArray(node.offers) ? node.offers : [node.offers];
          for (const offer of offers) {
            const p = offer?.price ?? offer?.lowPrice;
            const pStr = typeof p === "string" ? p.trim() : "";
            const isFormattedNumericPrice =
              typeof p === "string" &&
              (/^(?:[$€£¥]|USD|EUR|GBP)?\s*\d{1,3}(?:,\d{3})+(?:\.\d+)?$/i.test(pStr) ||
                /^(?:[$€£¥]|USD|EUR|GBP)\s*\d+(?:\.\d+)?$/i.test(pStr));

            if (isFormattedNumericPrice) {
              const cleanNum = pStr.replace(/[^0-9.]/g, "");
              if (Number(cleanNum) > 0) {
                add(
                  "HARD_FAIL",
                  "INVALID_PRICE_FORMAT",
                  source,
                  `Product offers.price (${JSON.stringify(p)}) uses invalid formatting (thousands separator or currency symbol).`,
                  `Reformat price as "${cleanNum}" and put the currency code in priceCurrency (do not delete a real price).`
                );
                continue;
              }
            }

            const numP = Number(p);
            if (p === undefined || p === null || p === "" || Number.isNaN(numP) || numP <= 0) {
              add(
                "HARD_FAIL",
                "INVENTED_COMMERCE_SCHEMA",
                source,
                `Product offers contains empty, non-numeric, or zero price (${JSON.stringify(p)}).`,
                "Remove invented offers/price fields for quote-only products; accept non-eligibility for price rich results."
              );
            } else if (factBase.rfqNoPublicPrice) {
              add(
                "REVIEW_NEEDED",
                "INVENTED_COMMERCE_SCHEMA",
                source,
                `Product emits offers.price=${p} while fact base indicates RFQ / quote-only pricing.`,
                "Verify price is truly public on the page; otherwise remove offers."
              );
            }
          }
        }
        if (node.aggregateRating) {
          const rc = Number(node.aggregateRating.ratingCount ?? node.aggregateRating.reviewCount ?? 0);
          const rv = Number(node.aggregateRating.ratingValue ?? 0);
          if (rc <= 0 || rv <= 0 || rv > 5) {
            add(
              "HARD_FAIL",
              "INVENTED_COMMERCE_SCHEMA",
              source,
              `Product aggregateRating has invalid values (ratingValue=${rv}, count=${rc}).`,
              "Remove fabricated aggregateRating when real public reviews do not exist."
            );
          } else {
            const hasVisibleReviewSignal =
              /\b(?:\d+\s+(?:verified\s+)?(?:customer\s+)?reviews?|rated\s+\d(?:\.\d)?\s*(?:out\s+of|\/)\s*5|customer\s+reviews?|verified\s+reviews?|user\s+reviews?)\b/i.test(visibleBody) ||
              (visibleBody.includes(String(rv)) && /\b(?:rating|rated|stars?|reviews?|out\s+of\s+5|\/5)\b/i.test(visibleBody)) ||
              (visibleBody.includes(String(rc)) && /\b(?:reviews?|ratings?)\b/i.test(visibleBody));
            if (!hasVisibleReviewSignal) {
              add(
                "HARD_FAIL",
                "INVENTED_COMMERCE_SCHEMA",
                source,
                `Product emits aggregateRating (${rv} from ${rc} reviews), but no matching visible review or rating content appears in page body.`,
                "Remove aggregateRating unless genuine customer reviews and the matching rating are visibly displayed on the page."
              );
            } else {
              add(
                "REVIEW_NEEDED",
                "UNGROUNDED_HIGH_RISK_CLAIM",
                source,
                `Product emits aggregateRating (${rv} from ${rc} reviews) with visible review text — confirm reviews are genuine and first-party compliant.`,
                "Ensure displayed reviews are authentic and not self-serving organization ratings."
              );
            }
          }
        }
        if (node.review) {
          const reviews = Array.isArray(node.review) ? node.review : [node.review];
          const unmatchedReviews = reviews.filter((rev) => {
            const body = typeof rev?.reviewBody === "string" ? normalizeForMatch(rev.reviewBody) : "";
            const author = typeof rev?.author?.name === "string" ? normalizeForMatch(rev.author.name) : "";
            if (!body && !author) return true;
            const normAll = normalizeForMatch(visibleBody);
            const bodyMatch = body.length >= 12 && normAll.includes(body.slice(0, 24));
            const authorMatch = author.length >= 3 && normAll.includes(author);
            return !bodyMatch && !authorMatch;
          });
          if (unmatchedReviews.length > 0) {
            add(
              "HARD_FAIL",
              "INVENTED_COMMERCE_SCHEMA",
              source,
              `Product schema emits ${unmatchedReviews.length} review(s) not visible in the page body.`,
              "Remove invisible review markup or display the genuine customer review visibly on the page."
            );
          }
        }
      }

      // Strict local-block FAQPage alignment check (omitting FAQPage is completely valid!)
      if (types.includes("FAQPage") && Array.isArray(node.mainEntity)) {
        const missingQuestions = [];
        for (const q of node.mainEntity) {
          const qText = typeof q?.name === "string" ? q.name : "";
          if (!qText) continue;
          const normQ = normalizeForMatch(qText);
          const contentWords = [
            ...new Set(normQ.split(/\s+/).filter((w) => w.length >= 3 && !FAQ_STOPWORDS.has(w))),
          ];
          if (contentWords.length === 0) continue;

          const minHits = contentWords.length >= 2 ? Math.max(2, Math.ceil(contentWords.length * 0.65)) : 1;
          const matchedInLocalBlock = faqBlocks.some((blk) => {
            if (normQ.length >= 12 && blk.includes(normQ)) return true;
            const blkWords = new Set(blk.split(/\s+/));
            let hits = 0;
            for (const w of contentWords) {
              if (blkWords.has(w) || blk.includes(w)) hits++;
            }
            return hits >= minHits;
          });

          if (!matchedInLocalBlock) {
            missingQuestions.push(qText);
          }
        }
        if (missingQuestions.length > 0) {
          add(
            "HARD_FAIL",
            "FAQ_SCHEMA_MISMATCH",
            source,
            `FAQPage schema contains ${missingQuestions.length} question(s) not matched in any local visible block: "${missingQuestions[0].slice(0, 80)}".`,
            "Align FAQPage questions with visible page FAQs, or omit FAQPage schema entirely."
          );
        }
      }
    }
  }

  // 8. Three-level negation-aware Prohibited Claim & High-Risk Claim Scan
  const sentences = splitSentences(fullVisibleAll);
  const { rules: prohibitedRules } = deriveProhibitedRulesFromGuardrails(factBase);
  const confirmedCertSet = new Set(factBase.confirmedCerts.map((c) => c.toUpperCase().replace(/\s+/g, " ")));

  for (const sent of sentences) {
    const coveredSpans = [];

    // Explicit guardrail prohibited rules -> 3-level negation:
    // local negation -> skip | distant/trailing negation in sentence -> REVIEW_NEEDED | no negation -> HARD_FAIL
    for (const rule of prohibitedRules) {
      const globalFlags = rule.pattern.flags.includes("g") ? rule.pattern.flags : rule.pattern.flags + "g";
      const re = new RegExp(rule.pattern.source, globalFlags);
      let m;
      while ((m = re.exec(sent)) !== null) {
        const negLevel = rule.requiresAffirmative ? classifyNegation(sent, m.index, m[0].length) : "none";
        if (negLevel === "local") continue;

        const ruleSource = rule.ruleSource || "structured";
        coveredSpans.push([m.index, m.index + m[0].length]);

        if (negLevel === "sentence") {
          add(
            "REVIEW_NEEDED",
            "PROHIBITED_CLAIM_HIT",
            "content",
            `Potential prohibited claim ("${m[0]}") in sentence with distant/trailing negation (${rule.reason}): "${sent.slice(0, 140)}"`,
            ruleSource === "extracted"
              ? "Confirm this sentence is an accurate disclaimer; if an extracted rule misfires, replace it with a structured forbiddenPatterns entry in client --facts."
              : "Confirm this sentence is an accurate disclaimer rather than an affirmative claim.",
            { source: ruleSource }
          );
        } else {
          add(
            "HARD_FAIL",
            "PROHIBITED_CLAIM_HIT",
            "content",
            `Affirmative claim ("${m[0]}") conflicts with fact guardrail (${rule.reason}): "${sent.slice(0, 140)}"`,
            ruleSource === "extracted"
              ? "Remove the prohibited claim or add clear local negation; if an extracted rule misfires, add a structured forbiddenPatterns entry in client --facts."
              : "Remove the prohibited claim or rewrite with explicit negation/cautionary scope.",
            { source: ruleSource }
          );
        }
        break; // One finding per rule per sentence
      }
    }

    // Generic high-risk unqualified claims -> REVIEW_NEEDED (skip only on tight local negation or when already covered by PROHIBITED_CLAIM_HIT)
    for (const pat of GENERIC_HIGH_RISK_PATTERNS) {
      const globalFlags = pat.re.flags.includes("g") ? pat.re.flags : pat.re.flags + "g";
      const re = new RegExp(pat.re.source, globalFlags);
      let m;
      while ((m = re.exec(sent)) !== null) {
        const start = m.index;
        const end = m.index + m[0].length;
        if (classifyNegation(sent, start, m[0].length) === "local") continue;
        if (pat.id === "fda_approved" && confirmedCertSet.has("FDA")) continue;
        if (pat.id === "ce_certified" && confirmedCertSet.has("CE")) continue;
        if (coveredSpans.some(([hs, he]) => start < he && end > hs)) continue;
        add(
          "REVIEW_NEEDED",
          "UNGROUNDED_HIGH_RISK_CLAIM",
          "content",
          `${pat.label} ("${m[0]}") not found in confirmed fact base: "${sent.slice(0, 140)}"`,
          "Confirm with business/certificate records, or narrow to a conditional per-order statement."
        );
        break;
      }
    }
  }

  // 9. Title / Meta quantified-metric vs body cross-check (REVIEW_NEEDED)
  const metaHeader = [item.title, item.metaTitle, item.metaDescription].filter(Boolean).join(" ");
  const headerMetrics = metaHeader.match(/\b\d+(?:\.\d+)?\s*(?:%|kg|g|mm|cm|μm|um|micron|microns|mil|mils|days|hours|years|colors)\b/gi) || [];
  const normBodyLow = visibleBody.toLowerCase();
  for (const hm of headerMetrics) {
    const numOnly = hm.match(/\d+(?:\.\d+)?/)[0];
    if (!normBodyLow.includes(numOnly)) {
      add(
        "REVIEW_NEEDED",
        "TITLE_BODY_NUMBER_DRIFT",
        "meta",
        `Title/description states "${hm}" which does not appear in visible body text.`,
        "Ensure title/meta numerical claims are explicitly supported in the page body."
      );
    }
  }

  return findings;
}

function extractSchemaNodes(obj) {
  const nodes = [];
  if (!obj || typeof obj !== "object") return nodes;
  if (Array.isArray(obj)) {
    for (const item of obj) nodes.push(...extractSchemaNodes(item));
  } else if (Array.isArray(obj["@graph"])) {
    for (const item of obj["@graph"]) nodes.push(item);
  } else {
    nodes.push(obj);
  }
  return nodes;
}

function parseHost(urlStr) {
  if (!urlStr) return null;
  try {
    return new URL(urlStr).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Unlockable Multilingual Verification Engine (--mode multilingual)
// ---------------------------------------------------------------------------

function extractProtectedNumbers(text) {
  const results = new Set();
  if (!text) return results;
  // Numbers with units, decimals, percentages, standard codes, currency amounts, model codes
  const patterns = [
    /\b(?:ISO|EN|ASTM|IEC|DIN|JIS)\s*[A-Z]?\d+(?:[-:]\d+)?\b/gi,
    /\b[A-Z]{2,5}[-]\d{2,6}[A-Z]?\b/g, // model codes like SP-450, LL-9729
    /(?:\$|€|£|USD|EUR)\s*\d+(?:[.,]\d+)?/gi,
    /\b\d+(?:[.,]\d+)?\s*(?:%|kg|g|mg|mm|cm|m|μm|um|micron|microns|mil|mils|gauge|pcs|rolls|days|hours)\b/gi,
  ];
  for (const re of patterns) {
    const matches = text.match(re) || [];
    for (const m of matches) {
      results.add(normalizeNumberToken(m));
    }
  }
  return results;
}

function normalizeNumberToken(tok) {
  return tok
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/(\d),(\d)/g, "$1.$2");
}

function extractUrls(raw) {
  const urls = [];
  if (!raw) return urls;
  const hrefRe = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = hrefRe.exec(raw)) !== null) {
    const u = (m[1] ?? m[2] ?? "").trim();
    if (u && !u.startsWith("#") && !u.startsWith("mailto:") && !u.startsWith("tel:")) urls.push(u);
  }
  if (urls.length === 0 && !hasHtmlTags(raw)) {
    const mdRe = /\[[^\]]+\]\(([^)]+)\)/g;
    while ((m = mdRe.exec(raw)) !== null) {
      const u = m[1].trim();
      if (u && !u.startsWith("#")) urls.push(u);
    }
  }
  return urls;
}

function urlEquivalentForLocale(srcUrl, targetUrls, targetLang) {
  if (targetUrls.includes(srcUrl)) return true;
  const langPrefix = `/${(targetLang || "").split("-")[0]}/`;
  for (const tu of targetUrls) {
    // Allow same host with /<lang>/ injected before path
    try {
      const s = new URL(srcUrl);
      const t = new URL(tu);
      if (s.hostname === t.hostname) {
        if (t.pathname === s.pathname || t.pathname === `${langPrefix.replace(/\/$/, "")}${s.pathname}`) {
          return true;
        }
      }
    } catch {
      // Relative URL comparison
      if (tu === srcUrl || tu === `${langPrefix.replace(/\/$/, "")}${srcUrl}`) return true;
    }
  }
  return false;
}

function computeSourceResidualRatio(sourceVisible, targetVisible, targetLang, protectedBrands) {
  if (!targetVisible) return { ratio: 0, matchedWords: 0, totalUnits: 0, sampleSpans: [] };

  // Remove URLs, model codes, numbers, and protected brand names from target before measurement
  let cleanedTarget = targetVisible.replace(/https?:\/\/\S+/g, " ");
  for (const b of protectedBrands) {
    if (!b) continue;
    const esc = b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleanedTarget = cleanedTarget.replace(new RegExp(esc, "gi"), " ");
  }

  const langBase = (targetLang || "").toLowerCase();

  // Case 1: Non-Latin target script (zh, ja, ko, ar, ru, th, etc.)
  if (NON_LATIN_LANGS.has(langBase) || NON_LATIN_LANGS.has(langBase.split("-")[0])) {
    const latinTokens = (cleanedTarget.match(/\b[A-Za-z]{3,}\b/g) || []).filter(
      (w) => !PROTECTED_ACRONYMS.has(w.toUpperCase())
    );
    const nonLatinChars = (cleanedTarget.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/g) || []).length;
    const totalUnits = Math.max(1, Math.round(nonLatinChars / 2) + latinTokens.length);
    const ratio = latinTokens.length / totalUnits;
    return {
      ratio,
      matchedWords: latinTokens.length,
      totalUnits,
      sampleSpans: latinTokens.slice(0, 8),
    };
  }

  // Case 2: Latin-script target language (es, pt, de, fr, id, vi, it, nl, pl, etc.)
  // Build set of 3-grams from source English visible text to catch verbatim untranslated phrases
  const srcTokens = (sourceVisible || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[a-z]{2,}/g) || [];
  const srcTrigrams = new Set();
  for (let i = 0; i + 2 < srcTokens.length; i++) {
    const tri = `${srcTokens[i]} ${srcTokens[i + 1]} ${srcTokens[i + 2]}`;
    if (!PROTECTED_ACRONYMS.has(srcTokens[i].toUpperCase())) {
      srcTrigrams.add(tri);
    }
  }

  const targetWords = cleanedTarget.match(/[a-zA-Z\u00c0-\u024f\u1e00-\u1eff]{2,}/g) || [];
  if (targetWords.length === 0) return { ratio: 0, matchedWords: 0, totalUnits: 0, sampleSpans: [] };

  const flaggedIdx = new Set();
  const sampleSpans = [];

  // 2a. Flag verbatim 3-grams copied from English source
  const lowWords = targetWords.map((w) => w.toLowerCase());
  for (let i = 0; i + 2 < lowWords.length; i++) {
    const tri = `${lowWords[i]} ${lowWords[i + 1]} ${lowWords[i + 2]}`;
    if (srcTrigrams.has(tri)) {
      flaggedIdx.add(i);
      flaggedIdx.add(i + 1);
      flaggedIdx.add(i + 2);
      if (sampleSpans.length < 5) sampleSpans.push(tri);
    }
  }

  // 2b. Flag unambiguous English function/content words (ASCII only, no diacritics, not protected acronyms)
  for (let i = 0; i < targetWords.length; i++) {
    const rawW = targetWords[i];
    if (/[^a-zA-Z]/.test(rawW)) continue; // Has locale diacritics -> definitely not English
    if (PROTECTED_ACRONYMS.has(rawW.toUpperCase())) continue;
    if (DISTINCTIVE_EN_WORDS.has(rawW.toLowerCase())) {
      flaggedIdx.add(i);
      if (sampleSpans.length < 8 && !sampleSpans.includes(rawW.toLowerCase())) {
        sampleSpans.push(rawW.toLowerCase());
      }
    }
  }

  return {
    ratio: flaggedIdx.size / targetWords.length,
    matchedWords: flaggedIdx.size,
    totalUnits: targetWords.length,
    sampleSpans,
  };
}

function verifyMultilingualPair(pair, glossary, args, factBase, siteUrl) {
  // First run core safety checks on the target content
  const targetItem = {
    id: pair.id,
    file: pair.file || pair.id,
    url: pair.target_url || null,
    title: pair.target_title || "",
    metaTitle: pair.target_meta_title || "",
    metaDescription: pair.target_meta_description || "",
    excerpt: pair.target_excerpt || "",
    content: pair.target_content || "",
    schemas: pair.target_schemas || [],
    requiredInternalLinks: [],
    declaredPlaceholders: new Set(pair.declared_placeholders || []),
    mediaAssets: [],
  };

  const findings = verifyCoreItem(targetItem, factBase, siteUrl);
  const add = (severity, code, field, message, fix) => {
    findings.push({ severity, code, field, message, fix });
  };

  const targetLang = (pair.target_lang || args.targetLang || "").toLowerCase();
  const srcVisible = htmlToVisibleText([pair.source_title, pair.source_content].filter(Boolean).join("\n"));
  const tgtVisible = htmlToVisibleText([pair.target_title, pair.target_content].filter(Boolean).join("\n"));
  const protectedBrands = Array.isArray(glossary?.do_not_translate) ? glossary.do_not_translate : [];

  // 1. Source / English residual gate
  const residual = computeSourceResidualRatio(srcVisible, tgtVisible, targetLang, protectedBrands);
  const pct = (residual.ratio * 100).toFixed(1);
  if (residual.ratio > args.maxSourceRatio) {
    add(
      "HARD_FAIL",
      "SOURCE_RESIDUAL_EXCEEDED",
      "target_content",
      `Untranslated source-language residual is ${pct}% (${residual.matchedWords}/${residual.totalUnits} tokens), exceeding hard threshold ${(args.maxSourceRatio * 100).toFixed(0)}%. Samples: ${residual.sampleSpans.join(", ")}`,
      `Do not publish "${targetLang || "this locale"}" yet; translate the remaining English blocks and re-run verification.`
    );
  } else if (residual.ratio > 0.05) {
    add(
      "REVIEW_NEEDED",
      "SOURCE_RESIDUAL_WARNING",
      "target_content",
      `Source-language residual is ${pct}% (${residual.matchedWords}/${residual.totalUnits} tokens). Samples: ${residual.sampleSpans.join(", ")}`,
      "Check table headers, callouts, or FAQ items for untranslated English snippets."
    );
  }

  // 2. Protected numbers / specs / model codes / standards conservation
  const srcNumbers = extractProtectedNumbers(srcVisible);
  const tgtNorm = normalizeNumberToken(tgtVisible);
  const missingNums = [];
  for (const numTok of srcNumbers) {
    // Check either full token or core number+unit stem
    const numCore = numTok.match(/\d+(?:\.\d+)?/)?.[0];
    const hasExact = tgtNorm.includes(numTok);
    const hasModelOrStd = /^(?:iso|en|astm|iec|din|jis|[a-z]{2,5}-)/i.test(numTok);
    if (hasModelOrStd) {
      if (!tgtNorm.includes(numTok.replace(/\s+/g, " ")) && !tgtNorm.includes(numTok.replace(/\s+/g, ""))) {
        missingNums.push(numTok);
      }
    } else if (!hasExact && numCore && !tgtNorm.includes(numCore)) {
      missingNums.push(numTok);
    }
  }
  if (missingNums.length > 0) {
    add(
      "HARD_FAIL",
      "PROTECTED_NUMBER_DRIFT",
      "target_content",
      `Protected source number(s)/code(s) missing or altered in translation: ${missingNums.slice(0, 8).join(", ")}`,
      "Restore exact source numbers, measurements, currency figures, and model/standard codes without alteration."
    );
  }

  // 3. Protected URLs conservation
  const srcUrls = extractUrls(pair.source_content || "");
  const tgtUrls = extractUrls(pair.target_content || "");
  const droppedUrls = srcUrls.filter((u) => !urlEquivalentForLocale(u, tgtUrls, targetLang));
  if (droppedUrls.length > 0) {
    add(
      "HARD_FAIL",
      "PROTECTED_URL_DRIFT",
      "target_content",
      `${droppedUrls.length} source URL(s) missing or altered in target: ${droppedUrls.slice(0, 5).join(", ")}`,
      "Preserve source links intact (or apply only valid target-locale path prefix)."
    );
  }

  // 4. Protected brand names (do_not_translate)
  for (const brand of protectedBrands) {
    if (!brand) continue;
    const re = new RegExp(brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    if (re.test(srcVisible) && !re.test(tgtVisible)) {
      add(
        "HARD_FAIL",
        "BRAND_TRANSLATED_AWAY",
        "target_content",
        `Protected brand/entity "${brand}" appears in source but is missing in translation.`,
        `Keep "${brand}" untranslated to preserve brand entity consistency.`
      );
    }
  }

  // 5. Glossary terms & forbidden machine-translation traps
  if (Array.isArray(glossary?.terms) && targetLang) {
    const langShort = targetLang.split("-")[0];
    for (const entry of glossary.terms) {
      const forbidList = entry.forbid?.[targetLang] || entry.forbid?.[langShort] || [];
      const approved = entry[targetLang] || entry[langShort] || null;
      for (const bad of forbidList) {
        if (!bad) continue;
        const badRe = new RegExp(`\\b${bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        if (badRe.test(tgtVisible)) {
          add(
            "HARD_FAIL",
            "FORBIDDEN_TERM_HIT",
            "target_content",
            `Forbidden machine-translation term "${bad}" detected in ${targetLang} translation.${approved ? ` Approved term: "${approved}".` : ""}`,
            approved ? `Replace "${bad}" with approved industry term "${approved}".` : `Replace forbidden term "${bad}" per glossary.`
          );
        }
      }

      if (entry.en && approved) {
        const srcHasTerm = new RegExp(`\\b${entry.en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(srcVisible);
        // Allow plural / inflection stem match (first 80% of word length, min 4 chars)
        const approvedTokens = approved.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
        const tgtLow = tgtVisible.toLowerCase();
        const stemHit = approvedTokens.every((tok) => {
          const stem = tok.length >= 6 ? tok.slice(0, Math.max(4, tok.length - 2)) : tok;
          return tgtLow.includes(stem);
        });
        if (srcHasTerm && !stemHit) {
          add(
            "REVIEW_NEEDED",
            "GLOSSARY_TERM_MISSED",
            "target_content",
            `Source uses core term "${entry.en}", but target (${targetLang}) did not match approved glossary translation "${approved}".`,
            `Verify whether "${approved}" should be used consistently across the page.`
          );
        }
      }
    }
  }

  // 6. HTML structural parity
  if (hasHtmlTags(pair.source_content)) {
    const structuralTags = ["h1", "h2", "h3", "table", "tr", "a", "img"];
    for (const tag of structuralTags) {
      const sCount = (pair.source_content.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi")) || []).length;
      const tCount = (pair.target_content.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi")) || []).length;
      if (sCount > 0 && tCount !== sCount) {
        const severe = tag === "table" || tag === "a" || tag === "img" || Math.abs(sCount - tCount) >= 2;
        add(
          severe ? "HARD_FAIL" : "REVIEW_NEEDED",
          "HTML_STRUCTURE_DRIFT",
          "target_content",
          `<${tag}> count drifted between source (${sCount}) and target (${tCount}).`,
          "Keep HTML structure identical to source; translate text nodes only."
        );
      }
    }
  }

  // 7. Sentence count & truncation guard
  const srcSents = splitSentences(srcVisible);
  const tgtSents = splitSentences(tgtVisible);
  if (srcSents.length >= 4) {
    const diff = Math.abs(srcSents.length - tgtSents.length);
    const ratioDiff = diff / srcSents.length;
    const dropRatio = (srcSents.length - tgtSents.length) / srcSents.length;
    if (dropRatio > args.sentenceFailRatio) {
      add(
        "HARD_FAIL",
        "SEVERE_TRUNCATION",
        "target_content",
        `Target has ${tgtSents.length} sentences vs ${srcSents.length} in source (${(dropRatio * 100).toFixed(0)}% drop) — likely truncated or skipped sections.`,
        "Check for skipped paragraphs or dropped sections and re-translate missing spans."
      );
    } else if (ratioDiff > args.sentenceWarnRatio && diff > 2) {
      add(
        "REVIEW_NEEDED",
        "SENTENCE_COUNT_DRIFT",
        "target_content",
        `Sentence count differs: source=${srcSents.length}, target=${tgtSents.length} (diff=${diff}).`,
        "Verify no sentences were merged/dropped or abbreviations (e.g. 'in.') lost punctuation."
      );
    }
  }

  return findings;
}

function verifyHreflangMap(mapData) {
  const findings = [];
  const add = (severity, code, field, message, fix) => {
    findings.push({ severity, code, field, message, fix });
  };

  const pages = Array.isArray(mapData) ? mapData : mapData.pages || [];
  if (pages.length === 0) return findings;

  const byUrl = new Map();
  for (const p of pages) {
    if (p.url) byUrl.set(p.url.replace(/\/$/, ""), p);
  }

  // Check unique URLs across locales
  const seenLangUrl = new Map();
  for (const p of pages) {
    const normUrl = (p.url || "").replace(/\/$/, "");
    const lang = (p.lang || "").toLowerCase();
    if (seenLangUrl.has(normUrl) && seenLangUrl.get(normUrl) !== lang) {
      add(
        "HARD_FAIL",
        "HREFLANG_INVALID",
        p.url,
        `Multiple languages ("${seenLangUrl.get(normUrl)}" and "${lang}") share the same URL "${p.url}".`,
        "Assign a distinct URL (e.g., /es/, /de/) for every language version."
      );
    }
    seenLangUrl.set(normUrl, lang);

    const links = Array.isArray(p.hreflang) ? p.hreflang : [];
    const linkMap = new Map(links.map((l) => [(l.lang || "").toLowerCase(), (l.href || "").replace(/\/$/, "")]));

    if (!linkMap.has("x-default")) {
      add(
        "HARD_FAIL",
        "HREFLANG_INVALID",
        p.url,
        `Page "${p.url}" is missing an x-default hreflang entry.`,
        'Add <link rel="alternate" hreflang="x-default" href="..."> pointing to the default version.'
      );
    }
    if (lang && linkMap.get(lang) !== normUrl) {
      add(
        "HARD_FAIL",
        "HREFLANG_INVALID",
        p.url,
        `Page "${p.url}" (${lang}) is missing a self-referencing hreflang tag.`,
        `Include hreflang="${lang}" pointing back to "${p.url}".`
      );
    }

    // Reciprocity check
    for (const [targetLang, targetUrl] of linkMap.entries()) {
      if (targetLang === "x-default" || targetUrl === normUrl) continue;
      const sibling = byUrl.get(targetUrl);
      if (!sibling) continue;
      const sibLinks = Array.isArray(sibling.hreflang) ? sibling.hreflang : [];
      const pointsBack = sibLinks.some(
        (sl) => (sl.lang || "").toLowerCase() === lang && (sl.href || "").replace(/\/$/, "") === normUrl
      );
      if (!pointsBack) {
        add(
          "HARD_FAIL",
          "HREFLANG_INVALID",
          p.url,
          `Non-reciprocal hreflang: "${p.url}" (${lang}) points to "${targetUrl}" (${targetLang}), but "${targetUrl}" does not point back.`,
          `Add reciprocal hreflang="${lang}" href="${p.url}" on "${targetUrl}".`
        );
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Verdict Aggregation & Formatting (Liveness Guaranteed)
// ---------------------------------------------------------------------------

function buildReport({ mode, itemResults, globalFindings, factBase, glossaryProvided }) {
  const passingItems = [];
  const reviewItems = [];
  const reviseItems = [];

  let hardFailCount = 0;
  let reviewCount = 0;
  let infoCount = 0;

  // Surface any prohibitedClaims that could not be fully converted into deterministic machine rules
  const { uncheckableClaims } = deriveProhibitedRulesFromGuardrails(factBase);
  const fullGlobalFindings = [...globalFindings];
  if (uncheckableClaims.length > 0) {
    const zeroRuleCount = uncheckableClaims.filter((c) => c.status === "uncheckable").length;
    const partialCount = uncheckableClaims.length - zeroRuleCount;
    const summaryParts = [];
    if (zeroRuleCount > 0) summaryParts.push(`${zeroRuleCount} not machine-checkable`);
    if (partialCount > 0) summaryParts.push(`${partialCount} only partially machine-checkable (complex prose)`);
    fullGlobalFindings.push({
      severity: "INFO",
      code: "PROHIBITED_CLAIMS_NOT_FULLY_CHECKABLE",
      field: "factGuardrails.prohibitedClaims",
      message: `${uncheckableClaims.length} prohibited claim(s) need human/independent review or structured forbiddenPatterns (${summaryParts.join(", ")}): ${uncheckableClaims.map((c) => `"${c.claim}"`).join("; ")}`,
      fix: "Add structured forbiddenPatterns regexes in your client --facts JSON, or verify these prose boundaries during independent review.",
    });
  }

  for (const gf of fullGlobalFindings) {
    if (gf.severity === "HARD_FAIL") hardFailCount++;
    else if (gf.severity === "REVIEW_NEEDED") reviewCount++;
    else infoCount++;
  }

  for (const r of itemResults) {
    const hf = r.findings.filter((f) => f.severity === "HARD_FAIL").length;
    const rn = r.findings.filter((f) => f.severity === "REVIEW_NEEDED").length;
    const inf = r.findings.filter((f) => f.severity === "INFO").length;
    hardFailCount += hf;
    reviewCount += rn;
    infoCount += inf;

    if (hf > 0) {
      r.status = "REVISE_TARGETED";
      reviseItems.push(r.id);
    } else if (rn > 0) {
      r.status = "PASS_WITH_NOTES";
      reviewItems.push(r.id);
      passingItems.push(r.id);
    } else {
      r.status = "PASS";
      passingItems.push(r.id);
    }
  }

  let verdict = "PASS";
  if (hardFailCount > 0) verdict = "REVISE_TARGETED";
  else if (reviewCount > 0) verdict = "PASS_WITH_NOTES";
  // A clean PASS must mean every guardrail was machine-checked. If any prohibited claim
  // could not be (fully) converted into rules, surface it as PASS_WITH_NOTES (still non-blocking).
  else if (uncheckableClaims.length > 0) verdict = "PASS_WITH_NOTES";

  const coverageNotes = [];
  if (!factBase.provided) {
    coverageNotes.push("No --facts or inline factGuardrails provided: ran structural, schema, placeholder, and generic high-risk claim checks; business-specific fact coverage is limited.");
  } else {
    coverageNotes.push(`Fact guardrails loaded from: ${factBase.sources.join(", ")}`);
  }
  if (mode === "multilingual" && !glossaryProvided) {
    coverageNotes.push("No --glossary provided: ran source-residual, number/URL conservation, HTML parity, and truncation checks; industry glossary & forbidden-term enforcement skipped.");
  }

  return {
    tool: "seo-verify",
    scope: "PRE_PUBLISH_ONLY (checks draft readiness; does NOT prove indexing, ranking, or SEO traffic effectiveness)",
    mode,
    verdict,
    liveness_guarantee: "Bounded verdict (PASS | PASS_WITH_NOTES | REVISE_TARGETED); clean items isolated and cleared to proceed.",
    summary: {
      totalItems: itemResults.length,
      clearedToProceedCount: passingItems.length,
      targetedRevisionCount: reviseItems.length,
      hardFailCount,
      reviewNeededCount: reviewCount,
      infoCount,
    },
    coverageNotes,
    clearedItems: passingItems,
    reviseItems,
    globalFindings: fullGlobalFindings,
    items: itemResults,
  };
}

function renderSummary(report) {
  const lines = [];
  lines.push(`Verdict: ${report.verdict} (scope=pre-publish, mode=${report.mode})`);
  lines.push(`Scope: Pre-publish content check only — PASS means ready to publish, not indexed or ranking.`);
  lines.push(
    `Items: ${report.summary.totalItems} total | ${report.summary.clearedToProceedCount} cleared | ${report.summary.targetedRevisionCount} need targeted revision | ${report.summary.hardFailCount} HARD_FAIL, ${report.summary.reviewNeededCount} REVIEW_NEEDED, ${report.summary.infoCount} INFO`
  );
  for (const n of report.coverageNotes) {
    lines.push(`Note: ${n}`);
  }
  if (report.clearedItems.length > 0 && report.reviseItems.length > 0) {
    lines.push(`Cleared items (safe to proceed): ${report.clearedItems.join(", ")}`);
  }

  if (report.globalFindings.length > 0) {
    lines.push("\n[Global Checks]");
    for (const f of report.globalFindings) {
      lines.push(`- [${f.severity}] ${f.code} (${f.field}): ${f.message}`);
      lines.push(`  Fix: ${f.fix}`);
    }
  }

  for (const item of report.items) {
    if (item.findings.length === 0) continue;
    lines.push(`\n[${item.id}] -> ${item.status}`);
    for (const f of item.findings) {
      const srcTag = f.source ? ` [source=${f.source}]` : "";
      lines.push(`- [${f.severity}] ${f.code}${srcTag} (${f.field}): ${f.message}`);
      if (f.severity !== "INFO") lines.push(`  Fix: ${f.fix}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const globalFindings = [];
  let itemResults = [];
  let factBase = await loadFactBase(args.facts, null);
  let glossaryProvided = false;

  if (args.mode === "core") {
    if (!args.input) throw new Error("Core mode requires --input <file-or-dir>.");
    const { items, inlineGuardrails, detectedSite } = await collectCoreItems(args.input);
    if (inlineGuardrails) {
      factBase = await loadFactBase(args.facts, inlineGuardrails);
    }
    const siteUrl = args.site || detectedSite;

    itemResults = items.map((item) => ({
      id: item.id,
      file: item.file,
      url: item.url,
      findings: verifyCoreItem(item, factBase, siteUrl),
    }));
  } else {
    // Multilingual mode
    let glossary = null;
    if (args.glossary) {
      glossary = JSON.parse(await fs.readFile(args.glossary, "utf8"));
      glossaryProvided = true;
    }

    const pairs = [];
    let siteUrl = args.site;

    if (args.source && args.target) {
      const srcRaw = await fs.readFile(args.source, "utf8");
      const tgtRaw = await fs.readFile(args.target, "utf8");
      pairs.push({
        id: path.basename(args.target),
        file: args.target,
        target_lang: args.targetLang || "",
        source_content: srcRaw,
        target_content: tgtRaw,
      });
    } else if (args.input) {
      const batch = JSON.parse(await fs.readFile(args.input, "utf8"));
      if (batch.site && !siteUrl) siteUrl = batch.site;
      if (batch.factGuardrails) {
        factBase = await loadFactBase(args.facts, batch.factGuardrails);
      }
      const list = Array.isArray(batch) ? batch : batch.items || [];
      for (const p of list) pairs.push({ ...p, file: args.input });
      if (batch.hreflang_pages) {
        globalFindings.push(...verifyHreflangMap(batch.hreflang_pages));
      }
    } else if (!args.hreflangMap) {
      throw new Error("Multilingual mode requires (--source and --target), --input <batch.json>, or --hreflang-map <file>.");
    }

    if (args.hreflangMap) {
      const mapData = JSON.parse(await fs.readFile(args.hreflangMap, "utf8"));
      globalFindings.push(...verifyHreflangMap(mapData));
    }

    itemResults = pairs.map((pair) => ({
      id: String(pair.id || "item"),
      file: pair.file,
      target_lang: pair.target_lang || args.targetLang || "",
      findings: verifyMultilingualPair(pair, glossary, args, factBase, siteUrl),
    }));
  }

  const report = buildReport({
    mode: args.mode,
    itemResults,
    globalFindings,
    factBase,
    glossaryProvided,
  });

  const rendered = args.format === "json" ? JSON.stringify(report, null, 2) : renderSummary(report);
  if (args.output) {
    await fs.mkdir(path.dirname(path.resolve(args.output)), { recursive: true });
    await fs.writeFile(args.output, JSON.stringify(report, null, 2), "utf8");
  }
  console.log(rendered);
  process.exit(report.verdict === "REVISE_TARGETED" ? 2 : 0);
}

main().catch((err) => {
  console.error(`seo-verify error: ${err.message}`);
  process.exit(1);
});
