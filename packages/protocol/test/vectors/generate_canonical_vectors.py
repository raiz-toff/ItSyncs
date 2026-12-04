#!/usr/bin/env python3
"""Computes the fixed vectors in canonical-vectors.ts.

This script encodes values by the rules of specs/001-sync-protocol/contracts/wire-protocol.md
section 8 using only Python's struct module. It shares no code with the TypeScript encoder, so a
vector is an independent check of that encoder, never a copy of its output.

Run: python3 generate_canonical_vectors.py > ../canonical-vectors.ts
"""
import base64
import struct


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def string(text: str) -> bytes:
    raw = text.encode("utf-8")
    return struct.pack(">I", len(raw)) + raw


def u64(value: int) -> bytes:
    return struct.pack(">Q", value)


def boolean(value: bool) -> bytes:
    return b"\x01" if value else b"\x00"


def array(items: list) -> bytes:
    return struct.pack(">I", len(items)) + b"".join(items)


NULL = b"\x00"


def present(value: bytes) -> bytes:
    return b"\x01" + value


def optional(value):
    return NULL if value is None else present(value)


OP1 = b64(bytes(range(0, 16)))
OP2 = b64(bytes(range(96, 112)))
FILE1 = b64(bytes(range(16, 32)))
FILE2 = b64(bytes(range(112, 128)))
REV1 = b64(bytes(range(32, 48)))
REV2 = b64(bytes(range(128, 144)))
LIN1 = b64(bytes(range(48, 64)))
CS1 = b64(bytes(range(64, 80)))
HOLD1 = b64(bytes(range(80, 96)))
EPOCH1 = "123e4567-e89b-42d3-a456-426614174000"
TAG1 = b64(bytes(range(0, 32)))
CHECK1 = b64(bytes(range(32, 64)))
HASH1 = "sha256:" + "ab" * 32
HASH2 = "sha256:" + "01" * 32
SEQ_BIG = 9007199254740993  # 2^53 + 1
COUNTER_BIG = 9223372036854775807  # 2^63 - 1


def signed_epoch() -> bytes:
    return string(EPOCH1) + string(TAG1)


def signed_lineage() -> bytes:
    return string(LIN1) + string(EPOCH1) + string(TAG1)


def position(seq: int) -> bytes:
    return u64(seq) + string(CHECK1) + string(EPOCH1) + string(TAG1)


def revision_ref(revision: str) -> bytes:
    return string(revision) + string(EPOCH1)


def content_ref(hash_: str, size: int) -> bytes:
    return string(hash_) + u64(size)


def report(last_error, queue=0) -> bytes:
    return (
        u64(queue) + u64(1) + u64(2) + u64(3)
        + optional(None if last_error is None else string(last_error))
        + u64(1) + string("0.1.0")
    )


def envelope(kind, epoch=None, lineage=None, counter=1, cursor=None, seen=None, last_error=None):
    return (
        u64(1) + string(kind) + string("vault-1")
        + optional(epoch)
        + optional(lineage) + u64(counter)
        + optional(cursor) + optional(seen)
        + report(last_error)
    )


def op_base(op_id, kind):
    return string(op_id) + NULL + string(kind)


vectors = {}

# Primitives.
vectors["stringAbc"] = string("abc")
vectors["stringEAcute"] = string("é")
vectors["stringEmoji"] = string("\U0001F600")
vectors["stringEmpty"] = string("")
vectors["domainChain"] = string("obsidockd/v1/chain")
vectors["u64Zero"] = u64(0)
vectors["u64AboveTwoPow53"] = u64(SEQ_BIG)
vectors["u64Int63Max"] = u64(COUNTER_BIG)
vectors["u64SafeMax"] = u64(2**53 - 1)

# Sequenced requests.
vectors["reportMinimal"] = envelope("report")
vectors["reportFull"] = envelope(
    "report",
    epoch=signed_epoch(),
    lineage=signed_lineage(),
    counter=COUNTER_BIG,
    cursor=position(SEQ_BIG),
    seen=position(SEQ_BIG + 5),
    last_error="E1",
)
vectors["pull"] = envelope("pull", cursor=position(7)) + present(u64(3)) + NULL
vectors["confirmHeld"] = envelope("confirm-held") + array([string(HASH1), string(HASH2)])
vectors["coldStartBegin"] = envelope("cold-start-begin") + string(CS1) + present(signed_lineage())
vectors["manifest"] = envelope("manifest") + string(CS1) + present(string("page-2"))
vectors["offer"] = envelope("offer") + string(CS1) + array([
    string(OP1) + NULL + string("reconcile-offer") + string("notes/a.md")
    + content_ref(HASH1, 12) + boolean(True)
])
vectors["push"] = envelope("push", epoch=signed_epoch()) + array([
    op_base(OP1, "create") + string("notes/é.md") + content_ref(HASH1, 0),
    op_base(OP2, "edit") + string(FILE1) + revision_ref(REV1) + content_ref(HASH2, 2**53 - 1),
    op_base(OP1, "merge") + string(FILE1) + revision_ref(REV1)
    + content_ref(HASH1, 1) + content_ref(HASH2, 2),
    op_base(OP1, "conflict-copy") + string(FILE1) + revision_ref(REV1) + content_ref(HASH1, 3),
    op_base(OP1, "move") + string(FILE1) + revision_ref(REV1) + string("b/c.md"),
    op_base(OP1, "folder-move") + array([
        string(FILE1) + revision_ref(REV1) + string("x/a.md"),
        string(FILE2) + revision_ref(REV2) + string("x/b.md"),
    ]),
    op_base(OP2, "delete") + string(FILE2) + revision_ref(REV2) + boolean(True),
])

# The input of entryDigest. Its fields are listed in data-model section 1.3.
vectors["entryFolderMove"] = (
    string("folder-move") + NULL
    + array([
        string(FILE1) + string(REV1) + string("a/x.md") + string("b/x.md"),
        string(FILE2) + string(REV2) + string("a/y.md") + string("b/y.md"),
    ])
    + string(OP1) + boolean(False) + NULL + NULL
    + array([
        string(REV1) + string(FILE1)
        + array([string(REV2)])
        + string(HASH1) + u64(5) + string("b/x.md") + string("live") + string("device"),
    ])
)
vectors["entryHoldResolved"] = (
    string("hold-resolved") + present(string(FILE1))
    + array([])
    + string(OP2) + boolean(False) + present(string(HOLD1)) + NULL
    + array([])
)

print("// Generated by generate_canonical_vectors.py. Do not edit by hand.")
print("// Every vector was computed with Python's struct module, never with the TypeScript encoder.")
print("export const IDS = {")
for name, value in [
    ("OP1", OP1), ("OP2", OP2), ("FILE1", FILE1), ("FILE2", FILE2), ("REV1", REV1),
    ("REV2", REV2), ("LIN1", LIN1), ("CS1", CS1), ("HOLD1", HOLD1), ("EPOCH1", EPOCH1),
    ("TAG1", TAG1), ("CHECK1", CHECK1), ("HASH1", HASH1), ("HASH2", HASH2),
]:
    print(f'  {name}: "{value}",')
print("} as const;")
print()
print("export const VECTORS = {")
for name, value in vectors.items():
    print(f'  {name}: "{value.hex()}",')
print("} as const;")
