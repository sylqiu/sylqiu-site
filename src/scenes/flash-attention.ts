/**
 * Illustration: FlashAttention, from the definition to kernels.
 *
 * 1  attention by definition
 * 2  GPU and TPU memory architectures
 * 3  tiling + online softmax, focused on data movement
 * 4  variants: masks, layouts, precision, platforms
 * 5  tiling + online softmax, focused on data movement
 * 6  kernels: v1 -> v4, PyTorch, Triton, CUTLASS, Blackwell, ROCm, Pallas, FP8
 */
import type { SceneFactory } from "../lib/registry.ts";
import { styleCodeBlocks, escapeHtml } from "../lib/code-highlight.ts";
import {
  C,
  MOTION,
  s,
  txtInto,
  attachSvgControls,
  type TxtOpts,
  type SvgControls,
  type SvgButtonOpts,
} from "../lib/illustration-kit.ts";

const VB_W = 720;
let currentArt: SVGGElement | null = null;
let currentControls: SvgControls | null = null;

function txt(x: number, y: number, content: string, o: TxtOpts = {}): SVGTextElement {
  if (!currentArt) throw new Error("txt() called outside a draw");
  return txtInto(currentArt, x, y, content, o);
}

function marker(id: string, color: string): SVGMarkerElement {
  const m = s("marker", {
    id,
    viewBox: "0 0 10 10",
    refX: "9",
    refY: "5",
    markerWidth: "5",
    markerHeight: "5",
    orient: "auto-start-reverse",
  });
  m.appendChild(s("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: color }));
  return m;
}

function arrow(art: SVGGElement, x1: number, y1: number, x2: number, y2: number, color: string, id: string, width = 1.2): void {
  art.appendChild(s("line", { x1, y1, x2, y2, stroke: color, "stroke-width": width, "marker-end": "url(#" + id + ")" }));
}

function svgBtn(
  _art: SVGGElement,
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

interface Sec {
  id: string;
  title: string;
  blurb: string;
  h: number;
  prose?: string[];
}

const SECS: Sec[] = [
  {
    id: "memory",
    title: "Hardware preliminary",
    blurb:
      "The CPU orchestrates; GPU programs stage tiles explicitly through SMEM and rely on caches; TPU programs hand tiles to the compiler, which schedules CMEM and the MXU. Unified memory removes explicit copies, but not HBM bandwidth.",
    h: 590,
  },
  {
    id: "definition",
    title: "Attention as softmax(QK^T)V",
    blurb:
      "Take one query Q, pair it with every key K and get those logits, then turn them into weights with a softmax, then pair each weight with its value V and sum.",
    h: 510,
  },
  {
    id: "naive",
    title: "Naive implementation",
    blurb:
      "If implemented as above, a sequence of kernels will be launched and the N×N score and probability matrices will be materialized in HBM. The trace shows CPU launches, HBM reads/writes, compute-active time, and the memory and communication traffic bill.",
    h: 492,
  },
  {
    id: "fused",
    title: "Fused attention: one kernel, no intermediates",
    blurb:
      "The same workload through PyTorch's fused SDPA. One kernel reads Q/K/V and writes O; S and P never exist as whole tensors. This is the memory-efficient SM75 path, not exactly FlashAttention, but very close.",
    h: 446,
  },
  {
    id: "tiling",
    title: "FlashAttention: better scale up KV with online-softmax update",
    blurb:
      "Q meets the new K to form a logit s. That logit updates the running maximum m and the running denominator ℓ, and produces the new weight p = exp(s − m). Then p, ℓ and the new V flow can be used to update O: p·V is accumulated and ℓ normalizes the result. Everything can be done in one kernel.",
    h: 670,
  },

];

const N = 4;
const D = 3;
const QVALS = Array.from({ length: N }, (_, i) =>
  Array.from({ length: D }, (_, j) => Math.sin((i + 1) * 0.7 + (j + 1) * 0.4)),
);
const KVALS = Array.from({ length: N }, (_, i) =>
  Array.from({ length: D }, (_, j) => Math.cos((i + 1) * 0.5 + (j + 1) * 0.8)),
);
const VALUES = Array.from({ length: N }, (_, i) =>
  Array.from({ length: D }, (_, j) => Math.cos(i * 1.1 + j * 0.7)),
);
const SCORES = QVALS.map((q) =>
  KVALS.map((k) => q.reduce((sum, qv, idx) => sum + qv * k[idx], 0) / Math.sqrt(D)),
);

interface CodeSample {
  title: string;
  lang: "python" | "cuda" | "cpp";
  tag: string;
  note: string;
  code: string;
  refs: string;
}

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
// sQ_desc, sK_desc, and idesc come from the enclosing CUTLASS kernel.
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
    float m[BQ], l[BQ], acc[BQ][D];
    for (int kt = 0; kt < num_k_tiles; ++kt) {
      barK.wait(0);   // wait for the K tile
      // WGMMA: warpgroup matrix multiply-accumulate. ScaleOut::Zero
      // overwrites the accumulator; ScaleOut::One accumulates into it.
      wgmma(acc, sQ, sK, GMMA::ScaleOut::Zero);   // S = Q K^T
      online_softmax(acc, m, l);                  // rescale by exp(m_old - m_new)
      barV.wait(0);   // wait for the V tile
      wgmma(acc, acc, sV, GMMA::ScaleOut::One);   // O += P V
    }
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
      "Blackwell's tcgen05 path moves the accumulator out of registers into Tensor Memory (TMEM). tcgen05_alloc reserves TMEM columns and returns an address; tcgen05_mma issues the 2-SM matrix instruction; idesc is the instruction descriptor (dtype, shape, transpose); tcgen05_commit and mma_bar order completion; tcgen05_ld/st move the softmax tile between TMEM and registers. elect_one_sync picks one thread for the allocation.",
    code: `// Sketch, not a full TU: BQ, BK, D, num_k_tiles, sQ_desc, sK_desc,
// sV_desc, and idesc come from the enclosing kernel.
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
    // idesc describes operand dtype/shape/transpose; ScaleOut::Zero resets.
    tcgen05_mma(tmem_addr + 0, sQ_desc, sK_desc, idesc,
                GMMA::ScaleOut::Zero, mma_bar);
    tcgen05_commit(mma_bar);   // make the MMA visible to the barrier
    mma_bar.wait(0);

    // tcgen05_ld/st copy between TMEM and registers around the softmax.
    tcgen05_ld(tmem_addr + 0, s_reg);     // S tile -> registers
    online_softmax(s_reg, m, l);
    tcgen05_st(s_reg, tmem_addr + 0);     // P tile -> TMEM
    barV.wait(0);
    tcgen05_mma(tmem_addr + 256, tmem_addr + 0, sV_desc, idesc,
                GMMA::ScaleOut::One, mma_bar);   // O += P V
  }
}`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/Dao-AILab/flash-attention">Dao-AILab/flash-attention (v4)</a> · <a href="https://docs.nvidia.com/cuda/cuda-c-programming-guide/">CUDA tcgen05 / TMEM guide</a></p>',
  },
  {
    title: "AMD ROCm (CDNA3)",
    lang: "python",
    tag: "MI300 · MFMA",
    note:
      "CDNA3 is AMD's data-center GPU architecture, and MFMA is its matrix instruction. The Triton loop is the same as the NVIDIA card, but the launch knobs differ: matrix_instr_nonkdim=32 selects 32x32 MFMA shapes, waves_per_eu controls how many wavefronts share a compute unit, and num_stages pipelines shared-memory (LDS) loads. grid is the number of programs; each owns BLOCK_M query rows.",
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

# grid = number of programs. num_warps/num_stages and the MFMA shape
# are launch-time tuning knobs; waves_per_eu limits occupancy per CU.
_attn_fwd_rocm[(grid_m, grid_h)](..., num_warps=8, num_stages=2,
                                 matrix_instr_nonkdim=32, waves_per_eu=1)`,
    refs:
      '<p class="ill-refs"><a href="https://github.com/ROCm/composable_kernel">Composable Kernel</a> · <a href="https://rocm.docs.amd.com/">ROCm docs</a> · <a href="https://github.com/triton-lang/triton">Triton on AMD</a></p>',
  },
  {
    title: "TPU Pallas",
    lang: "python",
    tag: "TPU v5e / v6e",
    note:
      "Pallas is JAX's kernel language for TPU and GPU. pl.pallas_call launches a kernel over a grid; pl.BlockSpec says which slice of each input the program sees and how the block index maps to it. q_ref[...] reads the block and o_ref[...] = ... writes it. jnp is JAX's NumPy-like API; jax.ShapeDtypeStruct declares the output shape and dtype. XLA maps the block to CMEM and the MXU.",
    code: `import jax
import jax.numpy as jnp
from jax.experimental import pallas as pl

# Pallas passes each input as a ref (a view of one block), not a whole tensor.
def flash_kernel(q_ref, k_ref, v_ref, o_ref, *, BQ: int, BK: int, D: int):
    # q_ref[...] reads the current block into a JAX array; astype is a cast.
    q = q_ref[...].astype(jnp.float32)

    # Running softmax state. jnp.full/zeros allocate arrays on the TPU.
    m = jnp.full((BQ,), -jnp.inf, jnp.float32)
    l = jnp.zeros((BQ,), jnp.float32)
    acc = jnp.zeros((BQ, D), jnp.float32)

    for kt in range(k_ref.shape[0]):
        k = k_ref[kt].astype(jnp.float32)
        v = v_ref[kt].astype(jnp.float32)

        # jnp.dot lowers to the MXU; k.T is a transpose view.
        s = jnp.dot(q, k.T) * (1.0 / jnp.sqrt(D))
        # jnp.max(..., axis=1) reduces each row; jnp.maximum is elementwise.
        m_new = jnp.maximum(m, jnp.max(s, axis=1))
        alpha = jnp.exp(m - m_new)
        p = jnp.exp(s - m_new[:, None])
        l = l * alpha + jnp.sum(p, axis=1)
        # [:, None] broadcasts the row scale across the D columns.
        acc = acc * alpha[:, None] + jnp.dot(p.astype(v.dtype), v)
        m = m_new

    # o_ref[...] = ... writes the output block back to HBM.
    o_ref[...] = (acc / l[:, None]).astype(o_ref.dtype)

# pl.pallas_call launches the kernel. grid says how many programs run;
# each BlockSpec maps a program index to an input/output block.
def flash_attention(q, k, v, BQ=128, BK=128):
    return pl.pallas_call(
        flash_kernel,
        grid=(q.shape[0] // BQ,),
        in_specs=[
            pl.BlockSpec((BQ, q.shape[-1]), lambda i: (i, 0)),
            pl.BlockSpec((q.shape[0] // BK, BK, k.shape[-1]), lambda i: (0, 0, 0)),
            pl.BlockSpec((q.shape[0] // BK, BK, v.shape[-1]), lambda i: (0, 0, 0)),
        ],
        out_specs=pl.BlockSpec((BQ, v.shape[-1]), lambda i: (i, 0)),
        out_shape=jax.ShapeDtypeStruct((q.shape[0], v.shape[-1]), q.dtype),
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
v8, v_scale = per_tile_quant(v, axis=-1, dtype=tl.float8e4nv)

# The dot sees fp8 operands; the per-tile scales are applied afterwards.
s = tl.dot(q8, tl.trans(k8)) * (q_scale[:, None] * k_scale[None, :]) * sm_scale
m_new = tl.maximum(m_i, tl.max(s, 1))
p = tl.exp(s - m_new[:, None])
l_i = l_i * tl.exp(m_i - m_new) + tl.sum(p, 1)
# Cast p down for the P @ V dot, then undo v_scale in fp32.
acc = acc * tl.exp(m_i - m_new)[:, None] + tl.dot(p.to(tl.float8e4nv), v8) * v_scale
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
    '<p class="kernel-note"><strong>Reading guide.</strong> B/H/N/D mean batch, heads, sequence length, and head dimension. BQ/BK and BLOCK_M/BLOCK_N are tile sizes. HBM is global memory; SMEM/LDS is per-SM shared memory; TMEM is Blackwell tensor memory; CMEM is TPU on-chip memory. MMA, WGMMA, tcgen05, MFMA, and MXU are matrix instructions or units. Strides are in elements, not bytes.</p>';
  const table =
    '<div class="kernel-table-wrap"><table class="kernel-table">' +
    '<thead><tr><th>Release</th><th>Year</th><th>Hardware</th><th>Schedule change</th></tr></thead><tbody>' +
    '<tr><td>v1</td><td>2022</td><td>A100 · SM80</td><td>IO-aware tiling; recompute S/P instead of storing them.</td></tr>' +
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

SECS.push({
  id: "kernels",
  title: "Kernel implementations: versions and hardware variants",
  blurb:
    "v1 through v4 keep the same online-softmax math and move it across memory hierarchies and matrix units. Below: a representative kernel for each path, from the PyTorch dispatch to Triton, CUTLASS on Hopper, tcgen05 on Blackwell, ROCm, Pallas on TPU, and the FP8 variant.",
  h: 160,
  prose: buildKernelProse(),
});

const VARIANTS: Array<{ title: string; color: string; detail: string }> = [
  { title: "Causal", color: C.accent, detail: "Mask S where key > query. Whole tiles above the diagonal are skipped; diagonal tiles apply the mask before the online update." },
  { title: "Sliding window", color: C.ok, detail: "Only K/V tiles within a window of the query tile are loaded. Traffic scales with the window, not the full sequence." },
  { title: "Block-sparse", color: C.warn, detail: "Load only selected K/V blocks. The inner kernel is unchanged; the scheduler decides which blocks exist." },
  { title: "GQA / MQA", color: C.purple, detail: "Several query heads share one K/V head. Reuse the K/V tile across query heads to cut bandwidth and increase arithmetic intensity." },
  { title: "Varlen / paged", color: C.teal, detail: "Sequences are ragged or stored in blocks. The kernel reads per-sequence offsets and block tables; the tile loop stays the same." },
  { title: "CUDA / CUTLASS", color: C.accent, detail: "CuTe layouts, TMA, WGMMA, and TMEM. This is the lowest-level and usually fastest path on NVIDIA GPUs." },
  { title: "Triton / ROCm", color: C.ok, detail: "Triton expresses tiles in Python; AMD CDNA uses Composable Kernel or Triton. The matrix-core instructions differ." },
  { title: "TPU / Pallas", color: C.purple, detail: "The compiler manages CMEM and DMA; the MXU is a systolic array. Block shapes and masks are explicit in Pallas." },
  { title: "FP8 / FP4", color: C.warn, detail: "Quantize operands with per-block scales. Softmax and the running denominator stay in higher precision to protect accuracy." },
  { title: "v1 → v4", color: C.teal, detail: "The math is fixed; the schedule evolves from IO-aware tiling to work partitioning, Hopper asynchrony, and Blackwell co-design." },
];

const flash: SceneFactory = (host) => {
  let attnStep = 1;
  let attnPlaying = false;
  let activeQ = 0;
  let attnPhaseT = 0;
  let osDone = [false, false, false, false];
  let attnRaf: number | null = null;
  let attnLast = 0;
  let attnSingle = false;
  let arch: "gpu" | "tpu" = "gpu";
  let naiveStep = 0;
  let naivePlaying = false;
  let naiveTimer: number | null = null;
  let tileStep = 0;
  let tilePlaying = false;
  let tileTimer: number | null = null;
  let tileQ = 0;
  const tileDone = [false, false, false, false];
  let tilePhase = 0;
  let tileRaf: number | null = null;
  let tileLast = 0;
  let tileSingle = false;
  let causal = false;

  const root = document.createElement("div");
  root.className = "ill";

  const secEls: Array<{ svg: SVGSVGElement; art: SVGGElement; controls: SvgControls; ctl: HTMLElement; section: HTMLElement }> = [];
  SECS.forEach((sec, secIndex) => {
    const section = document.createElement("section");
    section.className = "ill-sec";
    section.id = "ill-" + sec.id;
    const head = document.createElement("div");
    head.className = "ill-sec-head";
    const h2 = document.createElement("h2");
    h2.textContent = secIndex + 1 + " · " + sec.title;
    const ctl = document.createElement("div");
    ctl.className = "ill-sec-ctl";
    head.append(h2, ctl);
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
    const art = s("g", { class: "ill-art" });
    svg.appendChild(art);
    const controls = attachSvgControls(svg, art);
    fig.appendChild(svg);
    section.append(head, blurb, fig);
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
    secEls.push({ svg, art, controls, ctl, section });
  });
  host.appendChild(root);

  const visible = new Set<number>();
  let io: IntersectionObserver | null = null;
  if ("IntersectionObserver" in window) {
    io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idx = secEls.findIndex((x) => x.section === entry.target);
          if (idx < 0) continue;
          if (entry.isIntersecting) visible.add(idx);
          else visible.delete(idx);

          // Do not burn frames on a scene the reader cannot see.
          if (idx === 1 && entry.isIntersecting && attnPlaying && attnRaf === null) {
            attnLast = performance.now();
            attnRaf = window.requestAnimationFrame(attnTick);
          } else if (idx === 1 && !entry.isIntersecting && attnRaf !== null) {
            window.cancelAnimationFrame(attnRaf);
            attnRaf = null;
          }
          if (idx === 4 && entry.isIntersecting && tilePlaying && tileRaf === null) {
            tileLast = performance.now();
            tileRaf = window.requestAnimationFrame(tickTile);
          } else if (idx === 4 && !entry.isIntersecting && tileRaf !== null) {
            window.cancelAnimationFrame(tileRaf);
            tileRaf = null;
          }
        }
      },
      { rootMargin: "160px 0px" },
    );
    for (const { section } of secEls) io.observe(section);
  }

  const draws = [drawMemory, drawDefinition, drawNaive, drawFused, drawTiling, drawKernels];

  function renderSection(i: number): void {
    const { art, controls } = secEls[i];
    // Controls live in a sibling <g> that is never cleared. Keeping the same
    // nodes is what makes taps reliable on mobile while the art animates.
    currentControls = controls;
    controls.beginFrame();
    while (art.firstChild) art.removeChild(art.firstChild);
    currentArt = art;
    draws[i](art);
    controls.endFrame();
    currentArt = null;
    currentControls = null;
  }

  function render(): void {
    for (let i = 0; i < secEls.length; i++) renderSection(i);
  }

  /* ------------------------------ section 1 ------------------------------ */

  function drawMatrix(
    art: SVGGElement,
    x: number,
    y: number,
    rows: number,
    cols: number,
    cell: number,
    values: number[][],
    color: string,
    active: boolean,
    showValues: boolean,
  ): void {
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < cols; j++) {
        const v = values[i]?.[j] ?? 0;
        const m = Math.min(1, Math.abs(v));
        const fill = active ? color : C.panel2;
        art.appendChild(
          s("rect", {
            x: x + j * cell,
            y: y + i * cell,
            width: cell - 2,
            height: cell - 2,
            rx: 2,
            fill,
            "fill-opacity": active ? 0.12 + 0.55 * m : 0.5,
            stroke: active ? color : C.line,
            "stroke-opacity": active ? 0.7 : 0.5,
          }),
        );
        if (showValues) {
          art.appendChild(txt(x + j * cell + 5, y + i * cell + 12, v.toFixed(1), { size: 6.5, mono: true, fill: active ? C.fg : C.dim }));
        }
      }
    }
  }

  function drawDefinition(art: SVGGElement): void {
    art.appendChild(marker("arw-def", C.dim));
    const qx = 30;
    const qw = 70;
    const ky = 70;
    const kw = 70;
    const sy = 150;
    const wy = 232;
    const vy = 310;
    const qys = [80, 130, 180, 230];
    const kxs = [180, 275, 370, 465];
    const phase = Math.min(1, Math.max(0, attnPhaseT));
    const ease = MOTION.ease(phase);
    const qCenter = { x: qx + qw / 2, y: qys[activeQ] + 15 };
    const oY = qys[activeQ] + 15;
    const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

    txt(20, 24, "one Q  →  every K  →  softmax  →  every V  →  one O", { size: 10, weight: 700, fill: C.fg });
    txt(20, 40, "each Q loops over the K/V tokens; the animation runs the loop for you", { size: 8.5, fill: C.dim });

    txt(qx, 58, "Q loop", { size: 9, weight: 700, fill: C.dim });
    qys.forEach((y, i) => {
      const active = i === activeQ;
      art.appendChild(s("rect", { x: qx, y, width: qw, height: 30, rx: 6, fill: active ? C.accent : C.panel2, "fill-opacity": active ? 0.18 : 0.55, stroke: active ? C.accent : C.line, "stroke-width": active ? 1.6 : 1 }));
      txt(qx + qw / 2, y + 19, "Q", { anchor: "middle", size: 11, weight: 700, fill: active ? C.fg : C.dim, mono: true });
    });
    txt(qx, 272, "one Q at a time", { size: 8.5, fill: C.dim });

    txt(180, 58, "K loop · every key", { size: 9, weight: 700, fill: C.dim });
    txt(180, 296, "V loop · every value", { size: 9, weight: 700, fill: C.dim });

    const chip = (cx: number, cy: number, label: string, color: string, opacity: number, w = 32, h = 20): void => {
      if (opacity <= 0.02) return;
      art.appendChild(s("rect", { x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: 5, fill: color, "fill-opacity": 0.08 + 0.16 * opacity, stroke: color, "stroke-opacity": 0.6 * opacity }));
      txt(cx, cy + 3.5, label, { anchor: "middle", size: 7.5, fill: color, mono: true });
    };

    kxs.forEach((x, i) => {
      const target = { x: x + kw / 2, y: sy };

      // K and V tokens.
      art.appendChild(s("rect", { x, y: ky, width: kw, height: 30, rx: 6, fill: attnStep >= 1 ? C.ok : C.panel2, "fill-opacity": attnStep >= 1 ? 0.16 : 0.55, stroke: attnStep >= 1 ? C.ok : C.line }));
      txt(x + kw / 2, ky + 19, "K", { anchor: "middle", size: 11, weight: 700, fill: attnStep >= 1 ? C.fg : C.dim, mono: true });
      const vOn = attnStep >= 3;
      art.appendChild(s("rect", { x, y: vy, width: kw, height: 30, rx: 6, fill: vOn ? C.purple : C.panel2, "fill-opacity": vOn ? 0.16 : 0.55, stroke: vOn ? C.purple : C.line }));
      txt(x + kw / 2, vy + 19, "V", { anchor: "middle", size: 11, weight: 700, fill: vOn ? C.fg : C.dim, mono: true });

      // Step 1: all Q/K pairs merge in one pass.
      if (attnStep === 1 && phase > 0 && phase < 0.9) {
        const qp = { x: qCenter.x + (target.x - qCenter.x) * ease, y: qCenter.y + (target.y - qCenter.y) * ease };
        const kp = { x: target.x, y: ky + 15 + (target.y - (ky + 15)) * ease };
        chip(qp.x, qp.y, "Q", C.accent, 0.95);
        chip(kp.x, kp.y, "K", C.ok, 0.95);
      }
      if (attnStep === 1 && phase > 0.68) {
        chip(target.x, target.y, "logit", C.warn, 1, 44, 20);
      }

      // Step 2: logits flow into a denominator, then normalize into weights.
      if (attnStep === 2 && phase < 0.52) {
        const mt = clamp01(phase / 0.52);
        const me = 1 - Math.pow(1 - mt, 3);
        chip(target.x + (360 - target.x) * me, sy + (190 - sy) * me, "logit", C.warn, 1, 44, 20);
      }
      if (attnStep >= 2) {
        const grow = attnStep === 2 ? clamp01((phase - 0.42) / 0.58) : 1;
        const widths = [28, 48, 58, 36];
        const bw = Math.max(3, widths[i] * grow);
        art.appendChild(s("rect", { x: target.x - bw / 2, y: wy, width: bw, height: 10, rx: 5, fill: C.ok, "fill-opacity": 0.75, stroke: C.ok, "stroke-opacity": 0.8 }));
      }

      // Step 3: each weight merges with its V, then the weighted values flow into O.
      if (attnStep >= 3) {
        const merge = clamp01(phase / 0.45);
        const me = 1 - Math.pow(1 - merge, 3);
        const vx = x + kw / 2;
        if (merge < 0.98) {
          chip(vx, wy + 10 + (vy + 15 - (wy + 10)) * me, "w", C.ok, 1, 22, 16);
        }
        const wvOp = clamp01((merge - 0.55) / 0.2) * (1 - clamp01((phase - 0.48) / 0.2));
        if (wvOp > 0.02) {
          chip(vx, vy + 15, "w·V", C.purple, wvOp, 34, 16);
        }
        const flow = clamp01((phase - 0.45 - i * 0.05) / 0.5);
        if (flow > 0 && flow < 1) {
          chip(vx + (640 - vx) * flow, vy + 15 + (oY - (vy + 15)) * flow, "w·V", C.purple, 1 - flow, 34, 16);
        }
      }
    });

    // Step 2 denominator.
    if (attnStep === 2) {
      const op = clamp01((phase - 0.2) / 0.25);
      chip(360, 190, "Σ", C.teal, op, 44, 24);
      if (op > 0.2) txt(360, 214, "denominator", { anchor: "middle", size: 7.5, fill: C.teal });
    } else if (attnStep === 1) {
      txt(170, sy - 5, "logits", { size: 8.5, fill: C.warn, anchor: "end" });
    }
    if ((attnStep === 2 && clamp01((phase - 0.42) / 0.58) > 0) || attnStep >= 3) {
      txt(170, wy + 8, "weights", { size: 8.5, fill: C.ok, anchor: "end" });
    }

    txt(590, 58, "O loop · one per Q", { size: 9, weight: 700, fill: C.dim });
    qys.forEach((y, i) => {
      const active = i === activeQ;
      const done = osDone[i];
      const lit = done || (active && attnStep >= 3);
      art.appendChild(s("rect", { x: 590, y, width: 100, height: 30, rx: 6, fill: lit ? C.purple : C.panel2, "fill-opacity": lit ? (done ? 0.22 : 0.12 + 0.1 * phase) : 0.55, stroke: lit ? C.purple : C.line, "stroke-width": active ? 1.5 : 1 }));
      txt(640, y + 19, "O", { anchor: "middle", size: 11, weight: 700, fill: lit ? C.fg : C.dim, mono: true });
    });
    txt(590, 272, "one O per Q", { size: 8.5, fill: C.dim });

    const stage = [
      "",
      "1 · Merge the active Q with every K at once; each pair becomes a logit.",
      "2 · Merge the logits into the softmax denominator; normalize them into weights.",
      "3 · Merge each weight with its V; sum the weighted values into O. Then the next Q begins.",
    ][attnStep];
    txt(20, 424, stage, { size: 10, fill: C.fg });

    svgBtn(art, 20, 446, 82, "▶ Step", () => { stepAttn(); });
    svgBtn(art, 110, 446, 92, attnPlaying ? "⏸ Pause" : "▶ Run", () => { toggleAttn(); });
    svgBtn(art, 210, 446, 80, "↺ Reset", () => { resetAttn(); });
    txt(305, 464, "step " + attnStep + " / 3", { size: 9.5, fill: C.dim, mono: true });
    txt(20, 492, "The inner loop is over K/V; the outer loop is over Q.", { size: 9, fill: C.dim });
  }

  function softmaxRows(values: number[][]): number[][] {
    return values.map((row) => {
      const m = Math.max(...row);
      const e = row.map((v) => Math.exp(v - m));
      const sum = e.reduce((a, b) => a + b, 0);
      return e.map((v) => v / sum);
    });
  }

  function outputVals(): number[][] {
    const p = softmaxRows(SCORES);
    return p.map((row) => {
      const out: number[] = [];
      for (let j = 0; j < D; j++) {
        let sum = 0;
        for (let k = 0; k < N; k++) sum += row[k] * VALUES[k][j];
        out.push(sum);
      }
      return out;
    });
  }

  function renderDefinition(): void {
    renderSection(1);
  }

  function stopAttn(): void {
    attnPlaying = false;
    if (attnRaf !== null) {
      window.cancelAnimationFrame(attnRaf);
      attnRaf = null;
    }
  }

  function startAttn(single = false): void {
    if (attnRaf !== null) {
      window.cancelAnimationFrame(attnRaf);
      attnRaf = null;
    }
    attnPlaying = true;
    attnSingle = single;
    attnLast = performance.now();
    renderDefinition();
    attnRaf = window.requestAnimationFrame(attnTick);
  }

  function attnTick(now: number): void {
    attnRaf = null;
    if (!attnPlaying) return;
    const dt = Math.min(0.05, (now - attnLast) / 1000);
    attnLast = now;
    const duration = MOTION.seconds(attnStep === 1 ? 1.15 : attnStep === 2 ? 1.25 : 1.35);
    attnPhaseT += dt / duration;

    if (attnPhaseT >= 1) {
      attnPhaseT = 0;
      if (attnStep === 1) {
        if (attnSingle) {
          attnPhaseT = 1;
          stopAttn();
          renderDefinition();
          return;
        }
        attnStep = 2;
      } else if (attnStep === 2) {
        if (attnSingle) {
          attnPhaseT = 1;
          stopAttn();
          renderDefinition();
          return;
        }
        attnStep = 3;
      } else {
        osDone[activeQ] = true;
        if (attnSingle) {
          attnPhaseT = 1;
          stopAttn();
          renderDefinition();
          return;
        }
        activeQ = (activeQ + 1) % 4;
        attnStep = 1;
      }
    }

    renderDefinition();
    if (attnPlaying && (io === null || visible.has(1))) attnRaf = window.requestAnimationFrame(attnTick);
  }

  function stepAttn(): void {
    stopAttn();
    if (attnPhaseT > 0) {
      if (attnStep === 1) {
        attnStep = 2;
      } else if (attnStep === 2) {
        attnStep = 3;
      } else {
        activeQ = (activeQ + 1) % 4;
        attnStep = 1;
      }
      attnPhaseT = 0;
    }
    startAttn(true);
  }

  function toggleAttn(): void {
    if (attnPlaying) {
      stopAttn();
      renderDefinition();
      return;
    }
    startAttn(false);
  }

  function resetAttn(): void {
    stopAttn();
    activeQ = 0;
    attnStep = 1;
    attnPhaseT = 0;
    osDone = [false, false, false, false];
    renderDefinition();
  }

  /* ------------------------------ section 2 ------------------------------ */

  function drawMemory(art: SVGGElement): void {
    art.appendChild(marker("arw-mem", C.dim));
    const gpuOn = arch === "gpu";
    const tpuOn = arch === "tpu";

    const memBox = (x: number, y: number, w: number, h: number, title: string, sub: string, color: string, dim = false): void => {
      art.appendChild(s("rect", { x, y, width: w, height: h, rx: 7, fill: C.panel, "fill-opacity": dim ? 0.3 : 0.7, stroke: color, "stroke-opacity": dim ? 0.28 : 0.7 }));
      txt(x + 12, y + 15, title, { size: 10, weight: 700, fill: dim ? C.dim : color });
      txt(x + 12, y + h - 7, sub, { size: 8, fill: C.dim });
    };
    const speedBar = (x: number, y: number, w: number, frac: number, color: string, label: string, value: string): void => {
      txt(x, y + 8, label, { size: 8.5, fill: C.dim });
      art.appendChild(s("rect", { x, y: y + 12, width: w, height: 9, rx: 4.5, fill: C.panel2, stroke: C.line }));
      art.appendChild(s("rect", { x, y: y + 12, width: Math.max(2, w * Math.min(1, frac)), height: 9, rx: 4.5, fill: color, "fill-opacity": 0.85 }));
      txt(x + w, y + 8, value, { anchor: "end", size: 8.5, fill: color, mono: true });
    };

    // Host control plane.
    art.appendChild(s("rect", { x: 20, y: 20, width: 680, height: 52, rx: 9, fill: C.panel, "fill-opacity": 0.55, stroke: C.line }));
    txt(34, 40, "CPU host", { size: 11, weight: 700, fill: C.fg });
    txt(34, 56, "launches kernels · schedules DMA · owns page tables / coherence", { size: 8.5, fill: C.dim });
    txt(688, 40, "control plane", { size: 8, fill: C.dim, anchor: "end" });
    arrow(art, 185, 72, 185, 126, C.dim, "arw-mem");
    arrow(art, 535, 72, 535, 126, C.dim, "arw-mem");
    txt(195, 94, "launch / DMA", { size: 8, fill: C.dim });
    txt(545, 94, "launch / DMA", { size: 8, fill: C.dim });

    // GPU hierarchy.
    art.appendChild(s("rect", { x: 20, y: 100, width: 330, height: 240, rx: 10, fill: C.panel, "fill-opacity": gpuOn ? 0.4 : 0.18, stroke: C.accent, "stroke-opacity": gpuOn ? 0.55 : 0.2 }));
    txt(34, 118, "GPU", { size: 13, weight: 700, fill: gpuOn ? C.accent : C.dim });
    txt(335, 118, gpuOn ? "selected" : "dimmed", { size: 7.5, fill: gpuOn ? C.accent : C.dim, anchor: "end" });
    memBox(35, 128, 300, 42, "HBM3", "80 GB · 3.35 TB/s", C.accent, !gpuOn);
    memBox(95, 184, 180, 38, "L2 cache", "50 MB · shared by SMs", C.teal, !gpuOn);
    art.appendChild(s("rect", { x: 35, y: 238, width: 300, height: 86, rx: 8, fill: C.panel, "fill-opacity": gpuOn ? 0.55 : 0.25, stroke: C.accent, "stroke-opacity": gpuOn ? 0.5 : 0.2 }));
    txt(47, 256, "SM · streaming multiprocessor", { size: 9, weight: 700, fill: C.dim });
    txt(47, 274, "SMEM 228 KB · tensor cores", { size: 8.5, fill: gpuOn ? C.fg : C.dim, mono: true });
    txt(47, 292, "explicit tiling", { size: 8.5, fill: gpuOn ? C.fg : C.dim });
    txt(47, 308, "caches help; tiling decides", { size: 8.5, fill: gpuOn ? C.warn : C.dim });
    arrow(art, 185, 170, 185, 184, C.dim, "arw-mem");
    arrow(art, 185, 222, 185, 238, C.dim, "arw-mem");
    arrow(art, 210, 238, 210, 222, C.dim, "arw-mem");
    arrow(art, 210, 184, 210, 170, C.dim, "arw-mem");
    txt(220, 180, "3.35 TB/s", { size: 8, fill: gpuOn ? C.accent : C.dim, mono: true });
    txt(220, 233, "on-chip", { size: 8, fill: C.dim });

    // TPU hierarchy.
    art.appendChild(s("rect", { x: 370, y: 100, width: 330, height: 240, rx: 10, fill: C.panel, "fill-opacity": tpuOn ? 0.4 : 0.18, stroke: C.purple, "stroke-opacity": tpuOn ? 0.55 : 0.2 }));
    txt(384, 118, "TPU", { size: 13, weight: 700, fill: tpuOn ? C.purple : C.dim });
    txt(685, 118, tpuOn ? "selected" : "dimmed", { size: 7.5, fill: tpuOn ? C.purple : C.dim, anchor: "end" });
    memBox(385, 128, 300, 42, "HBM", "95 GB · 2.76 TB/s", C.purple, !tpuOn);
    memBox(445, 184, 180, 38, "CMEM", "compiler-managed SRAM", C.teal, !tpuOn);
    art.appendChild(s("rect", { x: 385, y: 238, width: 300, height: 86, rx: 8, fill: C.panel, "fill-opacity": tpuOn ? 0.55 : 0.25, stroke: C.purple, "stroke-opacity": tpuOn ? 0.5 : 0.2 }));
    txt(397, 256, "MXU + vector unit", { size: 9, weight: 700, fill: C.dim });
    txt(397, 274, "systolic array · softmax", { size: 8.5, fill: tpuOn ? C.purple : C.dim, mono: true });
    txt(397, 292, "compiler-scheduled DMA", { size: 8.5, fill: tpuOn ? C.fg : C.dim });
    txt(397, 308, "block shapes, not caches", { size: 8.5, fill: tpuOn ? C.warn : C.dim });
    arrow(art, 535, 170, 535, 184, C.dim, "arw-mem");
    arrow(art, 535, 222, 535, 238, C.dim, "arw-mem");
    arrow(art, 560, 238, 560, 222, C.dim, "arw-mem");
    arrow(art, 560, 184, 560, 170, C.dim, "arw-mem");
    txt(570, 180, "2.76 TB/s", { size: 8, fill: tpuOn ? C.purple : C.dim, mono: true });
    txt(570, 233, "on-chip", { size: 8, fill: C.dim });

    // Bandwidth ladder: transfer bandwidth, not compute throughput.
    art.appendChild(s("rect", { x: 20, y: 352, width: 680, height: 94, rx: 9, fill: C.panel, "fill-opacity": 0.55, stroke: C.teal, "stroke-opacity": 0.45 }));
    txt(34, 372, "bandwidth ladder · H100-class · approximate", { size: 9.5, weight: 700, fill: C.teal });
    const bwRows = [
      { label: "HBM", value: "3.35 TB/s", frac: 3.35 / 30, color: C.accent },
      { label: "L2 / on-chip path", value: "~10 TB/s", frac: 10 / 30, color: C.teal },
      { label: "SMEM → RF", value: "~30 TB/s agg.", frac: 1, color: C.ok },
    ];
    bwRows.forEach((row, i) => {
      const y = 382 + i * 16;
      txt(34, y + 8, row.label, { size: 8, fill: C.dim });
      art.appendChild(s("rect", { x: 150, y, width: 290, height: 8, rx: 4, fill: C.panel2, stroke: C.line }));
      art.appendChild(s("rect", { x: 150, y, width: Math.max(2, 290 * row.frac), height: 8, rx: 4, fill: row.color, "fill-opacity": 0.85 }));
      txt(455, y + 8, row.value, { size: 8, fill: row.color, mono: true });
    });
    txt(34, 438, "TB/s, approximate; compute FLOP/s is a separate axis", { size: 7.5, fill: C.dim });

    // Unified memory case.
    art.appendChild(s("rect", { x: 20, y: 462, width: 680, height: 70, rx: 9, fill: C.panel, "fill-opacity": 0.5, stroke: C.teal, "stroke-opacity": 0.45 }));
    txt(34, 482, "Unified memory · the case", { size: 10.5, weight: 700, fill: C.teal });
    txt(34, 500, "CPU and accelerator share one address space; no explicit H2D/D2H copies", { size: 8.5, fill: C.fg });
    txt(34, 516, "still HBM-bound; coherence and capacity are the trade-offs", { size: 8.5, fill: C.warn });

    svgBtn(art, 20, 548, 90, gpuOn ? "✓ GPU" : "GPU", () => { arch = "gpu"; renderSection(0); }, true, { pressed: gpuOn });
    svgBtn(art, 118, 548, 90, tpuOn ? "✓ TPU" : "TPU", () => { arch = "tpu"; renderSection(0); }, true, { pressed: tpuOn });
    txt(220, 566, "toggle target: architectures and scheduling differ", { size: 8.5, fill: C.dim });
  }

  /* ------------------------------ section 3 ------------------------------ */

  function stopNaive(): void {
    if (naiveTimer !== null) {
      window.clearTimeout(naiveTimer);
      naiveTimer = null;
    }
    naivePlaying = false;
  }

  function toggleNaive(): void {
    if (naivePlaying) {
      stopNaive();
      renderSection(2);
      return;
    }
    if (naiveStep >= 4) naiveStep = 0;
    naivePlaying = true;
    const tick = (): void => {
      if (!naivePlaying) return;
      if (naiveStep >= 4) {
        naivePlaying = false;
        naiveTimer = null;
        renderSection(2);
        return;
      }
      naiveStep += 1;
      renderSection(2);
      naiveTimer = window.setTimeout(tick, 950);
    };
    naiveTimer = window.setTimeout(tick, 500);
    renderSection(2);
  }

  function stepNaive(): void {
    stopNaive();
    naiveStep = naiveStep >= 4 ? 0 : naiveStep + 1;
    renderSection(2);
  }

  function resetNaive(): void {
    stopNaive();
    naiveStep = 0;
    renderSection(2);
  }

  function drawNaive(art: SVGGElement): void {
    const T = {
      total: 61.3,
      steps: [
        { label: "QKᵀ", cpu: [0.46, 6.06], gpu: [5.86, 15.61], kind: "tensor", kernel: "turing_fp16_s1688gemm", read: "Q, K", write: "S", readBytes: "32 MiB", writeBytes: "1 GiB", color: C.ok },
        { label: "scale/mask", cpu: [6.16, 6.34], gpu: [15.61, 24.38], kind: "vector", kernel: "vectorized_elementwise", read: "S", write: "S", readBytes: "1 GiB", writeBytes: "1 GiB", color: C.warn },
        { label: "softmax", cpu: [6.36, 10.33], gpu: [24.38, 54.11], kind: "vector", kernel: "cunn_SoftMaxForward", read: "S", write: "P", readBytes: "1 GiB", writeBytes: "1 GiB", color: C.warn },
        { label: "PV", cpu: [10.35, 10.60], gpu: [54.11, 61.25], kind: "tensor", kernel: "turing_fp16_s1688gemm", read: "P, V", write: "O", readBytes: "1.01 GiB", writeBytes: "16 MiB", color: C.ok },
      ],
    };
    const x0 = 150;
    const x1 = 680;
    const X = (ms: number): number => x0 + (ms / T.total) * (x1 - x0);
    const W = (ms: number): number => (ms / T.total) * (x1 - x0);
    const active = (i: number): boolean => naiveStep === i + 1;
    const done = (i: number): boolean => naiveStep > i + 1;
    const band = (x: number, y: number, w: number, color: string, label: string, on: boolean, h = 18, fontSize = 6.5): void => {
      art.appendChild(s("rect", { x, y, width: Math.max(2, w), height: h, rx: 3, fill: color, "fill-opacity": on ? 0.28 : 0.07, stroke: color, "stroke-opacity": on ? 0.95 : 0.22 }));
      const baseline = h <= 14 ? y + h - 3.5 : y + h / 2 + 2.5;
      if (w > 36) txt(x + 5, baseline, label, { size: fontSize, fill: on ? color : C.dim, mono: true });
    };

    txt(20, 24, "naive attention · real trace", { size: 11, weight: 700, fill: C.fg });
    txt(20, 42, "Tesla T4 · torch 2.11.0+cu130 · B=4 H=8 N=4096 D=64 · FP16", { size: 8, fill: C.dim });
    txt(688, 24, "wall 61.3 ms · GPU active 55.4 ms", { size: 8, fill: C.dim, anchor: "end" });
    txt(688, 42, "peak 2.22 GB", { size: 8, fill: C.warn, anchor: "end" });

    // Time-axis scale cues.
    txt(x0, 56, "0 ms", { size: 7, fill: C.dim, mono: true });
    txt(x1, 56, "61.3 ms", { size: 7, fill: C.dim, anchor: "end", mono: true });
    art.appendChild(s("line", { x1: x0, y1: 60, x2: x1, y2: 60, stroke: C.line, "stroke-opacity": 0.7 }));
    art.appendChild(s("line", { x1: x0, y1: 58, x2: x0, y2: 62, stroke: C.dim, "stroke-opacity": 0.6 }));
    art.appendChild(s("line", { x1: x1, y1: 58, x2: x1, y2: 62, stroke: C.dim, "stroke-opacity": 0.6 }));

    txt(20, 77, "CPU", { size: 8.5, weight: 700, fill: C.dim });
    T.steps.forEach((st, i) => {
      const on = active(i) || done(i);
      band(X(st.cpu[0]), 66, W(st.cpu[1] - st.cpu[0]), C.dim, st.label, on, 14, 7);
    });
    art.appendChild(s("rect", { x: X(10.68), y: 83, width: W(61.27 - 10.68), height: 6, rx: 3, fill: C.panel2, stroke: C.line }));
    txt(X(10.68) + 4, 98, "CPU waits on GPU", { size: 7, fill: C.dim });

    txt(20, 121, "GPU stream", { size: 8.5, weight: 700, fill: C.dim });
    T.steps.forEach((st, i) => {
      const on = active(i) || done(i);
      band(X(st.gpu[0]), 108, W(st.gpu[1] - st.gpu[0]), st.color, st.label + " " + (st.gpu[1] - st.gpu[0]).toFixed(1) + " ms", on, 18, 6.5);
    });
    txt(X(0) + 4, 137, "idle / launch", { size: 6.5, fill: C.bad });

    txt(20, 165, "HBM traffic", { size: 8.5, weight: 700, fill: C.dim });
    T.steps.forEach((st, i) => {
      const on = active(i) || done(i);
      const x = X(st.gpu[0]);
      const w = W(st.gpu[1] - st.gpu[0]);
      band(x, 148, w, st.kind === "tensor" ? C.ok : C.warn, "read " + st.read, on, 13, 7.5);
      band(x, 164, w, C.bad, "write " + st.write, on, 13, 7.5);
    });

    txt(20, 197, "compute active", { size: 8.5, weight: 700, fill: C.dim });
    T.steps.forEach((st, i) => {
      const on = active(i) || done(i);
      band(X(st.gpu[0]), 187, W(st.gpu[1] - st.gpu[0]), st.kind === "tensor" ? C.ok : C.warn, st.kind, on, 13, 7.5);
    });

    txt(20, 224, "HBM buffers", { size: 8.5, weight: 700, fill: C.dim });
    const alloc = (x: number, w: number, label: string, on: boolean, color: string, sub: string): void => {
      art.appendChild(s("rect", { x, y: 232, width: w, height: 26, rx: 5, fill: on ? color : C.panel2, "fill-opacity": on ? 0.18 : 0.45, stroke: on ? color : C.line }));
      txt(x + 6, 249, label, { size: 8.5, fill: on ? C.fg : C.dim, mono: true });
      txt(x + w - 6, 249, sub, { size: 6.5, fill: on ? color : C.dim, anchor: "end", mono: true });
    };
    alloc(150, 58, "Q", true, C.accent, "16 MiB");
    alloc(214, 58, "K", true, C.accent, "16 MiB");
    alloc(278, 58, "V", true, C.accent, "16 MiB");
    alloc(342, 82, "S", naiveStep >= 1, C.bad, "1 GiB");
    alloc(430, 82, "P", naiveStep >= 3, C.purple, "1 GiB");
    alloc(518, 58, "O", naiveStep >= 4, C.ok, "16 MiB");
    txt(
      586,
      249,
      naiveStep >= 3 ? "peak: S + P" : naiveStep >= 1 ? "S live (1 GiB)" : "Q/K/V only",
      { size: 7.5, fill: naiveStep >= 3 ? C.bad : naiveStep >= 1 ? C.warn : C.dim },
    );

    const cur = naiveStep > 0 ? T.steps[naiveStep - 1] : null;
    art.appendChild(s("rect", { x: 20, y: 276, width: 680, height: 96, rx: 9, fill: C.panel, "fill-opacity": 0.55, stroke: cur ? cur.color : C.line, "stroke-opacity": 0.55 }));
    if (!cur) {
      txt(34, 298, "baseline · Q/K/V resident in HBM", { size: 10, weight: 700, fill: C.accent });
      txt(34, 316, "Press Play or Step to advance through the captured trace.", { size: 8.5, fill: C.fg });
      txt(34, 334, "CPU launches; GPU work is serialized on one stream.", { size: 8.5, fill: C.dim });
    } else {
      txt(34, 298, cur.label + " · " + (cur.gpu[1] - cur.gpu[0]).toFixed(2) + " ms GPU", { size: 10.5, weight: 700, fill: cur.color });
      txt(34, 316, "kernel: " + cur.kernel, { size: 8, fill: C.fg, mono: true });
      txt(34, 334, "HBM: read " + cur.readBytes + " · write " + cur.writeBytes, { size: 8.5, fill: C.fg });
      txt(
        34,
        352,
        "buffers: " + (naiveStep >= 4 ? "S, P, and O live" : naiveStep >= 3 ? "S and P live" : naiveStep >= 1 ? "S live" : "Q/K/V live"),
        { size: 8.5, fill: C.warn },
      );
    }
    txt(20, 396, "CPU enqueues all four kernels by 10.6 ms; the GPU spends 55.4 ms executing.", { size: 8, fill: C.dim });
    txt(20, 414, "HBM bytes are derived from tensor shapes; timing comes from the captured T4 profile.", { size: 8, fill: C.dim });

    const playhead = naiveStep > 0 ? X(T.steps[naiveStep - 1].gpu[1]) : X(0);
    art.appendChild(s("line", { x1: playhead, y1: 60, x2: playhead, y2: 260, stroke: C.accent, "stroke-opacity": 0.7, "stroke-dasharray": "3 3" }));

    svgBtn(art, 20, 446, 100, naivePlaying ? "⏸ Pause" : "▶ Play", () => { toggleNaive(); });
    svgBtn(art, 130, 446, 90, "▶ Step", () => { stepNaive(); });
    svgBtn(art, 230, 446, 90, "↺ Reset", () => { resetNaive(); });
    txt(340, 463, "step " + naiveStep + " / 4", { size: 9.5, fill: C.dim, mono: true });
  }

  function drawFused(art: SVGGElement): void {
    const total = 27.1;
    const x0 = 150;
    const x1 = 680;
    const X = (ms: number): number => x0 + (ms / total) * (x1 - x0);
    const W = (ms: number): number => (ms / total) * (x1 - x0);
    const band = (x: number, y: number, w: number, color: string, label: string, h = 16, fontSize = 7.5): void => {
      art.appendChild(s("rect", { x, y, width: w, height: h, rx: 3, fill: color, "fill-opacity": 0.24, stroke: color, "stroke-opacity": 0.85 }));
      const baseline = h <= 14 ? y + h - 3.5 : y + h / 2 + 2.7;
      txt(x + 5, baseline, label, { size: fontSize, fill: color, mono: true });
    };

    txt(20, 24, "fused attention · real trace", { size: 11, weight: 700, fill: C.fg });
    txt(20, 42, "Tesla T4 · torch 2.11.0+cu130 · B=4 H=8 N=4096 D=64 · FP16", { size: 8, fill: C.dim });
    txt(688, 24, "18.9 ms GPU · 64 MiB peak", { size: 8, fill: C.teal, anchor: "end" });
    txt(688, 42, "1 kernel · no S/P", { size: 8, fill: C.fg, anchor: "end" });

    // Time-axis scale cues.
    txt(x0, 56, "0 ms", { size: 7, fill: C.dim, mono: true });
    txt(x1, 56, "27.1 ms", { size: 7, fill: C.dim, anchor: "end", mono: true });
    art.appendChild(s("line", { x1: x0, y1: 60, x2: x1, y2: 60, stroke: C.line, "stroke-opacity": 0.7 }));
    art.appendChild(s("line", { x1: x0, y1: 58, x2: x0, y2: 62, stroke: C.dim, "stroke-opacity": 0.6 }));
    art.appendChild(s("line", { x1: x1, y1: 58, x2: x1, y2: 62, stroke: C.dim, "stroke-opacity": 0.6 }));

    txt(20, 77, "CPU", { size: 8.5, weight: 700, fill: C.dim });
    band(X(0), 66, W(8.41), C.dim, "launch / setup", 14, 7);
    art.appendChild(s("rect", { x: X(8.52), y: 83, width: W(18.6), height: 6, rx: 3, fill: C.panel2, stroke: C.line }));
    txt(X(8.52) + 4, 98, "CPU waits on GPU", { size: 7, fill: C.dim });

    txt(20, 121, "GPU stream", { size: 8.5, weight: 700, fill: C.dim });
    band(X(8.21), 108, W(18.9), C.teal, "fused SDPA · 18.9 ms", 20, 7.5);
    txt(X(8.21) + 4, 139, "one kernel", { size: 6.5, fill: C.dim });

    txt(20, 165, "HBM traffic", { size: 8.5, weight: 700, fill: C.dim });
    band(X(8.21), 149, W(18.9), C.accent, "read Q/K/V · 48 MiB", 13, 7.5);
    band(X(8.21), 165, W(18.9), C.bad, "write O · 16 MiB", 13, 7.5);

    txt(20, 198, "compute active", { size: 8.5, weight: 700, fill: C.dim });
    band(X(8.21), 188, W(18.9), C.teal, "1 fused kernel", 13, 7.5);

    txt(20, 224, "HBM buffers", { size: 8.5, weight: 700, fill: C.dim });
    const buf = (x: number, w: number, label: string, sub: string, color: string, dashed = false): void => {
      art.appendChild(s("rect", { x, y: 232, width: w, height: 26, rx: 5, fill: dashed ? "none" : color, "fill-opacity": 0.16, stroke: color, "stroke-opacity": 0.7, "stroke-dasharray": dashed ? "4 3" : "0" }));
      txt(x + 6, 249, label, { size: 8.5, fill: dashed ? C.dim : C.fg, mono: true });
      txt(x + w - 6, 249, sub, { size: 6.5, fill: color, anchor: "end", mono: true });
    };
    buf(150, 58, "Q", "16 MiB", C.accent);
    buf(214, 58, "K", "16 MiB", C.accent);
    buf(278, 58, "V", "16 MiB", C.accent);
    buf(342, 118, "S / P", "not materialized", C.bad, true);
    buf(466, 58, "O", "16 MiB", C.ok);

    art.appendChild(s("rect", { x: 20, y: 276, width: 680, height: 112, rx: 9, fill: C.panel, "fill-opacity": 0.55, stroke: C.teal, "stroke-opacity": 0.5 }));
    txt(34, 298, "what the fused kernel buys", { size: 10.5, weight: 700, fill: C.teal });
    txt(34, 316, "naive: 55.4 ms GPU · 2.22 GB peak · ~6.1 GiB HBM traffic", { size: 8.5, fill: C.dim });
    txt(34, 334, "fused: 18.9 ms GPU · 64 MiB peak · ~64 MiB HBM traffic", { size: 8.5, fill: C.fg });
    txt(34, 352, "2.9× less GPU time · 34× lower peak · ~97× less traffic", { size: 9, weight: 700, fill: C.ok });
    txt(34, 370, "PyTorch efficient attention on SM75 — not FlashAttention; true FA needs SM80+.", { size: 8, fill: C.warn });
    txt(20, 414, "The full N×N scores and probabilities never exist; the kernel keeps tiles on chip.", { size: 8, fill: C.dim });
  }

  function tileStats(kMax: number): { m: number; l: number; o: number } {
    let m = -Infinity;
    let l = 0;
    let o = 0;
    for (let j = 0; j <= kMax; j++) {
      if (causal && j > 0) continue;
      const score = SCORES[0][j];
      const mNew = Math.max(m, score);
      const scale = m === -Infinity ? 0 : Math.exp(m - mNew);
      const p = Math.exp(score - mNew);
      l = l * scale + p;
      o = o * scale + p * VALUES[j][0];
      m = mNew;
    }
    return { m, l, o };
  }

  function stopTile(): void {
    if (tileTimer !== null) {
      window.clearTimeout(tileTimer);
      tileTimer = null;
    }
    if (tileRaf !== null) {
      window.cancelAnimationFrame(tileRaf);
      tileRaf = null;
    }
    tilePlaying = false;
  }

  function tickTile(now: number): void {
    tileRaf = null;
    if (!tilePlaying) return;
    const dt = Math.min(0.05, (now - tileLast) / 1000);
    tileLast = now;
    tilePhase = Math.min(1, tilePhase + dt / MOTION.seconds(MOTION.stepSeconds));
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
    renderSection(4);
    if (tilePlaying && (io === null || visible.has(4))) tileRaf = window.requestAnimationFrame(tickTile);
  }

  function toggleTile(): void {
    if (tilePlaying) {
      stopTile();
      renderSection(4);
      return;
    }
    if (tileStep >= 3 && tileQ >= 3) {
      tileQ = 0;
      tileDone.fill(false);
      tileStep = 0;
    }
    if (tileStep === 0) tileStep = 1;
    tilePhase = 0;
    tileSingle = false;
    tilePlaying = true;
    tileLast = performance.now();
    tileRaf = window.requestAnimationFrame(tickTile);
    renderSection(4);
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
        tileDone.fill(false);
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
    tileLast = performance.now();
    tileRaf = window.requestAnimationFrame(tickTile);
    renderSection(4);
  }

  function drawTiling(art: SVGGElement): void {
    const scoresByQ = [
      [-0.68, -1.14, 0.34],
      [0.12, -0.40, 0.80],
      [0.20, -0.10, 0.45],
      [-0.30, 0.10, 0.05],
    ];
    const vals = VALUES.slice(0, 3);
    const q = tileQ;
    const scores = scoresByQ[q];
    const stats = (n: number): { m: number; l: number; o: number[] } => {
      let m = -Infinity;
      let l = 0;
      const o = [0, 0, 0];
      for (let j = 0; j <= n; j++) {
        const mNew = Math.max(m, scores[j]);
        const sc = m === -Infinity ? 0 : Math.exp(m - mNew);
        const w = Math.exp(scores[j] - mNew);
        l = l * sc + w;
        for (let d = 0; d < 3; d++) o[d] = o[d] * sc + w * vals[j][d];
        m = mNew;
      }
      return { m, l, o };
    };
    const old = stats(1);
    const cur = stats(2);
    const pNew = Math.exp(scores[2] - cur.m);
    const ph = Math.min(1, Math.max(0, tilePhase));
    const ease = MOTION.ease(ph);
    const seg = (a: number, b: number): number => MOTION.segment(ph, a, b);
    const stateT = tileStep === 2 ? ease : tileStep >= 3 ? 1 : 0;
    const pT = tileStep === 2 ? ease : tileStep >= 3 ? 1 : 0;
    const oT = tileStep >= 3 ? seg(0.62, 1) : 0;
    const qy = 78 + q * 50;
    const mDisp = old.m + (cur.m - old.m) * stateT;
    const lDisp = old.l + (cur.l - old.l) * stateT;
    const lo = Math.min(...scores);
    const hi = Math.max(...scores);
    const chip = (cx: number, cy: number, label: string, color: string, opacity = 1, w = 40, h = 20): void => {
      if (opacity <= 0.02) return;
      art.appendChild(s("rect", { x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: 5, fill: color, "fill-opacity": 0.1 + 0.16 * opacity, stroke: color, "stroke-opacity": 0.7 * opacity }));
      txt(cx, cy + 3.5, label, { anchor: "middle", size: 7.2, fill: color, mono: true });
    };
    const active = (n: number): boolean => tileStep === n;

    txt(20, 24, "one new K/V · online softmax in three steps", { size: 10.5, weight: 700, fill: C.fg });
    txt(20, 42, "Q·K → s  ·  s + (m, ℓ) → p  ·  p, ℓ, V → O", { size: 8, fill: C.dim });

    // Q loop on the left, one output row per Q on the right.
    for (let i = 0; i < 4; i++) {
      const isActive = i === q;
      const done = tileDone[i];
      const on = isActive || done;
      const y = 78 + i * 50;
      art.appendChild(s("rect", { x: 30, y, width: 70, height: 30, rx: 6, fill: isActive ? C.accent : C.panel2, "fill-opacity": isActive ? 0.18 : 0.5, stroke: isActive ? C.accent : C.line, "stroke-width": isActive ? 1.6 : 1 }));
      txt(65, y + 19, "Q" + i, { anchor: "middle", size: 10, weight: 700, fill: on ? C.fg : C.dim, mono: true });
      const fill = done ? 1 : isActive ? oT : 0;
      art.appendChild(s("rect", { x: 590, y, width: 100, height: 30, rx: 6, fill: fill > 0 ? C.purple : C.panel2, "fill-opacity": fill > 0 ? 0.12 + 0.22 * fill : 0.5, stroke: fill > 0 ? C.purple : C.line, "stroke-width": isActive ? 1.5 : 1 }));
      txt(640, y + 19, done ? "O ✓" : "O", { anchor: "middle", size: 10, weight: 700, fill: fill > 0 ? C.fg : C.dim, mono: true });
    }
    txt(30, 267, "Q loop", { size: 7.5, fill: C.dim });
    txt(590, 267, "one O per Q", { size: 7.5, fill: C.dim });

    // The new K/V tile.
    art.appendChild(s("rect", { x: 350, y: 62, width: 90, height: 30, rx: 6, fill: C.ok, "fill-opacity": tileStep >= 1 ? 0.22 : 0.12, stroke: C.ok }));
    txt(395, 81, "K new", { anchor: "middle", size: 10, weight: 700, fill: C.fg, mono: true });
    art.appendChild(s("rect", { x: 350, y: 382, width: 90, height: 30, rx: 6, fill: C.purple, "fill-opacity": 0.18, stroke: C.purple }));
    txt(395, 401, "V new", { anchor: "middle", size: 10, weight: 700, fill: C.fg, mono: true });

    // Step 1 · Q and the new K meet and form one logit.
    if (tileStep === 1) {
      const fade = Math.max(0, 1 - (ph - 0.7) / 0.2);
      const qS = { x: 65, y: qy + 15 };
      const qp = { x: qS.x + (395 - qS.x) * ease, y: qS.y + (150 - qS.y) * ease };
      chip(qp.x, qp.y, "Q", C.accent, fade, 30, 18);
      const kp = { x: 395, y: 85 + (145 - 85) * ease };
      chip(kp.x, kp.y, "K", C.ok, fade, 30, 18);
      if (ph > 0.55) {
        const burst = Math.min(1, (ph - 0.55) / 0.3);
        art.appendChild(s("circle", { cx: 395, cy: 150, r: 7 + 18 * burst, fill: "none", stroke: C.warn, "stroke-opacity": 0.55 * (1 - burst) }));
      }
      if (ph > 0.45) chip(395, 150, "s", C.warn, Math.min(1, (ph - 0.45) / 0.3), 40, 20);
      if (ph > 0.45) txt(430, 146, "logit", { size: 8, fill: C.warn });
    }

    // Persistent per-Q state: m, ℓ and p are the only values carried between tiles.
    art.appendChild(s("rect", { x: 20, y: 278, width: 316, height: 136, rx: 8, fill: C.panel, "fill-opacity": 0.5, stroke: C.line }));
    txt(34, 295, "state for Q" + q, { size: 8.5, weight: 700, fill: C.dim });

    const newDim = stateT > 0.02;

    // m row
    txt(34, 315, "m", { size: 8.5, fill: C.accent, mono: true });
    txt(48, 315, "running max", { size: 7.5, fill: C.dim });
    txt(274, 315, old.m.toFixed(2), { anchor: "end", size: 7.5, fill: C.dim, mono: true });
    txt(282, 315, "→", { anchor: "middle", size: 7.5, fill: C.dim });
    txt(324, 315, cur.m.toFixed(2), { anchor: "end", size: 8, fill: newDim ? C.accent : C.dim, mono: true });
    art.appendChild(s("rect", { x: 34, y: 321, width: 290, height: 7, rx: 3.5, fill: C.panel2, stroke: C.line }));
    const mPos = 34 + 290 * (hi === lo ? 1 : (mDisp - lo) / (hi - lo));
    art.appendChild(s("circle", { cx: mPos, cy: 324.5, r: 4, fill: C.accent }));

    // ℓ row
    txt(34, 349, "ℓ", { size: 8.5, fill: C.teal, mono: true });
    txt(48, 349, "running denominator", { size: 7.5, fill: C.dim });
    txt(274, 349, old.l.toFixed(2), { anchor: "end", size: 7.5, fill: C.dim, mono: true });
    txt(282, 349, "→", { anchor: "middle", size: 7.5, fill: C.dim });
    txt(324, 349, cur.l.toFixed(2), { anchor: "end", size: 8, fill: newDim ? C.teal : C.dim, mono: true });
    art.appendChild(s("rect", { x: 34, y: 355, width: 290, height: 7, rx: 3.5, fill: C.panel2, stroke: C.line }));
    const lFillW = Math.max(2, 290 * (lDisp / Math.max(old.l, cur.l)));
    const lEnd = 34 + lFillW;
    art.appendChild(s("rect", { x: 34, y: 355, width: lFillW, height: 7, rx: 3.5, fill: C.teal, "fill-opacity": 0.85 }));

    // p row
    txt(34, 383, "p", { size: 8.5, fill: C.ok, mono: true });
    txt(48, 383, "new weight", { size: 7.5, fill: C.dim });
    txt(324, 383, pT > 0.05 ? pNew.toFixed(2) : "—", { anchor: "end", size: 8, fill: C.ok, mono: true });
    art.appendChild(s("rect", { x: 34, y: 389, width: 250, height: 7, rx: 3.5, fill: C.panel2, stroke: C.line }));
    art.appendChild(s("rect", { x: 34, y: 389, width: Math.max(2, 250 * pNew * pT), height: 7, rx: 3.5, fill: C.ok, "fill-opacity": 0.85 }));

    // Step 2 · the logit enters the state; m and ℓ update; p appears.
    if (tileStep === 2) {
      const lx = 395 + (296 - 395) * ease;
      const ly = 150 + (296 - 150) * ease;
      chip(lx, ly, "s", C.warn, 1 - ease, 40);
      // s feeds the two running values: a dot travels down each row as it updates.
      const flow = seg(0.4, 0.95);
      if (flow > 0 && flow < 1) {
        art.appendChild(s("circle", { cx: 296 + (mPos - 296) * flow, cy: 296 + (324.5 - 296) * flow, r: 3.5, fill: C.accent, "fill-opacity": 0.9 }));
        art.appendChild(s("circle", { cx: 296 + (lEnd - 296) * flow, cy: 296 + (358.5 - 296) * flow, r: 3.5, fill: C.teal, "fill-opacity": 0.9 }));
      }
      const pulse = 1 - Math.abs(0.5 - Math.min(1, ph)) * 2;
      if (ph < 1) {
        art.appendChild(s("circle", { cx: mPos, cy: 324.5, r: 3 + 4 * pulse, fill: "none", stroke: C.accent, "stroke-opacity": 0.35 + 0.3 * pulse }));
        art.appendChild(s("circle", { cx: lEnd, cy: 358.5, r: 3 + 4 * pulse, fill: "none", stroke: C.teal, "stroke-opacity": 0.35 + 0.3 * pulse }));
      }
      if (ph > 0.5) chip(310, 393, "p", C.ok, Math.min(1, (ph - 0.5) / 0.25), 24, 16);
    }

    // Step 3 · p, ℓ and the new V all flow into the O for this Q.
    // p·V is the new numerator; ℓ is the denominator that normalizes the accumulated O.
    if (tileStep === 3) {
      const target = { x: 640, y: qy + 15 };
      const p0 = { x: 336, y: 393 };
      const l0 = { x: 336, y: 358 };
      const v0 = { x: 395, y: 397 };
      const pT3 = seg(0.02, 0.62);
      const vT3 = seg(0.10, 0.70);
      const lT3 = seg(0.38, 0.94);
      const guide = (a: { x: number; y: number }, col: string): void => {
        art.appendChild(s("line", { x1: a.x, y1: a.y, x2: target.x, y2: target.y, stroke: col, "stroke-opacity": 0.16, "stroke-dasharray": "3 4" }));
      };
      guide(p0, C.ok);
      guide(l0, C.teal);
      guide(v0, C.purple);
      const move = (a: { x: number; y: number }, t: number): { x: number; y: number } => ({ x: a.x + (target.x - a.x) * t, y: a.y + (target.y - a.y) * t });
      const p1 = move(p0, pT3);
      const l1 = move(l0, lT3);
      const v1 = move(v0, vT3);
      chip(p1.x, p1.y, "p", C.ok, 1 - pT3 * pT3 * pT3, 22, 18);
      chip(l1.x, l1.y, "ℓ", C.teal, 1 - lT3 * lT3 * lT3, 22, 18);
      chip(v1.x, v1.y, "V", C.purple, 1 - vT3 * vT3 * vT3, 22, 18);
    }

    // Definitions, in plain language.
    art.appendChild(s("rect", { x: 20, y: 430, width: 330, height: 166, rx: 8, fill: C.panel, "fill-opacity": 0.5, stroke: C.line }));
    txt(34, 448, "what the letters mean", { size: 8.5, weight: 700, fill: C.dim });
    txt(34, 470, "m · running max", { size: 8.5, weight: 700, fill: C.accent });
    txt(34, 484, "the largest logit seen so far", { size: 8, fill: C.dim });
    txt(34, 496, "subtracting it keeps exp() finite", { size: 8, fill: C.dim });
    txt(34, 516, "ℓ · running denominator", { size: 8.5, weight: 700, fill: C.teal });
    txt(34, 530, "sum of exp(s − m) over all K/V so far", { size: 8, fill: C.dim });
    txt(34, 542, "the divisor that normalizes O at the end", { size: 8, fill: C.dim });
    txt(34, 562, "p · new weight", { size: 8.5, weight: 700, fill: C.ok });
    txt(34, 576, "exp(sₙ − mₙ) for the new K/V", { size: 8, fill: C.dim });
    txt(34, 588, "p/ℓ is its final softmax probability", { size: 8, fill: C.dim });

    // Update formulas, one block per step. The active block is highlighted.
    art.appendChild(s("rect", { x: 358, y: 430, width: 342, height: 166, rx: 8, fill: C.panel, "fill-opacity": 0.5, stroke: C.line }));
    txt(370, 448, "update formulas", { size: 8.5, weight: 700, fill: C.dim });

    if (active(1)) art.appendChild(s("rect", { x: 362, y: 456, width: 334, height: 22, rx: 5, fill: C.accent, "fill-opacity": 0.08 }));
    txt(370, 472, "1", { size: 8, fill: active(1) ? C.accent : C.dim, mono: true });
    txt(386, 472, "sₙ = q · kₙ / √d", { size: 9, fill: active(1) ? C.fg : C.dim, mono: true });

    if (active(2)) art.appendChild(s("rect", { x: 362, y: 482, width: 334, height: 54, rx: 5, fill: C.accent, "fill-opacity": 0.08 }));
    txt(370, 498, "2", { size: 8, fill: active(2) ? C.accent : C.dim, mono: true });
    txt(386, 498, "mₙ = max(mₒ, sₙ)", { size: 9, fill: active(2) ? C.fg : C.dim, mono: true });
    txt(386, 514, "p = exp(sₙ − mₙ)", { size: 9, fill: active(2) ? C.fg : C.dim, mono: true });
    txt(386, 530, "ℓₙ = exp(mₒ − mₙ) · ℓₒ + p", { size: 9, fill: active(2) ? C.fg : C.dim, mono: true });

    if (active(3)) art.appendChild(s("rect", { x: 362, y: 540, width: 334, height: 26, rx: 5, fill: C.accent, "fill-opacity": 0.08 }));
    txt(370, 558, "3", { size: 8, fill: active(3) ? C.accent : C.dim, mono: true });
    txt(386, 558, "Oₙ = (ℓₒ · exp(mₒ − mₙ) · Oₒ + p · Vₙ) / ℓₙ", { size: 8.4, fill: active(3) ? C.fg : C.dim, mono: true });
    txt(370, 578, "p is unnormalized; the division by ℓ is the last operation.", { size: 7.5, fill: C.dim });

    const stage = [
      "Press Step or Run. m, ℓ and O carry over from one key/value tile to the next.",
      "1 · Form the new logit: sₙ = q · kₙ / √d.",
      "2 · Update m and ℓ, then form p = exp(sₙ − mₙ).",
      "3 · p·V accumulates into O; ℓ is the divisor that normalizes it.",
    ][tileStep];
    txt(20, 650, stage, { size: 9.5, fill: C.fg });

    svgBtn(art, 20, 606, 82, "▶ Step", () => { stepTileOnce(); });
    svgBtn(art, 110, 606, 100, tilePlaying ? "⏸ Pause" : "▶ Run", () => { toggleTile(); });
    svgBtn(art, 218, 606, 82, "↺ Reset", () => { stopTile(); tileQ = 0; tileDone.fill(false); tileStep = 0; tilePhase = 0; renderSection(4); });
    txt(318, 622, "Q " + (q + 1) + " / 4 · step " + tileStep + " / 3", { size: 9.2, fill: C.dim, mono: true });
  }

  /* ------------------------------ section 6 ------------------------------ */

  function drawKernels(art: SVGGElement): void {
    art.appendChild(marker("arw-k", C.dim));
    const versions = [
      { v: "v1", year: "2022", hw: "A100 · SM80", note: "IO-aware tiling" },
      { v: "v2", year: "2023", hw: "A100 / H100", note: "work partitioning" },
      { v: "v3", year: "2024", hw: "H100 · SM90", note: "TMA · WGMMA · FP8" },
      { v: "v4", year: "2025", hw: "B200 · SM100", note: "tcgen05 · TMEM" },
    ];
    const colors = [C.dim, C.teal, C.accent, C.ok];
    const w = 150;
    const gap = 24;
    const x0 = 20;
    const y = 34;
    versions.forEach((item, i) => {
      const x = x0 + i * (w + gap);
      art.appendChild(
        s("rect", {
          x,
          y,
          width: w,
          height: 84,
          rx: 8,
          fill: C.panel,
          "fill-opacity": 0.6,
          stroke: colors[i],
          "stroke-opacity": 0.8,
        }),
      );
      txt(x + 12, y + 24, item.v, { size: 14, weight: 700, fill: colors[i], mono: true });
      txt(x + 44, y + 23, item.year, { size: 8.5, fill: C.dim, mono: true });
      txt(x + 12, y + 47, item.hw, { size: 8, fill: C.fg, mono: true });
      txt(x + 12, y + 65, item.note, { size: 8, fill: C.dim });
      if (i < versions.length - 1) {
        arrow(art, x + w + 3, y + 42, x + w + gap - 3, y + 42, C.dim, "arw-k");
      }
    });
    txt(20, 142, "same math · one forward pass · the schedule moves between units", {
      size: 8.5,
      fill: C.dim,
    });
  }

  render();
  return {
    destroy(): void {
      io?.disconnect();
      stopAttn();
      stopNaive();
      stopTile();
    },
  };
};

export default flash;
