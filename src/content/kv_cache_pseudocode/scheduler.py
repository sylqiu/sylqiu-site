import asyncio
from collections import deque
from math import ceil

from .core_objects import BlockPool, Sequence, TOKENS_PER_BLOCK

PREFILL_CHUNK_SIZE = 256


async def advance(
    sequence: Sequence,
    block_pool: BlockPool,
) -> None:
    """Advance one sequence by one prefill chunk or one decode token."""
    if sequence.finished:
        return
    if sequence.block_pool is None:
        sequence.block_pool = block_pool
    if sequence.is_prefill:
        await sequence.prefill(chunk_size=PREFILL_CHUNK_SIZE)
    else:
        await sequence.decode()


def retire_finished(
    running: list[Sequence],
    block_pool: BlockPool,
) -> None:
    """Release blocks for finished sequences and remove them from the batch."""
    active: list[Sequence] = []
    for sequence in running:
        if sequence.finished:
            block_pool.free_sequence(sequence)
        else:
            active.append(sequence)
    running[:] = active


async def scheduler_loop(
    running: list[Sequence],
    waiting: deque[Sequence],
    block_pool: BlockPool,
) -> None:
    """Admit waiting requests, step the batch, and retire finished ones."""
    retire_finished(running, block_pool)
    while running or waiting:
        while waiting and block_pool.can_allocate(waiting[0]):
            sequence = waiting.popleft()
            needed = ceil(len(sequence.tokens) / TOKENS_PER_BLOCK)
            while len(sequence.block_table) < needed:
                sequence.block_table.append(block_pool.allocate_block())
            running.append(sequence)

        if not running:
            break

        tasks = [
            asyncio.create_task(advance(sequence, block_pool))
            for sequence in running
        ]
        await asyncio.gather(*tasks)
        retire_finished(running, block_pool)
        await asyncio.sleep(0)
