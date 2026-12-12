"""Chain operations for the browser subnet subprocess."""
import asyncio
import sys
import math
import re
from urllib.parse import urlsplit

import bittensor as bt
from bittensor.intents import SetWeights
from bittensor.intents.commitments import commitment_info
from bittensor.reads.base import utf8_text

ST = bt.storage.SubtensorModule
CM = bt.storage.Commitments
VALUE = re.compile(r"elo1 (https://[^\s\\\x00-\x1f\x7f]+) [0-9A-Fa-f]{64}")


def validate_value(value):
    match = VALUE.fullmatch(value)
    if not match:
        raise ValueError("expected: elo1 <https URL> <64 hex digits>")
    address = match[1]
    if re.search(r'[%](?![0-9a-fA-F]{2})|[<>"^`{|}]', address):
        raise ValueError("invalid archive URL")
    url = urlsplit(address)
    if not url.hostname:
        raise ValueError("archive URL requires a hostname")
    _ = url.port  # urllib validates port syntax and range on access.
    if len(value.encode()) > 512:
        raise ValueError("submission exceeds 512 UTF-8 bytes")
    return value


def normalize_weights(weights):
    if not isinstance(weights, dict) or not weights:
        raise ValueError("weights must be a nonempty UID-to-number object")
    values = {}
    for uid, weight in weights.items():
        if not re.fullmatch(r"0|[1-9][0-9]{0,4}", uid) or int(uid) > 65535:
            raise ValueError(f"invalid u16 UID: {uid}")
        if type(weight) not in (int, float) or not math.isfinite(weight) or weight < 0:
            raise ValueError("weights must be finite nonnegative numbers")
        values[int(uid)] = weight
    peak = max(values.values())
    if not peak:
        raise ValueError("at least one weight must be positive")
    scaled = {uid: value / peak for uid, value in sorted(values.items())}
    total = math.fsum(scaled.values())
    return {uid: value / total for uid, value in scaled.items()}


def open_wallet(wallet, hotkey, wallet_path):
    options = {} if wallet_path is None else {"path": wallet_path}
    return bt.Wallet(name=wallet, hotkey=hotkey, **options)


async def subnet_view(client, netuid, block=None):
    view = await client.at(block)
    if not await view.query(ST.NetworksAdded, [netuid]):
        raise ValueError(f"subnet {netuid} is not registered")
    return view


async def info(network, netuid, round_blocks=None, baseline_hotkey=None, origin_block=None):
    async with bt.Client(network) as client:
        view = await subnet_view(client, netuid)
        tempo, start, owner = await asyncio.gather(
            view.query(ST.Tempo, [netuid]), view.query(ST.LastEpochBlock, [netuid]),
            view.query(ST.SubnetOwnerHotkey, [netuid]),
        )
        uid = await view.query(ST.Uids, [netuid, owner]) if owner else None
        if uid is None:
            raise ValueError("subnet owner hotkey has no registered UID")
        index = None
        if round_blocks:
            # Rounds of our own length, counted from a fixed block, so every validator agrees on them.
            origin = origin_block or 0
            if view.block < origin:
                raise ValueError(f"rounds start at block {origin}; the chain is at {view.block}")
            index = (view.block - origin) // round_blocks
            start = origin + index * round_blocks
        header = await view.block_info(int(start))
        if not header or not header.hash or header.number != start:
            raise ValueError(f"round start block {start} unavailable")
        # The miner that stands for the baseline, when it is registered on this subnet.
        baseline = await view.query(ST.Uids, [netuid, baseline_hotkey]) if baseline_hotkey else None
        return dict(block=view.block, tempo=tempo, ownerUid=uid, baselineUid=baseline, roundIndex=index,
                    roundSeed=header.hash, roundStartBlock=start)


def submission(text):
    try:
        return validate_value(text) if isinstance(text, str) else None
    except ValueError:
        return None


def raw_value(record):
    fields = record["info"]["fields"]
    if len(fields) == 1 and isinstance(fields[0], dict):
        for kind, data in fields[0].items():
            if kind == "BigRaw" or re.fullmatch(r"Raw[0-9]+", kind):
                try:
                    return submission(utf8_text(data))
                except ValueError:
                    return None
    return None


