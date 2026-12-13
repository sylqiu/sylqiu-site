from math import ceil

from .core_objects import BlockPool, RadixNode, TOKENS_PER_BLOCK


def block_key(token_ids: list[int]) -> tuple[int, ...]:
    """Key a child edge by its leading block of tokens."""
    return tuple(token_ids[:TOKENS_PER_BLOCK])


def longest_common_prefix(left: list[int], right: list[int]) -> int:
    """Length of the longest shared prefix between two token lists."""
    limit = min(len(left), len(right))
    matched = 0
    while matched < limit and left[matched] == right[matched]:
        matched += 1
    return matched


def split_edge(
    parent: RadixNode,
    node: RadixNode,
    prefix_length: int,
) -> RadixNode:
    """Split a compressed edge on a block boundary; return the prefix node."""
    aligned = (prefix_length // TOKENS_PER_BLOCK) * TOKENS_PER_BLOCK
    if aligned == 0:
        return parent
    if aligned >= len(node.token_ids):
        return node
    split_block = aligned // TOKENS_PER_BLOCK
    suffix = node.token_ids[aligned:]
    original_blocks = node.block_ids

    child = RadixNode(
        token_ids=suffix,
        block_ids=original_blocks[split_block:],
        children=node.children,
        ref_count=node.ref_count,
        last_access_time=node.last_access_time,
    )
    node.token_ids = node.token_ids[:aligned]
    node.block_ids = original_blocks[:split_block]
    node.children = {block_key(suffix): child}
    parent.children[block_key(node.token_ids)] = node
    return node


def allocate_blocks(
    block_pool: BlockPool,
    token_count: int,
) -> list[int]:
    """Allocate enough physical blocks to cover a token suffix."""
    count = ceil(token_count / TOKENS_PER_BLOCK)
    return [block_pool.allocate_block() for _ in range(count)]


def match_prefix(
    root: RadixNode,
    token_ids: list[int],
) -> tuple[RadixNode, int, list[int]]:
    """Return (deepest_node, matched_tokens, matched_blocks) along the path."""
    node, matched = root, 0
    matched_blocks: list[int] = []
    while matched < len(token_ids):
        child = node.children.get(block_key(token_ids[matched:]))
        if child is None:
            break
        common = longest_common_prefix(
            left=child.token_ids,
            right=token_ids[matched:],
        )
        if common == 0:
            break
        partial_leaf = (
            len(child.token_ids) % TOKENS_PER_BLOCK != 0
            and matched + common < len(token_ids)
        )
        if common < len(child.token_ids) or partial_leaf:
            aligned = (common // TOKENS_PER_BLOCK) * TOKENS_PER_BLOCK
            if aligned == 0:
                break
            child = split_edge(node, child, aligned)
            matched_blocks.extend(child.block_ids)
            return child, matched + aligned, matched_blocks
        matched_blocks.extend(child.block_ids)
        node, matched = child, matched + common
    return node, matched, matched_blocks


def insert(
    node: RadixNode,
    token_ids: list[int],
    matched: int,
    block_ids: list[int],
) -> RadixNode:
    """Attach the uncached suffix below the matched node."""
    suffix = token_ids[matched:]
    if not suffix:
        return node
    start_block = matched // TOKENS_PER_BLOCK
    child = RadixNode(
        token_ids=suffix,
        block_ids=block_ids[start_block:],
        children={},
    )
    node.children[block_key(suffix)] = child
    return child


class PrefixCache:
    """Block-aligned radix index over prompt prefixes."""

    def __init__(self) -> None:
        self.root = RadixNode(token_ids=[], block_ids=[], children={})

    def match(self, token_ids: list[int]) -> tuple[RadixNode, int, list[int]]:
        return match_prefix(self.root, token_ids)

    def insert(self, token_ids: list[int], block_ids: list[int]) -> None:
        node, matched, _ = self.match(token_ids)
        insert(node, token_ids, matched, block_ids)
