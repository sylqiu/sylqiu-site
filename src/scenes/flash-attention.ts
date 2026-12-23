/**
 * Illustration: FlashAttention, from hardware memory hierarchies to kernels.
 *
 * A stacked explainer: six sections, each its own live SVG figure, read top to bottom.
 *  1  hardware preliminary — CPU host, GPU (HBM3/L2/SMEM) vs TPU (HBM/VMEM/MXU), bandwidth ladder
 *  2  attention by definition — Q·K^T / √d, softmax(exp & Σ), weighted sum over V
 *  3  naive implementation — real Tesla T4 trace with materialized N×N S and P in HBM
 *  4  fused attention — one kernel, no N×N intermediates in HBM (Tesla T4 trace)
 *  5  FlashAttention — tiled online-softmax update (m, ℓ, α, p, Õ) in on-chip SRAM
 *  6  kernels — v1 → v4 schedule evolution and PyTorch, Triton, CUTLASS, Blackwell, ROCm, Pallas, FP8
 *
 * Formulas are live SVG text with real sub/superscript tspans (no foreignObject).
 */
import type { SceneFactory } from "../lib/registry.ts";
import { styleCodeBlocks, escapeHtml } from "../lib/code-highlight.ts";
import {
  C,
  MOTION,
  s,
  txtInto,
  attachSvgControls,
  prefersReducedMotion,
  easeOutCubic,
  segmentEase,
  type TxtOpts,
  type SvgControls,
  type SvgButtonOpts,
} from "../lib/illustration-kit.ts";

const VB_W = 720;
const MATH_FONT = "ui-monospace, SFMono-Regular, Menlo, monospace";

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
  const p = "fa-s" + secIndex + "-";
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

/* ------------------------------- data & specs ----------------------------- */

interface Sec {
  id: string;
  title: string;
  blurb: string;
  h: number;
  prose?: string[];
}

interface CodeSample {
  title: string;
  lang: "python" | "cuda" | "cpp";
  tag: string;
  note: string;
  code: string;
  refs: string;
}

const DEF_LOGITS: number[][] = [
  [-0.45, 0.85, 1.32, 0.12],
  [1.15, -0.30, 0.42, 0.78],
  [0.25, 1.40, -0.55, 0.60],
  [-0.20, 0.35, 0.65, 1.25],
];

const DEF_WEIGHTS: number[][] = DEF_LOGITS.map((row) => {
  const m = Math.max(...row);
  const exps = row.map((v) => Math.exp(v - m));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((v) => v / sum);
});

const NAIVE_TRACE = {
  total: 61.3,
  steps: [
    {
      label: "QKᵀ",
      short: "QKᵀ",
      cpu: [0.46, 6.06],
      gpu: [5.86, 15.61],
      kind: "tensor",
      kernel: "turing_fp16_s1688gemm",
      read: "Q, K",
      write: "S",
      readBytes: "32 MiB",
      writeBytes: "1 GiB",
      color: C.ok,
      detail: "matrix multiply on tensor cores",
    },
    {
      label: "scale/mask",
      short: "scale",
      cpu: [6.16, 6.34],
      gpu: [15.61, 24.38],
      kind: "vector",
      kernel: "vectorized_elementwise",
      read: "S",
      write: "S",
      readBytes: "1 GiB",
      writeBytes: "1 GiB",
      color: C.warn,
      detail: "1/√d scale + causal mask in HBM",
    },
    {
      label: "softmax",
      short: "softmax",
      cpu: [6.36, 10.33],
      gpu: [24.38, 54.11],
      kind: "vector",
      kernel: "cunn_SoftMaxForward",
      read: "S",
      write: "P",
      readBytes: "1 GiB",
      writeBytes: "1 GiB",
      color: C.warn,
      detail: "row-wise exp, sum, normalize over N×N",
    },
    {
      label: "PV",
      short: "PV",
      cpu: [10.35, 10.60],
      gpu: [54.11, 61.25],
      kind: "tensor",
      kernel: "turing_fp16_s1688gemm",
      read: "P, V",
      write: "O",
      readBytes: "1.02 GiB",
      writeBytes: "16 MiB",
      color: C.ok,
      detail: "matrix multiply on tensor cores",
    },
  ],
} as const;

const TILE_SCORES_BY_Q: number[][] = [
  [-0.68, -1.14, 0.34],
  [0.12, -0.40, 0.80],
  [0.20, -0.10, 0.45],
  [-0.30, 0.10, 0.05],
];

const TILE_VALUES: number[][] = [
  [Math.cos(0 * 1.1 + 0 * 0.7), Math.cos(0 * 1.1 + 1 * 0.7), Math.cos(0 * 1.1 + 2 * 0.7)],
  [Math.cos(1 * 1.1 + 0 * 0.7), Math.cos(1 * 1.1 + 1 * 0.7), Math.cos(1 * 1.1 + 2 * 0.7)],
  [Math.cos(2 * 1.1 + 0 * 0.7), Math.cos(2 * 1.1 + 1 * 0.7), Math.cos(2 * 1.1 + 2 * 0.7)],
];