def revealed_value(data):
    # Quicknet plaintext can arrive as text/hex, including a SCALE Vec length.
    if isinstance(data, str):
        try:
            data = bytes.fromhex(data[2:]) if data.startswith("0x") else data.encode()
        except ValueError:
            return None
    raw = bytes(data)
    text = submission(utf8_text(raw))
    if text:
        return text
    if raw:
        mode = raw[0] & 3
        size = (1, 2, 4, 0)[mode]
        if size and int.from_bytes(raw[:size], "little") >> 2 == len(raw) - size:
            return submission(utf8_text(raw[size:]))
    return None


async def original_block(view, netuid, hotkey, reveal, markers):
    # The SDK dates a history-only row at reveal. Consult the active sealed
    # registration just before that transition and guard against a same-block write.
    key = [netuid, hotkey]
    prior = await view.at(reveal - 1)
    record = await prior.query(CM.CommitmentOf, key)
    if reveal not in markers:
        # Only this subnet's rows are read: walking the whole map at a past block costs more
        # than a public endpoint allows. The historical runtime decodes the keys; their layout
        # is not assumed.
        at_reveal = await view.at(reveal)
        by_hotkey = {}
        for marker_key, height in await at_reveal.query_map(CM.LastCommitment, [netuid]):
            if isinstance(marker_key, str):
                by_hotkey[marker_key] = height
            elif isinstance(marker_key, (tuple, list)) and len(marker_key) == 2:
                first, second = marker_key
                if first == netuid:
                    by_hotkey[second] = height
                elif second == netuid:
                    by_hotkey[first] = height
        markers[reveal] = by_hotkey
    last_write = markers[reveal].get(hotkey)
    if record:
        fields = record["info"]["fields"]
        block = record["block"]
        if (len(fields) == 1 and isinstance(fields[0], dict)
                and "TimelockEncrypted" in fields[0] and block == last_write
                and 0 <= block < reveal):
            return block
    raise ValueError(f"cannot verify original commitment block for {hotkey} at reveal {reveal}")


class EndpointBusy(Exception):
    """The endpoint refused to answer for now. The list must not be read as if a miner were absent."""


BUSY = re.compile(r"rate limit|traffic policy", re.IGNORECASE)
BUSY_WAITS = (15, 30, 60)


async def patiently(read):
    """Run a read; when the endpoint refuses under its traffic limits, wait and ask again."""
    for wait in (*BUSY_WAITS, None):
        try:
            return await read()
        except Exception as exc:
            if not BUSY.search(str(exc)):
                raise
            if wait is None:
                raise EndpointBusy(f"the endpoint keeps refusing under its traffic limits: {exc}") from exc
            await asyncio.sleep(wait)


async def entries(network, netuid, at_block=None):
    async with bt.Client(network) as client:
        view = await subnet_view(client, netuid, at_block)
        members, active, histories = await asyncio.gather(
            view.query_map(ST.Uids, [netuid]),
            view.query_map(CM.CommitmentOf, [netuid]),
            view.query_map(CM.RevealedCommitments, [netuid]),
        )
        active, histories = dict(active), dict(histories)
        rows = []
        markers = {}
        for hotkey, uid in sorted(members, key=lambda item: item[1]):
            if record := active.get(hotkey):
                value, block = raw_value(record), record["block"]
            elif history := histories.get(hotkey):
                data, reveal = max(history, key=lambda pair: pair[1])
                value = revealed_value(data)
                if not value:
                    continue
                # A reveal whose original block cannot be established is left out; it must not block the others.
                if reveal <= 0 or sum(height == reveal for _, height in history) != 1:
                    print(f"skipped {hotkey}: ambiguous reveal history", file=sys.stderr)
                    continue
                try:
                    block = await patiently(lambda: original_block(view, netuid, hotkey, reveal, markers))
                except EndpointBusy:
                    raise
                except Exception as exc:
                    print(f"skipped {hotkey}: {exc}", file=sys.stderr)
                    continue
            else:
                continue
            if value:
                rows.append(dict(uid=uid, hotkey=hotkey, commitBlock=block, value=value))
        # Who owns each miner and since when it holds its uid: one miner per coldkey is measured.
        coldkeys, registered = await asyncio.gather(
            view.query_batch(ST.Owner, [[row["hotkey"]] for row in rows]),
            view.query_batch(ST.BlockAtRegistration, [[netuid, row["uid"]] for row in rows]),
        ) if rows else ([], [])
        for row, coldkey, since in zip(rows, coldkeys, registered):
            row.update(coldkey=str(coldkey), registeredBlock=int(since))
        return rows


