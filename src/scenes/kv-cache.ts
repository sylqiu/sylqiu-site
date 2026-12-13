/**
 * Illustration: How KV cache works in an autoregressive LLM.
 *
 * A stacked explainer: twelve sections, each its own live SVG figure, read top to bottom.
 *  1  inside one transformer layer — RMSNorm + QKV projections, causal self-attention,
 *     and RMSNorm + expanded FFN + residual connection
 *  2  next-token prediction — the autoregressive sampling loop over a 12-token vocabulary
 *  3  the prefill stage — parallel QKV projection, KV cache write, and causal attention
 *  4  the decode stage — single-token QKV projection, KV append, and cached attention
 *  5  the cost of contiguity — reserved buffers and tail fragmentation
 *  6  PagedAttention — fixed-size physical blocks and per-sequence block tables
 *  7  continuous batching — iteration-level scheduling against a paged pool
 *  8  block sharing — reference counts and copy-on-write for a shared prefix
 *  9  RadixAttention — a global prefix tree with dynamic node splitting and KV reuse
 * 10  prefill / decode disaggregation — unchunked, chunked prefill, and disaggregated KV handoff
 * 11  pseudocode: the serving loop — control plane, data plane, and runnable Python snippets
 * 12  simulation — step-by-step replay of precomputed frames from the serving loop
 *
 * One toy model throughout: 2 layers x 2 heads per layer, head dimension d = 8.
 * Formulas are live SVG text with real sub/superscript tspans (no foreignObject).
 */
import type { SceneFactory } from "../lib/registry.ts";
import {
  C,
  MOTION,
  s,
  txtInto,
  attachSvgControls,
  prefersReducedMotion,
  easeOutCubic,
  segmentEase,
  type SvgControls,
  type SvgButtonOpts,
  type TxtOpts,
} from "../lib/illustration-kit.ts";
import { pseudocode } from "../content/kv_cache_pseudocode/index.ts";
import { styleCodeBlocks } from "../lib/code-highlight.ts";
import framesData from "../content/kv-cache-frames.json";

const T = String.raw;
const VB_W = 720;
const MID = 360;
const MATH_FONT = "ui-monospace, SFMono-Regular, Menlo, monospace";

type SimBlock = { id: number; refs: number; fill: number; owners: string[] };
type SimSequence = {
  id: string;
  promptLen: number;
  decodeTotal: number;
  produced: number;
  table: number[];
  phase: string;
};
type SimFrame = { blocks: SimBlock[]; seqs: SimSequence[]; log: string[] };
const SIM_FRAMES = (framesData as { frames: SimFrame[] }).frames;
const SIM_TOTAL = SIM_FRAMES.length - 1;

/* ------------------------------- tiny model ------------------------------- */

const LAYERS = 2;
const D = 8;
const MIN_N = 4;
const PROMPT_LEN = 8;
const MAX_N = 12;
const DEC_STEPS = 4;

/** 12 unique tokens: 0..7 are the fixed prompt for §1/§3/§4, 8..11 are decoded tokens. */
const SEQUENCE = [
  "<s>",
  "a",
  "small",
  "model",
  "writes",
  "clear",
  "text",
  "one",
  "token",
  "at",
  "each",
  "step",
] as const;

type Vec = number[];

function hash(...vals: number[]): number {
  let h = 0x811c9dc5;
  for (const v of vals) {
    h = Math.imul(h ^ (v | 0), 0x01000193);
    h ^= h >>> 15;
  }
  return h >>> 0;
}

const u01 = (...v: number[]): number => hash(...v) / 4294967296;

function gauss(...v: number[]): number {
  const a = Math.max(1e-6, u01(...v, 977));
  const b = u01(...v, 131);
  return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b);
}

const memo = new Map<string, Vec>();
function cachedVec(tag: string, make: () => Vec): Vec {
  const hit = memo.get(tag);
  if (hit) return hit;
  const v = make();
  memo.set(tag, v);
  return v;
}

function unit(fill: (i: number) => number): Vec {
  const v: Vec = [];
  let sumSq = 0;
  for (let i = 0; i < D; i++) {
    v.push(fill(i));
    sumSq += v[i] * v[i];
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < D; i++) v[i] /= norm;
  return v;
}

const keyVec = (l: number, h: number, p: number): Vec =>
  cachedVec("k:" + l + ":" + h + ":" + p, () => unit((i) => gauss(l, h, p, i, 11)));

const queryVec = (l: number, h: number, p: number): Vec =>
  cachedVec("q:" + l + ":" + h + ":" + p, () => {
    const prev = keyVec(l, h, Math.max(0, p - 1));
    return unit((i) => 0.85 * prev[i] + 0.55 * gauss(l, h, p, i, 33));
  });

function softmax(logits: Vec): Vec {
  const m = Math.max(...logits);
  const ex = logits.map((x) => Math.exp(x - m));
  const sum = ex.reduce((a, b) => a + b, 0) || 1;
  return ex.map((x) => x / sum);
}

const dot = (a: Vec, b: Vec): number => {
  let sum = 0;
  for (let i = 0; i < D; i++) sum += a[i] * b[i];
  return sum;
};

const SHARP = 3.2;

/** a_{t,p}: causal attention weights for query t over keys p <= t. */
function attention(l: number, h: number, t: number): Vec {
  if (t < 0) return [];
  if (t === 0) return [1];
  const query = queryVec(l, h, t);
  const logits: Vec = [];
  for (let p = 0; p <= t; p++) logits.push(SHARP * dot(query, keyVec(l, h, p)));
  return softmax(logits);
}

/** Toy next-token distribution over the 12-token vocabulary for position pos in 0..11. */
function distribution(pos: number): Vec {
  const target = pos >= 0 && pos < SEQUENCE.length ? SEQUENCE[pos] : "";
  const logits = SEQUENCE.map((w, i) => 1.35 * gauss(pos + 1, i, 71) + (w === target ? 5.8 : 0));
  return softmax(logits);
}

/* ----------------------------- motion & curves ---------------------------- */

function clamp01(t: number): number {
  return Math.min(1, Math.max(0, t));
}

function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

type Pt = { x: number; y: number };