const KERNEL_CODE: CodeSample[] = [
  {
    title: "PyTorch SDPA",
    lang: "python",
    tag: "v2 · any GPU",
    note:
      "PyTorch is the high-level tensor library. q, k, and v are dense tensors shaped (batch, heads, sequence, head_dim); torch.float16 is the operand type. F.scaled_dot_product_attention is one fused op, not a hand-written loop. SDPBackend is an enum of kernel families and sdpa_kernel is a context manager that pins one family.",
    code: `import torch
import torch.nn.functional as F
from torch.nn.attention import SDPBackend, sdpa_kernel

# torch.randn allocates random-normal values. Shape:
# (batch, heads, sequence, head_dim) = (2, 8, 4096, 64).
# float16 is the matmul precision; PyTorch accumulates softmax in fp32.
q = torch.randn(2, 8, 4096, 64, device="cuda", dtype=torch.float16)
k = torch.randn_like(q)   # same shape, dtype, and device as q
v = torch.randn_like(q)

# One op fuses Q @ K^T, the 1/sqrt(d) scale, the causal mask,
# softmax, and P @ V. is_causal=True means query i sees keys j <= i.
out = F.scaled_dot_product_attention(q, k, v, is_causal=True)

# SDPBackend names the kernel families (FLASH_ATTENTION, EFFICIENT_ATTENTION,
# CUDNN_ATTENTION, MATH). sdpa_kernel pins one for the block.
with sdpa_kernel(SDPBackend.FLASH_ATTENTION):
    out = F.scaled_dot_product_attention(q, k, v, is_causal=True)`,
    refs:
      '<p class="ill-refs"><a href="https://pytorch.org/docs/stable/generated/torch.nn.functional.scaled_dot_product_attention.html">torch.nn.functional.scaled_dot_product_attention</a> · <a href="https://pytorch.org/blog/accelerating-large-language-models/">PyTorch SDPA backends</a></p>',
  },
  {
    title: "Triton FA-2 forward",
    lang: "python",
    tag: "v2 · Ampere / Hopper",
    note:
      "Triton is a Python-embedded GPU kernel language: the decorated function becomes a kernel, and each program is one CTA. tl.arange builds index vectors, [:, None] adds a dimension for broadcasting, and tl.load takes a base pointer plus element offsets. BLOCK_M/BLOCK_N are compile-time tile sizes. tl.dot lowers to the target's matrix instructions; tl.max(..., 1) reduces each row.",
    code: `# Triton is a Python-embedded GPU language. @triton.jit turns this
# function into a kernel; each program (CTA) owns BLOCK_M query rows
# for one (batch, head) pair.
@triton.jit
def _attn_fwd(Q, K, V, O, sm_scale,
              # Element strides, not bytes. For a contiguous tensor,
              # stride_qm is head_dim and stride_qk is 1.
              stride_qz, stride_qh, stride_qm, stride_qk,
              stride_kz, stride_kh, stride_kn, stride_kk,
              stride_vz, stride_vh, stride_vn, stride_vk,
              stride_oz, stride_oh, stride_om, stride_on,
              Z, H, N_CTX,
              # tl.constexpr = known at compile time, so Triton can size
              # registers and shared memory for the tile.
              BLOCK_M: tl.constexpr, BLOCK_N: tl.constexpr,
              HEAD_DIM: tl.constexpr):
    # program_id(0) selects the query tile; program_id(1) selects
    # the flattened (batch, head) slice.
    start_m = tl.program_id(0)
    off_hz = tl.program_id(1)
    qvk_offset = off_hz * stride_qh

    # tl.arange builds a vector of indices. [:, None] makes it a column,
    # so row and column offsets broadcast into a BLOCK_M x HEAD_DIM tile.
    q = tl.load(Q + qvk_offset + start_m * BLOCK_M * stride_qm
                + tl.arange(0, BLOCK_M)[:, None] * stride_qm
                + tl.arange(0, HEAD_DIM)[None, :] * stride_qk)

    # Running softmax state, one value per query row.
    m_i = tl.full([BLOCK_M], -float("inf"), tl.float32)  # row max
    l_i = tl.zeros([BLOCK_M], tl.float32)                # row denominator
    acc = tl.zeros([BLOCK_M, HEAD_DIM], tl.float32)      # P @ V accumulator

    for start_n in range(0, N_CTX, BLOCK_N):
        # Load one BLOCK_N x HEAD_DIM K tile.
        k = tl.load(K + qvk_offset + start_n * stride_kn
                    + tl.arange(0, BLOCK_N)[:, None] * stride_kn
                    + tl.arange(0, HEAD_DIM)[None, :] * stride_kk)
        # tl.dot is the matrix multiply (tensor cores); tl.trans transposes.
        qk = tl.dot(q, tl.trans(k)) * sm_scale

        # tl.max(qk, 1) reduces along axis 1 (each row); tl.maximum is elementwise.
        m_new = tl.maximum(m_i, tl.max(qk, 1))
        # If the row max grew, rescale the old denominator.
        alpha = tl.exp(m_i - m_new)
        p = tl.exp(qk - m_new[:, None])
        # tl.sum(p, 1) is the new row sum, added to the rescaled old sum.
        l_i = l_i * alpha + tl.sum(p, 1)

        v = tl.load(V + qvk_offset + start_n * stride_vn
                    + tl.arange(0, BLOCK_N)[:, None] * stride_vn
                    + tl.arange(0, HEAD_DIM)[None, :] * stride_vk)
        # p.to(v.dtype) casts probabilities to fp16 for the tensor-core dot.
        acc = acc * alpha[:, None] + tl.dot(p.to(v.dtype), v)
        m_i = m_new

    # Divide once at the end; p stayed unnormalized through the loop.
    acc = acc / l_i[:, None]
    tl.store(O + qvk_offset + start_m * BLOCK_M * stride_om
             + tl.arange(0, BLOCK_M)[:, None] * stride_om
             + tl.arange(0, HEAD_DIM)[None, :] * stride_on, acc)`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/triton-lang/triton/blob/main/python/tutorials/06-fused-attention.py">Triton fused-attention tutorial</a> · <a href="https://github.com/Dao-AILab/flash-attention">Dao-AILab/flash-attention</a></p>',
  },
  {
    title: "Hopper CUTLASS (FA-3)",
    lang: "cuda",
    tag: "v3 · H100 · SM90",
    note:
      "This is a CuTe/CUTLASS-style schedule sketch, not a complete translation unit. __global__ marks a host-launched kernel, __shared__ places a tile in per-CTA shared memory (SMEM), half is fp16, and barrier is an arrive/wait barrier. A TMA descriptor (TmaDescriptor, make_tma_copy) describes an asynchronous bulk copy; copy(tmaK.with(barK), ...) enqueues it. WGMMA is Hopper's warpgroup matrix instruction, and GMMA::ScaleOut says whether to overwrite or accumulate.",
    code: `// Sketch, not a full TU: BQ, BK, D, num_k_tiles, warp_idx,
// and SMEM descriptors come from the enclosing CUTLASS kernel.
// One CTA owns BQ query rows. Warp 0 is the producer (TMA);
// the other warps are consumers (WGMMA + online softmax).
#include <cute/tensor.hpp>
#include <cuda/barrier>

using namespace cute;   // CuTe layout/tensor vocabulary

__global__ void flash_fwd_h100(const half* Q, const half* K,
                               const half* V, half* O) {
  // __shared__ = per-CTA SMEM. alignas(128) keeps TMA/WGMMA aligned.
  __shared__ alignas(128) half sQ[BQ][D];
  __shared__ alignas(128) half sK[BK][D];
  __shared__ alignas(128) half sV[BK][D];
  __shared__ barrier barK, barV;   // mbarrier: arrive/wait for TMA

  // A TMA descriptor describes a multidimensional bulk copy. make_tma_copy
  // builds it for a tensor and a shared-memory layout.
  TmaDescriptor tmaQ = make_tma_copy(SM90_TMA_LOAD{}, Q, ...);
  TmaDescriptor tmaK = make_tma_copy(SM90_TMA_LOAD{}, K, ...);
  TmaDescriptor tmaV = make_tma_copy(SM90_TMA_LOAD{}, V, ...);
  copy(tmaQ, Q + blockIdx.x * BQ * D, sQ);   // enqueue Q tile

  if (warp_idx == 0) {                        // producer warp
    for (int kt = 0; kt < num_k_tiles; ++kt) {
      // .with(barK) attaches the barrier that signals copy completion.
      copy(tmaK.with(barK), K + kt * BK * D, sK);
      copy(tmaV.with(barV), V + kt * BK * D, sV);
    }
  } else {                                    // consumer warpgroups
    // Separate accumulators: s holds BQ x BK scores/weights; o holds BQ x D output.
    float m[BQ], l[BQ], s[BQ][BK], o[BQ][D] = {0};
    for (int r = 0; r < BQ; ++r) { m[r] = -INFINITY; l[r] = 0.f; }

    for (int kt = 0; kt < num_k_tiles; ++kt) {
      barK.wait(0);   // wait for the K tile
      // WGMMA: ScaleOut::Zero overwrites s; ScaleOut::One accumulates into o.
      wgmma(s, sQ, sK, GMMA::ScaleOut::Zero);     // S = Q K^T
      // Update m/l, rescale o by exp(m_old - m_new), and write P into s.
      online_softmax(s, o, m, l);
      barV.wait(0);   // wait for the V tile
      wgmma(o, s, sV, GMMA::ScaleOut::One);       // O_tilde += P V
    }
    // Normalize once at the end: O = O_tilde / l, then store to HBM.
    for (int r = 0; r < BQ; ++r)
      for (int c = 0; c < D; ++c) o[r][c] /= l[r];
    store_tile(O + blockIdx.x * BQ * D, o);
  }
}`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/Dao-AILab/flash-attention/tree/main/hopper">FA-3 Hopper kernels</a> · <a href="https://github.com/NVIDIA/cutlass">CUTLASS</a> · <a href="https://arxiv.org/abs/2407.08608">FlashAttention-3 paper</a></p>',
  },
  {
    title: "Blackwell tcgen05 (FA-4)",
    lang: "cuda",
    tag: "v4 · B200 · SM100",
    note:
      "Blackwell's tcgen05 path moves the accumulator out of registers into Tensor Memory (TMEM). tcgen05_alloc reserves TMEM columns and returns an address; tcgen05_mma issues the 2-SM matrix instruction with UMMA::ScaleOut selecting overwrite vs accumulate; idesc is the instruction descriptor (dtype, shape, transpose); tcgen05_commit and mma_bar order completion; tcgen05_ld/st move the softmax tile between TMEM and registers. elect_one_sync picks one thread for the allocation.",
    code: `// Sketch, not a full TU: BK, D, num_k_tiles, sQ_desc, sK_desc,
// sV_desc, and idesc come from the enclosing SM100 kernel.
// A CTA pair owns 256 Q rows; K/V tiles arrive by TMA.
#include <cuda/barrier>

__global__ void flash_fwd_b200(const half* Q, const half* K,
                               const half* V, half* O) {
  __shared__ alignas(1024) half sQ[256][D];
  __shared__ alignas(1024) half sK[BK][D];
  __shared__ alignas(1024) half sV[BK][D];
  __shared__ uint32_t tmem_addr;      // TMEM base address, in columns
  __shared__ barrier barK, barV, mma_bar;

  // elect_one_sync = one thread in the warp performs the allocation.
  if (elect_one_sync()) tcgen05_alloc(&tmem_addr, 512);

  TmaDescriptor tmaK = make_tma_copy(SM100_TMA_LOAD{}, K, ...);
  TmaDescriptor tmaV = make_tma_copy(SM100_TMA_LOAD{}, V, ...);

  for (int kt = 0; kt < num_k_tiles; ++kt) {
    copy(tmaK.with(barK), K + kt * BK * D, sK);
    copy(tmaV.with(barV), V + kt * BK * D, sV);
    barK.wait(0);

    // tcgen05_mma = Blackwell 2-SM matrix multiply-accumulate.
    // idesc describes operand dtype/shape/transpose; UMMA::ScaleOut::Zero resets.
    tcgen05_mma(tmem_addr + 0, sQ_desc, sK_desc, idesc,
                UMMA::ScaleOut::Zero, mma_bar);
    tcgen05_commit(mma_bar);   // make the MMA visible to the barrier
    mma_bar.wait(0);

    // tcgen05_ld/st copy between TMEM and registers around the softmax.
    tcgen05_ld(tmem_addr + 0, s_reg);       // S tile -> registers
    online_softmax(s_reg, m, l, alpha);     // updates m, l; P in s_reg; alpha = exp(m_old - m_new)
    if (kt > 0) rescale_tmem(tmem_addr + 256, alpha);  // O_tilde *= alpha in TMEM
    tcgen05_st(s_reg, tmem_addr + 0);       // P tile -> TMEM
    barV.wait(0);
    // Zero-init O_tilde on kt == 0; accumulate on subsequent tiles.
    tcgen05_mma(tmem_addr + 256, tmem_addr + 0, sV_desc, idesc,
                kt == 0 ? UMMA::ScaleOut::Zero : UMMA::ScaleOut::One,
                mma_bar);                   // O_tilde += P V
  }
  // Divide O_tilde in TMEM by l once after the loop and write O to HBM.
  normalize_and_store_tmem(tmem_addr + 256, l, O);
}`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/Dao-AILab/flash-attention">Dao-AILab/flash-attention (v4)</a> · <a href="https://docs.nvidia.com/cuda/cuda-c-programming-guide/">CUDA tcgen05 / TMEM guide</a></p>',
  },
  {
    title: "AMD ROCm (CDNA3)",
    lang: "python",
    tag: "MI300 · MFMA",
    note:
      "CDNA3 is AMD's data-center GPU architecture, and MFMA is its matrix instruction. The Triton loop is the same as the NVIDIA card, but the launch knobs differ: matrix_instr_nonkdim=32 selects 32x32 MFMA shapes, waves_per_eu sets a minimum wavefront occupancy target per SIMD/EU for register budgeting, and num_stages pipelines shared-memory (LDS) loads. grid is the number of programs; each owns BLOCK_M query rows.",
    code: `# CDNA3 (MI300): the same online-softmax loop, lowered to MFMA.
# Triton launch knobs select 32x32 MFMA shapes and LDS/occupancy tradeoffs.
@triton.jit
def _attn_fwd_rocm(Q, K, V, O, sm_scale, stride_m, stride_k, N_CTX,
                   BLOCK_M: tl.constexpr, BLOCK_N: tl.constexpr,
                   HEAD_DIM: tl.constexpr):
    # off_m is the first query row owned by this program.
    off_m = tl.program_id(0) * BLOCK_M

    # One running softmax state per query row, in fp32.
    m_i = tl.full([BLOCK_M], -float("inf"), tl.float32)
    l_i = tl.zeros([BLOCK_M], tl.float32)
    acc = tl.zeros([BLOCK_M, HEAD_DIM], tl.float32)

    # tl.arange + [:, None] builds the row indices; [None, :] builds columns.
    q = tl.load(Q + off_m * stride_m
                + tl.arange(0, BLOCK_M)[:, None] * stride_m
                + tl.arange(0, HEAD_DIM)[None, :])

    for start_n in range(0, N_CTX, BLOCK_N):
        k = tl.load(K + start_n * stride_k
                    + tl.arange(0, BLOCK_N)[:, None] * stride_k
                    + tl.arange(0, HEAD_DIM)[None, :])
        # tl.dot lowers to MFMA on CDNA; the math is unchanged.
        qk = tl.dot(q, tl.trans(k)) * sm_scale
        m_new = tl.maximum(m_i, tl.max(qk, 1))
        alpha = tl.exp(m_i - m_new)
        p = tl.exp(qk - m_new[:, None])
        l_i = l_i * alpha + tl.sum(p, 1)

        v = tl.load(V + start_n * stride_k
                    + tl.arange(0, BLOCK_N)[:, None] * stride_k
                    + tl.arange(0, HEAD_DIM)[None, :])
        # Cast p to fp16 so the MFMA operand matches v.
        acc = acc * alpha[:, None] + tl.dot(p.to(tl.float16), v)
        m_i = m_new

    tl.store(O + off_m * stride_m
             + tl.arange(0, BLOCK_M)[:, None] * stride_m
             + tl.arange(0, HEAD_DIM)[None, :], acc / l_i[:, None])

# 1D grid matching single-head program_id(0). waves_per_eu sets a minimum
# wavefront occupancy target per SIMD/EU for register budgeting.
_attn_fwd_rocm[(grid_m,)](..., num_warps=8, num_stages=2,
                          matrix_instr_nonkdim=32, waves_per_eu=1)`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/ROCm/composable_kernel">Composable Kernel</a> · <a href="https://rocm.docs.amd.com/">ROCm docs</a> · <a href="https://github.com/triton-lang/triton">Triton on AMD</a></p>',
  },
  {
    title: "TPU Pallas",
    lang: "python",
    tag: "TPU v5e / v6e",
    note:
      "Pallas is JAX's kernel language for TPU and GPU. pl.pallas_call launches a kernel over a grid; pl.BlockSpec says which slice of each input the program sees and how the block index maps to it. q_ref[...] reads the block and o_ref[...] = ... writes it. jnp is JAX's NumPy-like API; jax.ShapeDtypeStruct declares the output shape and dtype. XLA maps the block to VMEM and the MXU.",
    code: `import functools
import jax
import jax.numpy as jnp
from jax.experimental import pallas as pl
from jax.experimental.pallas import tpu as pltpu

# 2D grid (Q tiles, K/V tiles): XLA streams one (BK, D) K/V block at a time into VMEM.
def flash_kernel(q_ref, k_ref, v_ref, o_ref, m_ref, l_ref, acc_ref, *, num_k: int):
    j = pl.program_id(1)
    bq, d = q_ref.shape
    q = q_ref[...].astype(jnp.float32)
    k = k_ref[...].astype(jnp.float32)
    v = v_ref[...].astype(jnp.float32)

    # Carry running softmax state in VMEM scratch refs across K/V tiles.
    m = jnp.where(j == 0, jnp.full((bq,), -jnp.inf, jnp.float32), m_ref[...])
    l = jnp.where(j == 0, jnp.zeros((bq,), jnp.float32), l_ref[...])
    acc = jnp.where(j == 0, jnp.zeros((bq, d), jnp.float32), acc_ref[...])

    # jnp.dot lowers to the MXU; online softmax runs on the vector unit.
    s = jnp.dot(q, k.T) * (1.0 / jnp.sqrt(d))
    m_new = jnp.maximum(m, jnp.max(s, axis=1))
    alpha = jnp.exp(m - m_new)
    p = jnp.exp(s - m_new[:, None])
    l_new = l * alpha + jnp.sum(p, axis=1)
    acc_new = acc * alpha[:, None] + jnp.dot(p.astype(v.dtype), v)

    m_ref[...] = m_new
    l_ref[...] = l_new
    acc_ref[...] = acc_new

    # Divide once after the last K/V tile and write the output block back to HBM.
    @pl.when(j == num_k - 1)
    def _epilogue():
        o_ref[...] = (acc_new / l_new[:, None]).astype(o_ref.dtype)

def flash_attention(q, k, v, BQ=128, BK=128):
    num_q, num_k, d = q.shape[0] // BQ, k.shape[0] // BK, q.shape[-1]
    return pl.pallas_call(
        functools.partial(flash_kernel, num_k=num_k),
        grid=(num_q, num_k),
        in_specs=[
            pl.BlockSpec((BQ, d), lambda i, j: (i, 0)),
            pl.BlockSpec((BK, d), lambda i, j: (j, 0)),
            pl.BlockSpec((BK, d), lambda i, j: (j, 0)),
        ],
        out_specs=pl.BlockSpec((BQ, d), lambda i, j: (i, 0)),
        out_shape=jax.ShapeDtypeStruct((q.shape[0], d), q.dtype),
        scratch_shapes=[
            pltpu.VMEM((BQ,), jnp.float32),
            pltpu.VMEM((BQ,), jnp.float32),
            pltpu.VMEM((BQ, d), jnp.float32),
        ],
    )(q, k, v)`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/jax-ml/jax/tree/main/jax/experimental/pallas/ops/tpu/attention">Pallas TPU attention</a> · <a href="https://jax.readthedocs.io/en/latest/pallas/index.html">Pallas docs</a> · <a href="https://arxiv.org/abs/2308.14089">Pallas paper</a></p>',
  },
  {
    title: "FP8 variant",
    lang: "python",
    tag: "Hopper / Blackwell",
    note:
      "FP8 is a storage and matmul format, not a softmax format. tl.float8e4nv is the E4M3 variant (4 exponent bits, 3 mantissa bits). per_tile_quant is a stand-in for a quantization helper that returns the FP8 tile plus a scale; the scales are applied after the dot. m, l, and acc stay in fp32 because exponentiation and accumulation lose too much precision in FP8.",
    code: `# FP8 on Hopper/Blackwell: quantize operands per tile, accumulate in fp32.
# The softmax state stays fp32; only the matmul operands are low precision.
# per_tile_quant is a helper: it returns (fp8_tile, scale) for each tile.
q8, q_scale = per_tile_quant(q, axis=-1, dtype=tl.float8e4nv)
k8, k_scale = per_tile_quant(k, axis=-1, dtype=tl.float8e4nv)
# Quantize V along axis=0 (per head-dim column) so v_scale factors out of P @ V.
v8, v_scale = per_tile_quant(v, axis=0, dtype=tl.float8e4nv)

# The dot sees fp8 operands; the per-tile scales are applied afterwards.
s = tl.dot(q8, tl.trans(k8)) * (q_scale[:, None] * k_scale[None, :]) * sm_scale
m_new = tl.maximum(m_i, tl.max(s, 1))
p = tl.exp(s - m_new[:, None])
l_i = l_i * tl.exp(m_i - m_new) + tl.sum(p, 1)
# Cast p down for the P @ V dot, then undo per-column v_scale in fp32.
acc = acc * tl.exp(m_i - m_new)[:, None] + tl.dot(p.to(tl.float8e4nv), v8) * v_scale[None, :]
m_i = m_new`,
    refs:
      '<p class="ill-refs"><a href="https://arxiv.org/abs/2407.08608">FlashAttention-3</a> · <a href="https://github.com/Dao-AILab/flash-attention">FP8 kernels</a> · <a href="https://docs.nvidia.com/deeplearning/transformer-engine/">Transformer Engine</a></p>',
  },
];

function attr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;");
}

function buildKernelProse(): string[] {
  const intro =
    '<p>The equation is fixed; the kernel is a schedule. Each release moves the same online-softmax loop onto a different memory path and matrix unit. The snippets are representative sketches, not drop-in code — the links point at the production kernels.</p>' +
    '<p class="kernel-note"><strong>Reading guide.</strong> B/H/N/D mean batch, heads, sequence length, and head dimension. BQ/BK and BLOCK_M/BLOCK_N are tile sizes. HBM is global memory; SMEM/LDS is per-SM shared memory; TMEM is Blackwell tensor memory; VMEM is TPU on-chip vector memory. MMA, WGMMA, tcgen05, MFMA, and MXU are matrix instructions or units. Strides are in elements, not bytes.</p>';
  const table =
    '<div class="kernel-table-wrap"><table class="kernel-table">' +
    '<thead><tr><th>Release</th><th>Year</th><th>Hardware</th><th>Schedule change</th></tr></thead><tbody>' +
    '<tr><td>v1</td><td>2022</td><td>A100 · SM80</td><td>IO-aware tiling; keep S/P on chip in forward and recompute in backward.</td></tr>' +
    '<tr><td>v2</td><td>2023</td><td>A100 / H100</td><td>Better work partitioning; fewer non-matmul FLOPs; causal fast path.</td></tr>' +
    '<tr><td>v3</td><td>2024</td><td>H100 · SM90</td><td>Warp specialization, TMA, WGMMA, FP8.</td></tr>' +
    '<tr><td>v4</td><td>2025</td><td>B200 · SM100</td><td>tcgen05 MMA, Tensor Memory, 2-SM cooperation.</td></tr>' +
    '</tbody></table></div>' +
    '<p class="kernel-note">Upstream versions are FlashAttention releases. Triton, ROCm, and Pallas are ports of the same algorithm to other toolchains.</p>';
  const blocks = KERNEL_CODE.map((sample) => {
    return (
      '<h3 class="kernel-h">' + escapeHtml(sample.title) + '</h3>' +
      '<p class="kernel-note">' + escapeHtml(sample.note) + '</p>' +
      '<pre data-lang="' + sample.lang + '" data-title="' + attr(sample.title) + '" data-tag="' + attr(sample.tag) + '"><code>' +
      escapeHtml(sample.code.trim()) +
      '</code></pre>' +
      sample.refs
    );
  });
  const more =
    '<p class="ill-refs"><strong>More:</strong> <a href="https://github.com/Dao-AILab/flash-attention">Dao-AILab/flash-attention</a> · <a href="https://github.com/NVIDIA/cutlass">CUTLASS</a> · <a href="https://github.com/triton-lang/triton">Triton</a> · <a href="https://github.com/jax-ml/jax/tree/main/jax/experimental/pallas">Pallas</a> · <a href="https://arxiv.org/abs/2205.14135">FlashAttention</a> · <a href="https://arxiv.org/abs/2307.08691">FlashAttention-2</a> · <a href="https://arxiv.org/abs/2407.08608">FlashAttention-3</a></p>';
  return [intro, table, ...blocks, more];
}