async def standing(network, netuid):
    """What a miner looks at: every published submission, and who is paid the miner share now."""
    async with bt.Client(network) as client:
        view = await subnet_view(client, netuid)
        members, shares = await asyncio.gather(
            view.query_map(ST.Uids, [netuid]), view.query(ST.Incentive, [netuid]),
        )
        block = view.block
    total = sum(shares)
    share = lambda uid: shares[uid] / total if total and uid < len(shares) else 0
    submissions = []
    for row in await entries(network, netuid, block):
        _, address, mark = row["value"].split(" ")
        submissions.append(dict(uid=row["uid"], hotkey=row["hotkey"], coldkey=row["coldkey"],
                                registeredBlock=row["registeredBlock"], commitBlock=row["commitBlock"],
                                address=address, fingerprint=mark.lower(), minerShare=share(row["uid"])))
    paid = sorted((dict(uid=uid, hotkey=hotkey, minerShare=share(uid)) for hotkey, uid in members if share(uid)),
                  key=lambda row: -row["minerShare"])
    return dict(block=block, submissions=submissions, paid=paid)


def receipt(result):
    result.raise_for_failure()
    included = {}
    if result.block_hash:
        included["blockHash"] = result.block_hash
    if result.extrinsic_id:
        included["extrinsicId"] = result.extrinsic_id
    if not included:
        raise ValueError("SDK reported success without an inclusion identifier")
    return included


async def sign(wallet, hotkey, wallet_path, message):
    """Sign a message with the miner's hotkey. Nothing is sent anywhere."""
    key = open_wallet(wallet, hotkey, wallet_path).hotkey
    return {"hotkey": key.ss58_address, "signature": bytes(key.sign(message.encode())).hex()}


async def publish(network, netuid, wallet, hotkey, wallet_path, value, reveal_after_blocks):
    validate_value(value)
    if reveal_after_blocks is not None and reveal_after_blocks <= 0:
        raise ValueError("--reveal-after-blocks must be positive")
    signer = open_wallet(wallet, hotkey, wallet_path)
    async with bt.Client(network) as client:
        extra = {}
        if reveal_after_blocks is None:
            fields, _ = commitment_info(value)
        else:
            view = await client.at()
            stamp, interval = await asyncio.gather(view.timestamp(), view.block_time())
            target = stamp.timestamp() + interval * reveal_after_blocks
            sealed = bt.timelock.encrypt(value, reveal_at=target)
            fields = {"fields": [{"TimelockEncrypted": {
                "encrypted": sealed.encrypted, "reveal_round": sealed.reveal_round,
            }}]}
            extra["revealRound"] = sealed.reveal_round
        call = bt.calls.Commitments.set_commitment(netuid=netuid, info=fields)
        result = await client.submit_call(call, signer, signer="hotkey")
        return {**receipt(result), **extra}


async def set_weights(network, netuid, wallet, hotkey, wallet_path, weights):
    weights = normalize_weights(weights)
    signer = open_wallet(wallet, hotkey, wallet_path)
    async with bt.Client(network) as client:
        version = await client.query(ST.WeightsVersionKey, [netuid])
        intent = SetWeights(netuid=netuid, uids=list(weights), weights=list(weights.values()),
                            version_key=int(version))
        return {"ok": True, **receipt(await client.execute(intent, signer))}