function cubicPoint(p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

function quadPoint(p0: Pt, p1: Pt, p2: Pt, t: number): Pt {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

/* ------------------------------- svg helpers ------------------------------ */

type ExtTxtOpts = TxtOpts & { opacity?: number };

function addTxt(parent: SVGElement, x: number, y: number, content: string, o: ExtTxtOpts = {}): SVGTextElement {
  const node = txtInto(parent, x, y, content, o);
  if (o.opacity !== undefined) node.setAttribute("opacity", String(o.opacity));
  return node;
}

type MathToken = { text: string; kind: "base" | "sub" | "sup" };

function parseMath(input: string): MathToken[] {
  const out: MathToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if ((ch === "_" || ch === "^") && i + 1 < input.length) {
      const kind: MathToken["kind"] = ch === "_" ? "sub" : "sup";
      i += 1;
      if (input[i] === "{") {
        const end = input.indexOf("}", i);
        const body = input.slice(i + 1, end < 0 ? input.length : end);
        out.push({ text: body, kind });
        i = end < 0 ? input.length : end + 1;
      } else {
        out.push({ text: input[i], kind });
        i += 1;
      }
    } else {
      let j = i;
      while (j < input.length && input[j] !== "_" && input[j] !== "^") j += 1;
      out.push({ text: input.slice(i, j), kind: "base" });
      i = j;
    }
  }
  return out;
}

/**
 * Render math typography as live SVG <text> with real <tspan> subscripts and superscripts.
 */
function tex(
  art: SVGElement,
  x: number,
  y: number,
  math: string,
  o: {
    size?: number;
    align?: "left" | "center" | "right";
    color?: string;
    weight?: number;
    opacity?: number;
  } = {},
): SVGTextElement {
  const size = o.size ?? 12;
  const tokens = parseMath(math);
  const anchor = o.align === "center" ? "middle" : o.align === "right" ? "end" : "start";
  const node = s("text", {
    x,
    y,
    "font-size": size,
    fill: o.color ?? C.fg,
    "text-anchor": anchor,
    "font-family": MATH_FONT,
  });
  if (o.weight !== undefined) node.setAttribute("font-weight", String(o.weight));
  if (o.opacity !== undefined) node.setAttribute("opacity", String(o.opacity));
  let shift = 0;
  for (const token of tokens) {
    const target = token.kind === "base" ? 0 : token.kind === "sub" ? 2.5 : -size * 0.34;
    const dy = target - shift;
    const attrs: Record<string, string | number> = {
      "font-size": token.kind === "base" ? size : Math.round(size * 0.78 * 10) / 10,
    };
    if (Math.abs(dy) > 0.01) attrs.dy = Math.round(dy * 100) / 100;
    const span = s("tspan", attrs);
    span.textContent = token.text;
    node.appendChild(span);
    shift = target;
  }
  art.appendChild(node);
  return node;
}

function makeMarker(id: string, color: string): SVGMarkerElement {
  const m = s("marker", {
    id,
    viewBox: "0 0 10 10",
    refX: "8.5",
    refY: "5",
    markerWidth: "5",
    markerHeight: "5",
    orient: "auto-start-reverse",
  });
  m.appendChild(s("path", { d: "M 0 1 L 9 5 L 0 9 z", fill: color }));
  return m;
}

function makeDefs(secIndex: number): SVGDefsElement {
  const p = "kv-s" + secIndex + "-";
  const defs = s("defs");
  defs.append(
    makeMarker(p + "arw-a", C.accent),
    makeMarker(p + "arw-t", C.teal),
    makeMarker(p + "arw-d", C.dim),
    makeMarker(p + "arw-g", C.ok),
    makeMarker(p + "arw-w", C.warn),
    makeMarker(p + "arw-p", C.purple),
    makeMarker(p + "arw-b", C.bad),
  );
  const glow = s("filter", { id: p + "glow", x: "-35%", y: "-35%", width: "170%", height: "170%" });
  glow.appendChild(s("feGaussianBlur", { stdDeviation: "2.6", result: "blur" }));
  const merge = s("feMerge");
  merge.append(s("feMergeNode", { in: "blur" }), s("feMergeNode", { in: "SourceGraphic" }));
  glow.appendChild(merge);
  defs.appendChild(glow);

  const grad = s("linearGradient", { id: p + "card", x1: "0", y1: "0", x2: "0", y2: "1" });
  grad.append(
    s("stop", { offset: "0%", "stop-color": "#1a2130", "stop-opacity": "0.62" }),
    s("stop", { offset: "100%", "stop-color": "#131822", "stop-opacity": "0.46" }),
  );
  defs.appendChild(grad);
  return defs;
}

function bead(art: SVGElement, x: number, y: number, color: string, r = 3.2, opacity = 1): void {
  if (opacity <= 0.02) return;
  art.appendChild(s("circle", { cx: x, cy: y, r: r * 2.4, fill: color, "fill-opacity": 0.22 * opacity }));
  art.appendChild(s("circle", { cx: x, cy: y, r, fill: color, "fill-opacity": 0.96 * opacity }));
  art.appendChild(s("circle", { cx: x, cy: y, r: r * 0.44, fill: C.fg, "fill-opacity": 0.9 * opacity }));
}

function arrow(
  art: SVGElement,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  markerUrl: string,
  width = 1.25,
  opacity = 0.85,
): void {
  art.appendChild(
    s("line", {
      x1,
      y1,
      x2,
      y2,
      stroke: color,
      "stroke-width": width,
      "stroke-opacity": opacity,
      "marker-end": markerUrl,
    }),
  );
}

function cubicPath(
  art: SVGElement,
  p0: Pt,
  p1: Pt,
  p2: Pt,
  p3: Pt,
  o: {
    stroke: string;
    width?: number;
    opacity?: number;
    dash?: string;
    markerEnd?: string;
    beadT?: number;
    beadColor?: string;
    beadR?: number;
  },
): void {
  const d =
    "M " +
    p0.x.toFixed(1) +
    " " +
    p0.y.toFixed(1) +
    " C " +
    p1.x.toFixed(1) +
    " " +
    p1.y.toFixed(1) +
    ", " +
    p2.x.toFixed(1) +
    " " +
    p2.y.toFixed(1) +
    ", " +
    p3.x.toFixed(1) +
    " " +
    p3.y.toFixed(1);
  const attrs: Record<string, string | number> = {
    d,
    fill: "none",
    stroke: o.stroke,
    "stroke-width": o.width ?? 1.4,
    "stroke-opacity": o.opacity ?? 0.8,
    "stroke-linecap": "round",
  };
  if (o.dash) attrs["stroke-dasharray"] = o.dash;
  if (o.markerEnd) attrs["marker-end"] = o.markerEnd;
  art.appendChild(s("path", attrs));
  if (o.beadT !== undefined && o.beadT > 0.02 && o.beadT < 0.98) {
    const pt = cubicPoint(p0, p1, p2, p3, o.beadT);
    const fade = Math.min(1, Math.min(o.beadT / 0.14, (1 - o.beadT) / 0.14));
    bead(art, pt.x, pt.y, o.beadColor ?? o.stroke, o.beadR ?? 3.1, fade * (o.opacity ?? 0.9));
  }
}

function quadPath(
  art: SVGElement,
  p0: Pt,
  p1: Pt,
  p2: Pt,
  o: {
    stroke: string;
    width?: number;
    opacity?: number;
    dash?: string;
    markerEnd?: string;
    beadT?: number;
    beadColor?: string;
    beadR?: number;
  },
): void {
  const d =
    "M " +
    p0.x.toFixed(1) +
    " " +
    p0.y.toFixed(1) +
    " Q " +
    p1.x.toFixed(1) +
    " " +
    p1.y.toFixed(1) +
    ", " +
    p2.x.toFixed(1) +
    " " +
    p2.y.toFixed(1);
  const attrs: Record<string, string | number> = {
    d,
    fill: "none",
    stroke: o.stroke,
    "stroke-width": o.width ?? 1.5,
    "stroke-opacity": o.opacity ?? 0.85,
    "stroke-linecap": "round",
  };
  if (o.dash) attrs["stroke-dasharray"] = o.dash;
  if (o.markerEnd) attrs["marker-end"] = o.markerEnd;
  art.appendChild(s("path", attrs));
  if (o.beadT !== undefined && o.beadT > 0.02 && o.beadT < 0.98) {
    const pt = quadPoint(p0, p1, p2, o.beadT);
    const fade = Math.min(1, Math.min(o.beadT / 0.14, (1 - o.beadT) / 0.14));
    bead(art, pt.x, pt.y, o.beadColor ?? o.stroke, o.beadR ?? 3.2, fade * (o.opacity ?? 0.95));
  }
}

/* ------------------------------- section specs ---------------------------- */

interface Sec {
  top?: number;
  id: string;
  title: string;
  blurb: string;
  h: number;
  prose?: string[];
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function pyBlock(title: string, code: string, refs: string): string {
  return "<h3>" + title + "</h3><pre><code>" + escapeHtml(code) + "</code></pre>" + refs;
}

const SECS: Sec[] = [
  {
    id: "layer",
    title: "The Transformer Architecture",
    blurb:
      "Let [t] denote the sequence [0, ..., T] of indices and t be an element. The input vectors h_t go through (1) normalization and linear projections into Q, K, and V, (2) causal self-attention across [t] with an output projection and residual connection, and (3) normalization, an expanded FFN (MLP), and a residual connection.",
    h: 710,
  },
  {
    id: "next-token-prediction",
    title: "Next Token Prediction",
    blurb:
      "A token is an element of the vocabulary. At each step, the model maps the prefix of tokens so far to a probability distribution over the next token.",
    h: 388,
    top: 44,
  },
  {
    id: "prefill",
    title: "The Prefill Stage",
    blurb:
      "This is the standard forward pass of the transformer on an input sequence with causal attention.",
    h: 640,
    top: 44,
  },
  {
    id: "decode",
    title: "The Decode Stage",
    blurb:
      "At each decode step we feed only the newly generated token through the layers, projecting its q_t, k_t, and v_t, appending (k_t, v_t) to the KV cache, and attending over all cached past keys and values plus its own.",
    h: 640,
    top: 44,
  },
  {
    id: "contiguous",
    title: "The Cost of Contiguity",
    blurb:
      "The cache is now the thing to store, and it grows one token at a time. A serving system that gives each request one contiguous buffer has to reserve the longest sequence it might produce up front — so most of the cache is allocated but empty.",
    h: 310,
    top: 44,
  },
  {
    id: "paged",
    title: "PagedAttention: Blocks, Not Buffers",
    blurb:
      "PagedAttention cuts the cache into fixed-size physical blocks. Each sequence keeps a block table mapping its logical blocks to blocks anywhere in the pool, so memory is allocated on demand and a sequence's cache never has to be contiguous.",
    h: 430,
    top: 44,
  },
  {
    id: "batching",
    title: "Continuous Batching",
    blurb:
      "Once the cache is paged, the scheduler can reconsider the batch on every forward pass. A finished request returns its blocks immediately and a queued request joins the next iteration — no waiting for the slowest sequence to finish.",
    h: 360,
    top: 44,
  },
  {
    id: "sharing",
    title: "Sharing Blocks: Copy-on-Write",
    blurb:
      "A block table makes sharing cheap: two requests can point at the same physical block. Each block keeps a reference count, and a write to a shared block triggers copy-on-write — copy the block, update one table, and leave the other request untouched.",
    h: 356,
    top: 44,
  },
  {
    id: "radix",
    title: "RadixAttention: One Tree of Prefixes",
    blurb:
      "RadixAttention sits on top of paged blocks: the cache becomes a radix tree keyed by token sequences. A request walks the tree to its longest matching prefix, reuses those KV blocks, and computes only the unmatched suffix. Shared ancestors stay put while leaves are evicted LRU.",
    h: 436,
    top: 44,
  },
  {
    id: "disagg",
    title: "Prefill / Decode Disaggregation",
    blurb:
      "Without chunked prefill, a long prompt on a shared worker stalls decode behind it. Chunked prefill interleaves prompt chunks with decode; disaggregation goes further, giving prefill and decode separate pools and handing the prompt's KV blocks from the prefill worker to the decode worker over the interconnect.",
    h: 626,
    top: 44,
  },
  {
    id: "pseudocode",
    title: "Pseudocode: The Serving Loop",
    blurb:
      "Every diagram above is a data-structure cartoon. Here is the code behind it: a block table with copy-on-write, a radix prefix matcher, an iteration-level scheduler, and a prefill/decode handoff. The snippets are runnable toy implementations; §12 replays frames generated from them. The links point to production implementations.",
    h: 256,
    prose: [
      '<p>Toy implementation with lightweight Python types, not drop-in API calls. The snippets are kept as standalone Python files and rendered here verbatim.</p>',
      pyBlock(
        "Core objects",
        pseudocode.coreObjects,
        '<p class="ill-refs">Types are illustrative; vLLM uses <a href="https://github.com/vllm-project/vllm/blob/main/vllm/v1/core/block_pool.py">KVCacheBlock / BlockPool</a>, SGLang uses <a href="https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/mem_cache/radix_cache.py">TreeNode / RadixKey</a>.</p>',
      ),
      pyBlock(
        "PagedAttention: block table + copy-on-write",
        pseudocode.pagedAttention,
        '<p class="ill-refs"><a href="https://github.com/vllm-project/vllm/blob/main/vllm/v1/core/kv_cache_manager.py">vLLM KVCacheManager</a> · <a href="https://github.com/vllm-project/vllm/blob/main/vllm/v1/core/block_pool.py">BlockPool</a> · <a href="https://arxiv.org/abs/2309.06180">PagedAttention paper</a></p>',
      ),
      pyBlock(
        "RadixAttention: longest-prefix match",
        pseudocode.radixAttention,
        '<p class="ill-refs"><a href="https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/mem_cache/radix_cache.py">SGLang radix_cache.py</a> · <a href="https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/managers/scheduler.py">SGLang scheduler.py</a> · <a href="https://arxiv.org/abs/2312.07104">RadixAttention paper</a></p>',
      ),
      pyBlock(
        "Continuous batching: asynchronous request loops",
        pseudocode.scheduler,
        '<p class="ill-refs"><a href="https://github.com/vllm-project/vllm/blob/main/vllm/v1/core/sched/scheduler.py">vLLM scheduler.py</a> · <a href="https://arxiv.org/abs/2404.14294">DeepSpeed-FastGen / Dynamic SplitFuse</a> · <a href="https://arxiv.org/abs/2403.02310">Sarathi-Serve / chunked prefill</a></p>',
      ),
      pyBlock(
        "Prefill → decode handoff",
        pseudocode.handoff,
        '<p class="ill-refs"><a href="https://github.com/NVIDIA/TensorRT-LLM/blob/main/cpp/tensorrt_llm/batch_manager/kvCacheManager.cpp">TensorRT-LLM KV cache manager</a> · <a href="https://arxiv.org/abs/2401.09670">DistServe / disaggregated prefill+decode</a></p>',
      ),
      '<p class="ill-refs"><strong>More:</strong> <a href="https://github.com/vllm-project/vllm">vLLM</a> · <a href="https://github.com/sgl-project/sglang">SGLang</a> · <a href="https://github.com/NVIDIA/TensorRT-LLM">TensorRT-LLM</a> · <a href="https://arxiv.org/abs/2404.14294">DeepSpeed-FastGen</a> · <a href="https://arxiv.org/abs/2401.09670">DistServe</a> · <a href="https://arxiv.org/abs/2403.02310">Sarathi-Serve</a></p>',
    ],
  },
  {
    id: "sim",
    title: "Simulation: A Shared Prefix, Step by Step",
    blurb:
      "Run the model from §11 on a tiny workload. A and B share a prompt prefix; A's first decode copies the shared block, C arrives later, and the physical block pool shows the result. Step through the schedule or press Run.",
    h: 560,
    prose: [
      '<p class="ill-refs">Frames are precomputed by <a href="https://github.com/sylqiu/sylqiu-site/blob/main/src/content/kv_cache_pseudocode/sim.py"><code>sim.py</code></a>, which runs the implementation in §11; the page only replays the recorded states. <a href="https://github.com/sylqiu/sylqiu-site/tree/main/src/content/kv_cache_pseudocode">source</a></p>',
    ],
  },
];

/* --------------------------------- scene ---------------------------------- */

const kvCache: SceneFactory = (host) => {
  let dead = false;
  const layer = 0;
  const head = 0;

  // §1: Transformer layer state
  let step = 0;
  let layerTween = 1; // 0..1 entrance/flow tween on tab switch
  let attnToken = 2;
  let attnPrevToken = 2;
  let attnPhase = 1; // 0..1 sub-phase for active token
  let attnPlaying = false;

  // §2: Next token prediction (decoupled from §1/§3/§4!)
  let loopN = PROMPT_LEN;
  let loopAnim: {
    fromN: number;
    toN: number;
    t: number;
    prevProbs: Vec;
    nextProbs: Vec | null;
    argmax: number;
  } | null = null;

  // §3: Prefill continuous progress (0..3)
  let preProgress = 0;
  let prePlaying = false;

  // §4: Decode state (0..4, 0 = clean post-prefill state)
  let decoded = 0;
  let decPhase = 1; // 0..1 animation within the active decode step
  let decPlaying = false;

  // §5: Cost of contiguity
  let naiveStep = 0;
  let naiveTween = 1;

  // §6: PagedAttention
  let pageDecoded = 0;
  let pageD = false;
  let dAt = 0;
  let pageTween = 1;
  let pageLastKind: "decode" | "admitD" | null = null;

  // §7: Continuous batching
  let batchPos = 0; // continuous 0..8
  let batchTarget = 0;
  let batchPlaying = false;

  // §8: Sharing blocks / COW
  const SHARE_PREFIX = 10;
  const SHARE_MAX = 14;
  let shareA = SHARE_PREFIX;
  let shareB = SHARE_PREFIX;
  let cowBy: "A" | "B" | null = null;
  let shareTween = 1;
  let shareEvent: {
    side: "A" | "B";
    kind: "cow" | "inplace" | "newblk";
    targetBlock: number;
    tokenIdx: number;
  } | null = null;

  // §9: RadixAttention
  let radixStep = 0;
  let radixPrevStep = 0;
  let radixTween = 1;

  // §10: Disaggregation
  let pdLong = false;
  let pdProgress = 0; // 0..8 sweep when pdLong is active

  // §11: Serving loop calm ambient phase
  let servePhase = 0;

  // §12: Simulation replay
  let simStep = 0;
  let simPrevStep = 0;
  let simTween = 1;
  let simPlaying = false;
  let simDwell = 0;

  // Current draw context
  let currentControls: SvgControls | null = null;
  let currentSecIdx = 0;
  const mid = (suffix: "a" | "t" | "d" | "g" | "w" | "p" | "b"): string =>
    "url(#kv-s" + currentSecIdx + "-arw-" + suffix + ")";
  const cardFill = (): string => "url(#kv-s" + currentSecIdx + "-card)";
  const glowUrl = (): string => "url(#kv-s" + currentSecIdx + "-glow)";

  const root = document.createElement("div");
  root.className = "ill";

  const secEls: Array<{
    section: HTMLElement;
    svg: SVGSVGElement;
    art: SVGGElement;
    controls: SvgControls;
  }> = [];

  SECS.forEach((sec, secIndex) => {
    const section = document.createElement("section");
    section.className = "ill-sec";
    section.id = "ill-" + sec.id;
    const headEl = document.createElement("div");
    headEl.className = "ill-sec-head";
    const h2 = document.createElement("h2");
    h2.textContent = secIndex + 1 + " · " + sec.title;
    const secCtl = document.createElement("div");
    secCtl.className = "ill-sec-ctl";
    headEl.append(h2, secCtl);
    const blurb = document.createElement("p");
    blurb.className = "ill-sec-blurb";
    blurb.textContent = sec.blurb;
    const fig = document.createElement("div");
    fig.className = "ill-fig";
    const svg = s("svg", {
      viewBox: "0 -" + (sec.top || 0) + " " + VB_W + " " + (sec.h + (sec.top || 0)),
      role: sec.id === "pseudocode" ? "img" : "group",
      "aria-label": sec.title,
    });
    const defs = makeDefs(secIndex);
    const art = s("g", { class: "ill-art" });
    svg.append(defs, art);
    const controls = attachSvgControls(svg, art);
    fig.appendChild(svg);
    section.append(headEl, blurb, fig);
    if (sec.prose) {
      const proseEl = document.createElement("div");
      proseEl.className = "ill-prose";
      proseEl.innerHTML = sec.prose.map((p) => (p.trim().startsWith("<") ? p : "<p>" + p + "</p>")).join("");
      styleCodeBlocks(proseEl);
      section.appendChild(proseEl);
    }
    root.appendChild(section);
    secEls.push({ section, svg, art, controls });
  });

  host.appendChild(root);

  /* --------------------- unified rAF + visibility driver -------------------- */

  const visibleSections = new Set<number>();
  let hasIO = false;
  let io: IntersectionObserver | null = null;
  let rafId: number | null = null;
  let lastNow = 0;

  function isVisible(idx: number): boolean {
    return !hasIO || visibleSections.has(idx);
  }

  function sectionNeedsFrame(idx: number): boolean {
    switch (idx) {
      case 0:
        return layerTween < 1 || attnPlaying || attnPhase < 1;
      case 1:
        return loopAnim !== null;
      case 2:
        return prePlaying;
      case 3:
        return decPlaying || decPhase < 1;
      case 4:
        return naiveTween < 1;
      case 5:
        return pageTween < 1;
      case 6:
        return batchPlaying || Math.abs(batchTarget - batchPos) > 0.002;
      case 7:
        return shareTween < 1;
      case 8:
        return radixTween < 1;
      case 9:
        return pdLong && pdProgress < PD_N;
      case 10:
        return !prefersReducedMotion();
      case 11:
        return simPlaying || simTween < 1;
      default:
        return false;
    }
  }

  function anyVisibleActive(): boolean {
    for (let i = 0; i < secEls.length; i++) {
      if (isVisible(i) && sectionNeedsFrame(i)) return true;
    }
    return false;
  }

  function ensureLoop(): void {
    if (dead || rafId !== null) return;
    if (!anyVisibleActive()) return;
    lastNow = performance.now();
    rafId = window.requestAnimationFrame(tickAll);
  }

  function tickAll(now: number): void {
    rafId = null;
    if (dead) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
    lastNow = now;
    const dirty: number[] = [];

    // §1: Transformer layer
    if (isVisible(0) && sectionNeedsFrame(0)) {
      if (layerTween < 1) {
        layerTween = Math.min(1, layerTween + dt / MOTION.seconds(0.7));
      }
      if (attnPlaying) {
        attnPhase += dt / MOTION.seconds(0.95);
        if (attnPhase >= 1) {
          if (attnToken < PROMPT_LEN - 1) {
            attnPrevToken = attnToken;
            attnToken += 1;
            attnPhase = 0;
          } else {
            attnPhase = 1;
            attnPlaying = false;
          }
        }
      } else if (attnPhase < 1) {
        attnPhase = Math.min(1, attnPhase + dt / MOTION.seconds(0.65));
      }
      dirty.push(0);
    }

    // §2: Next token prediction
    if (loopAnim !== null) {
      if (!isVisible(1)) {
        loopN = loopAnim.toN;
        loopAnim = null;
        dirty.push(1);
      } else {
        loopAnim.t = Math.min(1, loopAnim.t + dt / MOTION.seconds(0.86));
        if (loopAnim.t >= 1) {
          loopN = loopAnim.toN;
          loopAnim = null;
        }
        dirty.push(1);
      }
    }

    // §3: Prefill
    if (isVisible(2) && prePlaying) {
      preProgress += (dt * 3) / MOTION.seconds(3.3);
      if (preProgress >= 3) {
        preProgress = 3;
        prePlaying = false;
      }
      dirty.push(2);
    }

    // §4: Decode
    if (isVisible(3) && (decPlaying || decPhase < 1)) {
      const stepDur = MOTION.seconds(1.05);
      decPhase += dt / stepDur;
      if (decPhase >= 1) {
        if (decPlaying && decoded < DEC_STEPS) {
          decoded += 1;
          decPhase = 0;
        } else {
          decPhase = 1;
          decPlaying = false;
        }
      }
      dirty.push(3);
    }

    // §5: Cost of contiguity
    if (naiveTween < 1) {
      naiveTween = isVisible(4) ? Math.min(1, naiveTween + dt / MOTION.seconds(0.62)) : 1;
      dirty.push(4);
    }

    // §6: PagedAttention
    if (pageTween < 1) {
      pageTween = isVisible(5) ? Math.min(1, pageTween + dt / MOTION.seconds(0.68)) : 1;
      dirty.push(5);
    }

    // §7: Continuous batching
    if (isVisible(6) && (batchPlaying || Math.abs(batchTarget - batchPos) > 0.002)) {
      if (batchPlaying) {
        batchPos += dt / MOTION.seconds(0.72);
        if (batchPos >= BATCH_N) {
          batchPos = BATCH_N;
          batchTarget = BATCH_N;
          batchPlaying = false;
        } else {
          batchTarget = Math.ceil(batchPos);
        }
      } else {
        const speed = 1 / MOTION.seconds(0.5);
        const diff = batchTarget - batchPos;
        const delta = Math.sign(diff) * Math.min(Math.abs(diff), dt * speed);
        batchPos += delta;
        if (Math.abs(batchTarget - batchPos) <= 0.002) batchPos = batchTarget;
      }
      dirty.push(6);
    }

    // §8: Sharing blocks / COW
    if (shareTween < 1) {
      shareTween = isVisible(7) ? Math.min(1, shareTween + dt / MOTION.seconds(0.78)) : 1;
      dirty.push(7);
    }

    // §9: RadixAttention
    if (radixTween < 1) {
      radixTween = isVisible(8) ? Math.min(1, radixTween + dt / MOTION.seconds(0.85)) : 1;
      dirty.push(8);
    }

    // §10: Disaggregation
    if (isVisible(9) && pdLong && pdProgress < PD_N) {
      pdProgress = Math.min(PD_N, pdProgress + (dt * PD_N) / MOTION.seconds(2.35));
      dirty.push(9);
    }

    // §11: Serving loop ambient pulses
    if (isVisible(10) && !prefersReducedMotion()) {
      servePhase = (servePhase + dt / 5.4) % 1;
      dirty.push(10);
    }

    // §12: Simulation replay
    if (isVisible(11) && (simPlaying || simTween < 1)) {
      if (simTween < 1) {
        simTween = Math.min(1, simTween + dt / MOTION.seconds(0.72));
      } else if (simPlaying) {
        simDwell += dt;
        if (simDwell >= MOTION.seconds(0.32)) {
          simDwell = 0;
          if (simStep < SIM_TOTAL) {
            simPrevStep = simStep;
            simStep += 1;
            simTween = 0;
          } else {
            simPlaying = false;
          }
        }
      }
      dirty.push(11);
    }

    for (const idx of dirty) renderSection(idx);
    if (anyVisibleActive()) {
      rafId = window.requestAnimationFrame(tickAll);
    }
  }

  if (typeof window !== "undefined" && "IntersectionObserver" in window) {
    io = new IntersectionObserver(
      (entries) => {
        hasIO = true;
        for (const entry of entries) {
          const idx = secEls.findIndex((x) => x.section === entry.target);
          if (idx < 0) continue;
          if (entry.isIntersecting) visibleSections.add(idx);
          else visibleSections.delete(idx);
        }
        if (anyVisibleActive()) ensureLoop();
      },
      { rootMargin: "160px 0px" },
    );
    for (const { section } of secEls) io.observe(section);
  }

  /* --------------------------- shared button helper ------------------------- */

  function svgBtn(
    _art: SVGElement,
    x: number,
    y: number,
    w: number,
    label: string,
    onClick: () => void,
    enabled = true,
    opts?: SvgButtonOpts,
  ): void {
    currentControls?.button(x, y, w, label, onClick, true, { ...opts, disabled: !enabled });
  }

  function panelCard(art: SVGElement, x: number, y: number, w: number, h: number, label: string, color: string, labelX = x + 12): void {
    art.appendChild(
      s("rect", {
        x,
        y,
        width: w,
        height: h,
        rx: 10,
        fill: cardFill(),
        stroke: C.line,
        "stroke-width": 1,
      }),
    );
    addTxt(art, labelX, y + 18, label, { size: 10, weight: 600, fill: color });
  }

  /* ------------------------------ section 1 ----------------------------- */

  const STEPS = [
    { chip: "1 · normalize, project q, k, v" },
    { chip: "2 · causal self-attention" },
    { chip: "3 · normalize, MLP, residual" },
  ];

  const BLOCK = { inY: 56, inH: 104, opY: 188, opH: 342, outY: 558, outH: 132 };
  const SQ = 22;
  const SQ_PITCH = 28;

  function sqList(
    art: SVGElement,
    y: number,
    count: number,
    color: string,
    mathLabel: string,
    filled = count,
    highlightIdx = -1,
    fillAlphaScale = 1,
  ): void {
    const rowW = count * SQ_PITCH - 6;
    const x0 = MID - rowW / 2;
    tex(art, x0 - 16, y + SQ / 2 + 4, mathLabel, { size: 10.5, align: "right", color });
    for (let p = 0; p < count; p++) {
      const on = p < filled;
      const hi = p === highlightIdx;
      const rx = x0 + p * SQ_PITCH;
      if (hi) {
        art.appendChild(
          s("rect", {
            x: rx - 2.5,
            y: y - 2.5,
            width: SQ + 5,
            height: SQ + 5,
            rx: 7,
            fill: "none",
            stroke: color,
            "stroke-width": 1.6,
            "stroke-opacity": 0.65,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: rx,
          y,
          width: SQ,
          height: SQ,
          rx: 5,
          fill: on ? color : C.panel2,
          "fill-opacity": on ? (hi ? 0.42 : 0.22) * fillAlphaScale : 0.22,
          stroke: on ? (hi ? C.fg : color) : C.line,
          "stroke-width": hi ? 1.5 : 1.2,
          "stroke-opacity": on ? 0.95 : 0.65,
        }),
      );
      addTxt(art, rx + SQ / 2, y + SQ / 2 + 3.5, String(p), {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: C.fg,
        opacity: on ? 1 : 0.35,
      });
    }
  }

  function selectLayerStep(nextStep: number): void {
    attnPlaying = false;
    step = nextStep;
    layerTween = 0;
    if (nextStep === 1) {
      attnPrevToken = attnToken;
      attnPhase = 0;
    }
    renderSection(0);
    ensureLoop();
  }

  function toggleAttn(): void {
    if (attnPlaying) {
      attnPlaying = false;
      renderSection(0);
      return;
    }
    step = 1;
    attnPrevToken = 0;
    attnToken = 0;
    attnPhase = 0;
    attnPlaying = true;
    renderSection(0);
    ensureLoop();
  }

  function drawLayer(art: SVGElement): void {
    const N = PROMPT_LEN;
    const t = Math.min(attnToken, N - 1);
    const weights = attention(layer, head, t);
    const wMax = weights.length > 0 ? Math.max(...weights) : 1;
    const rel = (w: number): number => Math.min(1, w / wMax);

    // Persistent 3-step tab controls via attachSvgControls (never dropped on mobile)
    STEPS.forEach((st, i) => {
      svgBtn(art, 20 + i * 230, 16, 220, st.chip, () => selectLayerStep(i), true, { pressed: step === i });
    });

    panelCard(art, 20, BLOCK.inY, 680, BLOCK.inH, "input", C.dim);
    panelCard(
      art,
      20,
      BLOCK.opY,
      680,
      BLOCK.opH,
      "step " + (step + 1) + " of 3",
      C.accent,
      step === 2 ? 68 : 32,
    );
    panelCard(art, 20, BLOCK.outY, 680, BLOCK.outH, "output", C.dim);
    addTxt(art, 686, BLOCK.outY + 18, "layer " + layer + " · head " + head, { anchor: "end", size: 9.5, mono: true });
    arrow(art, MID, BLOCK.inY + BLOCK.inH + 4, MID, BLOCK.opY - 4, C.dim, mid("d"));
    arrow(art, MID, BLOCK.opY + BLOCK.opH + 4, MID, BLOCK.outY - 4, C.dim, mid("d"));

    const r1 = BLOCK.inY + 16;
    const r2 = BLOCK.inY + 46;
    const r3 = BLOCK.inY + 76;
    const o1 = BLOCK.outY + 18;
    const o2 = BLOCK.outY + 50;
    const o3 = BLOCK.outY + 82;

    /* ------------------------------ step 1 ------------------------------ */
    if (step === 0) {
      const e1 = segmentEase(layerTween, 0, 0.5);
      const e2 = segmentEase(layerTween, 0.25, 0.82);
      const e3 = segmentEase(layerTween, 0.58, 1.0);
      const rowW = N * SQ_PITCH - 6;
      const hx0 = MID - rowW / 2;

      sqList(art, r2, N, C.fg, T`h_t`);

      // RMSNorm box
      const normY = 224;
      art.appendChild(
        s("rect", {
          x: 205,
          y: normY,
          width: 310,
          height: 36,
          rx: 8,
          fill: C.panel2,
          stroke: C.accent,
          "stroke-opacity": 0.4 + 0.45 * e1,
        }),
      );
      addTxt(art, 222, normY + 22, "RMSNorm", { size: 11, fill: C.fg, weight: 600 });
      tex(art, 498, normY + 22, T`h̃_t = RMSNorm(h_t)`, { size: 10, align: "right", color: C.accent });

      // Curved streams from h_t into RMSNorm
      for (let p = 0; p < N; p++) {
        const sx = hx0 + p * SQ_PITCH + SQ / 2;
        const tx = 228 + (p / (N - 1)) * 264;
        cubicPath(
          art,
          { x: sx, y: r2 + SQ + 2 },
          { x: sx, y: normY - 26 },
          { x: tx, y: normY - 22 },
          { x: tx, y: normY - 2 },
          {
            stroke: C.fg,
            width: 1,
            opacity: 0.16 + 0.14 * e1,
            beadT: layerTween < 0.99 ? clamp01(layerTween * 1.9 - p * 0.04) : undefined,
            beadColor: C.accent,
            beadR: 2.3,
          },
        );
      }

      // Three parallel linear projections acting explicitly on h̃_t
      const projs = [
        { label: T`q_t = W_Q h̃_t`, sub: "query · linear", color: C.accent, arw: mid("a") },
        { label: T`k_t = W_K h̃_t`, sub: "key · linear", color: C.purple, arw: mid("p") },
        { label: T`v_t = W_V h̃_t`, sub: "value · linear", color: C.teal, arw: mid("t") },
      ];
      const projY = 320;
      const projH = 74;
      projs.forEach((p, i) => {
        const px = 44 + i * 218;
        const pcx = px + 98;
        const startX = MID + (i - 1) * 54;
        cubicPath(
          art,
          { x: startX, y: normY + 36 },
          { x: startX, y: normY + 62 },
          { x: pcx, y: projY - 26 },
          { x: pcx, y: projY - 3 },
          {
            stroke: p.color,
            width: 1.6,
            opacity: 0.35 + 0.55 * e2,
            markerEnd: p.arw,
            beadT: layerTween < 0.99 ? clamp01((layerTween - 0.16) * 1.6) : undefined,
          },
        );
        art.appendChild(
          s("rect", {
            x: px,
            y: projY,
            width: 196,
            height: projH,
            rx: 9,
            fill: C.panel2,
            "fill-opacity": 0.9,
            stroke: p.color,
            "stroke-width": 1.35,
            "stroke-opacity": 0.45 + 0.55 * e2,
          }),
        );
        tex(art, pcx, projY + 32, p.label, { size: 11.5, align: "center", color: p.color, weight: 600 });
        addTxt(art, pcx, projY + 54, p.sub + " · per position", { anchor: "middle", size: 9, fill: C.dim });

        // Output flow curves converging cleanly above the footer caption
        cubicPath(
          art,
          { x: pcx, y: projY + projH + 2 },
          { x: pcx, y: projY + projH + 34 },
          { x: MID + (i - 1) * 28, y: 454 },
          { x: MID + (i - 1) * 28, y: 474 },
          {
            stroke: p.color,
            width: 1.25,
            opacity: 0.25 + 0.5 * e3,
            beadT: layerTween < 0.99 ? clamp01((layerTween - 0.48) * 2.0) : undefined,
          },
        );
      });

      addTxt(art, MID, 512, "linear projections act independently at every position — no cross-token mixing yet", {
        anchor: "middle",
        size: 9.5,
        fill: C.dim,
      });

      const outFilled = Math.max(0, Math.round(e3 * N));
      sqList(art, o1, N, C.accent, T`q_t`, outFilled, -1, 0.65 + 0.35 * e3);
      sqList(art, o2, N, C.purple, T`k_t`, outFilled, -1, 0.65 + 0.35 * e3);
      sqList(art, o3, N, C.teal, T`v_t`, outFilled, -1, 0.65 + 0.35 * e3);
    }

    /* ------------------------------ step 2 ------------------------------ */
    if (step === 1) {
      const ph = clamp01(attnPhase);
      const glideP = segmentEase(ph, 0, 0.28);
      const arcP = segmentEase(ph, 0.14, 0.58);
      const valP = segmentEase(ph, 0.44, 0.85);
      const outP = segmentEase(ph, 0.72, 1.0);

      sqList(art, r1, N, C.accent, T`q_t`, N, t);
      sqList(art, r2, N, C.purple, T`k_p`, N);
      sqList(art, r3, N, C.teal, T`v_p`, N);

      const chipW = 36;
      const cpitch = 42;
      const rowW = N * cpitch - 6;
      const x0 = MID - rowW / 2 + 12;
      const cx = (p: number): number => x0 + p * cpitch + chipW / 2;
      const kY = 276;
      const qY = 336;

      addTxt(art, 108, 206, "dot query with past & current keys, normalize, then mix values", {
        size: 10,
        fill: C.teal,
        weight: 600,
      });
      svgBtn(art, 502, 194, 186, attnPlaying ? "❚❚ Pause" : "▶ Animate attention", toggleAttn);

      // Causal mask box over p > t
      if (t < N - 1) {
        const rem = N - t - 1;
        const bx = x0 + (t + 1) * cpitch - 5;
        const bw = rem * cpitch + 5;
        art.appendChild(
          s("rect", {
            x: bx,
            y: 236,
            width: bw,
            height: 128,
            rx: 8,
            fill: C.panel2,
            "fill-opacity": 0.42,
            stroke: C.warn,
            "stroke-opacity": 0.65,
            "stroke-dasharray": "4 3",
          }),
        );
        addTxt(
          art,
          bx + bw / 2,
          354,
          rem >= 2 ? "masked · p > t" : "masked",
          { anchor: "middle", size: rem >= 2 ? 9 : 8, fill: C.warn },
        );
      }

      tex(art, 38, kY + 15, T`k_p`, { size: 10.5, color: C.purple });

      for (let p = 0; p < N; p++) {
        const allowed = p <= t;
        const isQuery = p === t;
        art.appendChild(
          s("rect", {
            x: x0 + p * cpitch,
            y: 240,
            width: chipW,
            height: 24,
            rx: 6,
            fill: isQuery ? C.accent : C.panel2,
            "fill-opacity": isQuery ? 0.26 : allowed ? 0.7 : 0.3,
            stroke: isQuery ? C.accent : C.line,
            "stroke-width": isQuery ? 1.5 : 1,
            opacity: allowed ? 1 : 0.38,
          }),
        );
        addTxt(art, cx(p), 256, SEQUENCE[p], {
          anchor: "middle",
          size: 8.2,
          mono: true,
          fill: allowed ? C.fg : C.dim,
          opacity: allowed ? 1 : 0.45,
        });
        const wGlow = allowed ? rel(weights[p]) * arcP : 0;
        art.appendChild(
          s("rect", {
            x: cx(p) - 11,
            y: kY,
            width: 22,
            height: 22,
            rx: 5,
            fill: C.purple,
            "fill-opacity": allowed ? 0.18 + 0.42 * wGlow : 0.06,
            stroke: C.purple,
            "stroke-width": allowed ? 1.1 + 0.7 * wGlow : 1,
            opacity: allowed ? 1 : 0.32,
          }),
        );
        addTxt(art, cx(p), kY + 15, String(p), {
          anchor: "middle",
          size: 8,
          mono: true,
          fill: C.fg,
          opacity: allowed ? 1 : 0.35,
        });
      }

      // Smoothly gliding query column
      const qX = lerp(cx(attnPrevToken), cx(t), glideP);

      // Glowing curved Bézier query → key arcs with traveling signal beads
      for (let p = 0; p <= t; p++) {
        const r = rel(weights[p]);
        const targetX = cx(p);
        const span = Math.abs(qX - targetX);
        const bend = Math.min(24, 8 + span * 0.08);
        const p0: Pt = { x: qX, y: qY };
        const p1: Pt = { x: qX, y: qY - bend };
        const p2: Pt = { x: targetX, y: kY + 22 + bend };
        const p3: Pt = { x: targetX, y: kY + 22 };
        cubicPath(art, p0, p1, p2, p3, {
          stroke: C.accent,
          width: (0.9 + 3.6 * r) * (0.35 + 0.65 * arcP),
          opacity: (0.28 + 0.68 * r) * arcP,
          beadT: attnPlaying || ph < 0.99 ? clamp01((ph - 0.14) / 0.46) : undefined,
          beadColor: r > 0.65 ? C.teal : C.accent,
          beadR: 2.2 + 1.4 * r,
        });
      }

      // Active query tile
      art.appendChild(
        s("rect", {
          x: qX - 14,
          y: qY - 1,
          width: 28,
          height: 28,
          rx: 7,
          fill: C.accent,
          "fill-opacity": 0.32,
          stroke: C.fg,
          "stroke-width": 1.4,
          filter: glowUrl(),
        }),
      );
      addTxt(art, qX, qY + 17, String(t), { anchor: "middle", size: 8.5, mono: true, fill: C.fg, weight: 700 });
      tex(art, qX - 20, qY + 17, T`q_t`, { size: 10.5, align: "right", color: C.accent });

      // Attention weights a_{t,p} + value mixing v_p -> o_t
      const barX = 248;
      const vX = 316;
      const ry = 392;
      const rowPitch = 15;
      const rowH = 11;
      addTxt(art, 34, ry + 12, "Causal: token " + t + " attends to 0 … " + t, { size: 10.5, fill: C.fg });
      tex(art, 34, ry + 34, T`a_{t,p} = softmax(q_t · k_p / √d_k)`, { size: 9.2, color: C.dim });
      tex(art, barX, ry - 9, T`a_{t,p}`, { size: 9.5, color: C.warn });
      tex(art, vX + 10, ry - 9, T`v_p`, { size: 9.5, align: "center", color: C.teal });

      const mixPt: Pt = { x: 404, y: ry + 42 };
      for (let p = 0; p < N; p++) {
        const allowed = p <= t;
        const r = allowed ? rel(weights[p]) : 0;
        const py = ry + p * rowPitch;
        const barW = allowed ? Math.max(3, (6 + 44 * r) * valP) : 2;
        art.appendChild(
          s("rect", {
            x: barX,
            y: py,
            width: barW,
            height: rowH,
            rx: 2.5,
            fill: C.warn,
            "fill-opacity": allowed ? 0.35 + 0.55 * r : 0.12,
          }),
        );
        art.appendChild(
          s("rect", {
            x: vX,
            y: py,
            width: 20,
            height: rowH,
            rx: 3,
            fill: C.teal,
            "fill-opacity": allowed ? 0.16 + 0.64 * r * valP : 0.05,
            stroke: C.teal,
            "stroke-width": 1,
            opacity: allowed ? 1 : 0.28,
          }),
        );
        addTxt(art, vX + 10, py + rowH * 0.78, String(p), {
          anchor: "middle",
          size: 7.5,
          mono: true,
          fill: C.fg,
          opacity: allowed ? 1 : 0.35,
        });
        if (allowed && valP > 0.05) {
          cubicPath(
            art,
            { x: vX + 21, y: py + rowH / 2 },
            { x: vX + 54, y: py + rowH / 2 },
            { x: mixPt.x - 28, y: mixPt.y },
            { x: mixPt.x - 4, y: mixPt.y },
            {
              stroke: C.teal,
              width: 0.7 + 2.4 * r,
              opacity: (0.18 + 0.65 * r) * valP,
              beadT: attnPlaying || ph < 0.99 ? clamp01((ph - 0.44) / 0.42) : undefined,
              beadR: 2.1 + r,
            },
          );
        }
      }

      // Output formula card
      art.appendChild(
        s("rect", {
          x: mixPt.x,
          y: ry + 12,
          width: 268,
          height: 62,
          rx: 9,
          fill: C.panel2,
          "fill-opacity": 0.85,
          stroke: C.ok,
          "stroke-opacity": 0.3 + 0.6 * outP,
        }),
      );
      tex(art, mixPt.x + 16, ry + 37, T`o_t = Σ_{p≤t} a_{t,p} v_p`, { size: 11.5, color: C.teal });
      addTxt(art, mixPt.x + 16, ry + 58, "token " + (t + 1) + " of " + N + " · causal weighted sum", {
        size: 9.2,
        fill: C.dim,
      });

      const filledOut = outP > 0.35 ? t + 1 : t;
      sqList(art, o2 - 6, N, C.ok, T`o_t`, filledOut, outP > 0.35 ? t : -1);
      tex(art, MID, BLOCK.outY + 114, T`h'_t = h_t + W_O o_t  ·  output projection + residual into step 3`, {
        size: 9.5,
        align: "center",
        color: C.dim,
      });
    }

    /* ------------------------------ step 3 ------------------------------ */
    if (step === 2) {
      const e1 = segmentEase(layerTween, 0, 0.42);
      const e2 = segmentEase(layerTween, 0.22, 0.74);
      const e3 = segmentEase(layerTween, 0.56, 1.0);

      sqList(art, r2 - 6, N, C.ok, T`h'_t`);
      tex(art, MID, BLOCK.inY + 94, T`h'_t = h_t + W_O o_t  (post-attention residual stream)`, {
        size: 9.2,
        align: "center",
        color: C.dim,
      });

      // RMSNorm
      const normY = 220;
      art.appendChild(
        s("rect", {
          x: 240,
          y: normY,
          width: 240,
          height: 30,
          rx: 7,
          fill: C.panel2,
          stroke: C.accent,
          "stroke-opacity": 0.35 + 0.5 * e1,
        }),
      );
      addTxt(art, 254, normY + 19, "RMSNorm", { size: 10.5, fill: C.fg, weight: 600 });
      tex(art, 466, normY + 19, T`dim d`, { size: 9, align: "right", color: C.dim });

      // Expanding curved edges (d -> 4d)
      const upY = 282;
      const upX = 128;
      const upW = 464;
      const upH = 48;
      cubicPath(
        art,
        { x: 270, y: normY + 30 },
        { x: 270, y: normY + 46 },
        { x: upX + 36, y: upY - 16 },
        { x: upX + 36, y: upY - 2 },
        { stroke: C.purple, width: 1.35, opacity: 0.35 + 0.45 * e2, beadT: layerTween < 0.99 ? e2 : undefined },
      );
      cubicPath(
        art,
        { x: 450, y: normY + 30 },
        { x: 450, y: normY + 46 },
        { x: upX + upW - 36, y: upY - 16 },
        { x: upX + upW - 36, y: upY - 2 },
        { stroke: C.purple, width: 1.35, opacity: 0.35 + 0.45 * e2, beadT: layerTween < 0.99 ? e2 : undefined },
      );
      arrow(art, MID, normY + 30, MID, upY - 3, C.purple, mid("p"), 1.3, 0.75);

      // Expanded FFN (inverted bottleneck: WIDER than input/output!)
      art.appendChild(
        s("rect", {
          x: upX,
          y: upY,
          width: upW,
          height: upH,
          rx: 9,
          fill: C.purple,
          "fill-opacity": 0.1 + 0.1 * e2,
          stroke: C.purple,
          "stroke-width": 1.5,
          "stroke-opacity": 0.55 + 0.45 * e2,
        }),
      );
      addTxt(art, upX + 16, upY + 21, "up-projection + nonlinearity (SiLU / GELU)", {
        size: 10.5,
        fill: C.fg,
        weight: 600,
      });
      addTxt(art, upX + 16, upY + 38, "expanded FFN hidden state — wider than the residual stream", {
        size: 9,
        fill: C.dim,
      });
      tex(art, upX + upW - 14, upY + 28, T`4d · expanded`, {
        size: 9.5,
        align: "right",
        color: C.purple,
        weight: 600,
      });

      // Contracting curved edges (4d -> d)
      const dnY = 368;
      const dnX = 240;
      const dnW = 240;
      const dnH = 34;
      cubicPath(
        art,
        { x: upX + 36, y: upY + upH },
        { x: upX + 36, y: upY + upH + 18 },
        { x: dnX + 30, y: dnY - 16 },
        { x: dnX + 30, y: dnY - 2 },
        { stroke: C.purple, width: 1.35, opacity: 0.35 + 0.45 * e3, beadT: layerTween < 0.99 ? e3 : undefined },
      );
      cubicPath(
        art,
        { x: upX + upW - 36, y: upY + upH },
        { x: upX + upW - 36, y: upY + upH + 18 },
        { x: dnX + dnW - 30, y: dnY - 16 },
        { x: dnX + dnW - 30, y: dnY - 2 },
        { stroke: C.purple, width: 1.35, opacity: 0.35 + 0.45 * e3, beadT: layerTween < 0.99 ? e3 : undefined },
      );
      arrow(art, MID, upY + upH + 2, MID, dnY - 3, C.purple, mid("p"), 1.3, 0.75);

      art.appendChild(
        s("rect", {
          x: dnX,
          y: dnY,
          width: dnW,
          height: dnH,
          rx: 8,
          fill: C.panel2,
          stroke: C.purple,
          "stroke-opacity": 0.45 + 0.45 * e3,
        }),
      );
      addTxt(art, dnX + 14, dnY + 21, "down-projection", { size: 10.5, fill: C.fg });
      tex(art, dnX + dnW - 14, dnY + 21, T`back to d`, { size: 9, align: "right", color: C.dim });

      // Residual bypass rail cleanly routed along x = 38 (never overlaps "step 3 of 3" at x = 68!)
      const sumY = 468;
      const railX = 38;
      const resD =
        "M 110 160 L " +
        (railX + 10) +
        " 160 Q " +
        railX +
        " 160 " +
        railX +
        " 170 L " +
        railX +
        " " +
        (sumY - 10) +
        " Q " +
        railX +
        " " +
        sumY +
        " " +
        (railX + 10) +
        " " +
        sumY +
        " L " +
        (MID - 18) +
        " " +
        sumY;
      art.appendChild(
        s("path", {
          d: resD,
          fill: "none",
          stroke: C.ok,
          "stroke-width": 1.6,
          "stroke-dasharray": "5 4",
          "stroke-opacity": 0.85,
          "marker-end": mid("g"),
        }),
      );
      // Animated bead traveling along the residual bypass rail during tween
      if (layerTween < 0.99) {
        const u = easeInOutCubic(layerTween);
        const seg1 = 0.14;
        const seg2 = 0.62;
        let bx = railX;
        let by = sumY;
        if (u < seg1) {
          bx = lerp(110, railX, u / seg1);
          by = 160;
        } else if (u < seg2) {
          bx = railX;
          by = lerp(160, sumY, (u - seg1) / (seg2 - seg1));
        } else {
          bx = lerp(railX, MID - 18, (u - seg2) / (1 - seg2));
          by = sumY;
        }
        bead(art, bx, by, C.ok, 3.4, 0.95);
      }
      tex(art, 54, sumY - 10, T`residual h'_t (unchanged bypass)`, { size: 9.5, color: C.ok });

      // Merge node
      arrow(art, MID, dnY + dnH + 2, MID, sumY - 16, C.purple, mid("p"), 1.4, 0.85);
      art.appendChild(
        s("circle", {
          cx: MID,
          cy: sumY,
          r: 13,
          fill: C.panel2,
          stroke: C.ok,
          "stroke-width": 1.6,
          filter: e3 > 0.7 ? glowUrl() : "",
        }),
      );
      addTxt(art, MID, sumY + 4.5, "+", { anchor: "middle", size: 15, fill: C.ok, weight: 700 });
      tex(art, MID + 22, sumY + 4, T`h^{out}_t = h'_t + FFN(RMSNorm(h'_t))`, { size: 9.8, color: C.ok });

      sqList(art, o2, N, C.fg, T`h^{out}_t`, Math.max(1, Math.round(e3 * N)));
    }
  }

  /* ------------------------------ section 2 ----------------------------- */

  const STEP_CHIPS = 56;

  function triggerSampleToken(): void {
    if (loopAnim !== null) return;
    if (loopN >= MAX_N) {
      loopN = MIN_N;
      renderSection(1);
      return;
    }
    const prevProbs = distribution(loopN);
    let argmax = 0;
    prevProbs.forEach((p, i) => {
      if (p > prevProbs[argmax]) argmax = i;
    });
    const toN = loopN + 1;
    loopAnim = {
      fromN: loopN,
      toN,
      t: 0,
      prevProbs,
      nextProbs: toN < MAX_N ? distribution(toN) : null,
      argmax,
    };
    renderSection(1);
    ensureLoop();
  }

  function resetLoop(): void {
    loopAnim = null;
    loopN = MIN_N;
    renderSection(1);
  }

  function drawLoop(art: SVGElement): void {
    const anim = loopAnim;
    const activeN = anim ? anim.fromN : loopN;
    const isComplete = !anim && loopN >= MAX_N;
    const t = anim ? anim.t : 0;

    const w = 50;
    const pitch = STEP_CHIPS;
    const x0 = 20;
    const y = 30;
    const h = 30;

    const pulseSweep = anim ? segmentEase(t, 0.0, 0.28) : 0;
    const barGlow = anim ? segmentEase(t, 0.16, 0.48) : 0;
    const flyT = anim ? segmentEase(t, 0.42, 0.92) : 0;
    const morphT = anim ? segmentEase(t, 0.82, 1.0) : 0;
    const landed = anim !== null && flyT >= 0.96;

    // Header status (consistent 0-based indexing!)
    const header = isComplete
      ? "sequence complete · " + MAX_N + " / " + MAX_N + " tokens generated"
      : "prefix tokens 0 … " + (activeN - 1) + " · model predicts position " + activeN;
    addTxt(art, x0, 16, header, { size: 10.5, fill: isComplete ? C.ok : C.fg });

    // Token chips row
    for (let i = 0; i < MAX_N; i++) {
      const bx = x0 + i * pitch;
      const has = i < activeN || (landed && i === activeN);
      const isLast = i === (landed ? activeN : activeN - 1);
      const sweepHit = anim ? Math.max(0, 1 - Math.abs(pulseSweep * activeN - i) * 0.9) * (1 - flyT) : 0;
      if (has) {
        art.appendChild(
          s("rect", {
            x: bx,
            y,
            width: w,
            height: h,
            rx: 7,
            fill: isComplete ? C.ok : isLast || sweepHit > 0.2 ? C.accent : C.panel2,
            "fill-opacity": isComplete ? 0.18 : isLast ? 0.24 : 0.65 + 0.2 * sweepHit,
            stroke: isComplete ? C.ok : isLast || sweepHit > 0.2 ? C.accent : C.line,
            "stroke-width": isLast || sweepHit > 0.3 ? 1.5 : 1,
          }),
        );
        addTxt(art, bx + w / 2, y + 19, SEQUENCE[i], {
          anchor: "middle",
          size: 9.2,
          mono: true,
          fill: isLast || isComplete ? C.fg : C.dim,
          weight: isLast ? 600 : 400,
        });
      } else if (i === activeN && !isComplete) {
        art.appendChild(
          s("rect", {
            x: bx,
            y,
            width: w,
            height: h,
            rx: 7,
            fill: C.accent,
            "fill-opacity": 0.05 + 0.12 * flyT,
            stroke: C.accent,
            "stroke-width": 1.3,
            "stroke-dasharray": "4 3",
          }),
        );
        addTxt(art, bx + w / 2, y + 20, "?", {
          anchor: "middle",
          size: 13,
          fill: C.accent,
          weight: 600,
          opacity: 1 - flyT * 0.85,
        });
      } else {
        art.appendChild(
          s("rect", {
            x: bx,
            y,
            width: w,
            height: h,
            rx: 7,
            fill: "none",
            stroke: C.line,
            "stroke-opacity": 0.35,
            "stroke-dasharray": "2 3",
          }),
        );
      }
      addTxt(art, bx + w / 2, y + h + 11, String(i), {
        anchor: "middle",
        size: 7.2,
        mono: true,
        fill: C.dim,
        opacity: has || i === activeN ? 0.8 : 0.3,
      });
    }

    // Transformer box
    const btop = 88;
    art.appendChild(
      s("rect", {
        x: 226,
        y: btop,
        width: 268,
        height: 44,
        rx: 10,
        fill: cardFill(),
        stroke: anim ? C.accent : C.line,
        "stroke-opacity": anim ? 0.55 + 0.4 * pulseSweep : 0.9,
      }),
    );
    addTxt(art, MID, btop + 19, "transformer · " + LAYERS + " layers here", {
      anchor: "middle",
      size: 11,
      fill: C.fg,
      weight: 600,
    });
    addTxt(art, MID, btop + 35, "causal self-attention + FFN over prefix", {
      anchor: "middle",
      size: 9.2,
      fill: C.dim,
    });
    arrow(art, MID, y + h + 13, MID, btop - 5, anim ? C.accent : C.dim, anim ? mid("a") : mid("d"));
    arrow(art, MID, btop + 48, MID, 166, anim ? C.accent : C.dim, anim ? mid("a") : mid("d"));
    if (anim && t < 0.45) {
      const b1 = segmentEase(t, 0.05, 0.3);
      if (b1 > 0 && b1 < 1) bead(art, MID, lerp(y + h + 13, btop - 5, b1), C.accent, 3, 0.9);
      const b2 = segmentEase(t, 0.2, 0.45);
      if (b2 > 0 && b2 < 1) bead(art, MID, lerp(btop + 48, 166, b2), C.accent, 3, 0.9);
    }

    const base = 316;
    const maxH = 112;
    const bw = 40;
    const bpitch = 56;
    const bx0 = 20;

    if (isComplete) {
      art.appendChild(
        s("rect", {
          x: 20,
          y: 178,
          width: 680,
          height: 158,
          rx: 12,
          fill: cardFill(),
          stroke: C.ok,
          "stroke-opacity": 0.45,
        }),
      );
      addTxt(art, MID, 242, "sequence complete · 12 / 12 tokens", {
        anchor: "middle",
        size: 13.5,
        weight: 700,
        fill: C.ok,
      });
      addTxt(
        art,
        MID,
        266,
        "Every vocabulary slot in this toy sentence has been sampled in order.",
        { anchor: "middle", size: 10, fill: C.dim },
      );
      addTxt(art, MID, 288, "Click ↺ Restart the loop to run next-token prediction again.", {
        anchor: "middle",
        size: 10,
        fill: C.fg,
      });
    } else {
      // Consistent 0-based probability formula: p(x_n | x_{<n})
      tex(art, bx0, 186, T`p(x_n | x_{<n})`, { size: 12, color: C.fg });
      addTxt(
        art,
        134,
        186,
        "· n = " + activeN + " · one probability per vocabulary entry",
        { size: 10, fill: C.dim },
      );

      const probs = anim
        ? anim.nextProbs
          ? anim.prevProbs.map((v, i) => lerp(v, anim.nextProbs![i], morphT))
          : anim.prevProbs.map((v) => v * (1 - morphT * 0.7))
        : distribution(activeN);
      let argmax = 0;
      probs.forEach((p, i) => {
        if (p > probs[argmax]) argmax = i;
      });
      const winIdx = anim ? anim.argmax : argmax;

      probs.forEach((p, i) => {
        const bx = bx0 + i * bpitch;
        const hh = Math.max(2, p * maxH);
        const top = base - hh;
        const on = i === winIdx;
        art.appendChild(
          s("rect", { x: bx, y: 198, width: bw, height: maxH, rx: 4, fill: C.panel2, opacity: 0.42 }),
        );
        if (on && barGlow > 0.05) {
          art.appendChild(
            s("rect", {
              x: bx - 2,
              y: top - 2,
              width: bw + 4,
              height: hh + 4,
              rx: 5,
              fill: "none",
              stroke: C.accent,
              "stroke-width": 1.6,
              "stroke-opacity": 0.75 * barGlow,
              filter: glowUrl(),
            }),
          );
        }
        art.appendChild(
          s("rect", {
            x: bx,
            y: top,
            width: bw,
            height: hh,
            rx: 4,
            fill: on ? C.accent : C.teal,
            "fill-opacity": on ? 0.85 + 0.15 * barGlow : 0.42,
          }),
        );
        const label = s("text", {
          x: bx + bw / 2,
          y: base + 12,
          fill: on ? C.fg : C.dim,
          "font-size": 9.5,
          "text-anchor": "end",
          transform: "rotate(-48 " + (bx + bw / 2) + " " + (base + 12) + ")",
          "font-family": MATH_FONT,
        });
        label.textContent = SEQUENCE[i];
        art.appendChild(label);
        addTxt(art, bx + bw / 2, top - 5, p.toFixed(2), {
          anchor: "middle",
          size: 8.8,
          mono: true,
          fill: on ? C.accent : C.dim,
        });
        if (on && hh > 22) {
          addTxt(art, bx + bw / 2, top + 15, "sampled", {
            anchor: "middle",
            size: 8,
            fill: "#0b1220",
            weight: 700,
          });
        }
      });

      art.appendChild(s("line", { x1: bx0 - 4, y1: base, x2: bx0 + MAX_N * bpitch - 8, y2: base, stroke: C.line }));

      // Dashed feedback guide from winning vocab bar around right edge to slot activeN
      const sx = bx0 + winIdx * bpitch + bw / 2;
      const sy = base - Math.max(2, probs[winIdx] * maxH);
      const tx = x0 + activeN * pitch + w / 2;
      const ty = y + h / 2;
      const rx = 706;
      const bot = 374;
      const r = 8;
      const guideD =
        "M " +
        (bx0 + winIdx * bpitch + bw - 4) +
        " " +
        (base + 2) +
        " L " +
        (bx0 + winIdx * bpitch + bw - 4) +
        " " +
        (bot - r) +
        " Q " +
        (bx0 + winIdx * bpitch + bw - 4) +
        " " +
        bot +
        " " +
        (bx0 + winIdx * bpitch + bw - 4 + r) +
        " " +
        bot +
        " L " +
        (rx - r) +
        " " +
        bot +
        " Q " +
        rx +
        " " +
        bot +
        " " +
        rx +
        " " +
        (bot - r) +
        " L " +
        rx +
        " " +
        (ty + r) +
        " Q " +
        rx +
        " " +
        ty +
        " " +
        (rx - r) +
        " " +
        ty +
        " L " +
        (x0 + activeN * pitch + w + 6) +
        " " +
        ty;
      art.appendChild(
        s("path", {
          d: guideD,
          fill: "none",
          stroke: C.ok,
          "stroke-width": anim ? 1.5 : 1.15,
          "stroke-opacity": anim ? 0.85 : 0.55,
          "stroke-dasharray": "4 3",
          "marker-end": mid("g"),
        }),
      );

      // Flying luminous token chip arching gracefully from winning bar into slot activeN!
      if (anim && flyT > 0.01 && flyT < 0.99) {
        const p0: Pt = { x: sx, y: sy };
        const p1: Pt = { x: Math.min(690, sx + 120), y: sy - 72 };
        const p2: Pt = { x: Math.min(690, tx + 80), y: ty + 48 };
        const p3: Pt = { x: tx, y: ty };
        cubicPath(art, p0, p1, p2, p3, { stroke: C.ok, width: 1.4, opacity: 0.45 * (1 - flyT * 0.5), dash: "3 3" });
        const pt = cubicPoint(p0, p1, p2, p3, flyT);
        art.appendChild(
          s("rect", {
            x: pt.x - w / 2,
            y: pt.y - h / 2,
            width: w,
            height: h,
            rx: 7,
            fill: C.ok,
            "fill-opacity": 0.28,
            stroke: C.ok,
            "stroke-width": 1.6,
            filter: glowUrl(),
          }),
        );
        addTxt(art, pt.x, pt.y + 4, SEQUENCE[winIdx], {
          anchor: "middle",
          size: 9.5,
          mono: true,
          fill: C.fg,
          weight: 700,
        });
      }
      if (landed) {
        const ring = clamp01((t - 0.88) / 0.12);
        art.appendChild(
          s("rect", {
            x: x0 + activeN * pitch - 3 * ring,
            y: y - 3 * ring,
            width: w + 6 * ring,
            height: h + 6 * ring,
            rx: 8,
            fill: "none",
            stroke: C.ok,
            "stroke-width": 1.8,
            "stroke-opacity": 0.8 * (1 - ring),
          }),
        );
      }
    }

    svgBtn(
      art,
      20,
      -36,
      190,
      anim !== null ? "sampling…" : loopN >= MAX_N ? "↺ Restart the loop" : "▶ Sample next token",
      triggerSampleToken,
      anim === null,
    );
    svgBtn(art, 232, -36, 96, "↺ Reset", resetLoop);
  }

  /* ------------------------------ section 3 ----------------------------- */

  function togglePrefill(): void {
    if (prePlaying) {
      prePlaying = false;
      renderSection(2);
      return;
    }
    if (preProgress >= 2.99) preProgress = 0;
    prePlaying = true;
    renderSection(2);
    ensureLoop();
  }

  function resetPrefill(): void {
    prePlaying = false;
    preProgress = 0;
    renderSection(2);
  }

  function drawPrefill(art: SVGElement): void {
    const N = PROMPT_LEN;
    const p1 = clamp01(preProgress); // Stage 1: parallel Q, K, V + KV cache write
    const p2 = clamp01(preProgress - 1); // Stage 2: parallel causal self-attention
    const p3 = clamp01(preProgress - 2); // Stage 3: outputs + last position -> x_8

    const e1 = easeOutCubic(p1);
    const e2 = easeOutCubic(p2);
    const e3 = easeOutCubic(p3);

    svgBtn(art, 20, -36, 150, prePlaying ? "❚❚ Pause" : "▶ Prefill", togglePrefill);
    svgBtn(art, 180, -36, 96, "↺ Reset", resetPrefill);

    // Top input card (no overlap between "input" and token/h_t rows!)
    panelCard(art, 20, 14, 680, 104, "input · prompt tokens 0 … 7", C.dim);
    const chipW = 36;
    const cpitch = 42;
    const rowW = N * cpitch - 6;
    const x0 = MID - rowW / 2 + 12;
    const cx = (p: number): number => x0 + p * cpitch + chipW / 2;

    addTxt(art, 38, 56, "tokens", { size: 9.5, fill: C.dim });
    tex(art, 38, 92, T`h_t`, { size: 10.5, color: C.fg });
    for (let p = 0; p < N; p++) {
      art.appendChild(
        s("rect", {
          x: x0 + p * cpitch,
          y: 40,
          width: chipW,
          height: 22,
          rx: 6,
          fill: C.panel2,
          stroke: p1 > 0.02 ? C.accent : C.line,
          "stroke-opacity": p1 > 0.02 ? 0.55 : 0.8,
        }),
      );
      addTxt(art, cx(p), 54.5, SEQUENCE[p], { anchor: "middle", size: 8.2, mono: true, fill: C.fg });
      art.appendChild(
        s("rect", {
          x: cx(p) - 11,
          y: 76,
          width: 22,
          height: 22,
          rx: 5,
          fill: C.fg,
          "fill-opacity": 0.14,
          stroke: C.fg,
          "stroke-opacity": 0.55,
        }),
      );
      addTxt(art, cx(p), 90.5, String(p), { anchor: "middle", size: 8, mono: true, fill: C.fg });
    }

    arrow(art, MID, 121, MID, 136, p1 > 0.02 ? C.accent : C.dim, p1 > 0.02 ? mid("a") : mid("d"));

    // Middle compute card
    panelCard(art, 20, 140, 680, 336, "parallel forward pass · all 8 prompt positions at once", C.accent);

    // Stage progress pills in top-right of compute card
    const pills = [
      { label: "1 QKV + cache", active: preProgress > 0.02 && preProgress < 1.05, done: preProgress >= 1, col: C.purple },
      { label: "2 causal attn", active: preProgress >= 1 && preProgress < 2.05, done: preProgress >= 2, col: C.accent },
      { label: "3 outputs", active: preProgress >= 2, done: preProgress >= 2.98, col: C.ok },
    ];
    pills.forEach((pl, i) => {
      const px = 414 + i * 94;
      art.appendChild(
        s("rect", {
          x: px,
          y: 147,
          width: 88,
          height: 20,
          rx: 10,
          fill: pl.active || pl.done ? pl.col : C.panel2,
          "fill-opacity": pl.active ? 0.26 : pl.done ? 0.14 : 0.5,
          stroke: pl.active || pl.done ? pl.col : C.line,
          "stroke-opacity": pl.active ? 0.95 : pl.done ? 0.6 : 0.6,
        }),
      );
      addTxt(art, px + 44, 160, pl.label, {
        anchor: "middle",
        size: 8.2,
        fill: pl.active || pl.done ? C.fg : C.dim,
        weight: pl.active ? 700 : 400,
      });
    });

    const qY = 192;
    const kY = 264;
    const vY = 304;
    tex(art, 38, qY + 15, T`q_t`, { size: 10.5, color: C.accent });
    tex(art, 38, kY + 15, T`k_t`, { size: 10.5, color: C.purple });
    tex(art, 38, vY + 15, T`v_t`, { size: 10.5, color: C.teal });
    addTxt(art, 38, 178, "Stage 1 projects Q, K, and V together for all 8 positions", {
      size: 9,
      fill: p1 > 0.02 ? C.fg : C.dim,
    });

    // Stage 2: Parallel causal attention wave across positions 0..7
    if (p2 > 0.01) {
      const wave = p2 * N;
      for (let t = 0; t < N; t++) {
        const colP = clamp01(wave - t * 0.65);
        if (colP <= 0.01) continue;
        for (let p = 0; p <= t; p++) {
          const sx = cx(t);
          const tx = cx(p);
          const bend = 14 + Math.min(20, Math.abs(sx - tx) * 0.07);
          const isFront = Math.abs(wave - t) < 1.1 && p2 < 0.96;
          cubicPath(
            art,
            { x: sx, y: qY + 22 },
            { x: sx, y: qY + 22 + bend },
            { x: tx, y: kY - bend },
            { x: tx, y: kY },
            {
              stroke: C.accent,
              width: isFront ? 1.45 : 0.85,
              opacity: (isFront ? 0.55 : 0.24) * colP,
              beadT: isFront ? clamp01(colP) : undefined,
              beadR: 2.1,
            },
          );
        }
      }
      tex(art, 686, 244, T`O = softmax(Q K^T / √d_k + M) V`, {
        size: 9.2,
        align: "right",
        color: C.accent,
        opacity: e2,
      });
    }

    // Parallel Q, K, V rows (ALL THREE appear together in Stage 1!)
    for (let p = 0; p < N; p++) {
      const stagger = clamp01(p1 * 1.45 - p * 0.055);
      const stEase = easeOutCubic(stagger);
      const drawTile = (y: number, color: string): void => {
        art.appendChild(
          s("rect", {
            x: cx(p) - 11,
            y,
            width: 22,
            height: 22,
            rx: 5,
            fill: color,
            "fill-opacity": 0.05 + 0.28 * stEase,
            stroke: stEase > 0.08 ? color : C.line,
            "stroke-opacity": 0.35 + 0.65 * stEase,
          }),
        );
        addTxt(art, cx(p), y + 15, String(p), {
          anchor: "middle",
          size: 8,
          mono: true,
          fill: C.fg,
          opacity: 0.28 + 0.72 * stEase,
        });
      };
      drawTile(qY, C.accent);
      drawTile(kY, C.purple);
      drawTile(vY, C.teal);
    }

    // Dedicated KV Cache sub-panel inside compute box
    const kvY = 362;
    const kvH = 98;
    const cacheFillFrac = segmentEase(p1, 0.28, 1.0);
    const cacheWritten = Math.round(cacheFillFrac * N);
    art.appendChild(
      s("rect", {
        x: 36,
        y: kvY,
        width: 648,
        height: kvH,
        rx: 9,
        fill: C.panel2,
        "fill-opacity": 0.72,
        stroke: cacheWritten > 0 ? C.teal : C.line,
        "stroke-opacity": cacheWritten > 0 ? 0.55 : 0.7,
        "stroke-dasharray": cacheWritten === 0 ? "4 3" : "",
      }),
    );
    addTxt(art, 48, kvY + 18, "KV cache · populated once during prefill", {
      size: 9.8,
      weight: 600,
      fill: cacheWritten > 0 ? C.teal : C.dim,
    });
    addTxt(
      art,
      670,
      kvY + 18,
      cacheWritten > 0 ? cacheWritten + " / " + N + " prompt slots written" : "0 / 8 · empty",
      { anchor: "end", size: 9, mono: true, fill: cacheWritten === N ? C.ok : C.dim },
    );
    tex(art, 48, kvY + 47, T`K cache`, { size: 9.5, color: C.purple });
    tex(art, 48, kvY + 79, T`V cache`, { size: 9.5, color: C.teal });

    for (let p = 0; p < N; p++) {
      const slotP = clamp01(cacheFillFrac * N - p);
      const written = slotP > 0.35;
      // Glowing write curves streaming K & V into KV cache during Stage 1
      if (p1 > 0.22 && p1 < 0.98) {
        const flowT = clamp01((p1 - 0.22 - p * 0.04) / 0.45);
        if (flowT > 0.02 && flowT < 0.98) {
          cubicPath(
            art,
            { x: cx(p), y: vY + 22 },
            { x: cx(p), y: kvY - 8 },
            { x: cx(p), y: kvY + 18 },
            { x: cx(p), y: kvY + 34 },
            { stroke: C.purple, width: 1.1, opacity: 0.45, beadT: flowT, beadColor: C.teal, beadR: 2.3 },
          );
        }
      }
      // K cache slot
      art.appendChild(
        s("rect", {
          x: cx(p) - 11,
          y: kvY + 32,
          width: 22,
          height: 22,
          rx: 5,
          fill: written ? C.purple : "none",
          "fill-opacity": written ? 0.3 : 0,
          stroke: written ? C.purple : C.line,
          "stroke-dasharray": written ? "" : "2 2",
        }),
      );
      addTxt(art, cx(p), kvY + 46.5, written ? String(p) : "·", {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: C.fg,
        opacity: written ? 1 : 0.3,
      });
      // V cache slot
      art.appendChild(
        s("rect", {
          x: cx(p) - 11,
          y: kvY + 64,
          width: 22,
          height: 22,
          rx: 5,
          fill: written ? C.teal : "none",
          "fill-opacity": written ? 0.3 : 0,
          stroke: written ? C.teal : C.line,
          "stroke-dasharray": written ? "" : "2 2",
        }),
      );
      addTxt(art, cx(p), kvY + 78.5, written ? String(p) : "·", {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: C.fg,
        opacity: written ? 1 : 0.3,
      });
    }

    arrow(art, MID, 479, MID, 494, p3 > 0.05 ? C.ok : C.dim, p3 > 0.05 ? mid("g") : mid("d"));

    // Bottom output card
    panelCard(art, 20, 498, 680, 122, "output", C.dim);
    const outCount = Math.round(e3 * N);
    const lastReady = p3 > 0.72;
    sqList(art, 536, N, C.ok, T`o_t`, outCount, lastReady ? N - 1 : -1);

    if (lastReady) {
      const lastX = MID - (N * SQ_PITCH - 6) / 2 + (N - 1) * SQ_PITCH + SQ / 2;
      art.appendChild(
        s("rect", {
          x: 244,
          y: 576,
          width: 396,
          height: 28,
          rx: 14,
          fill: C.ok,
          "fill-opacity": 0.14 * e3,
          stroke: C.ok,
          "stroke-opacity": 0.65 * e3,
        }),
      );
      tex(art, 442, 594, T`last position o_7 → logits → sample first output token x_8`, {
        size: 9.5,
        align: "center",
        color: C.ok,
      });
      arrow(art, lastX, 561, lastX, 574, C.ok, mid("g"), 1.2, 0.85);
    } else {
      addTxt(
        art,
        MID,
        594,
        preProgress < 0.02
          ? "Press ▶ Prefill to project Q, K, V in parallel and populate the KV cache."
          : p2 < 0.02
            ? "Stage 1: projecting Q, K, V for all 8 prompt tokens and writing (K, V) to cache…"
            : "Stage 2: computing causal self-attention across all 8 prompt positions in one pass…",
        { anchor: "middle", size: 9.6, fill: C.dim },
      );
    }
  }

  /* ------------------------------ section 4 ----------------------------- */

  function toggleDecode(): void {
    if (decPlaying) {
      decPlaying = false;
      renderSection(3);
      return;
    }
    if (decoded >= DEC_STEPS) {
      decoded = 0;
    }
    decoded += 1;
    decPhase = 0;
    decPlaying = true;
    renderSection(3);
    ensureLoop();
  }

  function stepDecode(): void {
    decPlaying = false;
    if (decoded < DEC_STEPS) {
      decoded += 1;
      decPhase = 0;
      renderSection(3);
      ensureLoop();
    }
  }

  function resetDecode(): void {
    decPlaying = false;
    decoded = 0;
    decPhase = 1;
    renderSection(3);
  }

  function drawDecode(art: SVGElement): void {
    const done = Math.min(decoded, DEC_STEPS);
    const isPostPrefill = done === 0;
    const pos = isPostPrefill ? PROMPT_LEN : PROMPT_LEN + done - 1; // 8, 9, 10, 11 when done = 1..4
    const cachedCount = isPostPrefill ? PROMPT_LEN : pos; // before current token's append
    const ph = isPostPrefill ? 0 : clamp01(decPhase);

    // 4-beat choreography for active decode step
    const beatProj = segmentEase(ph, 0.0, 0.26);
    const beatAppend = segmentEase(ph, 0.22, 0.5);
    const beatAttn = segmentEase(ph, 0.46, 0.8);
    const beatOut = segmentEase(ph, 0.72, 1.0);
    const appended = !isPostPrefill && beatAppend > 0.45;

    svgBtn(art, 20, -36, 150, decPlaying ? "❚❚ Pause" : "▶ Decode", toggleDecode);
    svgBtn(art, 180, -36, 96, "Step ▸", stepDecode, done < DEC_STEPS);
    svgBtn(art, 286, -36, 96, "↺ Reset", resetDecode);

    // Top input card: left = cached K/V, right = single new token projecting q_t, k_t, v_t
    panelCard(art, 20, 14, 680, 114, "input · cached K, V + single new token", C.dim);

    const cw = 18;
    const cpc = 22;
    const cacheX0 = 104;
    tex(art, 38, 60, T`cached K`, { size: 9.5, color: C.purple });
    tex(art, 38, 88, T`cached V`, { size: 9.5, color: C.teal });

    const totalSlots = isPostPrefill ? PROMPT_LEN : pos + 1;
    for (let p = 0; p < totalSlots; p++) {
      const fromPrompt = p < PROMPT_LEN;
      const isNew = !isPostPrefill && p === pos;
      const showFilled = !isNew || appended;
      const sx = cacheX0 + p * cpc;
      const drawSlot = (y: number, col: string): void => {
        art.appendChild(
          s("rect", {
            x: sx,
            y,
            width: cw,
            height: cw,
            rx: 4,
            fill: showFilled ? col : "none",
            "fill-opacity": isNew ? 0.45 : fromPrompt ? 0.2 : 0.34,
            stroke: col,
            "stroke-opacity": showFilled ? 0.9 : 0.55,
            "stroke-dasharray": showFilled ? "" : "3 2",
          }),
        );
        addTxt(art, sx + cw / 2, y + 12.5, String(p), {
          anchor: "middle",
          size: 7.4,
          mono: true,
          fill: C.fg,
          opacity: showFilled ? 1 : 0.5,
        });
      };
      drawSlot(46, C.purple);
      drawSlot(74, C.teal);
    }
    const rangeLabel = (a: number, b: number): string => (a === b ? String(a) : a + "–" + b);
    addTxt(
      art,
      38,
      114,
      isPostPrefill
        ? "KV cache holds prompt 0–7 · ready to decode token 8"
        : "0–7 from prefill · " + (done > 1 ? rangeLabel(PROMPT_LEN, pos - 1) + " cached · " : "") + "appending slot " + pos,
      { size: 9.2, fill: C.dim },
    );

    // Right sub-card inside input: single new token explicitly projects q_t, k_t, v_t
    const ntX = 434;
    art.appendChild(
      s("rect", {
        x: ntX,
        y: 28,
        width: 252,
        height: 88,
        rx: 9,
        fill: C.panel2,
        "fill-opacity": 0.9,
        stroke: isPostPrefill ? C.line : C.accent,
        "stroke-opacity": isPostPrefill ? 0.7 : 0.55 + 0.4 * beatProj,
        "stroke-dasharray": isPostPrefill ? "4 3" : "",
      }),
    );
    addTxt(
      art,
      ntX + 12,
      46,
      isPostPrefill ? "next token t = 8 (\"" + SEQUENCE[8] + "\")" : "new token t = " + pos + " (\"" + SEQUENCE[pos] + "\")",
      { size: 9.6, weight: 600, fill: isPostPrefill ? C.dim : C.fg },
    );
    const vecs = [
      { label: T`q_t`, color: C.accent, dx: 14 },
      { label: T`k_t`, color: C.purple, dx: 94 },
      { label: T`v_t`, color: C.teal, dx: 174 },
    ];
    vecs.forEach((v) => {
      const vx = ntX + v.dx;
      const active = !isPostPrefill && beatProj > 0.1;
      art.appendChild(
        s("rect", {
          x: vx,
          y: 56,
          width: 64,
          height: 26,
          rx: 6,
          fill: v.color,
          "fill-opacity": active ? 0.24 : 0.06,
          stroke: v.color,
          "stroke-opacity": active ? 0.95 : 0.4,
        }),
      );
      tex(art, vx + 32, 73, v.label, { size: 10.5, align: "center", color: active ? C.fg : v.color });
    });
    tex(art, ntX + 12, 102, T`projects all three: q_t, k_t, v_t`, {
      size: 9,
      color: isPostPrefill ? C.dim : C.accent,
    });

    arrow(art, MID, 132, MID, 146, isPostPrefill ? C.dim : C.teal, isPostPrefill ? mid("d") : mid("t"));

    // Middle decode compute card
    panelCard(art, 20, 150, 680, 326, "decode one token per step", C.teal);
    addTxt(
      art,
      686,
      168,
      isPostPrefill ? "post-prefill · 0 / 4 decoded" : "step " + done + " / " + DEC_STEPS + " · position " + pos,
      { anchor: "end", size: 9.5, mono: true, fill: isPostPrefill ? C.dim : C.teal },
    );

    const displayCount = isPostPrefill ? PROMPT_LEN + 1 : pos + 1; // show 0..8 (with 8 pending) at start, up to 0..11
    const chipW = 38;
    const cpitch = 44;
    const x0 = 128;
    const cx = (p: number): number => x0 + p * cpitch + chipW / 2;
    const chipY = 186;
    const kY = 230;
    const qY = 296;
    const vY = 352;

    addTxt(art, 38, chipY + 15, "tokens", { size: 9.5, fill: C.dim });
    tex(art, 38, kY + 14, T`k_p`, { size: 10.5, color: C.purple });
    tex(art, 38, qY + 15, "q_{" + pos + "}", { size: 10.5, color: C.accent });
    tex(art, 38, vY + 14, T`v_p`, { size: 10.5, color: C.teal });

    // Divider between prefill (0..7) and decode-appended (8..t)
    const divX = cx(PROMPT_LEN - 1) + cpitch / 2;
    art.appendChild(
      s("line", {
        x1: divX,
        y1: chipY - 8,
        x2: divX,
        y2: vY + 28,
        stroke: C.dim,
        "stroke-dasharray": "3 3",
        "stroke-opacity": 0.6,
      }),
    );
    addTxt(art, divX - 8, chipY - 4, "prefill 0–7", { anchor: "end", size: 8, fill: C.dim });
    addTxt(art, divX + 8, chipY - 4, "decode " + rangeLabel(PROMPT_LEN, pos), { anchor: "start", size: 8, fill: C.teal });

    for (let p = 0; p < displayCount; p++) {
      const fromPrompt = p < PROMPT_LEN;
      const isPendingInitial = isPostPrefill && p === PROMPT_LEN;
      const isCurrent = !isPostPrefill && p === pos;
      const kvPresent = p < cachedCount || (isCurrent && appended);

      // Token chip
      art.appendChild(
        s("rect", {
          x: x0 + p * cpitch,
          y: chipY,
          width: chipW,
          height: 22,
          rx: 6,
          fill: isCurrent ? C.teal : C.panel2,
          "fill-opacity": isCurrent ? 0.24 : isPendingInitial ? 0.15 : 0.7,
          stroke: isCurrent ? C.teal : isPendingInitial ? C.teal : C.line,
          "stroke-dasharray": isPendingInitial ? "3 2" : "",
          "stroke-opacity": isPendingInitial ? 0.55 : 0.9,
        }),
      );
      addTxt(art, cx(p), chipY + 14.5, isPendingInitial ? "?" : SEQUENCE[p], {
        anchor: "middle",
        size: 7.8,
        mono: true,
        fill: isCurrent ? C.fg : isPendingInitial ? C.teal : C.dim,
      });

      // K and V slots
      const drawKV = (y: number, col: string): void => {
        if (isCurrent && appended && beatAppend < 0.99) {
          art.appendChild(
            s("rect", {
              x: cx(p) - 13,
              y: y - 3,
              width: 26,
              height: 26,
              rx: 6,
              fill: "none",
              stroke: col,
              "stroke-width": 1.6,
              "stroke-opacity": 0.8 * (1 - (beatAppend - 0.45) / 0.55),
            }),
          );
        }
        art.appendChild(
          s("rect", {
            x: cx(p) - 10,
            y,
            width: 20,
            height: 20,
            rx: 5,
            fill: kvPresent ? col : "none",
            "fill-opacity": isCurrent ? 0.44 : fromPrompt ? 0.2 : 0.34,
            stroke: kvPresent ? col : C.line,
            "stroke-dasharray": kvPresent ? "" : "2 2",
            "stroke-opacity": kvPresent ? 0.95 : 0.5,
          }),
        );
        addTxt(art, cx(p), y + 13.5, kvPresent ? String(p) : "·", {
          anchor: "middle",
          size: 7.5,
          mono: true,
          fill: C.fg,
          opacity: kvPresent ? 1 : 0.35,
        });
      };
      drawKV(kY, C.purple);
      drawKV(vY, C.teal);
    }

    // Beat 2: Animated (k_t, v_t) append glide into cache slot pos
    if (!isPostPrefill && beatAppend > 0.02 && beatAppend < 0.96) {
      const targetX = cx(pos);
      quadPath(
        art,
        { x: targetX, y: chipY + 22 },
        { x: targetX + 18, y: kY - 12 },
        { x: targetX, y: kY },
        { stroke: C.purple, width: 1.4, opacity: 0.75, beadT: beatAppend },
      );
      quadPath(
        art,
        { x: targetX + 6, y: chipY + 22 },
        { x: targetX + 28, y: (chipY + vY) / 2 },
        { x: targetX + 4, y: vY },
        { stroke: C.teal, width: 1.4, opacity: 0.75, beadT: beatAppend },
      );
    }

    // Beat 3: Curved attention arcs from q_t across all cached keys k_0..k_pos
    if (!isPostPrefill) {
      const weights = attention(layer, head, pos);
      const wMax = weights.length > 0 ? Math.max(...weights) : 1;
      const rel = (w: number): number => Math.min(1, w / wMax);

      if (beatAttn > 0.02) {
        for (let p = 0; p <= pos; p++) {
          const w = rel(weights[p]);
          const sx = cx(pos);
          const tx = cx(p);
          const bend = 16 + Math.min(24, Math.abs(sx - tx) * 0.06);
          cubicPath(
            art,
            { x: sx, y: qY },
            { x: sx, y: qY - bend },
            { x: tx, y: kY + 20 + bend },
            { x: tx, y: kY + 20 },
            {
              stroke: C.accent,
              width: (0.8 + 3.4 * w) * (0.35 + 0.65 * beatAttn),
              opacity: (0.28 + 0.68 * w) * beatAttn,
              beadT: ph < 0.95 ? clamp01((ph - 0.45) / 0.36) : undefined,
              beadColor: w > 0.6 ? C.teal : C.accent,
              beadR: 2 + 1.3 * w,
            },
          );
        }
      }

      // Active q_pos tile
      art.appendChild(
        s("rect", {
          x: cx(pos) - 12,
          y: qY,
          width: 24,
          height: 24,
          rx: 6,
          fill: C.accent,
          "fill-opacity": 0.12 + 0.28 * beatProj,
          stroke: C.fg,
          "stroke-width": 1.4,
          filter: beatProj > 0.4 ? glowUrl() : "",
        }),
      );
      addTxt(art, cx(pos), qY + 15.5, String(pos), {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: C.fg,
        weight: 700,
      });

      // Beat 4: Weighted value beams converging from v_0..v_pos toward single o_pos
      if (beatOut > 0.03) {
        const outTargetX = cx(pos);
        for (let p = 0; p <= pos; p++) {
          const w = rel(weights[p]);
          cubicPath(
            art,
            { x: cx(p), y: vY + 21 },
            { x: cx(p), y: vY + 46 },
            { x: outTargetX, y: vY + 38 },
            { x: outTargetX, y: 416 },
            {
              stroke: C.teal,
              width: 0.7 + 2.2 * w,
              opacity: (0.16 + 0.62 * w) * beatOut,
              beadT: ph < 0.99 ? clamp01((ph - 0.72) / 0.28) : undefined,
              beadColor: C.ok,
              beadR: 2 + w,
            },
          );
        }
      }
    } else {
      // Quiet placeholder for q_8 when idle post-prefill
      art.appendChild(
        s("rect", {
          x: cx(PROMPT_LEN) - 12,
          y: qY,
          width: 24,
          height: 24,
          rx: 6,
          fill: "none",
          stroke: C.accent,
          "stroke-dasharray": "3 2",
          "stroke-opacity": 0.55,
        }),
      );
      addTxt(art, cx(PROMPT_LEN), qY + 15.5, "8", {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: C.accent,
        opacity: 0.6,
      });
    }

    addTxt(art, 34, 434, "left of the dashed line came from prefill · right of it was appended during decode", {
      size: 10,
      fill: C.fg,
    });
    addTxt(art, 34, 456, "each step appends one (k, v) entry to the KV cache", {
      size: 10,
      fill: C.teal,
    });

    arrow(art, MID, 479, MID, 494, !isPostPrefill && beatOut > 0.2 ? C.ok : C.dim, !isPostPrefill && beatOut > 0.2 ? mid("g") : mid("d"));

    // Bottom output card: emphasize ONLY single new o_t is computed!
    panelCard(art, 20, 498, 680, 122, "output", C.dim);
    tex(art, 38, 557, T`o_t`, { size: 10.5, color: C.ok });

    for (let p = 0; p < displayCount; p++) {
      const isCurrent = !isPostPrefill && p === pos;
      const sx = cx(p) - 11;
      if (isCurrent && beatOut > 0.2) {
        art.appendChild(
          s("rect", {
            x: sx - 3,
            y: 539,
            width: 28,
            height: 28,
            rx: 7,
            fill: "none",
            stroke: C.ok,
            "stroke-width": 1.6,
            "stroke-opacity": 0.85 * beatOut,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: sx,
          y: 542,
          width: 22,
          height: 22,
          rx: 5,
          fill: isCurrent ? C.ok : "none",
          "fill-opacity": isCurrent ? 0.12 + 0.36 * beatOut : 0,
          stroke: isCurrent ? C.ok : C.line,
          "stroke-width": isCurrent ? 1.5 : 1,
          "stroke-dasharray": isCurrent ? "" : "2 2",
          "stroke-opacity": isCurrent ? 1 : 0.45,
        }),
      );
      addTxt(art, sx + 11, 556.5, isCurrent ? String(p) : "·", {
        anchor: "middle",
        size: 8,
        mono: true,
        fill: isCurrent ? C.fg : C.dim,
        opacity: isCurrent ? 1 : 0.38,
        weight: isCurrent ? 700 : 400,
      });
    }
    if (isPostPrefill) {
      tex(art, MID, 598, "past outputs are not cached · click ▶ Decode or Step ▸ to compute o_8", {
        size: 9.5,
        align: "center",
        color: C.dim,
      });
    } else {
      tex(art, MID, 598, "past outputs are not cached · only o_{" + pos + "} is computed this step", {
        size: 9.5,
        align: "center",
        color: C.ok,
      });
    }
  }

  /* ------------------------------ section 5 ----------------------------- */

  const NAIVE_MAX = 16;
  const NAIVE_CAP = 48;
  const NAIVE_REQS = [
    { name: "A", len: 8, color: C.accent },
    { name: "B", len: 3, color: C.teal },
    { name: "C", len: 11, color: C.purple },
  ];
  const NAIVE_WAIT = { name: "D", len: 6, color: C.ok };

  function advanceNaive(): void {
    if (naiveStep < 4) {
      naiveStep += 1;
      naiveTween = 0;
      renderSection(4);
      ensureLoop();
    }
  }

  function resetNaive(): void {
    naiveStep = 0;
    naiveTween = 1;
    renderSection(4);
  }

  function drawNaive(art: SVGElement): void {
    const admitted = Math.min(naiveStep, NAIVE_REQS.length);
    const dFailed = naiveStep > NAIVE_REQS.length;
    const reserved = admitted * NAIVE_MAX;
    const live = NAIVE_REQS.slice(0, admitted).reduce((sum, r) => sum + r.len, 0);
    const waste = reserved - live;
    const free = NAIVE_CAP - reserved;
    const tw = easeOutCubic(naiveTween);

    svgBtn(art, 20, -36, 190, "▶ Admit next request", advanceNaive, naiveStep < 4);
    svgBtn(art, 220, -36, 96, "↺ Reset", resetNaive);
    addTxt(art, 20, 14, "one contiguous buffer per request · each buffer reserves max_len = " + NAIVE_MAX + " slots", {
      size: 10.5,
      fill: C.fg,
    });

    const x0 = 24;
    const cw = 12;
    const pitch = 13;
    const y = 58;
    const h = 34;

    // Highlight newly admitted region bracket or fragmented tails on D rejection
    for (let owner = 0; owner < admitted; owner++) {
      const req = NAIVE_REQS[owner];
      const isFresh = !dFailed && owner === admitted - 1;
      const regionP = isFresh ? tw : 1;
      const rx = x0 + owner * NAIVE_MAX * pitch - 2;
      const rw = NAIVE_MAX * pitch * regionP + 3;
      art.appendChild(
        s("rect", {
          x: rx,
          y: y - 4,
          width: rw,
          height: h + 8,
          rx: 5,
          fill: req.color,
          "fill-opacity": 0.05,
          stroke: req.color,
          "stroke-opacity": 0.35,
        }),
      );
      if (dFailed) {
        // Pulse the 3 fragmented tails in amber/coral to prove why 26 idle slots cannot fit 16 contiguous
        const tailX = x0 + (owner * NAIVE_MAX + req.len) * pitch - 1;
        const tailW = (NAIVE_MAX - req.len) * pitch + 1;
        art.appendChild(
          s("rect", {
            x: tailX,
            y: y - 2,
            width: tailW,
            height: h + 4,
            rx: 4,
            fill: C.bad,
            "fill-opacity": 0.08 + 0.12 * Math.sin(naiveTween * Math.PI),
            stroke: C.bad,
            "stroke-opacity": 0.55 * tw,
            "stroke-dasharray": "3 2",
          }),
        );
      }
    }

    for (let i = 0; i < NAIVE_CAP; i++) {
      const owner = Math.floor(i / NAIVE_MAX);
      const slot = i % NAIVE_MAX;
      const req = NAIVE_REQS[owner];
      const has = owner < admitted;
      const isFresh = !dFailed && owner === admitted - 1;
      const slotReveal = isFresh ? clamp01(tw * NAIVE_MAX - slot * 0.75) : 1;
      const on = has && slot < req.len;
      if (has && slotReveal > 0.05) {
        art.appendChild(
          s("rect", {
            x: x0 + i * pitch,
            y,
            width: cw,
            height: h,
            rx: 3,
            fill: on ? req.color : "none",
            "fill-opacity": on ? 0.38 * slotReveal : 0,
            stroke: req.color,
            "stroke-opacity": (on ? 0.95 : 0.28) * slotReveal,
            "stroke-dasharray": on ? "" : "2 2",
          }),
        );
        if (on) {
          addTxt(art, x0 + i * pitch + cw / 2, y + 21, String(slot), {
            anchor: "middle",
            size: 7,
            mono: true,
            fill: C.fg,
            opacity: slotReveal,
          });
        }
      } else {
        art.appendChild(
          s("rect", {
            x: x0 + i * pitch,
            y,
            width: cw,
            height: h,
            rx: 3,
            fill: "none",
            stroke: C.line,
            "stroke-dasharray": "2 3",
            opacity: 0.5,
          }),
        );
      }
    }

    NAIVE_REQS.forEach((r, i) => {
      if (i >= admitted) return;
      const center = x0 + (i * NAIVE_MAX + NAIVE_MAX / 2) * pitch;
      const isFresh = !dFailed && i === admitted - 1;
      addTxt(art, center, y - 9, r.name + " · " + r.len + " / " + NAIVE_MAX + " used", {
        anchor: "middle",
        size: 9.5,
        fill: r.color,
        weight: 600,
        opacity: isFresh ? tw : 1,
      });
    });

    addTxt(
      art,
      20,
      116,
      "reserved " + reserved + " / " + NAIVE_CAP + " slots   ·   live " + live + "   ·   idle-but-reserved " + waste + "   ·   free " + free,
      { size: 10.5, fill: C.fg },
    );

    const by = 144;
    const shakeX = dFailed && naiveTween < 1 ? Math.sin(naiveTween * Math.PI * 3.5) * (1 - naiveTween) * 6 : 0;
    art.appendChild(
      s("rect", {
        x: 20 + shakeX,
        y: by,
        width: 680,
        height: 88,
        rx: 10,
        fill: dFailed ? C.bad : cardFill(),
        "fill-opacity": dFailed ? 0.08 : 1,
        stroke: dFailed ? C.bad : C.line,
        "stroke-width": dFailed ? 1.5 : 1,
        "stroke-dasharray": dFailed ? "" : "4 4",
      }),
    );
    addTxt(art, 32 + shakeX, by + 22, NAIVE_WAIT.name + " · 6-token request", {
      size: 11,
      weight: 600,
      fill: dFailed ? C.bad : NAIVE_WAIT.color,
    });
    addTxt(art, 32 + shakeX, by + 40, "asks for one contiguous region of " + NAIVE_MAX + " slots", {
      size: 10,
      fill: C.dim,
    });

    for (let j = 0; j < NAIVE_MAX; j++) {
      art.appendChild(
        s("rect", {
          x: 470 + shakeX + j * 14,
          y: by + 28,
          width: 13,
          height: 26,
          rx: 3,
          fill: dFailed ? C.bad : C.ok,
          "fill-opacity": j < NAIVE_WAIT.len ? 0.24 : 0.07,
          stroke: dFailed ? C.bad : C.ok,
          "stroke-opacity": 0.65,
          "stroke-dasharray": j < NAIVE_WAIT.len ? "" : "3 2",
        }),
      );
    }

    const msg = dFailed
      ? "✕ rejected · " + waste + " slots are idle, but no " + NAIVE_MAX + "-slot contiguous run is free"
      : naiveStep >= NAIVE_REQS.length
        ? "waiting · every buffer is reserved, although " + waste + " slots inside them are empty"
        : "waiting in the queue";
    addTxt(art, 32 + shakeX, by + 68, msg, { size: 10.5, fill: dFailed ? C.bad : C.warn });

    if (admitted === NAIVE_REQS.length) {
      addTxt(
        art,
        20,
        258,
        "Only " + live + " of the " + NAIVE_CAP + " reserved slots hold K or V. The remaining " + waste + " idle slots are trapped:",
        { size: 10.5, fill: C.fg },
      );
      addTxt(
        art,
        20,
        276,
        "fragmented across the three reserved tails inside A, B, and C, so they cannot be merged for a new request.",
        { size: 10, fill: C.dim },
      );
    } else {
      addTxt(
        art,
        20,
        258,
        "Each admitted request takes a fixed " + NAIVE_MAX + "-slot region, whether or not it ever reaches that length.",
        { size: 10.5, fill: C.fg },
      );
      addTxt(
        art,
        20,
        276,
        "The tail of the region is reserved up front and stays empty until the sequence grows into it.",
        { size: 10, fill: C.dim },
      );
    }
  }

  /* ------------------------------ section 6 ----------------------------- */

  const PAGE_BLOCK = 4;
  const PAGE_POOL = 12;

  interface PageRow {
    name: string;
    color: string;
    len: number;
    map: number[];
    queued?: boolean;
  }

  function pagedRows(): PageRow[] {
    const rows: PageRow[] = [
      { name: "A", color: C.accent, len: 8 + pageDecoded, map: [5, 1, 10] },
      { name: "B", color: C.teal, len: 3 + pageDecoded, map: [8, 4] },
      { name: "C", color: C.purple, len: 11 + pageDecoded, map: [0, 7, 2, 3] },
    ];
    if (pageD) {
      rows.push({ name: "D", color: C.ok, len: 6 + Math.max(0, pageDecoded - dAt), map: [6, 9, 11] });
    } else {
      rows.push({ name: "D", color: C.ok, len: 0, map: [], queued: true });
    }
    return rows.map((r) => ({ ...r, map: r.map.slice(0, Math.ceil(r.len / PAGE_BLOCK)) }));
  }

  function stepPaged(): void {
    if (pageDecoded < 3) {
      pageDecoded += 1;
      pageLastKind = "decode";
      pageTween = 0;
      renderSection(5);
      ensureLoop();
    }
  }

  function admitD(): void {
    if (!pageD) {
      pageD = true;
      dAt = pageDecoded;
      pageLastKind = "admitD";
      pageTween = 0;
      renderSection(5);
      ensureLoop();
    }
  }

  function resetPaged(): void {
    pageDecoded = 0;
    pageD = false;
    dAt = 0;
    pageLastKind = null;
    pageTween = 1;
    renderSection(5);
  }

  function drawPaged(art: SVGElement): void {
    const tw = easeOutCubic(pageTween);
    svgBtn(art, 20, -36, 180, "▶ Decode iteration", stepPaged, pageDecoded < 3);
    svgBtn(art, 210, -36, 130, pageD ? "D admitted" : "＋ Admit D", admitD, !pageD);
    svgBtn(art, 350, -36, 96, "↺ Reset", resetPaged);
    addTxt(
      art,
      20,
      12,
      "logical sequence · 4-token blocks · L0→#5 means logical block 0 lives in physical block 5",
      { size: 10.5, fill: C.fg },
    );

    const rows = pagedRows();
    const px0 = 131;
    const bw = 68;
    const gap = 10;
    const poolPos = (id: number): Pt => ({
      x: px0 + (id % 6) * (bw + gap) + bw / 2,
      y: 250 + Math.floor(id / 6) * 60,
    });

    // Translucent curved mapping arcs from newly touched logical blocks down to physical blocks
    if (pageLastKind !== null && pageTween < 1) {
      rows.forEach((r, i) => {
        if (r.queued) return;
        const ry = 38 + i * 44;
        const activeRow = pageLastKind === "admitD" ? r.name === "D" : true;
        if (!activeRow) return;
        const blocksToArc = pageLastKind === "admitD" ? r.map.map((pid, b) => ({ pid, b })) : [{ pid: r.map[r.map.length - 1], b: r.map.length - 1 }];
        blocksToArc.forEach(({ pid, b }) => {
          const sx = 48 + b * 84 + 32;
          const sy = ry + 30;
          const dst = poolPos(pid);
          cubicPath(
            art,
            { x: sx, y: sy },
            { x: sx, y: sy + 52 },
            { x: dst.x, y: dst.y - 46 },
            { x: dst.x, y: dst.y - 2 },
            {
              stroke: r.color,
              width: 1.5,
              opacity: 0.45 * (1 - Math.max(0, (pageTween - 0.72) / 0.28)),
              dash: "3 3",
              beadT: pageTween,
              beadR: 2.8,
            },
          );
        });
      });
    }

    rows.forEach((r, i) => {
      const ry = 38 + i * 44;
      addTxt(art, 24, ry + 20, r.name, { size: 12, weight: 700, fill: r.color });
      if (r.queued) {
        addTxt(art, 48, ry + 19, "queued · 6 tokens · will take 2 non-contiguous blocks", { size: 10, fill: C.dim });
        return;
      }
      addTxt(art, 24, ry + 33, "len " + r.len, { size: 8, fill: C.dim });
      r.map.forEach((pid, b) => {
        const bx = 48 + b * 84;
        addTxt(art, bx + 2, ry - 3, "L" + b + "→#" + pid, { size: 8.5, mono: true, fill: r.color });
        for (let j = 0; j < 4; j++) {
          const p = b * 4 + j;
          const used = p < r.len;
          const newest =
            used &&
            ((pageLastKind === "admitD" && r.name === "D") ||
              (pageLastKind === "decode" && p === r.len - 1));
          const pop = newest ? tw : 1;
          art.appendChild(
            s("rect", {
              x: bx + j * 16,
              y: ry,
              width: 15,
              height: 30,
              rx: 4,
              fill: used ? r.color : "none",
              "fill-opacity": used ? (newest ? 0.32 + 0.38 * pop : 0.28) : 0,
              stroke: used ? (newest ? C.fg : r.color) : C.line,
              "stroke-dasharray": used ? "" : "2 2",
              "stroke-opacity": used ? 0.95 : 0.65,
            }),
          );
          addTxt(art, bx + j * 16 + 7.5, ry + 19, used ? String(p) : "·", {
            anchor: "middle",
            size: 7.5,
            mono: true,
            fill: C.fg,
            opacity: used ? 0.4 + 0.6 * pop : 0.35,
          });
        }
      });
    });

    const usedBlocks = rows.reduce((sum, r) => sum + r.map.length, 0);
    const live = rows.reduce((sum, r) => sum + r.len, 0);
    const allocSlots = usedBlocks * PAGE_BLOCK;
    const waste = allocSlots - live;
    const util = live / Math.max(1, allocSlots);
    const lx = 430;
    const ly = 18;
    art.appendChild(
      s("rect", { x: lx, y: ly, width: 270, height: 178, rx: 10, fill: cardFill(), stroke: C.line }),
    );
    addTxt(art, lx + 12, ly + 21, "block table", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, lx + 12, ly + 40, "one array per sequence:", { size: 9.5, fill: C.dim });
    addTxt(art, lx + 12, ly + 56, "logical block → physical block", { size: 9.5, fill: C.dim });
    addTxt(art, lx + 12, ly + 80, "blocks need not be adjacent", { size: 9.5, fill: C.fg });
    addTxt(art, lx + 12, ly + 106, "now   " + usedBlocks + " blocks · " + allocSlots + " slots", {
      size: 10,
      mono: true,
      fill: C.teal,
    });
    addTxt(art, lx + 12, ly + 124, "waste " + waste + " slots · " + Math.round(util * 100) + "% full", {
      size: 10,
      mono: true,
      fill: C.fg,
    });
    // Animated utilization meter
    art.appendChild(s("rect", { x: lx + 12, y: ly + 134, width: 246, height: 8, rx: 4, fill: C.panel2, stroke: C.line }));
    art.appendChild(
      s("rect", {
        x: lx + 12,
        y: ly + 134,
        width: Math.max(4, 246 * util),
        height: 8,
        rx: 4,
        fill: C.ok,
        "fill-opacity": 0.85,
      }),
    );
    addTxt(art, lx + 12, ly + 162, "vs " + NAIVE_REQS.length * NAIVE_MAX + " slots reserved contiguously", {
      size: 9.2,
      fill: C.dim,
    });

    addTxt(art, 20, 232, "physical block pool · " + PAGE_POOL + " blocks × " + PAGE_BLOCK + " slots", {
      size: 10.5,
      fill: C.fg,
    });

    for (let id = 0; id < PAGE_POOL; id++) {
      const col = id % 6;
      const prow = Math.floor(id / 6);
      const bx = px0 + col * (bw + gap);
      const py = 250 + prow * 60;
      const owner = rows.find((r) => !r.queued && r.map.indexOf(id) >= 0);
      const isTouched =
        owner !== undefined &&
        pageLastKind !== null &&
        ((pageLastKind === "admitD" && owner.name === "D") ||
          (pageLastKind === "decode" && owner.map[owner.map.length - 1] === id));

      addTxt(art, bx + 2, py - 5, "#" + id, { size: 8, mono: true, fill: owner ? owner.color : C.dim });
      if (isTouched && pageTween < 1) {
        art.appendChild(
          s("rect", {
            x: bx - 3,
            y: py - 3,
            width: bw + 6,
            height: 44,
            rx: 9,
            fill: "none",
            stroke: owner!.color,
            "stroke-width": 1.6,
            "stroke-opacity": 0.85 * (1 - pageTween * 0.6),
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: bx,
          y: py,
          width: bw,
          height: 38,
          rx: 7,
          fill: owner ? owner.color : "none",
          "fill-opacity": owner ? 0.08 : 0,
          stroke: owner ? owner.color : C.line,
          "stroke-dasharray": owner ? "" : "3 3",
          "stroke-opacity": owner ? 0.72 : 0.75,
        }),
      );
      if (!owner) {
        addTxt(art, bx + bw / 2, py + 23, "free", { anchor: "middle", size: 9, fill: C.dim });
        continue;
      }
      const logical = owner.map.indexOf(id);
      for (let j = 0; j < 4; j++) {
        const p = logical * 4 + j;
        const used = p < owner.len;
        const newest =
          used &&
          ((pageLastKind === "admitD" && owner.name === "D") ||
            (pageLastKind === "decode" && p === owner.len - 1));
        const pop = newest ? tw : 1;
        art.appendChild(
          s("rect", {
            x: bx + 3 + j * 16,
            y: py + 4,
            width: 15,
            height: 30,
            rx: 3,
            fill: used ? owner.color : "none",
            "fill-opacity": used ? (newest ? 0.35 + 0.38 * pop : 0.3) : 0,
            stroke: used ? (newest ? C.fg : owner.color) : C.line,
            "stroke-dasharray": used ? "" : "2 2",
            "stroke-opacity": used ? 0.92 : 0.55,
          }),
        );
        addTxt(art, bx + 3 + j * 16 + 7.5, py + 23, used ? String(p) : "·", {
          anchor: "middle",
          size: 7,
          mono: true,
          fill: C.fg,
          opacity: used ? 0.4 + 0.6 * pop : 0.3,
        });
      }
    }

    addTxt(art, 20, 386, "Blocks need not be adjacent; the last block of a sequence may be only partly filled.", {
      size: 10,
      fill: C.dim,
    });
    addTxt(
      art,
      20,
      404,
      "Real systems also share blocks across requests, with reference counts and copy-on-write on divergence.",
      { size: 10, fill: C.dim },
    );
  }

  /* ------------------------------ section 7 ----------------------------- */

  const BATCH_N = 8;
  const BATCH_ROWS = [
    { name: "A", color: C.accent, p: 1, d0: 2, d1: 4 },
    { name: "B", color: C.teal, p: 1, d0: 2, d1: 7 },
    { name: "C", color: C.purple, p: 1, d0: 2, d1: 8 },
    { name: "D", color: C.ok, p: 5, d0: 6, d1: 8 },
  ];

  function batchActive(iter: number): typeof BATCH_ROWS {
    if (iter <= 0) return [];
    return BATCH_ROWS.filter((r) => iter >= r.p && iter <= r.d1);
  }

  function toggleBatch(): void {
    if (batchPlaying) {
      batchPlaying = false;
      batchTarget = Math.min(BATCH_N, Math.max(1, Math.round(batchPos)));
      renderSection(6);
      ensureLoop();
      return;
    }
    if (batchPos >= BATCH_N - 0.01) {
      batchPos = 0;
      batchTarget = 0;
    }
    batchPlaying = true;
    renderSection(6);
    ensureLoop();
  }

  function stepBatch(): void {
    batchPlaying = false;
    const next = Math.min(BATCH_N, Math.floor(batchTarget) + 1);
    batchTarget = next;
    renderSection(6);
    ensureLoop();
  }

  function resetBatch(): void {
    batchPlaying = false;
    batchPos = 0;
    batchTarget = 0;
    renderSection(6);
  }

  function drawBatching(art: SVGElement): void {
    const curIter = Math.min(BATCH_N, Math.ceil(batchPos));
    svgBtn(
      art,
      20,
      -36,
      150,
      batchPlaying ? "❚❚ Pause" : batchPos >= BATCH_N - 0.01 ? "↺ Replay" : "▶ Run",
      toggleBatch,
      true,
    );
    svgBtn(art, 180, -36, 96, "Step ▸", stepBatch, batchTarget < BATCH_N);
    svgBtn(art, 286, -36, 96, "↺ Reset", resetBatch);
    addTxt(art, 20, 12, "iteration-level schedule · one column per forward pass", { size: 10.5, fill: C.fg });
    addTxt(art, 700, 12, "P = prefill · D = decode · queue = waiting", { anchor: "end", size: 9.5, fill: C.dim });

    const x0 = 100;
    const colW = 72;
    const cellW = 60;
    const cx = (iter: number): number => x0 + (iter - 0.5) * colW;
    const rowY = (i: number): number => 58 + i * 34;

    for (let iter = 1; iter <= BATCH_N; iter++) {
      const isCur = iter === curIter && batchPos > 0;
      addTxt(art, cx(iter), 46, String(iter), {
        anchor: "middle",
        size: 9.5,
        mono: true,
        fill: isCur ? C.fg : C.dim,
        weight: isCur ? 700 : 400,
      });
    }

    // Smoothly gliding playhead highlight column
    if (batchPos > 0.01) {
      const headX = cx(Math.max(1, batchPos));
      art.appendChild(
        s("rect", {
          x: headX - cellW / 2 - 5,
          y: 34,
          width: cellW + 10,
          height: 266,
          rx: 8,
          fill: C.accent,
          "fill-opacity": 0.07,
          stroke: C.accent,
          "stroke-opacity": 0.35,
        }),
      );
    }

    BATCH_ROWS.forEach((r, i) => {
      const ry = rowY(i);
      addTxt(art, 24, ry + 18, r.name, { size: 11, weight: 700, fill: r.color });
      for (let iter = 1; iter <= BATCH_N; iter++) {
        const isP = iter === r.p;
        const isD = iter >= r.d0 && iter <= r.d1;
        const isQueue = iter < r.p;
        const isDone = iter > r.d1 && !isQueue;
        const rev = clamp01(batchPos - (iter - 1));
        const current = batchPos > 0 && iter === curIter;
        const alpha = 0.22 + 0.78 * easeOutCubic(rev);
        const label = isP ? "P" : isD ? "D" : isQueue ? "queue" : "done";
        const color = isP ? C.accent : isD ? r.color : C.dim;
        art.appendChild(
          s("rect", {
            x: cx(iter) - cellW / 2,
            y: ry,
            width: cellW,
            height: 26,
            rx: 6,
            fill: isQueue || isDone ? "none" : color,
            "fill-opacity": isQueue || isDone ? 0 : current ? 0.36 : 0.2,
            stroke: isQueue || isDone ? C.line : color,
            "stroke-width": current && !isQueue && !isDone ? 1.5 : 1,
            "stroke-opacity": isQueue || isDone ? 0.65 : current ? 1 : 0.8,
            "stroke-dasharray": isQueue || isDone ? "3 3" : "",
            opacity: alpha,
          }),
        );
        addTxt(art, cx(iter), ry + 17, label, {
          anchor: "middle",
          size: isQueue ? 7.5 : 9,
          mono: true,
          fill: isP || isD ? C.fg : C.dim,
          opacity: alpha,
          weight: current ? 700 : 400,
        });
      }
    });

    // Emerald handoff arc when A finishes at iter 4 and D joins at iter 5
    const handoffP = clamp01(batchPos - 4);
    if (handoffP > 0.02) {
      const p0: Pt = { x: cx(4) + cellW / 2, y: rowY(0) + 13 };
      const p1: Pt = { x: cx(4) + cellW / 2 + 18, y: rowY(1) + 20 };
      const p2: Pt = { x: cx(5) - cellW / 2 - 18, y: rowY(2) + 20 };
      const p3: Pt = { x: cx(5) - cellW / 2, y: rowY(3) + 13 };
      cubicPath(art, p0, p1, p2, p3, {
        stroke: C.ok,
        width: 1.7,
        opacity: 0.75 * Math.min(1, handoffP * 1.4),
        markerEnd: mid("g"),
        beadT: handoffP < 0.99 ? handoffP : undefined,
        beadR: 3.1,
      });
    }

    addTxt(art, 24, 218, "batch size", { size: 9.5, fill: C.dim });
    const base = 280;
    for (let iter = 1; iter <= BATCH_N; iter++) {
      const count = batchActive(iter).length;
      const rev = easeOutCubic(clamp01(batchPos - (iter - 1)));
      const bh = (count / 3) * 36 * (0.28 + 0.72 * rev);
      const on = batchPos > 0 && iter === curIter;
      art.appendChild(
        s("rect", {
          x: cx(iter) - 16,
          y: base - bh,
          width: 32,
          height: bh,
          rx: 4,
          fill: C.accent,
          "fill-opacity": batchPos > 0 && rev > 0.02 ? (on ? 0.82 : 0.38 * rev + 0.12) : 0.12,
        }),
      );
      addTxt(art, cx(iter), base + 13, String(count), {
        anchor: "middle",
        size: 8.5,
        mono: true,
        fill: on ? C.fg : C.dim,
      });
    }
    art.appendChild(s("line", { x1: x0, y1: base, x2: x0 + BATCH_N * colW, y2: base, stroke: C.line }));

    addTxt(art, 20, 320, "A finishes after iteration 4, so its blocks return to the pool; D prefills in iteration 5.", {
      size: 10.5,
      fill: C.fg,
    });
    addTxt(
      art,
      20,
      338,
      "The batch never drains between requests: finished sequences leave and queued ones join at iteration boundaries.",
      { size: 10, fill: C.dim },
    );
  }

  /* ------------------------------ section 8 ----------------------------- */

  interface ShareBlock {
    color: string;
    refs: number;
    start: number;
    end: number;
    cow?: boolean;
  }

  function shareMap(len: number, side: "A" | "B"): number[] {
    const copy = side === "A" ? 7 : 8;
    const map = [0, 1, cowBy === side ? copy : 2];
    if (len > 12) map.push(side === "A" ? 9 : 10);
    return map;
  }

  function sharePoolBlock(id: number): ShareBlock | null {
    if (id === 0) return { color: C.ok, refs: 2, start: 0, end: 4 };
    if (id === 1) return { color: C.ok, refs: 2, start: 4, end: 8 };
    if (id === 2) {
      const color = cowBy === null ? C.ok : cowBy === "A" ? C.teal : C.accent;
      const end = cowBy === null ? Math.min(shareA, shareB) : cowBy === "A" ? shareB : shareA;
      return { color, refs: cowBy === null ? 2 : 1, start: 8, end };
    }
    if (id === 7) return cowBy === "A" ? { color: C.accent, refs: 1, start: 8, end: shareA, cow: true } : null;
    if (id === 8) return cowBy === "B" ? { color: C.teal, refs: 1, start: 8, end: shareB, cow: true } : null;
    if (id === 9) return shareA > 12 ? { color: C.accent, refs: 1, start: 12, end: shareA } : null;
    if (id === 10) return shareB > 12 ? { color: C.teal, refs: 1, start: 12, end: shareB } : null;
    return null;
  }

  function appendShare(side: "A" | "B"): void {
    if (side === "A") {
      if (shareA >= SHARE_MAX) return;
      const wasNull = cowBy === null;
      if (wasNull) cowBy = "A";
      shareA += 1;
      const kind = wasNull ? "cow" : shareA === 13 ? "newblk" : "inplace";
      const targetBlock = shareA > 12 ? 9 : cowBy === "A" ? 7 : 2;
      shareEvent = { side: "A", kind, targetBlock, tokenIdx: shareA - 1 };
    } else {
      if (shareB >= SHARE_MAX) return;
      const wasNull = cowBy === null;
      if (wasNull) cowBy = "B";
      shareB += 1;
      const kind = wasNull ? "cow" : shareB === 13 ? "newblk" : "inplace";
      const targetBlock = shareB > 12 ? 10 : cowBy === "B" ? 8 : 2;
      shareEvent = { side: "B", kind, targetBlock, tokenIdx: shareB - 1 };
    }
    shareTween = 0;
    renderSection(7);
    ensureLoop();
  }

  function resetShare(): void {
    shareA = SHARE_PREFIX;
    shareB = SHARE_PREFIX;
    cowBy = null;
    shareEvent = null;
    shareTween = 1;
    renderSection(7);
  }

  function posPhrase(len: number): string {
    return len === 13 ? "position 12" : "positions 12–" + (len - 1);
  }

  function drawSharing(art: SVGElement): void {
    svgBtn(art, 20, -36, 118, "Append A ▸", () => appendShare("A"), shareA < SHARE_MAX);
    svgBtn(art, 148, -36, 118, "Append B ▸", () => appendShare("B"), shareB < SHARE_MAX);
    svgBtn(art, 276, -36, 96, "↺ Reset", resetShare);
    addTxt(
      art,
      20,
      12,
      "two requests share a " + SHARE_PREFIX + "-token system prompt · a block is shared until someone writes to it",
      { size: 10.5, fill: C.fg },
    );

    const rows: Array<{ name: "A" | "B"; color: string; len: number; map: number[] }> = [
      { name: "A", color: C.accent, len: shareA, map: shareMap(shareA, "A") },
      { name: "B", color: C.teal, len: shareB, map: shareMap(shareB, "B") },
    ];
    rows.forEach((r, i) => {
      const ry = 42 + i * 42;
      addTxt(art, 24, ry + 18, r.name, { size: 12, weight: 700, fill: r.color });
      addTxt(art, 24, ry + 31, "len " + r.len, { size: 8, fill: C.dim });
      r.map.forEach((id, b) => {
        const bx = 64 + b * 90;
        const c = sharePoolBlock(id);
        const color = c ? c.color : C.dim;
        const isActiveCell = shareEvent !== null && shareEvent.side === r.name && shareEvent.targetBlock === id;
        addTxt(art, bx + 2, ry - 4, "L" + b + "→#" + id, { size: 8.5, mono: true, fill: color });
        if (isActiveCell && shareTween < 1) {
          art.appendChild(
            s("rect", {
              x: bx - 2.5,
              y: ry - 2.5,
              width: 87,
              height: 31,
              rx: 8,
              fill: "none",
              stroke: color,
              "stroke-width": 1.6,
              "stroke-opacity": 0.85 * (1 - shareTween * 0.5),
              filter: glowUrl(),
            }),
          );
        }
        art.appendChild(
          s("rect", {
            x: bx,
            y: ry,
            width: 82,
            height: 26,
            rx: 6,
            fill: color,
            "fill-opacity": isActiveCell ? 0.22 : 0.12,
            stroke: color,
            "stroke-opacity": 0.85,
          }),
        );
        addTxt(art, bx + 41, ry + 17, "#" + id, { anchor: "middle", size: 10, mono: true, fill: C.fg });
        if (c && c.refs > 1) {
          addTxt(art, bx + 76, ry + 10, "×" + c.refs, { anchor: "end", size: 8, mono: true, fill: C.ok });
        }
      });
    });

    art.appendChild(s("rect", { x: 455, y: 24, width: 245, height: 118, rx: 10, fill: cardFill(), stroke: C.line }));
    addTxt(art, 467, 45, "reference counts", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 467, 64, "shared block = ×2", { size: 9.5, fill: C.ok });
    addTxt(art, 467, 82, "a write to a shared block", { size: 9.5, fill: C.dim });
    addTxt(art, 467, 98, "copies it before writing", { size: 9.5, fill: C.dim });
    addTxt(art, 467, 116, "only the writer's table changes", { size: 9.5, fill: C.dim });
    addTxt(
      art,
      467,
      134,
      "block #2: ×" + (cowBy === null ? 2 : 1) + (shareEvent?.kind === "inplace" && shareEvent.targetBlock === 2 ? " · write in place" : ""),
      { size: 9.8, mono: true, fill: cowBy === null ? C.ok : C.warn },
    );

    const status =
      cowBy === null
        ? "Both tables point at block #2 for tokens 8–9. Either request can fork it; neither can write in place."
        : cowBy === "A"
          ? "A copied #2 → #7 before writing; B still owns #2 with refcount ×1 (can now write in place)."
          : "B copied #2 → #8 before writing; A still owns #2 with refcount ×1 (can now write in place).";
    addTxt(art, 20, 154, status, { size: 10, fill: cowBy === null ? C.warn : C.ok });

    addTxt(art, 20, 178, "physical pool · blocks with reference counts", { size: 10.5, fill: C.fg });

    const px0 = 131;
    const bw = 68;
    const gap = 10;
    const blkBox = (id: number): { x: number; y: number } => ({
      x: px0 + (id % 6) * (bw + gap),
      y: 198 + Math.floor(id / 6) * 60,
    });

    for (let id = 0; id < 12; id++) {
      const { x: bx, y: py } = blkBox(id);
      const c = sharePoolBlock(id);
      const isTarget = shareEvent !== null && shareEvent.targetBlock === id;
      const isSourceCow = shareEvent !== null && shareEvent.kind === "cow" && id === 2;
      const label = "#" + id + (c ? " ×" + c.refs : "") + (c && c.cow ? " · COW" : "");
      addTxt(art, bx + 2, py - 5, label, {
        size: 8,
        mono: true,
        fill: isSourceCow && shareTween < 1 ? C.warn : c ? c.color : C.dim,
        weight: isTarget || isSourceCow ? 700 : 400,
      });

      if ((isTarget || isSourceCow) && shareTween < 1) {
        const ringCol =
          shareEvent!.kind === "inplace" && id === 2
            ? C.ok
            : isSourceCow
              ? C.warn
              : c
                ? c.color
                : C.accent;
        art.appendChild(
          s("rect", {
            x: bx - 3,
            y: py - 3,
            width: bw + 6,
            height: 44,
            rx: 9,
            fill: "none",
            stroke: ringCol,
            "stroke-width": 1.8,
            "stroke-opacity": 0.9 * (1 - shareTween * 0.55),
            filter: glowUrl(),
          }),
        );
      }

      art.appendChild(
        s("rect", {
          x: bx,
          y: py,
          width: bw,
          height: 38,
          rx: 7,
          fill: c ? c.color : "none",
          "fill-opacity": c ? 0.08 : 0,
          stroke: c ? c.color : C.line,
          "stroke-dasharray": c ? "" : "3 3",
          "stroke-opacity": c ? 0.72 : 0.75,
        }),
      );
      if (!c) {
        addTxt(art, bx + bw / 2, py + 23, "free", { anchor: "middle", size: 9, fill: C.dim });
        continue;
      }
      for (let j = 0; j < 4; j++) {
        const p = c.start + j;
        const used = p < c.end;
        const isJustWritten = isTarget && p === shareEvent!.tokenIdx;
        const isCopiedSlot = shareEvent?.kind === "cow" && isTarget && (p === 8 || p === 9);
        const pop = isJustWritten ? segmentEase(shareTween, 0.45, 1.0) : isCopiedSlot ? segmentEase(shareTween, 0.25, 0.75) : 1;
        const newest = used && p === c.end - 1 && c.end % 4 !== 0;
        art.appendChild(
          s("rect", {
            x: bx + 3 + j * 16,
            y: py + 4,
            width: 15,
            height: 30,
            rx: 3,
            fill: used ? c.color : "none",
            "fill-opacity": used ? (newest ? 0.35 + 0.35 * pop : 0.3 * pop) : 0,
            stroke: used ? (newest ? C.fg : c.color) : C.line,
            "stroke-dasharray": used ? "" : "2 2",
            "stroke-opacity": used ? 0.9 : 0.55,
          }),
        );
        addTxt(art, bx + 3 + j * 16 + 7.5, py + 23, used ? String(p) : "·", {
          anchor: "middle",
          size: 7,
          mono: true,
          fill: C.fg,
          opacity: used ? 0.35 + 0.65 * pop : 0.3,
        });
      }
    }

    // Glowing curved COW copy arc lifting tokens 8, 9 from #2 into #7 or #8 (routed clear of header labels!)
    if (shareEvent !== null && shareEvent.kind === "cow") {
      const src = blkBox(2);
      const dst = blkBox(shareEvent.targetBlock);
      const toLeft = shareEvent.targetBlock === 7;
      const p0: Pt = toLeft ? { x: src.x + 12, y: src.y + 38 } : { x: src.x + bw - 2, y: src.y + 38 };
      const p1: Pt = toLeft ? { x: src.x + 10, y: dst.y + 16 } : { x: src.x + bw + 7, y: dst.y - 2 };
      const p2: Pt = { x: dst.x + bw + 1, y: dst.y + 19 };
      const col = shareEvent.side === "A" ? C.accent : C.teal;
      const arw = shareEvent.side === "A" ? mid("a") : mid("t");
      quadPath(art, p0, p1, p2, {
        stroke: col,
        width: 1.9,
        opacity: 0.45 + 0.5 * (1 - shareTween * 0.4),
        markerEnd: arw,
        beadT: shareTween < 0.99 ? clamp01(shareTween * 1.35) : undefined,
        beadColor: C.warn,
        beadR: 3.4,
      });
      if (shareTween < 0.95) {
        addTxt(art, src.x + bw / 2, 180, "COW copy 8,9", {
          anchor: "middle",
          size: 8.5,
          mono: true,
          fill: C.warn,
          weight: 700,
          opacity: Math.sin(clamp01(shareTween) * Math.PI),
        });
      }
    }

    addTxt(art, 20, 326, "A block is freed only when its reference count reaches zero.", { size: 10, fill: C.dim });
    addTxt(
      art,
      20,
      344,
      shareA > 12 && shareB > 12
        ? "Private blocks #9/#10 hold tokens from position 12 onward; shared blocks #0–#1 still have refcount ×2."
        : shareA > 12
          ? "A's #9 holds " + posPhrase(shareA) + "; B's #10 is still free."
          : shareB > 12
            ? "B's #10 holds " + posPhrase(shareB) + "; A's #9 is still free."
            : "Copy-on-write keeps the shared prefix immutable until a request writes into its partial block.",
      { size: 10, fill: C.dim },
    );
  }

  /* ------------------------------ section 9 ----------------------------- */

  const RADIX_REQS = [
    { id: "R1", matched: 0, computed: 6, step: 1, prompt: "You are a helpful assistant. Answer:" },
    { id: "R2", matched: 5, computed: 1, step: 2, prompt: "You are a helpful assistant. Summarize:" },
    { id: "R3", matched: 6, computed: 2, step: 3, prompt: "You are a helpful assistant. Answer: Explain how." },
    { id: "R4", matched: 0, computed: 3, step: 4, prompt: "Translate this text:" },
  ] as const;

  function stepRadix(): void {
    if (radixStep < RADIX_REQS.length) {
      radixPrevStep = radixStep;
      radixStep += 1;
      radixTween = 0;
      renderSection(8);
      ensureLoop();
    }
  }

  function resetRadix(): void {
    radixPrevStep = 0;
    radixStep = 0;
    radixTween = 1;
    renderSection(8);
  }

  function radixTotals(stepNum: number): { unique: number; naive: number } {
    const done = RADIX_REQS.filter((r) => r.step <= stepNum);
    const naive = done.reduce((sum, r) => sum + r.matched + r.computed, 0);
    const unique = done.reduce((sum, r) => sum + r.computed, 0);
    return { unique, naive };
  }

  function drawRadix(art: SVGElement): void {
    const tw = easeOutCubic(radixTween);
    svgBtn(
      art,
      20,
      -36,
      170,
      radixStep < RADIX_REQS.length ? "▶ Send " + RADIX_REQS[radixStep].id : "✓ All sent",
      stepRadix,
      radixStep < RADIX_REQS.length,
    );
    svgBtn(art, 200, -36, 96, "↺ Reset", resetRadix);
    addTxt(art, 20, 12, "one tree for every prefix · a node holds the cached KV for its token sequence", {
      size: 10.5,
      fill: C.fg,
    });

    const rootBox = { x: 20, y: 146, w: 48, h: 28 };
    const splitP = radixStep === 2 ? segmentEase(radixTween, 0.24, 0.88) : radixStep > 2 ? 1 : 0;
    const isSplitting = radixStep === 2 && radixPrevStep === 1;

    // Geometry for dynamic single-node (step 1) -> split parent + children (step 2+)
    const n1X = 96;
    const n1Y = 146;
    const n1W = radixStep === 1 ? 290 : isSplitting ? lerp(290, 214, splitP) : 214;
    const n1H = 28;

    const n2X = isSplitting ? lerp(292, 344, splitP) : 344;
    const n2Y = isSplitting ? lerp(146, 82, splitP) : 82;
    const n2W = 82;

    const n3X = 344;
    const n3Y = 200;
    const n3W = 98;

    const n4X = 452;
    const n4Y = 82;
    const n4W = 104;

    const n5X = 164;
    const n5Y = 254;
    const n5W = 178;

    const drawNode = (
      x: number,
      y: number,
      w: number,
      h: number,
      label: string,
      toks: number,
      color: string,
      fresh: boolean,
      opacity = 1,
    ): void => {
      if (opacity <= 0.02) return;
      if (fresh && radixTween < 1) {
        art.appendChild(
          s("rect", {
            x: x - 3,
            y: y - 3,
            width: w + 6,
            height: h + 6,
            rx: 9,
            fill: "none",
            stroke: color,
            "stroke-width": 1.6,
            "stroke-opacity": 0.85 * (1 - radixTween * 0.5),
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x,
          y,
          width: w,
          height: h,
          rx: 7,
          fill: color,
          "fill-opacity": fresh ? 0.22 : 0.1,
          stroke: color,
          "stroke-width": fresh ? 1.5 : 1.1,
          opacity,
        }),
      );
      addTxt(art, x + w / 2, y + 18, label, {
        anchor: "middle",
        size: 9.2,
        mono: true,
        fill: C.fg,
        weight: fresh ? 700 : 400,
        opacity,
      });
      if (toks > 0) {
        addTxt(art, x + w / 2, y + h + 12, toks + " tok", {
          anchor: "middle",
          size: 8.2,
          fill: color,
          opacity,
        });
      }
    };

    // Edges & prefix-walk animations
    if (radixStep >= 1) {
      const e1 = radixStep === 1 ? tw : 1;
      const walk1 =
        (radixStep === 2 || radixStep === 3) && radixTween < 0.99
          ? segmentEase(radixTween, 0.0, 0.34)
          : undefined;
      cubicPath(
        art,
        { x: rootBox.x + rootBox.w, y: rootBox.y + 14 },
        { x: rootBox.x + rootBox.w + 14, y: rootBox.y + 14 },
        { x: n1X - 14, y: n1Y + 14 },
        { x: lerp(rootBox.x + rootBox.w, n1X, e1), y: n1Y + 14 },
        {
          stroke: radixStep === 1 ? C.warn : C.ok,
          width: radixStep === 2 || radixStep === 3 ? 1.8 : 1.4,
          opacity: 0.85,
          beadT: radixStep === 1 && radixTween < 0.99 ? tw : walk1,
          beadColor: radixStep === 1 ? C.warn : C.ok,
        },
      );
    }

    if (radixStep >= 2) {
      // Edge shared prefix -> Answer:
      const walk2 = radixStep === 3 && radixTween < 0.99 ? segmentEase(radixTween, 0.24, 0.56) : undefined;
      cubicPath(
        art,
        { x: n1X + n1W, y: n1Y + 14 },
        { x: n1X + n1W + 22, y: n1Y + 14 },
        { x: n2X - 22, y: n2Y + 14 },
        { x: n2X, y: n2Y + 14 },
        {
          stroke: C.ok,
          width: radixStep === 3 ? 1.8 : 1.4,
          opacity: 0.82 * splitP,
          beadT: walk2,
          beadColor: C.ok,
        },
      );
      // Edge shared prefix -> Summarize:
      const sprout3 = radixStep === 2 ? segmentEase(radixTween, 0.35, 0.95) : 1;
      cubicPath(
        art,
        { x: n1X + n1W, y: n1Y + 14 },
        { x: n1X + n1W + 24, y: n1Y + 14 },
        { x: n3X - 24, y: n3Y + 14 },
        { x: lerp(n1X + n1W, n3X, sprout3), y: lerp(n1Y + 14, n3Y + 14, sprout3) },
        {
          stroke: radixStep === 2 ? C.warn : C.ok,
          width: 1.5,
          opacity: 0.85 * sprout3,
          beadT: radixStep === 2 && radixTween < 0.99 ? sprout3 : undefined,
          beadColor: C.warn,
        },
      );
    }

    if (radixStep >= 3) {
      const sprout4 = radixStep === 3 ? segmentEase(radixTween, 0.45, 0.98) : 1;
      cubicPath(
        art,
        { x: n2X + n2W, y: n2Y + 14 },
        { x: n2X + n2W + 10, y: n2Y + 14 },
        { x: n4X - 10, y: n4Y + 14 },
        { x: lerp(n2X + n2W, n4X, sprout4), y: n4Y + 14 },
        {
          stroke: radixStep === 3 ? C.warn : C.ok,
          width: 1.5,
          opacity: 0.85 * sprout4,
          beadT: radixStep === 3 && radixTween < 0.99 ? sprout4 : undefined,
          beadColor: C.warn,
        },
      );
    }

    if (radixStep >= 4) {
      const sprout5 = radixStep === 4 ? tw : 1;
      cubicPath(
        art,
        { x: rootBox.x + rootBox.w / 2, y: rootBox.y + rootBox.h },
        { x: rootBox.x + rootBox.w / 2, y: n5Y + 14 },
        { x: n5X - 38, y: n5Y + 14 },
        { x: lerp(rootBox.x + rootBox.w / 2, n5X, sprout5), y: n5Y + 14 },
        {
          stroke: C.warn,
          width: 1.5,
          opacity: 0.85 * sprout5,
          beadT: radixStep === 4 && radixTween < 0.99 ? sprout5 : undefined,
          beadColor: C.warn,
        },
      );
    }

    // Root node
    art.appendChild(
      s("rect", {
        x: rootBox.x,
        y: rootBox.y,
        width: rootBox.w,
        height: rootBox.h,
        rx: 7,
        fill: C.panel2,
        stroke: C.dim,
        "stroke-opacity": 0.75,
      }),
    );
    addTxt(art, rootBox.x + rootBox.w / 2, rootBox.y + 18, "root", {
      anchor: "middle",
      size: 9.5,
      mono: true,
      fill: C.dim,
    });

    // Dynamic tree nodes
    if (radixStep === 1) {
      // Single unsplit node at step 1!
      drawNode(n1X, n1Y, n1W, n1H, "You are a helpful assistant. Answer:", 6, C.warn, true, tw);
    } else if (radixStep >= 2) {
      drawNode(n1X, n1Y, n1W, n1H, "You are a helpful assistant.", 5, C.ok, false, 1);
      drawNode(n2X, n2Y, n2W, n1H, "Answer:", 1, C.ok, false, Math.max(0.2, splitP));
      const s3 = radixStep === 2 ? segmentEase(radixTween, 0.4, 1.0) : 1;
      drawNode(n3X, n3Y, n3W, n1H, "Summarize:", 1, radixStep === 2 ? C.warn : C.ok, radixStep === 2, s3);

      if (isSplitting && radixTween < 0.96) {
        addTxt(art, n1X + n1W + 10, n1Y + 6, "split!", {
          size: 8.5,
          mono: true,
          fill: C.warn,
          weight: 700,
          opacity: Math.sin(clamp01(radixTween) * Math.PI),
        });
      }
    }
    if (radixStep >= 3) {
      const s4 = radixStep === 3 ? segmentEase(radixTween, 0.45, 1.0) : 1;
      drawNode(n4X, n4Y, n4W, n1H, "Explain how.", 2, radixStep === 3 ? C.warn : C.ok, radixStep === 3, s4);
    }
    if (radixStep >= 4) {
      const s5 = radixStep === 4 ? segmentEase(radixTween, 0.2, 1.0) : 1;
      drawNode(n5X, n5Y, n5W, n1H, "Translate this text:", 3, C.warn, true, s5);
    }

    // Requests summary panel
    const px = 574;
    const py = 36;
    art.appendChild(s("rect", { x: px, y: py, width: 126, height: 192, rx: 10, fill: cardFill(), stroke: C.line }));
    addTxt(art, px + 10, py + 20, "requests", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, px + 10, py + 34, "matched + new", { size: 8, fill: C.dim });
    RADIX_REQS.forEach((r, i) => {
      const ry = py + 58 + i * 32;
      const done = radixStep >= r.step;
      const on = radixStep === r.step;
      const color = on ? C.warn : done ? C.ok : C.dim;
      if (on) {
        art.appendChild(
          s("rect", {
            x: px + 5,
            y: ry - 14,
            width: 116,
            height: 22,
            rx: 5,
            fill: C.warn,
            "fill-opacity": 0.1,
          }),
        );
      }
      addTxt(art, px + 10, ry, r.id, { size: 10, mono: true, fill: color, weight: on ? 700 : 400 });
      addTxt(art, px + 38, ry, r.matched + " + " + r.computed, { size: 9, mono: true, fill: color });
    });

    // Smoothly interpolated reuse vs naive bars
    const prevT = radixTotals(radixPrevStep);
    const curT = radixTotals(radixStep);
    const dispUnique = lerp(prevT.unique, curT.unique, tw);
    const dispNaive = lerp(prevT.naive, curT.naive, tw);
    const maxTok = 24;
    const barX = 220;
    const barW = 420;

    // Prompt line (step 0 shows clean prompt, NOT R1's text before R1 is sent!)
    const promptLine =
      radixStep === 0
        ? "no requests yet · click ▶ Send R1 to populate the tree"
        : RADIX_REQS[radixStep - 1].id + " · \"" + RADIX_REQS[radixStep - 1].prompt + "\"";
    addTxt(art, 20, 308, promptLine, { size: 9.5, fill: radixStep === 0 ? C.dim : C.fg });

    addTxt(art, 20, 328, "KV computed across the requests so far", { size: 10.5, fill: C.fg });
    if (curT.naive > 0) {
      const pct = Math.round((1 - curT.unique / curT.naive) * 100);
      addTxt(art, 650, 328, pct + "% less KV", { anchor: "end", size: 10.5, weight: 700, fill: pct > 0 ? C.ok : C.dim });
    }
    addTxt(art, 20, 348, "with reuse", { size: 9.5, fill: C.ok });
    art.appendChild(s("rect", { x: barX, y: 338, width: barW, height: 12, rx: 4, fill: C.panel2, opacity: 0.45 }));
    art.appendChild(
      s("rect", {
        x: barX,
        y: 338,
        width: Math.max(2, (dispUnique / maxTok) * barW),
        height: 12,
        rx: 4,
        fill: C.ok,
        "fill-opacity": 0.78,
      }),
    );
    addTxt(art, barX + (dispUnique / maxTok) * barW + 8, 348, Math.round(dispUnique) + " tok", {
      size: 9,
      mono: true,
      fill: C.ok,
    });

    addTxt(art, 20, 372, "without reuse", { size: 9.5, fill: C.dim });
    art.appendChild(s("rect", { x: barX, y: 362, width: barW, height: 12, rx: 4, fill: C.panel2, opacity: 0.45 }));
    art.appendChild(
      s("rect", {
        x: barX,
        y: 362,
        width: Math.max(2, (dispNaive / maxTok) * barW),
        height: 12,
        rx: 4,
        fill: C.dim,
        "fill-opacity": 0.42,
      }),
    );
    addTxt(art, barX + (dispNaive / maxTok) * barW + 8, 372, Math.round(dispNaive) + " tok", {
      size: 9,
      mono: true,
      fill: C.dim,
    });

    addTxt(art, 20, 402, "A node is a token sequence with its KV; two requests share a node while their prefixes agree.", {
      size: 10,
      fill: C.dim,
    });
    addTxt(
      art,
      20,
      420,
      "When they diverge the node splits; unused leaves are evicted LRU, while shared ancestors survive.",
      { size: 10, fill: C.dim },
    );
  }

  /* ----------------------------- section 10 ----------------------------- */

  const PD_N = 8;
  const PD_ARRIVE = 3;

  function togglePd(): void {
    pdLong = !pdLong;
    pdProgress = 0;
    renderSection(9);
    if (pdLong) ensureLoop();
  }

  function drawDisagg(art: SVGElement): void {
    svgBtn(art, 20, -36, 190, pdLong ? "↺ Reset prompt" : "▶ Send long prompt", togglePd);
    addTxt(
      art,
      20,
      12,
      pdLong ? "a 256-token prompt arrives at iteration " + PD_ARRIVE : "steady state · only decode is running",
      { size: 10.5, fill: C.fg },
    );

    const x0 = 150;
    const colW = 62;
    const cellW = 54;
    const cx = (i: number): number => x0 + (i - 1) * colW + 4 + cellW / 2;

    const sweepCol = pdLong ? Math.min(PD_N, pdProgress) : 0;

    for (let i = 1; i <= PD_N; i++) {
      const isHead = pdLong && pdProgress < PD_N && Math.ceil(sweepCol) === i;
      addTxt(art, cx(i), 26, String(i), {
        anchor: "middle",
        size: 9,
        mono: true,
        fill: isHead ? C.fg : C.dim,
        weight: isHead ? 700 : 400,
      });
    }
    addTxt(art, 700, 26, "iteration (time) →", { anchor: "end", size: 8, fill: C.dim });

    const cell = (
      i: number,
      y: number,
      label: string,
      color: string,
      on = true,
      dashed = false,
      alphaOverride?: number,
    ): void => {
      const x = x0 + (i - 1) * colW + 4;
      const rev = pdLong ? clamp01(sweepCol - (i - 1)) : 1;
      const alpha = alphaOverride ?? (pdLong ? 0.2 + 0.8 * easeOutCubic(rev) : 1);
      art.appendChild(
        s("rect", {
          x,
          y,
          width: cellW,
          height: 24,
          rx: 6,
          fill: on ? color : "none",
          "fill-opacity": on ? 0.2 : 0,
          stroke: color,
          "stroke-opacity": on ? 0.85 : 0.45,
          "stroke-dasharray": dashed ? "3 2" : "",
          opacity: alpha,
        }),
      );
      addTxt(art, x + cellW / 2, y + 16, label, {
        anchor: "middle",
        size: label.length >= 4 ? 7.8 : 8.5,
        mono: true,
        fill: on ? C.fg : C.dim,
        opacity: (on ? 1 : 0.6) * alpha,
      });
    };

    // Panel 1: colocated · unchunked
    art.appendChild(s("rect", { x: 12, y: 36, width: 696, height: 136, rx: 10, fill: cardFill(), stroke: C.line }));
    addTxt(art, 20, 54, "colocated · unchunked", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 68, "one worker · prefill preempts decode", { size: 9, fill: C.dim });
    addTxt(art, 20, 96, "A/B/C decode", { size: 9.5, fill: C.accent });
    addTxt(art, 20, 126, "long prompt", { size: 9.5, fill: C.warn });
    for (let i = 1; i <= PD_N; i++) {
      const stalled = pdLong && i >= PD_ARRIVE && i <= PD_ARRIVE + 1;
      cell(i, 80, stalled ? "stall" : "D", stalled ? C.bad : C.accent, true, stalled);
      if (stalled && sweepCol >= i - 0.8 && sweepCol <= i + 0.5) {
        art.appendChild(
          s("rect", {
            x: x0 + (i - 1) * colW + 2,
            y: 78,
            width: cellW + 4,
            height: 28,
            rx: 7,
            fill: "none",
            stroke: C.bad,
            "stroke-width": 1.6,
            "stroke-opacity": 0.75,
            filter: glowUrl(),
          }),
        );
      }
      if (!pdLong || i < PD_ARRIVE) {
        cell(i, 110, "—", C.line, false);
      } else if (i <= PD_ARRIVE + 1) {
        cell(i, 110, "P", C.warn);
      } else {
        cell(i, 110, "D", C.ok);
      }
    }
    addTxt(
      art,
      20,
      158,
      pdLong ? "decode stalls for 2 iterations → ITL spike" : "all three requests decode every iteration",
      { size: 9.5, fill: pdLong ? C.bad : C.dim },
    );

    // Panel 2: colocated + chunked prefill
    art.appendChild(s("rect", { x: 12, y: 182, width: 696, height: 128, rx: 10, fill: cardFill(), stroke: C.line }));
    addTxt(art, 20, 200, "colocated + chunked prefill", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 214, "same pool · prompt split into chunks", { size: 9, fill: C.dim });
    addTxt(art, 20, 246, "A/B/C decode", { size: 9.5, fill: C.accent });
    addTxt(art, 20, 276, "long prompt", { size: 9.5, fill: C.warn });
    for (let i = 1; i <= PD_N; i++) {
      cell(i, 230, "D", C.accent);
      if (!pdLong || i < PD_ARRIVE) {
        cell(i, 260, "—", C.line, false);
      } else if (i <= PD_ARRIVE + 3) {
        cell(i, 260, "P", C.warn);
      } else {
        cell(i, 260, "D", C.ok);
      }
    }
    addTxt(
      art,
      20,
      298,
      pdLong ? "no decode gaps · first decode token slips to iteration 7" : "no long prompt · steady state",
      { size: 9.5, fill: pdLong ? C.ok : C.dim },
    );

    // Panel 3: disaggregated (explicit KV handoff at iter 5, decode starts at iter 6!)
    art.appendChild(s("rect", { x: 12, y: 320, width: 696, height: 188, rx: 10, fill: cardFill(), stroke: C.line }));
    addTxt(art, 20, 340, "disaggregated", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 354, "separate pools · KV handoff", { size: 9, fill: C.dim });
    addTxt(art, 700, 340, "P:D = 1:4 · example", { anchor: "end", size: 9, fill: C.dim });
    addTxt(art, 20, 392, "prefill P0", { size: 9.5, fill: C.warn });
    addTxt(art, 20, 422, "decode D0", { size: 9.5, fill: C.accent });
    addTxt(art, 20, 452, "long prompt", { size: 9.5, fill: C.ok });

    for (let i = 1; i <= PD_N; i++) {
      if (!pdLong || i < PD_ARRIVE || i > PD_ARRIVE + 1) {
        cell(i, 376, "—", C.line, false);
      } else {
        cell(i, 376, "P", C.warn);
      }
      cell(i, 406, "D", C.accent);
      if (!pdLong || i < PD_ARRIVE) {
        cell(i, 436, "—", C.line, false);
      } else if (i <= PD_ARRIVE + 1) {
        cell(i, 436, "wait", C.dim, true, true);
      } else if (i === PD_ARRIVE + 2) {
        cell(i, 436, "KV→D", C.teal, true, false);
      } else {
        cell(i, 436, "D", C.ok);
      }
    }

    // Glowing cyan KV transfer packet arcing from P0 (iter 4) down to D0/KV→D (iter 5)!
    if (pdLong && sweepCol > 3.85) {
      const xferP = clamp01((sweepCol - 4.0) / 1.0);
      const p0: Pt = { x: cx(4) + 18, y: 400 };
      const p1: Pt = { x: (cx(4) + cx(5)) / 2, y: 418 };
      const p2: Pt = { x: cx(5) - 10, y: 436 };
      quadPath(art, p0, p1, p2, {
        stroke: C.teal,
        width: 1.9,
        opacity: 0.85,
        markerEnd: mid("t"),
        beadT: xferP < 0.99 ? xferP : undefined,
        beadColor: C.teal,
        beadR: 3.6,
      });
      if (xferP > 0.05 && xferP < 0.98) {
        const pt = quadPoint(p0, p1, p2, xferP);
        art.appendChild(
          s("rect", {
            x: pt.x - 13,
            y: pt.y - 8,
            width: 26,
            height: 16,
            rx: 5,
            fill: C.teal,
            "fill-opacity": 0.28,
            stroke: C.teal,
            "stroke-width": 1.3,
            filter: glowUrl(),
          }),
        );
        addTxt(art, pt.x, pt.y + 3, "KV", { anchor: "middle", size: 7.8, mono: true, fill: C.fg, weight: 700 });
      }
    }

    // Synchronized vertical timeline sweep line across all 3 panels while animating
    if (pdLong && pdProgress > 0.02 && pdProgress < PD_N) {
      const sx = x0 + (pdProgress / PD_N) * (PD_N * colW);
      art.appendChild(
        s("line", {
          x1: sx,
          y1: 34,
          x2: sx,
          y2: 468,
          stroke: C.teal,
          "stroke-width": 1.4,
          "stroke-opacity": 0.45,
          "stroke-dasharray": "4 3",
        }),
      );
    }

    if (pdLong) {
      addTxt(art, 20, 478, "KV blocks move P0 → D0 during iteration 5 before the first decode token at iteration 6", {
        size: 9.5,
        fill: C.teal,
      });
      addTxt(art, 20, 495, "decode keeps running if D has capacity · TTFT pays the handoff", {
        size: 9.5,
        fill: C.ok,
      });
    } else {
      addTxt(art, 20, 478, "no long prompt · both deployments are in steady state", { size: 9.5, fill: C.dim });
    }

    addTxt(art, 20, 528, "Why split", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 544, "prefill is compute-bound; decode is memory-bound", { size: 9.5, fill: C.dim });
    addTxt(art, 20, 560, "size the two pools independently", { size: 9.5, fill: C.dim });
    addTxt(art, 20, 576, "chunked prefill is the usual baseline", { size: 9.5, fill: C.dim });
    addTxt(art, 360, 528, "What it costs", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 360, 544, "KV transfer adds to TTFT", { size: 9.5, fill: C.dim });
    addTxt(art, 360, 560, "P:D imbalance can still queue decode", { size: 9.5, fill: C.dim });
    addTxt(art, 360, 576, "placement, more queues, more failure modes", { size: 9.5, fill: C.dim });
    addTxt(
      art,
      20,
      604,
      "Chunked prefill avoids the stall without a second pool; it just delays the new prompt's first token.",
      { size: 9.5, fill: C.dim },
    );
  }

  /* ----------------------------- section 11 ----------------------------- */

  function drawServingLoop(art: SVGElement): void {
    const ph = servePhase;
    const anim = !prefersReducedMotion();

    const nodeBox = (x: number, y: number, w: number, h: number, label: string, sub: string, color: string): void => {
      art.appendChild(
        s("rect", {
          x,
          y,
          width: w,
          height: h,
          rx: 9,
          fill: cardFill(),
          stroke: color,
          "stroke-opacity": 0.78,
          "stroke-width": 1.25,
        }),
      );
      addTxt(art, x + 14, y + 21, label, { size: 10.5, weight: 700, fill: C.fg });
      addTxt(art, x + 14, y + 38, sub, { size: 8.6, fill: C.dim });
    };

    // Control plane (zero-crossing 2-row topology)
    addTxt(art, 20, 22, "control plane", { size: 9.5, weight: 700, fill: C.accent });
    nodeBox(20, 34, 240, 52, "Radix & Block Manager", "prefix match · COW · LRU evict", C.ok);
    nodeBox(305, 34, 215, 52, "Scheduler", "admit · batch · retire", C.accent);

    // Bidirectional control plane connectors (Radix & Block Manager <-> Scheduler)
    cubicPath(
      art,
      { x: 260, y: 52 },
      { x: 276, y: 52 },
      { x: 288, y: 52 },
      { x: 302, y: 52 },
      { stroke: C.ok, width: 1.35, opacity: 0.85, markerEnd: mid("g"), beadT: anim ? ph : undefined, beadR: 2.5 },
    );
    cubicPath(
      art,
      { x: 305, y: 68 },
      { x: 288, y: 68 },
      { x: 276, y: 68 },
      { x: 263, y: 68 },
      { stroke: C.accent, width: 1.35, opacity: 0.85, markerEnd: mid("a"), beadT: anim ? (ph + 0.5) % 1 : undefined, beadR: 2.5 },
    );

    // Control -> Data vertical links (zero crossings)
    // Radix & Block Manager -> Physical KV Pool
    cubicPath(
      art,
      { x: 123, y: 86 },
      { x: 123, y: 112 },
      { x: 123, y: 122 },
      { x: 123, y: 145 },
      {
        stroke: C.purple,
        width: 1.3,
        opacity: 0.78,
        dash: "4 3",
        markerEnd: mid("p"),
        beadT: anim ? (ph + 0.16) % 1 : undefined,
        beadR: 2.5,
      },
    );
    addTxt(art, 133, 118, "alloc · copy · evict", { size: 8.5, fill: C.dim });

    // Scheduler -> Prefill / Decode Step
    cubicPath(
      art,
      { x: 380, y: 86 },
      { x: 380, y: 112 },
      { x: 380, y: 122 },
      { x: 380, y: 145 },
      {
        stroke: C.accent,
        width: 1.35,
        opacity: 0.85,
        dash: "4 3",
        markerEnd: mid("a"),
        beadT: anim ? (ph + 0.34) % 1 : undefined,
        beadR: 2.6,
      },
    );
    addTxt(art, 390, 118, "batch plan · block tables", { size: 8.5, fill: C.dim });

    // Data plane (per iteration): Physical KV Pool <-> Prefill / Decode Step -> Sample Token
    addTxt(art, 20, 136, "data plane · per iteration", { size: 9.5, weight: 700, fill: C.teal });
    nodeBox(20, 148, 206, 54, "Physical KV Pool", "fixed-size K/V blocks", C.purple);
    nodeBox(266, 148, 228, 54, "Prefill / Decode Step", "QKV proj · paged attention", C.accent);
    nodeBox(534, 148, 166, 54, "Sample Token", "append or done", C.teal);

    // Bidirectional Physical KV Pool <-> Prefill / Decode Step (read cached / append new K/V)
    addTxt(art, 246, 159, "K/V", { anchor: "middle", size: 8, mono: true, fill: C.dim });
    cubicPath(
      art,
      { x: 226, y: 168 },
      { x: 240, y: 168 },
      { x: 250, y: 168 },
      { x: 263, y: 168 },
      { stroke: C.teal, width: 1.35, opacity: 0.85, markerEnd: mid("t"), beadT: anim ? (ph + 0.44) % 1 : undefined, beadR: 2.5 },
    );
    cubicPath(
      art,
      { x: 266, y: 185 },
      { x: 250, y: 185 },
      { x: 240, y: 185 },
      { x: 229, y: 185 },
      { stroke: C.purple, width: 1.35, opacity: 0.85, markerEnd: mid("p"), beadT: anim ? (ph + 0.86) % 1 : undefined, beadR: 2.5 },
    );

    // Direct Prefill / Decode Step -> Sample Token (logits!)
    addTxt(art, 514, 166, "logits", { anchor: "middle", size: 8.2, mono: true, fill: C.teal });
    cubicPath(
      art,
      { x: 494, y: 175 },
      { x: 508, y: 175 },
      { x: 518, y: 175 },
      { x: 531, y: 175 },
      { stroke: C.teal, width: 1.45, opacity: 0.9, markerEnd: mid("t"), beadT: anim ? (ph + 0.56) % 1 : undefined, beadR: 2.6 },
    );

    // Return arc: Sample Token -> Scheduler (next token / done)
    cubicPath(
      art,
      { x: 617, y: 148 },
      { x: 617, y: 80 },
      { x: 586, y: 60 },
      { x: 523, y: 60 },
      {
        stroke: C.teal,
        width: 1.35,
        opacity: 0.82,
        markerEnd: mid("t"),
        beadT: anim ? (ph + 0.72) % 1 : undefined,
        beadR: 2.6,
      },
    );
    addTxt(art, 608, 78, "next / done", { size: 8.5, fill: C.teal });

    addTxt(art, MID, 234, "next iteration · Scheduler updates batch, Step reads/appends KV pool & emits logits to Sample", {
      anchor: "middle",
      size: 8.8,
      fill: C.dim,
    });
  }

  /* ----------------------------- section 12 ----------------------------- */

  function simState(stepNum: number): SimFrame {
    return SIM_FRAMES[Math.max(0, Math.min(stepNum, SIM_TOTAL))];
  }

  function stepSim(): void {
    simPlaying = false;
    simDwell = 0;
    if (simStep < SIM_TOTAL) {
      simPrevStep = simStep;
      simStep += 1;
      simTween = 0;
      renderSection(11);
      ensureLoop();
    }
  }

  function toggleSim(): void {
    if (simPlaying) {
      simPlaying = false;
      simDwell = 0;
      renderSection(11);
      return;
    }
    if (simStep >= SIM_TOTAL) {
      simPrevStep = 0;
      simStep = 0;
      simTween = 1;
    }
    simPlaying = true;
    simDwell = 0;
    if (simStep < SIM_TOTAL) {
      simPrevStep = simStep;
      simStep += 1;
      simTween = 0;
    }
    renderSection(11);
    ensureLoop();
  }

  function resetSim(): void {
    simPlaying = false;
    simDwell = 0;
    simPrevStep = 0;
    simStep = 0;
    simTween = 1;
    renderSection(11);
  }

  function drawSimulator(art: SVGElement): void {
    const cur = simState(simStep);
    const prev = simState(simPrevStep);
    const tw = easeOutCubic(simTween);
    const { blocks, seqs, log } = cur;
    const seqColor = (id: string): string => (id === "A" ? C.accent : id === "B" ? C.ok : C.purple);
    const blockColor = (block: SimBlock): string =>
      block.owners.length > 1 ? C.warn : block.owners.length === 1 ? seqColor(block.owners[0]) : C.dim;

    addTxt(art, 20, 24, "step " + simStep + " / " + SIM_TOTAL, { size: 9.5, weight: 700, fill: C.dim });
    addTxt(art, 350, 24, "physical block pool · refs / fill", { size: 9.5, weight: 700, fill: C.dim });

    // Request cards on the left
    seqs.forEach((seq, index) => {
      const y = 48 + index * 78;
      const color = seqColor(seq.id);
      const prevSeq = prev.seqs.find((sq) => sq.id === seq.id);
      const changed =
        !prevSeq ||
        prevSeq.produced !== seq.produced ||
        prevSeq.phase !== seq.phase ||
        prevSeq.table.join(",") !== seq.table.join(",");

      if (changed && simTween < 1) {
        art.appendChild(
          s("rect", {
            x: 17,
            y: y - 3,
            width: 306,
            height: 74,
            rx: 11,
            fill: "none",
            stroke: color,
            "stroke-width": 1.5,
            "stroke-opacity": 0.75 * (1 - simTween * 0.6),
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: 20,
          y,
          width: 300,
          height: 68,
          rx: 9,
          fill: cardFill(),
          stroke: color,
          "stroke-opacity": seq.phase === "done" ? 0.38 : 0.75,
        }),
      );
      addTxt(art, 34, y + 22, "request " + seq.id, { size: 11, weight: 700, fill: color });
      addTxt(art, 286, y + 22, seq.phase, {
        anchor: "end",
        size: 9,
        fill: seq.phase === "done" ? C.dim : color,
      });
      addTxt(art, 34, y + 40, "prompt " + seq.promptLen + " · decoded " + seq.produced + "/" + seq.decodeTotal, {
        size: 9.5,
        fill: C.dim,
      });
      addTxt(art, 34, y + 59, "blocks", { size: 8.5, fill: C.dim });
      if (seq.table.length === 0) {
        addTxt(art, 78, y + 59, "freed", { size: 8.5, mono: true, fill: C.dim, opacity: 0.7 });
      } else {
        seq.table.forEach((id, j) => {
          const bx = 78 + j * 34;
          const bc = blockColor(blocks[id]);
          art.appendChild(
            s("rect", { x: bx, y: y + 48, width: 28, height: 16, rx: 4, fill: bc, "fill-opacity": 0.22, stroke: bc }),
          );
          addTxt(art, bx + 14, y + 60, String(id), { anchor: "middle", size: 8.5, mono: true, fill: C.fg });
        });
      }
    });
    if (seqs.length === 0) {
      addTxt(art, 20, 80, "no requests yet — press Run or Step", { size: 10, fill: C.dim });
    }

    // Physical block pool (8 blocks, 2x4 grid)
    const blkXY = (i: number): { x: number; y: number } => ({
      x: 350 + (i % 4) * 90,
      y: 48 + Math.floor(i / 4) * 78,
    });

    blocks.forEach((block, i) => {
      const { x, y } = blkXY(i);
      const prevBlk = prev.blocks[i];
      const changed =
        prevBlk.refs !== block.refs ||
        prevBlk.fill !== block.fill ||
        prevBlk.owners.join(",") !== block.owners.join(",");
      const wasFreed = prevBlk.refs > 0 && block.refs === 0;
      const color = blockColor(block);
      const prevColor = blockColor(prevBlk);

      if (changed && simTween < 1) {
        art.appendChild(
          s("rect", {
            x: x - 3,
            y: y - 3,
            width: 88,
            height: 74,
            rx: 10,
            fill: "none",
            stroke: wasFreed ? prevColor : color,
            "stroke-width": 1.8,
            "stroke-opacity": 0.9 * (1 - simTween * 0.55),
            filter: glowUrl(),
          }),
        );
      }

      art.appendChild(
        s("rect", {
          x,
          y,
          width: 82,
          height: 68,
          rx: 8,
          fill: C.panel,
          "fill-opacity": block.refs ? 0.85 : 0.35,
          stroke: color,
          "stroke-opacity": block.refs ? 0.92 : 0.42,
          "stroke-dasharray": block.refs ? "" : "3 3",
        }),
      );
      addTxt(art, x + 8, y + 16, "#" + block.id, { size: 9.5, weight: 700, fill: block.refs ? C.fg : C.dim });
      addTxt(art, x + 74, y + 16, "refs " + block.refs, {
        anchor: "end",
        size: 8,
        mono: true,
        fill: changed && simTween < 1 ? C.warn : C.dim,
        weight: changed && simTween < 1 ? 700 : 400,
      });
      addTxt(art, x + 8, y + 34, block.owners.length ? block.owners.join("+") : "free", {
        size: 8.5,
        fill: block.refs ? color : C.dim,
      });
      // Highlight "reused" badge when C reuses freed block #2 on step 6
      if (simStep === 6 && block.id === 2) {
        addTxt(art, x + 74, y + 34, "reused", {
          anchor: "end",
          size: 7.5,
          mono: true,
          fill: C.purple,
          weight: 700,
          opacity: tw,
        });
      }

      // Slot fill pips with smooth add/free fade
      for (let p = 0; p < 4; p++) {
        const hasNow = p < block.fill;
        const hadBefore = p < prevBlk.fill;
        const fadingOut = !hasNow && hadBefore && simTween < 1;
        const poppingIn = hasNow && !hadBefore && simTween < 1;
        const fillCol = fadingOut ? prevColor : color;
        const pipAlpha = fadingOut ? 0.55 * (1 - tw) : poppingIn ? 0.55 * tw : hasNow ? 0.6 : 0;
        art.appendChild(
          s("rect", {
            x: x + 8 + p * 16,
            y: y + 44,
            width: 13,
            height: 10,
            rx: 2,
            fill: hasNow || fadingOut ? fillCol : "none",
            "fill-opacity": pipAlpha,
            stroke: hasNow ? (poppingIn ? C.fg : color) : fadingOut ? prevColor : C.line,
            "stroke-opacity": fadingOut ? 1 - tw : 0.85,
          }),
        );
      }
      addTxt(art, x + 8, y + 64, block.fill + "/4", { size: 8, mono: true, fill: C.dim });
    });

    // Glowing curved COW copy arc from block #1 to block #2 on Step 3!
    if (simStep === 3) {
      const b1 = blkXY(1);
      const b2 = blkXY(2);
      const p0: Pt = { x: b1.x + 62, y: b1.y };
      const p1: Pt = { x: (b1.x + b2.x) / 2 + 41, y: b1.y - 22 };
      const p2: Pt = { x: b2.x + 20, y: b2.y };
      quadPath(art, p0, p1, p2, {
        stroke: C.warn,
        width: 1.9,
        opacity: 0.9,
        markerEnd: mid("w"),
        beadT: simTween < 0.99 ? simTween : undefined,
        beadColor: C.accent,
        beadR: 3.3,
      });
      addTxt(art, b2.x + 24, b1.y - 16, "COW 1→2", {
        anchor: "start",
        size: 8.2,
        mono: true,
        fill: C.warn,
        weight: 700,
      });
    }

    // Event log panel
    art.appendChild(s("rect", { x: 350, y: 220, width: 352, height: 260, rx: 9, fill: cardFill(), stroke: C.line }));
    addTxt(art, 362, 242, "event log", { size: 9.5, weight: 700, fill: C.dim });
    const shown = log.slice(-7);
    if (shown.length === 0) {
      addTxt(art, 362, 266, "the schedule starts empty", { size: 9.5, fill: C.dim });
    } else {
      shown.forEach((line, i) => {
        const isLatest = i === shown.length - 1;
        const slideX = isLatest ? lerp(12, 0, tw) : 0;
        const ly = 266 + i * 24;
        if (isLatest) {
          art.appendChild(
            s("rect", {
              x: 358,
              y: ly - 13,
              width: 336,
              height: 20,
              rx: 5,
              fill: C.accent,
              "fill-opacity": 0.1 * tw,
            }),
          );
          art.appendChild(
            s("circle", {
              cx: 364,
              cy: ly - 3,
              r: 2.5,
              fill: C.accent,
              opacity: tw,
            }),
          );
        }
        addTxt(
          art,
          (isLatest ? 372 : 362) + slideX,
          ly,
          String(log.length - shown.length + i + 1).padStart(2, "0") + " · " + line,
          { size: 9.4, fill: isLatest ? C.fg : C.dim, opacity: isLatest ? 0.4 + 0.6 * tw : 0.85 },
        );
      });
    }

    svgBtn(art, 20, 500, 86, "▶ Step", stepSim, simStep < SIM_TOTAL);
    svgBtn(art, 116, 500, 86, simPlaying ? "⏸ Pause" : "▶ Run", toggleSim);
    svgBtn(art, 212, 500, 86, "↺ Reset", resetSim);
    addTxt(art, 20, 548, "A and B share blocks 0–1; A's first decode copies block 1 to 2, which C reuses once A finishes.", {
      size: 8.5,
      fill: C.dim,
    });
  }

  /* -------------------------------- render ------------------------------- */

  const draws = [
    drawLayer,
    drawLoop,
    drawPrefill,
    drawDecode,
    drawNaive,
    drawPaged,
    drawBatching,
    drawSharing,
    drawRadix,
    drawDisagg,
    drawServingLoop,
    drawSimulator,
  ];

  function renderSection(i: number): void {
    if (dead) return;
    const el = secEls[i];
    if (!el) return;
    el.controls.beginFrame();
    el.art.textContent = "";
    currentControls = el.controls;
    currentSecIdx = i;
    draws[i](el.art);
    el.controls.endFrame();
    currentControls = null;
  }

  function render(): void {
    if (dead) return;
    for (let i = 0; i < secEls.length; i++) renderSection(i);
  }

  render();
  ensureLoop();

  return {
    reset() {
      attnPlaying = false;
      prePlaying = false;
      decPlaying = false;
      batchPlaying = false;
      simPlaying = false;

      step = 0;
      layerTween = 1;
      attnToken = 2;
      attnPrevToken = 2;
      attnPhase = 1;

      loopN = PROMPT_LEN;
      loopAnim = null;

      preProgress = 0;
      decoded = 0;
      decPhase = 1;

      naiveStep = 0;
      naiveTween = 1;

      pageDecoded = 0;
      pageD = false;
      dAt = 0;
      pageTween = 1;
      pageLastKind = null;

      batchPos = 0;
      batchTarget = 0;

      shareA = SHARE_PREFIX;
      shareB = SHARE_PREFIX;
      cowBy = null;
      shareTween = 1;
      shareEvent = null;

      radixStep = 0;
      radixPrevStep = 0;
      radixTween = 1;

      pdLong = false;
      pdProgress = 0;

      servePhase = 0;

      simStep = 0;
      simPrevStep = 0;
      simTween = 1;
      simDwell = 0;

      render();
      ensureLoop();
    },
    destroy() {
      dead = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      io?.disconnect();
      io = null;
    },
  };
};

export default kvCache;