const SECS: Sec[] = [
  {
    id: "memory",
    title: "Hardware preliminary",
    blurb:
      "The CPU orchestrates; GPU programs stage tiles explicitly through SMEM and rely on caches; TPU programs hand tiles to the compiler, which schedules VMEM and the MXU. Unified memory removes explicit copies, but not HBM bandwidth.",
    h: 590,
  },
  {
    id: "definition",
    title: "Attention as softmax(QK^T / √d)V",
    blurb:
      "Take one query Q, pair it with every key K and get those logits, then turn them into weights with a softmax, then pair each weight with its value V and sum.",
    h: 516,
  },
  {
    id: "naive",
    title: "Naive implementation",
    blurb:
      "If implemented as above, a sequence of kernels will be launched and the N×N score and probability matrices will be materialized in HBM. The trace shows CPU launches, HBM reads/writes, compute-active time, and the memory and communication traffic bill.",
    h: 504,
  },
  {
    id: "fused",
    title: "Fused attention: one kernel, no intermediates",
    blurb:
      "The same workload through PyTorch's fused SDPA. One kernel reads Q/K/V and writes O; S and P never exist as whole tensors. This is the memory-efficient SM75 path, not exactly FlashAttention, but very close.",
    h: 454,
  },
  {
    id: "tiling",
    title: "FlashAttention: better scale up KV with online-softmax update",
    blurb:
      "Q meets the new K to form a logit s. That logit updates the running maximum m and running denominator ℓ, and produces the unnormalized weight p = exp(s − m). Next, the old accumulator Õ is rescaled by exp(m_old − m_new) and p·V is added; dividing by ℓ once after all K/V tiles produces O. Everything stays on chip in one kernel.",
    h: 696,
  },
  {
    id: "kernels",
    title: "Kernel implementations: versions and hardware variants",
    blurb:
      "v1 through v4 keep the same online-softmax math and move it across memory hierarchies and matrix units. Below: a representative kernel for each path, from the PyTorch dispatch to Triton, CUTLASS on Hopper, tcgen05 on Blackwell, ROCm, Pallas on TPU, and the FP8 variant.",
    h: 168,
    prose: buildKernelProse(),
  },
];

/* ---------------------------------- scene --------------------------------- */

