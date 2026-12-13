import asyncio
from math import ceil

from .core_objects import BlockPool, Sequence, TOKENS_PER_BLOCK
from .paged_attention import copy_block


async def prefill(
    prompt_token_ids: list[int],
    block_ids: list[int],
    prefill_pool: BlockPool,
) -> Sequence:
    """Run the prompt through the model and fill its KV blocks."""
    sequence = Sequence(
        tokens=list(prompt_token_ids),
        block_table=block_ids,
        block_pool=prefill_pool,
        state="waiting",
        prompt_len=len(prompt_token_ids),
    )
    await sequence.prefill(chunk_size=max(1, len(prompt_token_ids)))
    return sequence


async def send_kv(
    sequence: Sequence,
    prefill_pool: BlockPool,
    decode_worker: "DecodeWorker",
) -> None:
    """Copy KV blocks from the prefill pool to the decode pool, then free them."""
    await asyncio.sleep(0)  # device/network transfer over the interconnect
    dest_ids: list[int] = []
    for src_id in sequence.block_table:
        dst_id = decode_worker.decode_pool.allocate_block()
        copy_block(
            source=prefill_pool[src_id],
            target=decode_worker.decode_pool[dst_id],
        )
        dest_ids.append(dst_id)
    prefill_pool.free_sequence(sequence)
    decode_worker.block_ids = dest_ids


async def prefill_worker(
    prompt_token_ids: list[int],
    prefill_pool: BlockPool,
    decode_worker_handle: "DecodeWorker",
) -> tuple[Sequence, asyncio.Task]:
    """Prefill into prefill_pool and transfer KV to the decode worker."""
    block_count = ceil(len(prompt_token_ids) / TOKENS_PER_BLOCK)
    block_ids = [prefill_pool.allocate_block() for _ in range(block_count)]
    sequence = await prefill(prompt_token_ids, block_ids, prefill_pool)
    transfer_task = asyncio.create_task(
        send_kv(
            sequence=sequence,
            prefill_pool=prefill_pool,
            decode_worker=decode_worker_handle,
        )
    )
    return sequence, transfer_task


class DecodeWorker:
    """Receive transferred KV into its own pool, then decode."""

    def __init__(self, decode_pool: BlockPool, max_new_tokens: int = 1) -> None:
        self.decode_pool = decode_pool
        self.max_new_tokens = max_new_tokens
        self.block_ids: list[int] = []

    async def run(self, transfer_task: asyncio.Task) -> Sequence:
        await transfer_task
        sequence = Sequence(
            tokens=[],
            block_table=list(self.block_ids),
            num_tokens=sum(self.decode_pool[i].fill for i in self.block_ids),
            state="decoding",
            block_pool=self.decode_pool,
            max_new_tokens=self.max_new_tokens,
        )
        while not sequence.finished:
            await sequence.decode()
        return sequence