const flash: SceneFactory = (host) => {
  let dead = false;

  // §1: Hardware preliminary
  let arch: "gpu" | "tpu" = "gpu";
  let archTween = 1;
  let memAmbient = 0;

  // §2: Attention by definition
  let attnStep = 1;
  let attnPlaying = false;
  let attnSingle = false;
  let activeQ = 0;
  let attnPhase = 0;
  let osDone = [false, false, false, false];

  // §3: Naive trace
  let naiveStep = 0;
  let naiveFromMs = 0;
  let naiveToMs = 0;
  let naiveTween = 1;
  let naivePlaying = false;
  let naiveDwell = 0;

  // §4: Fused trace ambient on-chip tile pulse
  let fusedAmbient = 0;

  // §5: FlashAttention online-softmax update
  let tileStep = 0;
  let tilePlaying = false;
  let tileSingle = false;
  let tileQ = 0;
  let tilePhase = 0;
  let tileDone = [false, false, false, false];

  // §6: Kernels ambient evolution bead
  let kernelAmbient = 0;

  // Current draw context
  let currentControls: SvgControls | null = null;
  let currentSecIdx = 0;
  const mid = (suffix: "a" | "t" | "d" | "g" | "w" | "p" | "b"): string =>
    "url(#fa-s" + currentSecIdx + "-arw-" + suffix + ")";
  const cardFill = (): string => "url(#fa-s" + currentSecIdx + "-card)";
  const glowUrl = (): string => "url(#fa-s" + currentSecIdx + "-glow)";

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
    const isStatic = sec.id === "fused" || sec.id === "kernels";
    const svg = s("svg", {
      viewBox: "0 0 " + VB_W + " " + sec.h,
      role: isStatic ? "img" : "group",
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
      proseEl.innerHTML = sec.prose
        .map((p) => (p.trim().startsWith("<") ? p : "<p>" + p + "</p>"))
        .join("");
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

  function naiveStepMs(step: number): number {
    return step <= 0 ? 0 : NAIVE_TRACE.steps[step - 1].gpu[1];
  }

  function sectionNeedsFrame(idx: number): boolean {
    switch (idx) {
      case 0:
        return archTween < 1 || !prefersReducedMotion();
      case 1:
        return attnPlaying;
      case 2:
        return naivePlaying || naiveTween < 1;
      case 3:
        return !prefersReducedMotion();
      case 4:
        return tilePlaying;
      case 5:
        return !prefersReducedMotion();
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

    // §1: Hardware preliminary crossfade + calm ambient HBM/on-chip beads
    if (archTween < 1) {
      archTween = isVisible(0) ? Math.min(1, archTween + dt / MOTION.seconds(0.42)) : 1;
      dirty.push(0);
    }
    if (isVisible(0) && !prefersReducedMotion()) {
      memAmbient = (memAmbient + dt / 2.8) % 1;
      if (!dirty.includes(0)) dirty.push(0);
    }

    // §2: Attention by definition
    if (isVisible(1) && attnPlaying) {
      const duration = MOTION.seconds(attnStep === 1 ? 1.15 : attnStep === 2 ? 1.25 : 1.35);
      attnPhase += dt / duration;
      if (attnPhase >= 1) {
        if (attnSingle) {
          attnPhase = 1;
          if (attnStep === 3) osDone[activeQ] = true;
          attnSingle = false;
          attnPlaying = false;
        } else if (attnStep < 3) {
          attnStep += 1;
          attnPhase = 0;
        } else {
          osDone[activeQ] = true;
          activeQ = (activeQ + 1) % 4;
          attnStep = 1;
          attnPhase = 0;
        }
      }
      dirty.push(1);
    }

    // §3: Naive trace playhead sweep + calm dwell
    if (naiveTween < 1 || (isVisible(2) && naivePlaying)) {
      if (!isVisible(2)) {
        naiveTween = 1;
        naiveFromMs = naiveToMs;
        dirty.push(2);
      } else {
        if (naiveTween < 1) {
          naiveTween = Math.min(1, naiveTween + dt / MOTION.seconds(0.75));
          if (naiveTween >= 1) naiveFromMs = naiveToMs;
        } else if (naivePlaying) {
          naiveDwell += dt;
          if (naiveDwell >= MOTION.seconds(0.38)) {
            naiveDwell = 0;
            if (naiveStep < 4) {
              naiveFromMs = naiveStepMs(naiveStep);
              naiveStep += 1;
              naiveToMs = naiveStepMs(naiveStep);
              naiveTween = 0;
            } else {
              naivePlaying = false;
            }
          }
        }
        dirty.push(2);
      }
    }

    // §4: Fused trace ambient on-chip tiling pulse
    if (isVisible(3) && !prefersReducedMotion()) {
      fusedAmbient = (fusedAmbient + dt / 3.4) % 1;
      dirty.push(3);
    }

    // §5: FlashAttention online-softmax update
    if (isVisible(4) && tilePlaying) {
      const dur = MOTION.seconds(tileStep === 1 ? 1.15 : tileStep === 2 ? 1.3 : 1.45);
      tilePhase = Math.min(1, tilePhase + dt / dur);
      if (tilePhase >= 1) {
        tilePhase = 1;
        if (tileStep >= 3) tileDone[tileQ] = true;
        if (tileSingle) {
          tileSingle = false;
          tilePlaying = false;
        } else if (tileStep < 3) {
          tileStep += 1;
          tilePhase = 0;
        } else {
          tileDone[tileQ] = true;
          if (tileQ < 3) {
            tileQ += 1;
            tileStep = 1;
            tilePhase = 0;
          } else {
            tilePlaying = false;
          }
        }
      }
      dirty.push(4);
    }

    // §6: Kernels ambient evolution bead
    if (isVisible(5) && !prefersReducedMotion()) {
      kernelAmbient = (kernelAmbient + dt / 4.2) % 1;
      dirty.push(5);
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

  /* --------------------------- shared draw helpers -------------------------- */

  function svgBtn(
    _art: SVGElement,
    x: number,
    y: number,
    w: number,
    label: string,
    onClick: () => void,
    on = true,
    opts?: SvgButtonOpts,
  ): void {
    currentControls?.button(x, y, w, label, onClick, on, opts);
  }

  function panelCard(
    art: SVGElement,
    x: number,
    y: number,
    w: number,
    h: number,
    label: string,
    color: string,
    o: { stroke?: string; strokeOpacity?: number; strokeWidth?: number; labelX?: number } = {},
  ): void {
    art.appendChild(
      s("rect", {
        x,
        y,
        width: w,
        height: h,
        rx: 10,
        fill: cardFill(),
        stroke: o.stroke ?? C.line,
        "stroke-opacity": o.strokeOpacity ?? 1,
        "stroke-width": o.strokeWidth ?? 1,
      }),
    );
    if (label) {
      addTxt(art, o.labelX ?? x + 14, y + 19, label, { size: 10, weight: 600, fill: color });
    }
  }

  function stagePill(
    art: SVGElement,
    x: number,
    y: number,
    w: number,
    label: string,
    active: boolean,
    done: boolean,
    color: string,
  ): void {
    art.appendChild(
      s("rect", {
        x,
        y,
        width: w,
        height: 22,
        rx: 11,
        fill: active ? color : done ? color : C.panel2,
        "fill-opacity": active ? 0.2 : done ? 0.08 : 0.6,
        stroke: active ? color : done ? color : C.line,
        "stroke-opacity": active ? 0.9 : done ? 0.35 : 0.8,
        "stroke-width": active ? 1.3 : 1,
      }),
    );
    addTxt(art, x + w / 2, y + 14.5, label, {
      anchor: "middle",
      size: 8.5,
      weight: active ? 700 : 500,
      fill: active ? C.fg : done ? color : C.dim,
      mono: true,
    });
  }

  /* ------------------------------ section 1 ------------------------------ */

  function selectArch(next: "gpu" | "tpu"): void {
    if (arch === next) return;
    arch = next;
    archTween = 0;
    renderSection(0);
    ensureLoop();
  }

  function drawMemory(art: SVGGElement): void {
    const gpuOn = arch === "gpu";
    const tpuOn = arch === "tpu";
    const e = easeOutCubic(archTween);
    const gpuMix = gpuOn ? e : 1 - e;
    const tpuMix = 1 - gpuMix;
    const reduced = prefersReducedMotion();

    // Host control plane.
    panelCard(art, 20, 12, 680, 56, "CPU host", C.fg);
    addTxt(art, 686, 31, "control plane", { size: 8.5, fill: C.dim, anchor: "end" });
    addTxt(art, 34, 52, "launches kernels · schedules DMA · owns page tables / coherence", { size: 9, fill: C.dim });

    // Host -> Accelerator links.
    quadPath(
      art,
      { x: 185, y: 68 },
      { x: 185, y: 84 },
      { x: 185, y: 98 },
      {
        stroke: gpuMix > 0.5 ? C.accent : C.dim,
        opacity: lerp(0.35, 0.85, gpuMix),
        width: lerp(1.1, 1.5, gpuMix),
        markerEnd: gpuMix > 0.5 ? mid("a") : mid("d"),
      },
    );
    quadPath(
      art,
      { x: 535, y: 68 },
      { x: 535, y: 84 },
      { x: 535, y: 98 },
      {
        stroke: tpuMix > 0.5 ? C.purple : C.dim,
        opacity: lerp(0.35, 0.85, tpuMix),
        width: lerp(1.1, 1.5, tpuMix),
        markerEnd: tpuMix > 0.5 ? mid("p") : mid("d"),
      },
    );
    addTxt(art, 195, 87, "launch / DMA", { size: 8.5, fill: gpuMix > 0.5 ? C.fg : C.dim, opacity: lerp(0.55, 1, gpuMix) });
    addTxt(art, 545, 87, "launch / DMA", { size: 8.5, fill: tpuMix > 0.5 ? C.fg : C.dim, opacity: lerp(0.55, 1, tpuMix) });

    const tierBox = (
      x: number,
      y: number,
      w: number,
      h: number,
      title: string,
      sub: string,
      tag: string,
      color: string,
      mix: number,
    ): void => {
      art.appendChild(
        s("rect", {
          x,
          y,
          width: w,
          height: h,
          rx: 7,
          fill: C.panel2,
          "fill-opacity": lerp(0.4, 0.82, mix),
          stroke: color,
          "stroke-opacity": lerp(0.22, 0.72, mix),
          "stroke-width": lerp(1, 1.25, mix),
        }),
      );
      if (mix > 0.05) {
        art.appendChild(
          s("rect", {
            x,
            y,
            width: w,
            height: h,
            rx: 7,
            fill: color,
            "fill-opacity": 0.06 * mix,
          }),
        );
      }
      addTxt(art, x + 12, y + 16, title, {
        size: 10,
        weight: 700,
        fill: mix > 0.45 ? color : C.dim,
        opacity: lerp(0.6, 1, mix),
      });
      if (tag) {
        addTxt(art, x + w - 12, y + 16, tag, { size: 8.2, fill: C.dim, anchor: "end", opacity: lerp(0.45, 0.9, mix) });
      }
      addTxt(art, x + 12, y + h - 7, sub, {
        size: 8.5,
        fill: mix > 0.45 ? C.fg : C.dim,
        mono: true,
        opacity: lerp(0.5, 0.9, mix),
      });
    };

    const bidirLink = (
      xDown: number,
      xUp: number,
      yTop: number,
      yBot: number,
      color: string,
      mKey: "a" | "p" | "t",
      label: string,
      mix: number,
      phaseOffset: number,
    ): void => {
      const active = mix > 0.35;
      const stroke = active ? color : C.dim;
      const mUrl = active ? mid(mKey) : mid("d");
      const tDown = !reduced && active ? (memAmbient + phaseOffset) % 1 : undefined;
      const tUp = !reduced && active ? (memAmbient + phaseOffset + 0.5) % 1 : undefined;
      quadPath(
        art,
        { x: xDown, y: yTop },
        { x: xDown, y: (yTop + yBot) / 2 },
        { x: xDown, y: yBot },
        { stroke, width: lerp(1, 1.4, mix), opacity: lerp(0.28, 0.85, mix), markerEnd: mUrl, beadT: tDown, beadR: 2.6 },
      );
      quadPath(
        art,
        { x: xUp, y: yBot },
        { x: xUp, y: (yTop + yBot) / 2 },
        { x: xUp, y: yTop },
        { stroke, width: lerp(1, 1.4, mix), opacity: lerp(0.28, 0.85, mix), markerEnd: mUrl, beadT: tUp, beadR: 2.6 },
      );
      addTxt(art, xUp + 12, (yTop + yBot) / 2 + 3, label, {
        size: 8.2,
        fill: active ? color : C.dim,
        mono: true,
        opacity: lerp(0.45, 0.95, mix),
      });
    };

    // GPU hierarchy card.
    panelCard(art, 20, 102, 330, 244, "", C.accent, {
      stroke: C.accent,
      strokeOpacity: lerp(0.2, 0.72, gpuMix),
      strokeWidth: lerp(1, 1.5, gpuMix),
    });
    if (gpuMix > 0.04) {
      art.appendChild(
        s("rect", { x: 30, y: 102, width: 310, height: 2.5, rx: 1.25, fill: C.accent, "fill-opacity": 0.85 * gpuMix }),
      );
    }
    addTxt(art, 34, 124, "GPU · H100-class", {
      size: 11.5,
      weight: 700,
      fill: gpuMix > 0.45 ? C.accent : C.dim,
      opacity: lerp(0.6, 1, gpuMix),
    });
    addTxt(art, 336, 123, gpuOn ? "selected" : "compare", {
      size: 8.5,
      fill: gpuOn ? C.accent : C.dim,
      anchor: "end",
      mono: true,
    });
    tierBox(36, 136, 298, 42, "HBM3", "80 GB · 3.35 TB/s", "off-chip", C.accent, gpuMix);
    bidirLink(172, 198, 178, 198, C.accent, "a", "3.35 TB/s", gpuMix, 0);
    tierBox(78, 198, 214, 38, "L2 cache", "50 MB · shared by SMs", "", C.teal, gpuMix);
    bidirLink(172, 198, 236, 256, C.teal, "t", "on-chip", gpuMix, 0.25);

    art.appendChild(
      s("rect", {
        x: 36,
        y: 256,
        width: 298,
        height: 78,
        rx: 8,
        fill: C.panel2,
        "fill-opacity": lerp(0.35, 0.78, gpuMix),
        stroke: C.accent,
        "stroke-opacity": lerp(0.2, 0.65, gpuMix),
      }),
    );
    addTxt(art, 48, 274, "SM · streaming multiprocessor", { size: 9.5, weight: 700, fill: gpuMix > 0.45 ? C.fg : C.dim });
    addTxt(art, 48, 291, "SMEM 228 KB · tensor cores", { size: 8.5, fill: gpuMix > 0.45 ? C.accent : C.dim, mono: true });
    addTxt(art, 48, 308, "explicit tiling through SMEM", { size: 8.5, fill: gpuMix > 0.45 ? C.fg : C.dim, opacity: lerp(0.55, 1, gpuMix) });
    addTxt(art, 48, 324, "caches help; tiling decides", { size: 8.5, fill: gpuMix > 0.45 ? C.warn : C.dim });

    // TPU hierarchy card.
    panelCard(art, 370, 102, 330, 244, "", C.purple, {
      stroke: C.purple,
      strokeOpacity: lerp(0.2, 0.72, tpuMix),
      strokeWidth: lerp(1, 1.5, tpuMix),
    });
    if (tpuMix > 0.04) {
      art.appendChild(
        s("rect", { x: 380, y: 102, width: 310, height: 2.5, rx: 1.25, fill: C.purple, "fill-opacity": 0.85 * tpuMix }),
      );
    }
    addTxt(art, 384, 124, "TPU · v5p-class", {
      size: 11.5,
      weight: 700,
      fill: tpuMix > 0.45 ? C.purple : C.dim,
      opacity: lerp(0.6, 1, tpuMix),
    });
    addTxt(art, 686, 123, tpuOn ? "selected" : "compare", {
      size: 8.5,
      fill: tpuOn ? C.purple : C.dim,
      anchor: "end",
      mono: true,
    });
    tierBox(386, 136, 298, 42, "HBM", "95 GB · 2.76 TB/s", "off-chip", C.purple, tpuMix);
    bidirLink(522, 548, 178, 198, C.purple, "p", "2.76 TB/s", tpuMix, 0);
    tierBox(428, 198, 214, 38, "VMEM", "compiler-managed SRAM", "", C.teal, tpuMix);
    bidirLink(522, 548, 236, 256, C.teal, "t", "on-chip", tpuMix, 0.25);

    art.appendChild(
      s("rect", {
        x: 386,
        y: 256,
        width: 298,
        height: 78,
        rx: 8,
        fill: C.panel2,
        "fill-opacity": lerp(0.35, 0.78, tpuMix),
        stroke: C.purple,
        "stroke-opacity": lerp(0.2, 0.65, tpuMix),
      }),
    );
    addTxt(art, 398, 274, "MXU + vector unit", { size: 9.5, weight: 700, fill: tpuMix > 0.45 ? C.fg : C.dim });
    addTxt(art, 398, 291, "systolic array · vector softmax", { size: 8.5, fill: tpuMix > 0.45 ? C.purple : C.dim, mono: true });
    addTxt(art, 398, 308, "compiler-scheduled DMA", { size: 8.5, fill: tpuMix > 0.45 ? C.fg : C.dim, opacity: lerp(0.55, 1, tpuMix) });
    addTxt(art, 398, 324, "block shapes, not caches", { size: 8.5, fill: tpuMix > 0.45 ? C.warn : C.dim });

    // Bandwidth ladder: transfer bandwidth, not compute throughput.
    panelCard(art, 20, 358, 680, 96, "bandwidth ladder · H100-class · approximate", C.teal, {
      stroke: C.teal,
      strokeOpacity: 0.42,
    });
    addTxt(art, 686, 377, "TB/s transfer · compute FLOP/s is separate", { size: 8.2, fill: C.dim, anchor: "end" });
    const bwRows = [
      { label: "HBM", value: "3.35 TB/s", frac: 3.35 / 30, color: C.accent },
      { label: "L2 / on-chip path", value: "~10 TB/s", frac: 10 / 30, color: C.teal },
      { label: "SMEM → RF", value: "~30 TB/s agg.", frac: 1, color: C.ok },
    ];
    bwRows.forEach((row, i) => {
      const y = 390 + i * 19;
      addTxt(art, 34, y + 8, row.label, { size: 8.5, fill: C.dim });
      art.appendChild(s("rect", { x: 162, y, width: 390, height: 9, rx: 4.5, fill: C.panel2, stroke: C.line }));
      art.appendChild(
        s("rect", {
          x: 162,
          y,
          width: Math.max(4, 390 * row.frac),
          height: 9,
          rx: 4.5,
          fill: row.color,
          "fill-opacity": lerp(0.62, 0.9, gpuMix),
        }),
      );
      addTxt(art, 566, y + 8, row.value, { size: 8.5, fill: row.color, mono: true });
    });

    // Unified memory card.
    panelCard(art, 20, 466, 680, 68, "Unified memory · the case", C.teal, { stroke: C.teal, strokeOpacity: 0.42 });
    addTxt(art, 34, 502, "CPU and accelerator share one address space; no explicit H2D / D2H copies.", { size: 9, fill: C.fg });
    addTxt(art, 34, 520, "Still HBM-bound — coherence and capacity are the trade-offs.", { size: 9, fill: C.warn });

    // Controls.
    svgBtn(art, 20, 548, 90, gpuOn ? "✓ GPU" : "GPU", () => { selectArch("gpu"); }, true, { pressed: gpuOn });
    svgBtn(art, 118, 548, 90, tpuOn ? "✓ TPU" : "TPU", () => { selectArch("tpu"); }, true, { pressed: tpuOn });
    addTxt(art, 222, 565, "toggle target: architectures and scheduling differ", { size: 8.8, fill: C.dim });
  }

  /* ------------------------------ section 2 ------------------------------ */

  function stopAttn(): void {
    attnPlaying = false;
    attnSingle = false;
  }

  function startAttn(single: boolean): void {
    attnPlaying = true;
    attnSingle = single;
    renderSection(1);
    ensureLoop();
  }

  function stepAttn(): void {
    stopAttn();
    if (attnPhase > 0) {
      if (attnStep < 3) {
        attnStep += 1;
      } else {
        osDone[activeQ] = true;
        activeQ = (activeQ + 1) % 4;
        attnStep = 1;
      }
      attnPhase = 0;
    }
    startAttn(true);
  }

  function toggleAttn(): void {
    if (attnPlaying) {
      stopAttn();
      renderSection(1);
      return;
    }
    if (attnPhase >= 1) {
      if (attnStep < 3) {
        attnStep += 1;
      } else {
        osDone[activeQ] = true;
        activeQ = (activeQ + 1) % 4;
        attnStep = 1;
      }
      attnPhase = 0;
    }
    startAttn(false);
  }

  function resetAttn(): void {
    stopAttn();
    activeQ = 0;
    attnStep = 1;
    attnPhase = 0;
    osDone = [false, false, false, false];
    renderSection(1);
  }

  function drawDefinition(art: SVGGElement): void {
    const phase = clamp01(attnPhase);
    const logits = DEF_LOGITS[activeQ];
    const weights = DEF_WEIGHTS[activeQ];
    const qys = [92, 152, 212, 272];
    const qCy = qys[activeQ] + 19;
    const cols = [198, 306, 414, 522];
    const kY = 88;
    const sY = 152;
    const hubY = 216;
    const wY = 266;
    const vY = 330;

    // Header + stage progress pills.
    addTxt(art, 20, 22, "one Q  →  every K  →  softmax  →  every V  →  one O", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 38, "the outer loop steps over Q; the inner loop pairs it with every K and V", { size: 8.5, fill: C.dim });
    stagePill(art, 396, 12, 96, "1  Q·K/√d", attnStep === 1, attnStep > 1, C.warn);
    stagePill(art, 498, 12, 96, "2  exp & Σ", attnStep === 2, attnStep > 2, C.teal);
    stagePill(art, 600, 12, 100, "3  w·V → O", attnStep === 3, false, C.purple);

    // Left Q column card.
    panelCard(art, 20, 56, 96, 338, "Q loop", C.accent);
    qys.forEach((y, i) => {
      const isActive = i === activeQ;
      if (isActive) {
        art.appendChild(
          s("rect", {
            x: 31,
            y: y - 3,
            width: 74,
            height: 44,
            rx: 9,
            fill: "none",
            stroke: C.accent,
            "stroke-width": 1.4,
            "stroke-opacity": 0.55,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: 34,
          y,
          width: 68,
          height: 38,
          rx: 7,
          fill: isActive ? C.accent : C.panel2,
          "fill-opacity": isActive ? 0.2 : 0.58,
          stroke: isActive ? C.accent : C.line,
          "stroke-width": isActive ? 1.5 : 1,
        }),
      );
      tex(art, 68, y + 23, "Q_" + i, {
        size: 11.5,
        align: "center",
        weight: 700,
        color: isActive ? C.fg : C.dim,
      });
    });
    addTxt(art, 68, 376, "one Q at a time", { size: 8.5, fill: C.dim, anchor: "middle" });

    // Central compute stage card.
    panelCard(art, 132, 56, 456, 338, "inner loop over K / V", C.dim);
    addTxt(art, 574, 75, "active: Q" + activeQ, { size: 8.5, fill: C.accent, anchor: "end", mono: true });

    // Right O column card.
    panelCard(art, 604, 56, 96, 338, "O output", C.purple);
    qys.forEach((y, i) => {
      const isActive = i === activeQ;
      const done = osDone[i];
      const oArrive = isActive && attnStep === 3 ? segmentEase(phase, 0.72, 1.0) : 0;
      const lit = done || oArrive > 0.05;
      if (isActive && oArrive > 0.1) {
        art.appendChild(
          s("rect", {
            x: 615,
            y: y - 3,
            width: 74,
            height: 44,
            rx: 9,
            fill: "none",
            stroke: C.purple,
            "stroke-width": 1.5,
            "stroke-opacity": 0.65 * oArrive,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: 618,
          y,
          width: 68,
          height: 38,
          rx: 7,
          fill: lit ? C.purple : C.panel2,
          "fill-opacity": done ? 0.24 : lit ? 0.1 + 0.16 * oArrive : 0.58,
          stroke: lit ? C.purple : isActive ? C.purple : C.line,
          "stroke-opacity": lit ? 0.9 : isActive ? 0.45 : 0.8,
          "stroke-width": isActive ? 1.4 : 1,
        }),
      );
      tex(art, 652, y + 23, done ? "O_" + i + " ✓" : "O_" + i, {
        size: 11,
        align: "center",
        weight: 700,
        color: lit ? C.fg : C.dim,
      });
    });
    addTxt(art, 652, 376, "one O per Q", { size: 8.5, fill: C.dim, anchor: "middle" });

    // Draw connectors & per-column K, logits, softmax hub, weights, V.
    const logitsReady = attnStep > 1 || (attnStep === 1 && phase > 0.55);
    const weightsReveal = attnStep > 2 ? 1 : attnStep === 2 ? segmentEase(phase, 0.46, 0.96) : 0;

    cols.forEach((cx, j) => {
      // K_j box.
      const kActive = attnStep === 1;
      art.appendChild(
        s("rect", {
          x: cx - 36,
          y: kY,
          width: 72,
          height: 30,
          rx: 7,
          fill: kActive ? C.ok : C.panel2,
          "fill-opacity": kActive ? 0.16 : 0.55,
          stroke: kActive ? C.ok : C.line,
          "stroke-opacity": kActive ? 0.85 : 0.7,
        }),
      );
      tex(art, cx, kY + 19, "K_" + j, { size: 11, align: "center", weight: 700, color: kActive ? C.fg : C.dim });

      // Step 1 guide & active flows: Q_i -> s_j and K_j -> s_j.
      const sFlowT = attnStep === 1 && phase > 0 ? segmentEase(phase, j * 0.05, 0.62 + j * 0.05) : 0;
      const showStep1Guides = attnStep === 1;
      if (showStep1Guides) {
        cubicPath(
          art,
          { x: 102, y: qCy },
          { x: 130, y: qCy },
          { x: cx - 32, y: sY + 12 },
          { x: cx - 38, y: sY + 14 },
          {
            stroke: C.accent,
            width: phase > 0 ? 1.35 : 1,
            opacity: phase > 0 ? 0.55 : 0.22,
            dash: phase > 0 ? undefined : "3 3",
            beadT: phase > 0 ? sFlowT : undefined,
            beadR: 2.8,
          },
        );
        quadPath(
          art,
          { x: cx, y: kY + 30 },
          { x: cx, y: (kY + 30 + sY) / 2 },
          { x: cx, y: sY - 2 },
          {
            stroke: C.ok,
            width: phase > 0 ? 1.4 : 1,
            opacity: phase > 0 ? 0.65 : 0.28,
            dash: phase > 0 ? undefined : "3 3",
            markerEnd: phase > 0 ? mid("g") : mid("d"),
            beadT: phase > 0 ? sFlowT : undefined,
            beadR: 2.7,
          },
        );
      }

      // Logit chip s_j.
      const sPop = attnStep > 1 ? 1 : attnStep === 1 ? segmentEase(phase, 0.52 + j * 0.05, 0.82 + j * 0.05) : 0;
      const sLit = logitsReady && sPop > 0.05;
      art.appendChild(
        s("rect", {
          x: cx - 38,
          y: sY,
          width: 76,
          height: 28,
          rx: 7,
          fill: sLit ? C.warn : C.panel2,
          "fill-opacity": sLit ? (attnStep === 1 ? 0.18 * sPop : 0.11) : 0.45,
          stroke: sLit ? C.warn : C.line,
          "stroke-opacity": sLit ? (attnStep === 1 ? 0.85 * sPop : 0.42) : 0.55,
        }),
      );
      if (attnStep === 1 && sPop > 0.15 && sPop < 0.95) {
        art.appendChild(
          s("circle", {
            cx,
            cy: sY + 14,
            r: 8 + 14 * sPop,
            fill: "none",
            stroke: C.warn,
            "stroke-opacity": 0.45 * (1 - sPop),
          }),
        );
      }
      if (sLit) {
        const val = logits[j];
        const sign = val >= 0 ? "+" : "";
        tex(art, cx, sY + 18, "s_" + j + "=" + sign + val.toFixed(2), {
          size: 8.6,
          align: "center",
          color: attnStep === 1 ? C.fg : C.warn,
          weight: attnStep === 1 ? 600 : 500,
        });
      } else {
        tex(art, cx, sY + 18, "q·k_" + j + "/√d", { size: 8.2, align: "center", color: C.dim });
      }

      // Step 2 flows: logits -> Σ exp(s - m) hub -> normalized weights.
      if (attnStep === 2) {
        const inT = segmentEase(phase, j * 0.04, 0.46 + j * 0.04);
        cubicPath(
          art,
          { x: cx, y: sY + 28 },
          { x: cx, y: sY + 42 },
          { x: 360, y: hubY - 26 },
          { x: 360, y: hubY - 15 },
          {
            stroke: C.warn,
            width: 1.3,
            opacity: 0.5,
            beadT: inT,
            beadR: 2.8,
          },
        );
        const outT = segmentEase(phase, 0.44 + j * 0.04, 0.92 + j * 0.02);
        cubicPath(
          art,
          { x: 360, y: hubY + 15 },
          { x: 360, y: hubY + 28 },
          { x: cx, y: wY - 14 },
          { x: cx, y: wY - 2 },
          {
            stroke: C.teal,
            width: 1.35,
            opacity: 0.58,
            markerEnd: mid("t"),
            beadT: outT,
            beadR: 2.8,
          },
        );
      }

      // Weight bar w_j.
      const wVal = weights[j];
      const wOn = weightsReveal > 0.02;
      art.appendChild(
        s("rect", {
          x: cx - 36,
          y: wY + 12,
          width: 72,
          height: 10,
          rx: 5,
          fill: C.panel2,
          stroke: wOn ? C.ok : C.line,
          "stroke-opacity": wOn ? 0.55 : 0.55,
        }),
      );
      if (wOn) {
        const fillW = Math.max(4, 72 * wVal * weightsReveal);
        art.appendChild(
          s("rect", {
            x: cx - 36,
            y: wY + 12,
            width: fillW,
            height: 10,
            rx: 5,
            fill: C.ok,
            "fill-opacity": 0.82,
          }),
        );
        tex(art, cx, wY + 7, "w_" + j + "=" + (wVal * weightsReveal).toFixed(2), {
          size: 8.5,
          align: "center",
          color: C.ok,
          weight: 600,
        });
      } else {
        tex(art, cx, wY + 7, "w_" + j, { size: 8.5, align: "center", color: C.dim });
      }

      // V_j box.
      const vActive = attnStep === 3;
      const vMergeT = vActive ? segmentEase(phase, 0.0, 0.42) : 0;
      if (vActive) {
        quadPath(
          art,
          { x: cx, y: wY + 24 },
          { x: cx, y: (wY + 24 + vY) / 2 },
          { x: cx, y: vY - 2 },
          {
            stroke: C.ok,
            width: 1.4,
            opacity: 0.65,
            markerEnd: mid("g"),
            beadT: vMergeT,
            beadR: 2.7,
          },
        );
      }
      art.appendChild(
        s("rect", {
          x: cx - 36,
          y: vY,
          width: 72,
          height: 30,
          rx: 7,
          fill: vActive ? C.purple : C.panel2,
          "fill-opacity": vActive ? 0.14 + 0.12 * vMergeT : 0.55,
          stroke: vActive ? C.purple : C.line,
          "stroke-opacity": vActive ? 0.85 : 0.7,
        }),
      );
      tex(art, cx, vY + 19, vActive && vMergeT > 0.65 ? "w_" + j + "·V_" + j : "V_" + j, {
        size: vActive && vMergeT > 0.65 ? 9.5 : 11,
        align: "center",
        weight: 700,
        color: vActive ? C.fg : C.dim,
      });

      // Step 3 weighted value flow -> horizontal merge bus below V_j.
      if (vActive) {
        const busIn = segmentEase(phase, 0.34 + j * 0.04, 0.7 + j * 0.03);
        quadPath(
          art,
          { x: cx, y: vY + 30 },
          { x: cx, y: 378 },
          { x: 576, y: 378 },
          {
            stroke: C.purple,
            width: 1.4,
            opacity: 0.58,
            beadT: busIn,
            beadR: 2.8,
          },
        );
      }
    });

    // Step 3 routed trunk: merge junction (576, 378) -> open right gutter (x=596) -> active O_i.
    if (attnStep === 3) {
      const trunkT = segmentEase(phase, 0.52, 0.96);
      const riserTop = qCy + 14;
      const trunkD =
        "M 576 378 Q 596 378, 596 358 L 596 " +
        riserTop.toFixed(1) +
        " Q 596 " +
        qCy.toFixed(1) +
        ", 616 " +
        qCy.toFixed(1);
      art.appendChild(
        s("path", {
          d: trunkD,
          fill: "none",
          stroke: C.purple,
          "stroke-width": 1.65,
          "stroke-opacity": 0.82,
          "stroke-linecap": "round",
          "marker-end": mid("p"),
        }),
      );
      art.appendChild(
        s("circle", {
          cx: 576,
          cy: 378,
          r: 3.2,
          fill: C.purple,
          "fill-opacity": 0.85,
        }),
      );
      if (trunkT > 0.02 && trunkT < 0.98) {
        const len1 = 31;
        const len2 = Math.max(1, 358 - riserTop);
        const len3 = 24;
        const totalLen = len1 + len2 + len3;
        const dist = trunkT * totalLen;
        let pt: Pt;
        if (dist <= len1) {
          pt = quadPoint({ x: 576, y: 378 }, { x: 596, y: 378 }, { x: 596, y: 358 }, dist / len1);
        } else if (dist <= len1 + len2) {
          pt = { x: 596, y: lerp(358, riserTop, (dist - len1) / len2) };
        } else {
          pt = quadPoint({ x: 596, y: riserTop }, { x: 596, y: qCy }, { x: 616, y: qCy }, (dist - len1 - len2) / len3);
        }
        const fade = Math.min(1, Math.min(trunkT / 0.14, (1 - trunkT) / 0.14));
        bead(art, pt.x, pt.y, C.purple, 3.2, fade * 0.95);
      }
    }

    // Softmax hub: Σ exp(s_j − m).
    const hubActive = attnStep === 2;
    const hubGlow = hubActive ? segmentEase(phase, 0.28, 0.62) : 0;
    art.appendChild(
      s("rect", {
        x: 280,
        y: hubY - 15,
        width: 160,
        height: 30,
        rx: 15,
        fill: hubActive ? C.teal : C.panel2,
        "fill-opacity": hubActive ? 0.14 + 0.14 * hubGlow : 0.55,
        stroke: hubActive ? C.teal : C.line,
        "stroke-opacity": hubActive ? 0.9 : 0.6,
        "stroke-width": hubActive ? 1.4 : 1,
      }),
    );
    tex(art, 360, hubY + 4, "Σ exp(s_j − m)", {
      size: 10,
      align: "center",
      color: hubActive ? C.fg : C.dim,
      weight: hubActive ? 700 : 500,
    });
    if (hubActive) {
      addTxt(art, 452, hubY + 3.5, "softmax denom · Σw = 1.00", { size: 8.2, fill: C.teal });
    }

    // Stage caption + controls.
    const stage = [
      "",
      "1 · Dot active Q with every K and divide by √d to form scaled logits s.",
      "2 · Apply exp(s − m) and sum into the denominator, then normalize into weights w.",
      "3 · Weight each V by w and sum all weighted values into O. Then advance to the next Q.",
    ][attnStep];
    addTxt(art, 20, 422, stage, { size: 9.5, fill: C.fg });

    svgBtn(art, 20, 444, 82, "▶ Step", () => { stepAttn(); });
    svgBtn(art, 110, 444, 92, attnPlaying ? "⏸ Pause" : "▶ Run", () => { toggleAttn(); });
    svgBtn(art, 210, 444, 80, "↺ Reset", () => { resetAttn(); });
    addTxt(art, 306, 461, "step " + attnStep + " / 3  ·  Q" + activeQ, { size: 9.2, fill: C.dim, mono: true });
    addTxt(art, 20, 496, "The inner loop is over K/V; the outer loop is over Q.", { size: 9, fill: C.dim });
  }

  /* ------------------------------ section 3 ------------------------------ */

  function stopNaive(): void {
    naivePlaying = false;
    naiveDwell = 0;
  }

  function advanceNaiveTo(nextStep: number): void {
    naiveFromMs = lerp(naiveFromMs, naiveToMs, easeInOutCubic(naiveTween));
    naiveStep = nextStep;
    naiveToMs = naiveStepMs(nextStep);
    naiveTween = 0;
    renderSection(2);
    ensureLoop();
  }

  function toggleNaive(): void {
    if (naivePlaying) {
      stopNaive();
      renderSection(2);
      return;
    }
    if (naiveStep >= 4) {
      naiveStep = 0;
      naiveFromMs = 0;
      naiveToMs = 0;
      naiveTween = 1;
    }
    naivePlaying = true;
    naiveDwell = 0;
    advanceNaiveTo(naiveStep + 1);
  }

  function stepNaive(): void {
    stopNaive();
    if (naiveStep >= 4) {
      naiveStep = 0;
      naiveFromMs = 0;
      naiveToMs = 0;
      naiveTween = 1;
      renderSection(2);
    } else {
      advanceNaiveTo(naiveStep + 1);
    }
  }

  function resetNaive(): void {
    stopNaive();
    naiveStep = 0;
    naiveFromMs = 0;
    naiveToMs = 0;
    naiveTween = 1;
    renderSection(2);
  }

  function drawNaive(art: SVGGElement): void {
    const T = NAIVE_TRACE;
    const x0 = 148;
    const x1 = 682;
    const span = x1 - x0;
    const X = (ms: number): number => x0 + (ms / T.total) * span;
    const W = (ms: number): number => (ms / T.total) * span;
    const playheadMs = lerp(naiveFromMs, naiveToMs, easeInOutCubic(naiveTween));
    const playheadX = X(playheadMs);

    // Header.
    addTxt(art, 20, 22, "naive attention · real Tesla T4 trace", { size: 11, weight: 700, fill: C.fg });
    addTxt(art, 20, 38, "torch 2.11.0+cu130 · B=4 H=8 N=4096 D=64 · FP16", { size: 8.5, fill: C.dim });
    addTxt(art, 698, 22, "wall 61.3 ms · GPU active 55.4 ms", { size: 8.5, fill: C.dim, anchor: "end", mono: true });
    addTxt(art, 698, 38, "peak 2.22 GB", { size: 8.5, fill: C.warn, anchor: "end", weight: 600, mono: true });

    // Timeline card.
    panelCard(art, 20, 48, 680, 174, "", C.dim);

    // Time axis + subtle vertical grid.
    const ticks = [0, 15, 30, 45, 61.3];
    art.appendChild(s("line", { x1: x0, y1: 68, x2: x1, y2: 68, stroke: C.line, "stroke-opacity": 0.85 }));
    ticks.forEach((ms) => {
      const tx = X(ms);
      art.appendChild(s("line", { x1: tx, y1: 66, x2: tx, y2: 214, stroke: C.line, "stroke-opacity": 0.32, "stroke-dasharray": "2 3" }));
      addTxt(art, tx, 62, ms === 61.3 ? "61.3 ms" : ms + " ms", {
        size: 8,
        fill: C.dim,
        anchor: ms === 0 ? "start" : ms === 61.3 ? "end" : "middle",
        mono: true,
      });
    });

    const progBand = (
      msStart: number,
      msEnd: number,
      y: number,
      h: number,
      color: string,
      label: string,
      stepIdx: number,
      useGpuWindow = true,
    ): void => {
      const bx = X(msStart);
      const bw = Math.max(2, W(msEnd - msStart));
      const reached = useGpuWindow ? clamp01((playheadMs - msStart) / Math.max(0.01, msEnd - msStart)) : naiveStep >= stepIdx + 1 ? 1 : 0;
      const isLit = reached > 0.01;
      art.appendChild(
        s("rect", {
          x: bx,
          y,
          width: bw,
          height: h,
          rx: 3.5,
          fill: color,
          "fill-opacity": 0.06,
          stroke: color,
          "stroke-opacity": isLit ? 0.85 : 0.22,
        }),
      );
      if (isLit) {
        art.appendChild(
          s("rect", {
            x: bx,
            y,
            width: Math.max(2, bw * reached),
            height: h,
            rx: 3.5,
            fill: color,
            "fill-opacity": 0.26,
          }),
        );
      }
      if (bw > 44) {
        addTxt(art, bx + 5, y + h / 2 + 3, label, {
          size: h >= 18 ? 8 : 7.8,
          fill: isLit ? C.fg : C.dim,
          mono: true,
        });
      }
    };

    // Lane 1: CPU.
    addTxt(art, 34, 87, "CPU", { size: 9, weight: 600, fill: C.dim });
    T.steps.forEach((st, i) => {
      progBand(st.cpu[0], st.cpu[1], 76, 14, C.dim, st.short, i, false);
    });
    art.appendChild(s("rect", { x: X(10.68), y: 94, width: W(61.27 - 10.68), height: 6, rx: 3, fill: C.panel2, stroke: C.line }));
    addTxt(art, X(10.68) + 4, 108, "CPU waits on GPU", { size: 8, fill: C.dim });

    // Lane 2: GPU stream.
    addTxt(art, 34, 128, "GPU stream", { size: 9, weight: 600, fill: C.dim });
    art.appendChild(
      s("rect", {
        x: X(0),
        y: 116,
        width: W(5.86),
        height: 20,
        rx: 3.5,
        fill: C.bad,
        "fill-opacity": 0.08,
        stroke: C.bad,
        "stroke-opacity": 0.45,
        "stroke-dasharray": "3 2",
      }),
    );
    addTxt(art, X(2.93), 129, "idle", { size: 7.8, fill: C.bad, anchor: "middle", mono: true });
    T.steps.forEach((st, i) => {
      const dur = (st.gpu[1] - st.gpu[0]).toFixed(1);
      const lbl = st.label === "softmax" ? "softmax · " + dur + " ms" : st.short + " " + dur + "ms";
      progBand(st.gpu[0], st.gpu[1], 116, 20, st.color, lbl, i);
    });

    // Lane 3: HBM traffic.
    addTxt(art, 34, 165, "HBM traffic", { size: 9, weight: 600, fill: C.dim });
    T.steps.forEach((st, i) => {
      progBand(st.gpu[0], st.gpu[1], 146, 14, st.kind === "tensor" ? C.ok : C.warn, "read " + st.read, i);
      progBand(st.gpu[0], st.gpu[1], 163, 14, C.bad, "write " + st.write, i);
    });

    // Lane 4: Compute active.
    addTxt(art, 34, 199, "compute active", { size: 9, weight: 600, fill: C.dim });
    T.steps.forEach((st, i) => {
      progBand(st.gpu[0], st.gpu[1], 188, 15, st.kind === "tensor" ? C.ok : C.warn, st.kind, i);
    });

    // Glowing playhead needle contained cleanly inside the timeline card.
    art.appendChild(
      s("line", {
        x1: playheadX,
        y1: 68,
        x2: playheadX,
        y2: 214,
        stroke: C.accent,
        "stroke-width": 1.4,
        "stroke-opacity": 0.82,
        "stroke-dasharray": "3 3",
      }),
    );
    bead(art, playheadX, 68, C.accent, 3.0, 0.95);

    // HBM buffers card (playhead never crosses this card!).
    panelCard(art, 20, 230, 680, 66, "HBM buffers", C.dim);
    const statusText =
      naiveStep >= 3 ? "peak: S + P (2.22 GB)" : naiveStep >= 1 ? "S live (1 GiB)" : "Q / K / V only (48 MiB)";
    const statusColor = naiveStep >= 3 ? C.bad : naiveStep >= 1 ? C.warn : C.dim;
    art.appendChild(
      s("rect", {
        x: 516,
        y: 237,
        width: 170,
        height: 18,
        rx: 9,
        fill: statusColor,
        "fill-opacity": 0.14,
        stroke: statusColor,
        "stroke-opacity": 0.55,
      }),
    );
    addTxt(art, 601, 249, statusText, { size: 8.2, fill: statusColor, anchor: "middle", mono: true, weight: 600 });

    const alloc = (x: number, w: number, label: string, on: boolean, color: string, sub: string): void => {
      art.appendChild(
        s("rect", {
          x,
          y: 260,
          width: w,
          height: 26,
          rx: 6,
          fill: on ? color : C.panel2,
          "fill-opacity": on ? 0.18 : 0.45,
          stroke: on ? color : C.line,
          "stroke-opacity": on ? 0.85 : 0.6,
        }),
      );
      addTxt(art, x + 8, 276.5, label, { size: 9, weight: 700, fill: on ? C.fg : C.dim, mono: true });
      addTxt(art, x + w - 8, 276.5, sub, { size: 8, fill: on ? color : C.dim, anchor: "end", mono: true });
    };
    alloc(34, 84, "Q", true, C.accent, "16 MiB");
    alloc(126, 84, "K", true, C.accent, "16 MiB");
    alloc(218, 84, "V", true, C.accent, "16 MiB");
    alloc(310, 140, "S", naiveStep >= 1, C.bad, "1 GiB");
    alloc(458, 140, "P", naiveStep >= 3, C.purple, "1 GiB");
    alloc(606, 80, "O", naiveStep >= 4, C.ok, "16 MiB");

    // Step inspector card.
    const cur = naiveStep > 0 ? T.steps[naiveStep - 1] : null;
    panelCard(art, 20, 306, 680, 96, "", C.dim, {
      stroke: cur ? cur.color : C.line,
      strokeOpacity: cur ? 0.65 : 1,
    });
    if (!cur) {
      addTxt(art, 34, 327, "baseline · Q / K / V resident in HBM", { size: 10, weight: 700, fill: C.accent });
      addTxt(art, 34, 347, "Press Play or Step to advance through the captured Tesla T4 trace.", { size: 9, fill: C.fg });
      addTxt(art, 34, 366, "CPU launches four separate kernels; GPU work is serialized on one stream.", { size: 8.8, fill: C.dim });
      addTxt(art, 34, 385, "Notice how S and P (1 GiB each) dominate both HBM capacity and bandwidth.", { size: 8.5, fill: C.dim });
    } else {
      addTxt(art, 34, 327, cur.label + " · " + (cur.gpu[1] - cur.gpu[0]).toFixed(2) + " ms GPU", {
        size: 10.5,
        weight: 700,
        fill: cur.color,
      });
      addTxt(art, 686, 327, cur.detail, { size: 8.5, fill: C.dim, anchor: "end" });
      addTxt(art, 34, 347, "kernel: " + cur.kernel, { size: 8.5, fill: C.fg, mono: true });
      addTxt(art, 34, 366, "HBM I/O: read " + cur.readBytes + "  ·  write " + cur.writeBytes, { size: 9, fill: C.fg });
      addTxt(
        art,
        34,
        386,
        "live buffers: " +
          (naiveStep >= 4 ? "Q, K, V, S, P, and O live" : naiveStep >= 3 ? "Q, K, V, S, and P live" : "Q, K, V, and S live"),
        { size: 8.8, fill: C.warn },
      );
    }

    addTxt(art, 20, 422, "CPU enqueues all four kernels by 10.6 ms; the GPU spends 55.4 ms executing.", { size: 8.5, fill: C.dim });
    addTxt(art, 20, 438, "HBM bytes are derived from tensor shapes; timing comes from the captured T4 profile.", { size: 8.5, fill: C.dim });

    // Controls.
    svgBtn(art, 20, 456, 100, naivePlaying ? "⏸ Pause" : "▶ Play", () => { toggleNaive(); });
    svgBtn(art, 130, 456, 90, "▶ Step", () => { stepNaive(); });
    svgBtn(art, 230, 456, 90, "↺ Reset", () => { resetNaive(); });
    addTxt(art, 336, 473, "step " + naiveStep + " / 4", { size: 9.5, fill: C.dim, mono: true });
  }

  /* ------------------------------ section 4 ------------------------------ */

  function drawFused(art: SVGGElement): void {
    const total = 27.1;
    const x0 = 148;
    const x1 = 682;
    const span = x1 - x0;
    const X = (ms: number): number => x0 + (ms / total) * span;
    const W = (ms: number): number => (ms / total) * span;
    const reduced = prefersReducedMotion();

    // Header.
    addTxt(art, 20, 22, "fused attention · real Tesla T4 trace", { size: 11, weight: 700, fill: C.fg });
    addTxt(art, 20, 38, "torch 2.11.0+cu130 · B=4 H=8 N=4096 D=64 · FP16", { size: 8.5, fill: C.dim });
    addTxt(art, 698, 22, "wall 27.1 ms · 18.9 ms GPU", { size: 8.5, fill: C.teal, anchor: "end", mono: true });
    addTxt(art, 698, 38, "64 MiB peak · 1 kernel · no S/P", { size: 8.5, fill: C.fg, anchor: "end", mono: true });

    // Timeline card matching §3.
    panelCard(art, 20, 48, 680, 174, "", C.dim);

    const ticks = [0, 9, 18, 27.1];
    art.appendChild(s("line", { x1: x0, y1: 68, x2: x1, y2: 68, stroke: C.line, "stroke-opacity": 0.85 }));
    ticks.forEach((ms) => {
      const tx = X(ms);
      art.appendChild(s("line", { x1: tx, y1: 66, x2: tx, y2: 214, stroke: C.line, "stroke-opacity": 0.32, "stroke-dasharray": "2 3" }));
      addTxt(art, tx, 62, ms === 27.1 ? "27.1 ms" : ms + " ms", {
        size: 8,
        fill: C.dim,
        anchor: ms === 0 ? "start" : ms === 27.1 ? "end" : "middle",
        mono: true,
      });
    });

    const band = (x: number, y: number, w: number, h: number, color: string, label: string, fontSize = 8): void => {
      art.appendChild(
        s("rect", {
          x,
          y,
          width: w,
          height: h,
          rx: 3.5,
          fill: color,
          "fill-opacity": 0.22,
          stroke: color,
          "stroke-opacity": 0.85,
        }),
      );
      addTxt(art, x + 6, y + h / 2 + 3, label, { size: fontSize, fill: C.fg, mono: true });
    };

    // Lane 1: CPU.
    addTxt(art, 34, 87, "CPU", { size: 9, weight: 600, fill: C.dim });
    band(X(0), 76, W(8.41), 14, C.dim, "launch / setup (8.41 ms)", 7.8);
    art.appendChild(s("rect", { x: X(8.52), y: 94, width: W(18.58), height: 6, rx: 3, fill: C.panel2, stroke: C.line }));
    addTxt(art, X(8.52) + 4, 108, "CPU waits on GPU", { size: 8, fill: C.dim });

    // Lane 2: GPU stream with subtle on-chip tile pulse.
    addTxt(art, 34, 128, "GPU stream", { size: 9, weight: 600, fill: C.dim });
    const gpuX = X(8.21);
    const gpuW = W(18.89);
    band(gpuX, 115, gpuW, 22, C.teal, "fused SDPA · 18.9 ms (one kernel)", 8.2);
    // Subtle tile notches inside the right half of the fused GPU bar + calm ambient bead.
    const tileTrackX0 = gpuX + 216;
    const tileTrackX1 = gpuX + gpuW - 12;
    if (tileTrackX1 - tileTrackX0 > 60) {
      for (let t = 0; t < 5; t++) {
        const nx = lerp(tileTrackX0, tileTrackX1, t / 4);
        art.appendChild(s("circle", { cx: nx, cy: 126, r: 2, fill: C.teal, "fill-opacity": 0.45 }));
      }
      art.appendChild(
        s("line", {
          x1: tileTrackX0,
          y1: 126,
          x2: tileTrackX1,
          y2: 126,
          stroke: C.teal,
          "stroke-opacity": 0.35,
          "stroke-dasharray": "2 3",
        }),
      );
      if (!reduced) {
        const bx = lerp(tileTrackX0, tileTrackX1, fusedAmbient);
        const fade = Math.min(1, Math.min(fusedAmbient / 0.14, (1 - fusedAmbient) / 0.14));
        bead(art, bx, 126, C.teal, 2.8, fade * 0.9);
      }
    }

    // Lane 3: HBM traffic (E3 fix).
    addTxt(art, 34, 165, "HBM traffic", { size: 9, weight: 600, fill: C.dim });
    band(gpuX, 146, gpuW, 14, C.accent, "stream Q/K/V tiles (48 MiB tensors; K/V re-read per Q tile)", 7.6);
    band(gpuX, 163, gpuW, 14, C.ok, "write O · 16 MiB", 7.8);

    // Lane 4: Compute active.
    addTxt(art, 34, 199, "compute active", { size: 9, weight: 600, fill: C.dim });
    band(gpuX, 188, gpuW, 15, C.teal, "1 fused kernel · tiles stay on chip", 8);

    // HBM buffers card.
    panelCard(art, 20, 230, 680, 66, "HBM buffers", C.dim);
    art.appendChild(
      s("rect", {
        x: 516,
        y: 237,
        width: 170,
        height: 18,
        rx: 9,
        fill: C.ok,
        "fill-opacity": 0.14,
        stroke: C.ok,
        "stroke-opacity": 0.55,
      }),
    );
    addTxt(art, 601, 249, "64 MiB peak · no N×N S/P", { size: 8.2, fill: C.ok, anchor: "middle", mono: true, weight: 600 });

    const buf = (x: number, w: number, label: string, sub: string, color: string, dashed = false): void => {
      art.appendChild(
        s("rect", {
          x,
          y: 260,
          width: w,
          height: 26,
          rx: 6,
          fill: dashed ? "none" : color,
          "fill-opacity": 0.16,
          stroke: color,
          "stroke-opacity": dashed ? 0.65 : 0.85,
          "stroke-dasharray": dashed ? "4 3" : "0",
        }),
      );
      addTxt(art, x + 8, 276.5, label, { size: 9, weight: 700, fill: dashed ? C.dim : C.fg, mono: true });
      addTxt(art, x + w - 8, 276.5, sub, { size: 8, fill: color, anchor: "end", mono: true });
    };
    buf(34, 84, "Q", "16 MiB", C.accent);
    buf(126, 84, "K", "16 MiB", C.accent);
    buf(218, 84, "V", "16 MiB", C.accent);
    buf(310, 288, "S / P", "not materialized in HBM", C.bad, true);
    buf(606, 80, "O", "16 MiB", C.ok);

    // Comparison card (E3 & E4 fix).
    panelCard(art, 20, 306, 680, 114, "what the fused kernel buys", C.teal, { stroke: C.teal, strokeOpacity: 0.5 });
    addTxt(art, 34, 344, "naive: 55.4 ms GPU · 2.22 GB peak · ~6.1 GiB tensor HBM I/O · O(N²)", { size: 8.8, fill: C.dim, mono: true });
    addTxt(art, 34, 364, "fused: 18.9 ms GPU · 64 MiB peak · 64 MiB footprint · Θ(N²d²/M) tiled I/O", { size: 8.8, fill: C.fg, mono: true });
    addTxt(art, 34, 386, "2.9× less GPU time · 33× lower peak · no N×N S/P in HBM", { size: 9.5, weight: 700, fill: C.ok });
    addTxt(art, 34, 406, "PyTorch efficient attention on SM75 — not FlashAttention; true FA needs SM80+.", { size: 8.5, fill: C.warn });

    addTxt(art, 20, 440, "The full N×N scores and probabilities never exist; the kernel keeps tiles on chip.", { size: 8.5, fill: C.dim });
  }

  /* ------------------------------ section 5 ------------------------------ */

  function stopTile(): void {
    tilePlaying = false;
    tileSingle = false;
  }

  function toggleTile(): void {
    if (tilePlaying) {
      stopTile();
      renderSection(4);
      return;
    }
    if (tileStep >= 3 && tileQ >= 3 && tilePhase >= 1) {
      tileQ = 0;
      tileDone = [false, false, false, false];
      tileStep = 0;
    }
    if (tileStep === 0 || tilePhase >= 1) {
      if (tileStep >= 3) {
        tileDone[tileQ] = true;
        tileQ = (tileQ + 1) % 4;
        tileStep = 1;
      } else {
        tileStep += 1;
      }
      tilePhase = 0;
    }
    tileSingle = false;
    tilePlaying = true;
    renderSection(4);
    ensureLoop();
  }

  function stepTileOnce(): void {
    stopTile();
    if (tileStep >= 3) {
      tileDone[tileQ] = true;
      if (tileQ < 3) {
        tileQ += 1;
        tileStep = 1;
      } else {
        tileQ = 0;
        tileDone = [false, false, false, false];
        tileStep = 1;
      }
    } else if (tileStep === 0) {
      tileStep = 1;
    } else {
      tileStep += 1;
    }
    tilePhase = 0;
    tileSingle = true;
    tilePlaying = true;
    renderSection(4);
    ensureLoop();
  }

  function resetTile(): void {
    stopTile();
    tileQ = 0;
    tileDone = [false, false, false, false];
    tileStep = 0;
    tilePhase = 0;
    renderSection(4);
  }

  function drawTiling(art: SVGGElement): void {
    const q = tileQ;
    const scores = TILE_SCORES_BY_Q[q];
    const stats = (n: number): { m: number; l: number; o: number[] } => {
      let m = -Infinity;
      let l = 0;
      const o = [0, 0, 0];
      for (let j = 0; j <= n; j++) {
        const mNew = Math.max(m, scores[j]);
        const sc = m === -Infinity ? 0 : Math.exp(m - mNew);
        const w = Math.exp(scores[j] - mNew);
        l = l * sc + w;
        for (let d = 0; d < 3; d++) o[d] = o[d] * sc + w * TILE_VALUES[j][d];
        m = mNew;
      }
      return { m, l, o };
    };

    const old = stats(1);
    const cur = stats(2);
    const sNew = scores[2];
    const alpha = Math.exp(old.m - cur.m);
    const pNew = Math.exp(sNew - cur.m);

    const ph = clamp01(tilePhase);
    const stateT = tileStep === 2 ? segmentEase(ph, 0.25, 0.92) : tileStep >= 3 ? 1 : 0;
    const pT = tileStep === 2 ? segmentEase(ph, 0.35, 0.95) : tileStep >= 3 ? 1 : 0;
    const oT = tileStep === 3 ? segmentEase(ph, 0.62, 1.0) : 0;

    const mDisp = lerp(old.m, cur.m, stateT);
    const lDisp = lerp(old.l, cur.l, stateT);
    const lo = Math.min(...scores) - 0.1;
    const hi = Math.max(...scores) + 0.1;
    const active = (n: number): boolean => tileStep === n;

    const qys = [92, 162, 232, 302];
    const qCy = qys[q] + 21;

    // Header + 3 stage pills.
    addTxt(art, 20, 22, "one new K/V · online softmax in three steps", { size: 10.5, weight: 700, fill: C.fg });
    addTxt(art, 20, 38, "HBM streams Kₙ, Vₙ  ·  on-chip SRAM updates m, ℓ, α, p, and rescales Õ", { size: 8.5, fill: C.dim });
    stagePill(art, 374, 12, 102, "1  sₙ=q·kₙ/√d", tileStep === 1, tileStep > 1, C.warn);
    stagePill(art, 482, 12, 104, "2  update m,ℓ,p", tileStep === 2, tileStep > 2, C.teal);
    stagePill(art, 592, 12, 108, "3  rescale Õ+pV", tileStep === 3, false, C.purple);

    // Column 1: HBM · Q tiles.
    panelCard(art, 20, 54, 102, 368, "HBM · Q", C.accent);
    qys.forEach((y, i) => {
      const isActive = i === q;
      const done = tileDone[i];
      if (isActive) {
        art.appendChild(
          s("rect", {
            x: 31,
            y: y - 3,
            width: 80,
            height: 48,
            rx: 9,
            fill: "none",
            stroke: C.accent,
            "stroke-width": 1.4,
            "stroke-opacity": 0.55,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: 34,
          y,
          width: 74,
          height: 42,
          rx: 7,
          fill: isActive ? C.accent : C.panel2,
          "fill-opacity": isActive ? 0.2 : 0.55,
          stroke: isActive ? C.accent : C.line,
          "stroke-width": isActive ? 1.5 : 1,
        }),
      );
      tex(art, 71, y + 25, "Q_" + i, {
        size: 11.5,
        align: "center",
        weight: 700,
        color: isActive || done ? C.fg : C.dim,
      });
    });
    addTxt(art, 71, 404, "outer Q loop", { size: 8.5, fill: C.dim, anchor: "middle" });

    // Column 2: On-chip SRAM.
    panelCard(art, 138, 54, 434, 368, "On-chip SRAM · fused kernel", C.teal, { stroke: C.teal, strokeOpacity: 0.45 });
    addTxt(art, 558, 73, "state for Q" + q, { size: 8.8, fill: C.accent, anchor: "end", mono: true, weight: 600 });

    // Column 3: On-chip accumulator Õ -> final O written once to HBM.
    panelCard(art, 588, 54, 112, 368, "Õ (on chip) → O", C.purple, { labelX: 598 });
    qys.forEach((y, i) => {
      const isActive = i === q;
      const done = tileDone[i];
      const fill = done ? 1 : isActive ? oT : 0;
      if (isActive && oT > 0.15) {
        art.appendChild(
          s("rect", {
            x: 599,
            y: y - 3,
            width: 90,
            height: 48,
            rx: 9,
            fill: "none",
            stroke: C.purple,
            "stroke-width": 1.5,
            "stroke-opacity": 0.65 * oT,
            filter: glowUrl(),
          }),
        );
      }
      art.appendChild(
        s("rect", {
          x: 602,
          y,
          width: 84,
          height: 42,
          rx: 7,
          fill: fill > 0.02 ? C.purple : C.panel2,
          "fill-opacity": fill > 0.02 ? 0.12 + 0.18 * fill : 0.55,
          stroke: fill > 0.02 ? C.purple : isActive ? C.purple : C.line,
          "stroke-opacity": fill > 0.02 ? 0.9 : isActive ? 0.45 : 0.75,
          "stroke-width": isActive ? 1.4 : 1,
        }),
      );
      tex(art, 644, y + 25, done ? "O_" + i + " ✓" : "Õ_" + i, {
        size: 11,
        align: "center",
        weight: 700,
        color: fill > 0.05 || isActive ? C.fg : C.dim,
      });
    });

    // Final normalization indicator pill inside right HBM card.
    const normLit = tileDone[q] || (tileStep === 3 && ph > 0.72);
    art.appendChild(
      s("rect", {
        x: 598,
        y: 358,
        width: 92,
        height: 24,
        rx: 6,
        fill: normLit ? C.ok : C.panel2,
        "fill-opacity": normLit ? 0.16 : 0.55,
        stroke: normLit ? C.ok : C.line,
        "stroke-opacity": normLit ? 0.8 : 0.7,
      }),
    );
    tex(art, 644, 374, "O = Õ / ℓ", {
      size: 9.2,
      align: "center",
      color: normLit ? C.ok : C.dim,
      weight: 600,
    });
    addTxt(art, 644, 398, "divide once →", { size: 8, fill: C.dim, anchor: "middle" });
    addTxt(art, 644, 410, "write O to HBM", { size: 8, fill: C.dim, anchor: "middle" });

    // K_new tile inside SRAM top-left.
    const kLit = tileStep >= 1;
    art.appendChild(
      s("rect", {
        x: 158,
        y: 86,
        width: 112,
        height: 36,
        rx: 7,
        fill: C.ok,
        "fill-opacity": kLit ? 0.2 : 0.1,
        stroke: C.ok,
        "stroke-opacity": kLit ? 0.88 : 0.48,
      }),
    );
    tex(art, 214, 108, "K_{new}", { size: 11, align: "center", weight: 700, color: C.fg });
    addTxt(art, 214, 135, "streamed from HBM", { size: 8, fill: C.dim, anchor: "middle" });

    // Dot-product / logit s_n node inside SRAM top-right.
    const sPop = tileStep > 1 ? 1 : tileStep === 1 ? segmentEase(ph, 0.5, 0.85) : 0;
    const sLit = sPop > 0.05;
    art.appendChild(
      s("rect", {
        x: 344,
        y: 84,
        width: 210,
        height: 40,
        rx: 8,
        fill: sLit ? C.warn : C.panel2,
        "fill-opacity": sLit ? 0.16 * sPop : 0.55,
        stroke: sLit ? C.warn : C.line,
        "stroke-opacity": sLit ? 0.88 : 0.75,
      }),
    );
    tex(art, 358, 108, "s_n = q·k_n/√d", { size: 9.2, color: sLit ? C.fg : C.dim });
    const sSign = sNew >= 0 ? "+" : "";
    addTxt(art, 542, 109, sLit ? sSign + sNew.toFixed(2) : "—", {
      anchor: "end",
      size: 10.5,
      weight: 700,
      fill: sLit ? C.warn : C.dim,
      mono: true,
    });
    if (tileStep === 1 && sPop > 0.1 && sPop < 0.96) {
      art.appendChild(
        s("circle", {
          cx: 449,
          cy: 104,
          r: 10 + 18 * sPop,
          fill: "none",
          stroke: C.warn,
          "stroke-opacity": 0.48 * (1 - sPop),
        }),
      );
    }

    // Step 1 flows: Q_q -> s_n (routed cleanly under K_new along y=144) and K_new -> s_n.
    if (tileStep === 0 || tileStep === 1) {
      const f1 = tileStep === 1 ? segmentEase(ph, 0.0, 0.58) : 0;
      const isStep1 = tileStep === 1;
      const qRouteD =
        "M 108 " +
        qCy.toFixed(1) +
        " C 130 " +
        qCy.toFixed(1) +
        ", 128 144, 148 144 L 286 144 C 314 144, 312 114, 342 114";
      const qRouteAttrs: Record<string, string | number> = {
        d: qRouteD,
        fill: "none",
        stroke: C.accent,
        "stroke-width": isStep1 ? 1.6 : 1,
        "stroke-opacity": isStep1 ? 0.78 : 0.24,
        "stroke-linecap": "round",
        "marker-end": isStep1 ? mid("a") : mid("d"),
      };
      if (!isStep1) qRouteAttrs["stroke-dasharray"] = "3 3";
      art.appendChild(s("path", qRouteAttrs));
      if (isStep1 && f1 > 0.02 && f1 < 0.98) {
        const lenA = Math.hypot(40, 144 - qCy) + 12;
        const lenB = 138;
        const lenC = 68;
        const totalLen = lenA + lenB + lenC;
        const dist = f1 * totalLen;
        let pt: Pt;
        if (dist <= lenA) {
          pt = cubicPoint({ x: 108, y: qCy }, { x: 130, y: qCy }, { x: 128, y: 144 }, { x: 148, y: 144 }, dist / lenA);
        } else if (dist <= lenA + lenB) {
          pt = { x: lerp(148, 286, (dist - lenA) / lenB), y: 144 };
        } else {
          pt = cubicPoint({ x: 286, y: 144 }, { x: 314, y: 144 }, { x: 312, y: 114 }, { x: 342, y: 114 }, (dist - lenA - lenB) / lenC);
        }
        const fade = Math.min(1, Math.min(f1 / 0.14, (1 - f1) / 0.14));
        bead(art, pt.x, pt.y, C.accent, 3.1, fade * 0.92);
      }
      quadPath(
        art,
        { x: 270, y: 100 },
        { x: 306, y: 90 },
        { x: 342, y: 98 },
        {
          stroke: C.ok,
          width: isStep1 ? 1.6 : 1,
          opacity: isStep1 ? 0.8 : 0.28,
          dash: isStep1 ? undefined : "3 3",
          markerEnd: isStep1 ? mid("g") : mid("d"),
          beadT: isStep1 ? f1 : undefined,
          beadR: 3.0,
        },
      );
    }

    // Middle persistent per-query state box inside SRAM.
    art.appendChild(
      s("rect", {
        x: 156,
        y: 152,
        width: 398,
        height: 186,
        rx: 9,
        fill: C.panel2,
        "fill-opacity": 0.72,
        stroke: tileStep === 2 ? C.teal : C.line,
        "stroke-opacity": tileStep === 2 ? 0.75 : 0.85,
      }),
    );
    addTxt(art, 170, 170, "running state (registers / SRAM)", { size: 8.5, weight: 600, fill: C.dim });
    const newDim = stateT > 0.04;

    // Row A: m · running max.
    addTxt(art, 170, 194, "m", { size: 9.5, weight: 700, fill: C.accent, mono: true });
    addTxt(art, 188, 194, "running max", { size: 8.5, fill: C.dim });
    addTxt(art, 474, 194, old.m.toFixed(2), { anchor: "end", size: 8.5, fill: C.dim, mono: true });
    addTxt(art, 486, 194, "→", { anchor: "middle", size: 8.5, fill: C.dim });
    addTxt(art, 540, 194, cur.m.toFixed(2), { anchor: "end", size: 9, weight: 700, fill: newDim ? C.accent : C.dim, mono: true });
    art.appendChild(s("rect", { x: 170, y: 202, width: 370, height: 8, rx: 4, fill: C.panel, stroke: C.line }));
    const oldMPos = 170 + 370 * clamp01((old.m - lo) / (hi - lo));
    const mPos = 170 + 370 * clamp01((mDisp - lo) / (hi - lo));
    art.appendChild(s("line", { x1: oldMPos, y1: 200, x2: oldMPos, y2: 212, stroke: C.dim, "stroke-width": 1.2, "stroke-opacity": 0.6 }));
    art.appendChild(s("circle", { cx: mPos, cy: 206, r: 4.5, fill: C.accent }));
    if (tileStep === 2 && ph > 0.25 && ph < 0.96) {
      const pulse = 1 - Math.abs(0.6 - ph) * 2;
      art.appendChild(s("circle", { cx: mPos, cy: 206, r: 5 + 4 * clamp01(pulse), fill: "none", stroke: C.accent, "stroke-opacity": 0.45 }));
    }

    // Row B: α = exp(m_o - m_n) rescale pill.
    const alphaLit = tileStep >= 2 && (tileStep > 2 || stateT > 0.1);
    art.appendChild(
      s("rect", {
        x: 170,
        y: 222,
        width: 370,
        height: 24,
        rx: 6,
        fill: alphaLit ? C.teal : C.panel,
        "fill-opacity": alphaLit ? 0.14 : 0.55,
        stroke: alphaLit ? C.teal : C.line,
        "stroke-opacity": alphaLit ? 0.72 : 0.6,
      }),
    );
    tex(art, 180, 238, "α = exp(m_o − m_n)", { size: 9, color: alphaLit ? C.fg : C.dim, weight: alphaLit ? 600 : 400 });
    addTxt(art, 530, 238, alphaLit ? "= " + alpha.toFixed(2) : "= —", {
      anchor: "end",
      size: 9,
      weight: 700,
      fill: alphaLit ? C.teal : C.dim,
      mono: true,
    });

    // Row C: ℓ · running denominator.
    addTxt(art, 170, 268, "ℓ", { size: 9.5, weight: 700, fill: C.teal, mono: true });
    addTxt(art, 188, 268, "running denominator", { size: 8.5, fill: C.dim });
    addTxt(art, 474, 268, old.l.toFixed(2), { anchor: "end", size: 8.5, fill: C.dim, mono: true });
    addTxt(art, 486, 268, "→", { anchor: "middle", size: 8.5, fill: C.dim });
    addTxt(art, 540, 268, cur.l.toFixed(2), { anchor: "end", size: 9, weight: 700, fill: newDim ? C.teal : C.dim, mono: true });
    art.appendChild(s("rect", { x: 170, y: 276, width: 370, height: 8, rx: 4, fill: C.panel, stroke: C.line }));
    const lFillW = Math.max(4, 370 * clamp01(lDisp / Math.max(old.l, cur.l, 2.7)));
    art.appendChild(s("rect", { x: 170, y: 276, width: lFillW, height: 8, rx: 4, fill: C.teal, "fill-opacity": 0.85 }));

    // Row D: p · new unnormalized weight.
    addTxt(art, 170, 308, "p", { size: 9.5, weight: 700, fill: C.ok, mono: true });
    tex(art, 188, 308, "exp(s_n − m_n)", { size: 8.6, color: C.dim });
    addTxt(art, 540, 308, pT > 0.05 ? pNew.toFixed(2) : "—", {
      anchor: "end",
      size: 9,
      weight: 700,
      fill: pT > 0.05 ? C.ok : C.dim,
      mono: true,
    });
    art.appendChild(s("rect", { x: 170, y: 316, width: 370, height: 8, rx: 4, fill: C.panel, stroke: C.line }));
    if (pT > 0.02) {
      art.appendChild(s("rect", { x: 170, y: 316, width: Math.max(4, 370 * pNew * pT), height: 8, rx: 4, fill: C.ok, "fill-opacity": 0.85 }));
    }

    // Step 2 flow: s_n -> running state box.
    if (tileStep === 2) {
      const f2 = segmentEase(ph, 0.0, 0.42);
      quadPath(
        art,
        { x: 449, y: 124 },
        { x: 449, y: 138 },
        { x: 449, y: 150 },
        { stroke: C.warn, width: 1.6, opacity: 0.85, markerEnd: mid("w"), beadT: f2, beadR: 3.0 },
      );
    }

    // Bottom strip inside SRAM: V_new and p·V_n merge node.
    const vLit = tileStep === 3;
    art.appendChild(
      s("rect", {
        x: 158,
        y: 358,
        width: 112,
        height: 36,
        rx: 7,
        fill: C.purple,
        "fill-opacity": vLit ? 0.22 : 0.1,
        stroke: C.purple,
        "stroke-opacity": vLit ? 0.9 : 0.48,
      }),
    );
    tex(art, 214, 380, "V_{new}", { size: 11, align: "center", weight: 700, color: C.fg });
    addTxt(art, 214, 408, "streamed from HBM", { size: 8, fill: C.dim, anchor: "middle" });

    const pvReady = tileStep === 3 ? segmentEase(ph, 0.3, 0.56) : 0;
    art.appendChild(
      s("rect", {
        x: 344,
        y: 358,
        width: 196,
        height: 36,
        rx: 8,
        fill: vLit ? C.purple : C.panel2,
        "fill-opacity": vLit ? 0.1 + 0.14 * pvReady : 0.55,
        stroke: vLit ? C.purple : C.line,
        "stroke-opacity": vLit ? 0.85 : 0.7,
      }),
    );
    tex(art, 442, 380, "p · V_n  (new numerator)", {
      size: 9.2,
      align: "center",
      color: vLit ? C.fg : C.dim,
      weight: vLit ? 600 : 400,
    });

    // Step 3 flows (FA-2 deferred normalization, E2 fix):
    //   1) p & V_new -> p·V_n
    //   2) α = exp(m_o - m_n) rescales existing Õ_q
    //   3) p·V_n adds into Õ_q
    if (tileStep === 3) {
      const mT = segmentEase(ph, 0.0, 0.44);
      const aT = segmentEase(ph, 0.16, 0.74);
      const pvT = segmentEase(ph, 0.42, 0.94);

      quadPath(
        art,
        { x: 442, y: 326 },
        { x: 442, y: 342 },
        { x: 442, y: 356 },
        { stroke: C.ok, width: 1.5, opacity: 0.8, markerEnd: mid("g"), beadT: mT, beadR: 2.9 },
      );
      quadPath(
        art,
        { x: 270, y: 376 },
        { x: 306, y: 376 },
        { x: 342, y: 376 },
        { stroke: C.purple, width: 1.5, opacity: 0.8, markerEnd: mid("p"), beadT: mT, beadR: 2.9 },
      );

      // α rescale flow -> top-left of active Õ_q.
      cubicPath(
        art,
        { x: 540, y: 234 },
        { x: 572, y: 234 },
        { x: 568, y: qCy - 7 },
        { x: 600, y: qCy - 7 },
        { stroke: C.teal, width: 1.6, opacity: 0.85, markerEnd: mid("t"), beadT: aT, beadR: 3.1 },
      );
      // p·V_n accumulate flow -> bottom-left of active Õ_q.
      cubicPath(
        art,
        { x: 540, y: 376 },
        { x: 576, y: 376 },
        { x: 568, y: qCy + 7 },
        { x: 600, y: qCy + 7 },
        { stroke: C.purple, width: 1.6, opacity: 0.85, markerEnd: mid("p"), beadT: pvT, beadR: 3.1 },
      );
      const alphaLabelY = qCy < 234 ? 249 : 224;
      addTxt(art, 562, alphaLabelY, "×α", { size: 8.2, fill: C.teal, anchor: "middle", mono: true, weight: 700 });
      addTxt(art, 562, 392, "+pV", { size: 8.2, fill: C.purple, anchor: "middle", mono: true, weight: 700 });
    }

    // Bottom left card: what the letters mean (E1 fix).
    panelCard(art, 20, 434, 332, 178, "what the letters mean", C.dim);
    addTxt(art, 34, 472, "m · running max", { size: 9, weight: 700, fill: C.accent });
    addTxt(art, 34, 487, "largest logit seen so far; subtracting it keeps exp() finite", { size: 8.3, fill: C.dim });
    addTxt(art, 34, 513, "ℓ · running denominator", { size: 9, weight: 700, fill: C.teal });
    addTxt(art, 34, 528, "sum of exp(s − m) over K/V seen so far;", { size: 8.3, fill: C.dim });
    addTxt(art, 34, 542, "divides Õ once at the end to get O", { size: 8.3, fill: C.dim });
    addTxt(art, 34, 568, "p · new weight", { size: 9, weight: 700, fill: C.ok });
    addTxt(art, 34, 583, "exp(sₙ − mₙ) for the new K/V;", { size: 8.3, fill: C.dim });
    addTxt(art, 34, 597, "p / ℓ is its softmax probability so far", { size: 8.3, fill: C.fg });

    // Bottom right card: update formulas (E2 fix — FA-2 deferred normalization).
    panelCard(art, 364, 434, 336, 178, "update formulas", C.dim);

    if (active(1)) {
      art.appendChild(s("rect", { x: 372, y: 460, width: 320, height: 24, rx: 6, fill: C.warn, "fill-opacity": 0.1, stroke: C.warn, "stroke-opacity": 0.4 }));
    }
    addTxt(art, 380, 476, "1", { size: 8.5, weight: 700, fill: active(1) ? C.warn : C.dim, mono: true });
    tex(art, 396, 476, "s_n = q · k_n / √d", { size: 9.5, color: active(1) ? C.fg : C.dim });

    if (active(2)) {
      art.appendChild(s("rect", { x: 372, y: 488, width: 320, height: 58, rx: 6, fill: C.teal, "fill-opacity": 0.1, stroke: C.teal, "stroke-opacity": 0.4 }));
    }
    addTxt(art, 380, 504, "2", { size: 8.5, weight: 700, fill: active(2) ? C.teal : C.dim, mono: true });
    tex(art, 396, 504, "m_n = max(m_o, s_n)  ·  α = exp(m_o − m_n)", { size: 8.9, color: active(2) ? C.fg : C.dim });
    tex(art, 396, 522, "p = exp(s_n − m_n)", { size: 9.2, color: active(2) ? C.fg : C.dim });
    tex(art, 396, 539, "ℓ_n = α · ℓ_o + p", { size: 9.2, color: active(2) ? C.fg : C.dim });

    if (active(3)) {
      art.appendChild(s("rect", { x: 372, y: 550, width: 320, height: 38, rx: 6, fill: C.purple, "fill-opacity": 0.1, stroke: C.purple, "stroke-opacity": 0.4 }));
    }
    addTxt(art, 380, 566, "3", { size: 8.5, weight: 700, fill: active(3) ? C.purple : C.dim, mono: true });
    tex(art, 396, 566, "Õ_n = α · Õ_o + p · V_n", { size: 9.4, color: active(3) ? C.fg : C.dim });
    tex(art, 396, 582, "O = Õ / ℓ  (once after the last K/V tile)", { size: 8.5, color: active(3) ? C.teal : C.dim });

    const tileFoot = s("text", { x: 376, y: 603, fill: C.dim, "font-size": 7.7, "font-family": "inherit" });
    const tf1 = s("tspan");
    tf1.textContent = "For a B";
    const tfSub = s("tspan", { dy: "2", "font-size": "6.2" });
    tfSub.textContent = "c";
    const tf2 = s("tspan", { dy: "-2" });
    tf2.textContent = "-wide K/V tile, max/sum are row-wise; divide Õ by ℓ once at end.";
    tileFoot.append(tf1, tfSub, tf2);
    art.appendChild(tileFoot);

    // Controls + stage caption.
    svgBtn(art, 20, 626, 82, "▶ Step", () => { stepTileOnce(); });
    svgBtn(art, 110, 626, 100, tilePlaying ? "⏸ Pause" : "▶ Run", () => { toggleTile(); });
    svgBtn(art, 218, 626, 82, "↺ Reset", () => { resetTile(); });
    addTxt(art, 316, 643, "Q " + (q + 1) + " / 4 · step " + tileStep + " / 3", { size: 9.2, fill: C.dim, mono: true });

    const stage = [
      "Press Step or Run. m, ℓ, and Õ carry over from one K/V tile to the next.",
      "1 · Form the new scaled logit: sₙ = q · kₙ / √d.",
      "2 · Update m and α = exp(mₒ − mₙ), rescale ℓ, and form p = exp(sₙ − mₙ).",
      "3 · Rescale Õ by α and add p·Vₙ; divide by ℓ once after the final K/V tile.",
    ][tileStep];
    addTxt(art, 20, 676, stage, { size: 9.5, fill: C.fg });
  }

  /* ------------------------------ section 6 ------------------------------ */

  function drawKernels(art: SVGGElement): void {
    const versions = [
      { v: "v1", year: "2022", hw: "A100 · SM80", note: "IO-aware tiling", color: C.dim },
      { v: "v2", year: "2023", hw: "A100 / H100", note: "work partitioning", color: C.teal },
      { v: "v3", year: "2024", hw: "H100 · SM90", note: "TMA · WGMMA · FP8", color: C.accent },
      { v: "v4", year: "2025", hw: "B200 · SM100", note: "tcgen05 · TMEM", color: C.ok },
    ];
    const w = 152;
    const gap = 24;
    const x0 = 20;
    const y = 26;
    const reduced = prefersReducedMotion();

    versions.forEach((item, i) => {
      const x = x0 + i * (w + gap);
      panelCard(art, x, y, w, 94, "", item.color, { stroke: item.color, strokeOpacity: 0.65 });
      art.appendChild(
        s("rect", { x: x + 10, y, width: w - 20, height: 2.5, rx: 1.25, fill: item.color, "fill-opacity": 0.85 }),
      );
      addTxt(art, x + 14, y + 28, item.v, { size: 14, weight: 700, fill: item.color, mono: true });
      addTxt(art, x + w - 14, y + 27, item.year, { size: 8.5, fill: C.dim, anchor: "end", mono: true });
      addTxt(art, x + 14, y + 54, item.hw, { size: 8.8, fill: C.fg, mono: true });
      addTxt(art, x + 14, y + 74, item.note, { size: 8.5, fill: C.dim });

      if (i < versions.length - 1) {
        const segPhase = kernelAmbient * 3;
        const beadT = !reduced && segPhase >= i && segPhase < i + 1 ? segPhase - i : undefined;
        quadPath(
          art,
          { x: x + w + 2, y: y + 47 },
          { x: x + w + gap / 2, y: y + 47 },
          { x: x + w + gap - 3, y: y + 47 },
          {
            stroke: C.dim,
            width: 1.3,
            opacity: 0.75,
            markerEnd: mid("d"),
            beadT,
            beadColor: versions[i + 1].color,
            beadR: 2.8,
          },
        );
      }
    });
    addTxt(art, 20, 146, "same math · one forward pass · each release moves the schedule onto newer memory and matrix units", {
      size: 8.8,
      fill: C.dim,
    });
  }

  /* ------------------------------- dispatch -------------------------------- */

  const draws = [drawMemory, drawDefinition, drawNaive, drawFused, drawTiling, drawKernels];

  function renderSection(i: number): void {
    const { art, controls } = secEls[i];
    currentSecIdx = i;
    currentControls = controls;
    controls.beginFrame();
    while (art.firstChild) art.removeChild(art.firstChild);
    draws[i](art);
    controls.endFrame();
    currentControls = null;
  }

  function render(): void {
    for (let i = 0; i < secEls.length; i++) renderSection(i);
  }

  render();
  ensureLoop();

  return {
    reset(): void {
      arch = "gpu";
      archTween = 1;
      memAmbient = 0;

      stopAttn();
      activeQ = 0;
      attnStep = 1;
      attnPhase = 0;
      osDone = [false, false, false, false];

      stopNaive();
      naiveStep = 0;
      naiveFromMs = 0;
      naiveToMs = 0;
      naiveTween = 1;

      fusedAmbient = 0;

      stopTile();
      tileQ = 0;
      tileStep = 0;
      tilePhase = 0;
      tileDone = [false, false, false, false];

      kernelAmbient = 0;

      render();
      ensureLoop();
    },
    destroy(): void {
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

export default flash;
