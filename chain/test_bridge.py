import contextlib
import io
import json
import subprocess
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from bittensor.result import ExtrinsicResult
from chain import bridge, client


VALUE = "elo1 https://example.org/a " + "ab" * 32


def padded(length, fill, tail=""):
    """VALUE with its address lengthened so the whole line is `length` characters, plus `tail` in the address."""
    address = "https://example.org/a".ljust(21 + length - len(VALUE) - len(tail), fill) + tail
    return "elo1 " + address + " " + "ab" * 32
COMMON = ["--network", "ws://subnet.invalid:9944", "--netuid", "12"]
WALLET = ["--wallet", "miner", "--hotkey", "fast"]
ST, CM = client.ST, client.CM


def record(block, kind, data):
    return {"block": block, "info": {"fields": [{kind: data}]}}


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.sdk = MagicMock()
        self.sdk.__aenter__.return_value = self.sdk
        self.sdk.at = AsyncMock()
        self.view = self.sdk.at.return_value
        self.view.block = 908
        self.view.query.return_value = True
        self.sdk.submit_call = AsyncMock(return_value=ExtrinsicResult(True, extrinsic_id="908-2"))
        self.sdk.execute = AsyncMock(return_value=ExtrinsicResult(True, block_hash="0xabc"))
        self.connect = self.enterContext(patch.object(client.bt, "Client", return_value=self.sdk))

    def cli(self, args, status=0):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(bridge.main(args), status)
        result = json.loads(out.getvalue())
        if status:
            self.assertEqual(set(result), {"error"})
            self.assertTrue(result["error"])
        return result

    def test_rounds_are_counted_from_the_origin_block(self):
        facts = {ST.NetworksAdded: True, ST.Tempo: 100, ST.LastEpochBlock: 899,
                 ST.SubnetOwnerHotkey: "owner", ST.Uids: 0}
        self.view.query.side_effect = lambda item, key: facts[item]
        self.view.block_info.side_effect = lambda number: SimpleNamespace(number=number, hash=f"0x{number}")
        opening = self.cli(["info", *COMMON, "--round-blocks", "300", "--origin-block", "700"])
        self.assertEqual((opening["roundIndex"], opening["roundStartBlock"], opening["roundSeed"]), (0, 700, "0x700"))
        self.view.block = 1005
        later = self.cli(["info", *COMMON, "--round-blocks", "300", "--origin-block", "700"])
        self.assertEqual((later["roundIndex"], later["roundStartBlock"]), (1, 1000))
        self.assertIn("rounds start at block", self.cli(["info", *COMMON, "--round-blocks", "300", "--origin-block", "5000"], status=1)["error"])

    def test_round_uses_recorded_epoch_and_owner_uid_zero(self):
        facts = {ST.NetworksAdded: True, ST.LastEpochBlock: 899, ST.Tempo: 100,
                 ST.SubnetOwnerHotkey: "owner", ST.Uids: 0}
        self.view.query.side_effect = lambda item, key: facts[item]
        self.view.block_info.return_value = SimpleNamespace(number=899, hash="0xepoch")
        self.assertEqual(self.cli(["info", *COMMON]), dict(
            block=908, tempo=100, ownerUid=0, baselineUid=None, roundIndex=None, roundSeed="0xepoch", roundStartBlock=899))
        self.view.query.assert_any_await(ST.Uids, [12, "owner"])
        self.connect.assert_called_once_with(COMMON[1])

    def test_missing_epoch_hash_and_missing_subnet(self):
        self.view.block_info.return_value = None
        self.cli(["info", *COMMON], 1)
        self.view.query.side_effect = lambda item, key: False
        self.cli(["entries", *COMMON], 1)

    def test_plain_publish_limits_and_wallet(self):
        for n, kind in [(128, "Raw128"), (129, "BigRaw"), (512, "BigRaw")]:
            value = padded(n, "x")
            result = self.cli(["publish", *COMMON, *WALLET, "--wallet-path", "/tmp/wallets",
                               "--value", value])
            self.assertEqual(result, {"extrinsicId": "908-2"})
            call, wallet = self.sdk.submit_call.await_args.args
            self.assertEqual(call.params, {"netuid": 12, "info": {"fields": [{kind: value.encode()}]}})
            self.assertEqual((wallet.name, wallet.hotkey_str, wallet.path),
                             ("miner", "fast", "/tmp/wallets"))
            self.assertEqual(self.sdk.submit_call.await_args.kwargs, {"signer": "hotkey"})

    def test_sign_uses_the_hotkey_and_touches_no_chain(self):
        key = MagicMock(ss58_address="5Miner")
        key.sign.return_value = b"\x01\x02"
        with patch.object(client, "open_wallet", return_value=SimpleNamespace(hotkey=key)) as opened:
            result = self.cli(["sign", *WALLET, "--wallet-path", "/tmp/wallets", "--message", "elo-upload:ab"])
        self.assertEqual(result, {"hotkey": "5Miner", "signature": "0102"})
        key.sign.assert_called_once_with(b"elo-upload:ab")
        opened.assert_called_once_with("miner", "fast", "/tmp/wallets")
        self.connect.assert_not_called()

    def test_invalid_publish_before_connection(self):
        for value in [VALUE.replace("ab", "ag"), VALUE[1:], VALUE.replace("https", "http"),
                      VALUE.replace("example.org", ""), VALUE + "\n", VALUE + " a",
                      VALUE.replace("example.org", "example.org:xyz"), padded(513, "a"),
                      padded(511 + 1, "a", "é")]:
            with self.subTest(value=value):
                self.cli(["publish", *COMMON, *WALLET, "--value", value], 1)
        self.cli(["publish", *COMMON, *WALLET, "--value", VALUE, "--reveal-after-blocks", "0"], 1)
        self.connect.assert_not_called()

    def test_seal_with_real_sdk_crypto_offline(self):
        self.view.timestamp.return_value = datetime.now(timezone.utc)
        self.view.block_time.return_value = 12.0
        expected = client.bt.timelock.round_at(self.view.timestamp.return_value.timestamp() + 120)
        result = self.cli(["publish", *COMMON, *WALLET, "--value", VALUE,
                           "--reveal-after-blocks", "10"])
        self.assertEqual(result["revealRound"], expected)
        field = self.sdk.submit_call.await_args.args[0].params["info"]["fields"][0]["TimelockEncrypted"]
        self.assertEqual(field["reveal_round"], expected)
        self.assertTrue(field["encrypted"])
        self.assertNotIn(VALUE.encode(), field["encrypted"])

    def history(self, guard=73):
        seal = record(73, "TimelockEncrypted", {"reveal_round": 123})
        encoded = ((len(VALUE) << 2) + 1).to_bytes(2, "little") + VALUE.encode()
        maps = {
            ST.Uids: [("sealed", 0), ("visible", 5), ("opened", 2), ("no-entry", 9)],
            CM.CommitmentOf: [("sealed", seal), ("visible", record(88, "BigRaw", "0x" +
                              padded(160, "z").encode().hex())), ("retired", seal)],
            CM.RevealedCommitments: [("sealed", [(VALUE, 70)]),
                                     ("opened", [(VALUE, 50), ("0x" + encoded.hex(), 81)])],
        }
        self.view.query_map.side_effect = lambda item, key: maps[item]
        self.view.query_batch.side_effect = lambda item, keys: [
            "owner-of-" + key[0] if item is ST.Owner else 40 + key[1] for key in keys]
        prior, revealed = AsyncMock(), AsyncMock()
        prior.query.return_value = seal
        revealed.query_map.return_value = [((23, "opened"), 66), ((12, "opened"), guard)]
        self.view.at.side_effect = {80: prior, 81: revealed}.__getitem__
        return prior, revealed

    def test_entries_skip_sealed_and_unregistered_and_date_original(self):
        prior, revealed = self.history()
        self.assertEqual(self.cli(["entries", *COMMON]), [
            dict(uid=2, hotkey="opened", commitBlock=73, value=VALUE,
                 coldkey="owner-of-opened", registeredBlock=42),
            dict(uid=5, hotkey="visible", commitBlock=88, value=padded(160, "z"),
                 coldkey="owner-of-visible", registeredBlock=45)])
        prior.query.assert_awaited_once_with(CM.CommitmentOf, [12, "opened"])
        revealed.query_map.assert_awaited_once_with(CM.LastCommitment, [12])

    def test_standing_lists_submissions_and_who_is_paid(self):
        self.history()
        self.view.query.side_effect = None
        self.view.query.return_value = [0, 0, 30, 0, 0, 10]
        result = self.cli(["standing", *COMMON])
        self.assertEqual(result["block"], 908)
        self.assertEqual(result["submissions"], [
            dict(uid=2, hotkey="opened", coldkey="owner-of-opened", registeredBlock=42,
                 commitBlock=73, address="https://example.org/a",
                 fingerprint="ab" * 32, minerShare=0.75),
            dict(uid=5, hotkey="visible", coldkey="owner-of-visible", registeredBlock=45,
                 commitBlock=88, address=padded(160, "z").split(" ")[1],
                 fingerprint="ab" * 32, minerShare=0.25)])
        self.assertEqual(result["paid"], [dict(uid=2, hotkey="opened", minerShare=0.75),
                                          dict(uid=5, hotkey="visible", minerShare=0.25)])

    def test_unverifiable_reveal_is_left_out_without_blocking_others(self):
        visible = [dict(uid=5, hotkey="visible", commitBlock=88, value=padded(160, "z"),
                        coldkey="owner-of-visible", registeredBlock=45)]
        self.history(guard=81)
        self.assertEqual(self.cli(["entries", *COMMON]), visible)
        self.view.at.side_effect = RuntimeError("historical state pruned")
        self.assertEqual(self.cli(["entries", *COMMON]), visible)

    def test_a_busy_endpoint_is_asked_again_and_never_read_as_a_missing_miner(self):
        self.history()
        both = self.cli(["entries", *COMMON])
        self.assertEqual(len(both), 2)
        refusals = [RuntimeError("Historical work rate limit exceeded"), RuntimeError("refused under its traffic policy")]
        at = self.view.at.side_effect
        self.view.at.side_effect = lambda block: (_ for _ in ()).throw(refusals.pop()) if refusals else at(block)
        with patch.object(client.asyncio, "sleep", AsyncMock()) as waited:
            self.assertEqual(self.cli(["entries", *COMMON]), both)
            self.assertEqual(waited.await_count, 2)
            self.view.at.side_effect = RuntimeError("Historical work rate limit exceeded")
            self.assertIn("keeps refusing", self.cli(["entries", *COMMON], 1)["error"])

    def test_normalized_weights_reach_adaptive_intent(self):
        self.sdk.query = AsyncMock(return_value=4)
        result = self.cli(["set-weights", *COMMON, *WALLET, "--weights", '{"7":3,"2":9}'])
        intent, _ = self.sdk.execute.await_args.args
        self.assertIsInstance(intent, client.SetWeights)
        self.assertEqual((intent.uids, intent.weights, intent.version_key), ([2, 7], [.75, .25], 4))
        self.assertEqual(result, {"ok": True, "blockHash": "0xabc"})
        self.assertEqual(client.normalize_weights({"1": 1e308, "2": 1e308}), {1: .5, 2: .5})

    def test_invalid_weights(self):
        for bad in ['{"3":-1}', '{"3":NaN}', '{"3":Infinity}', '{"3":0}', '{}',
                    '{"3":true}', '{"3":"1"}', '{"65536":1}', '{"01":1}',
                    '{"1":2,"1":4}', '[]', '{']:
            with self.subTest(bad=bad):
                self.cli(["set-weights", *COMMON, *WALLET, "--weights", bad], 1)
        self.connect.assert_not_called()

    def test_receipt_failure(self):
        for result in [ExtrinsicResult(False, "runtime rejected"), ExtrinsicResult(True)]:
            self.sdk.submit_call.return_value = result
            self.cli(["publish", *COMMON, *WALLET, "--value", VALUE], 1)

    def test_parser_and_subprocess_exit(self):
        for args in [[], ["unknown"], ["publish", *COMMON], ["info", *COMMON, "--bogus"]]:
            self.cli(args, 1)
        script = Path(__file__).with_name("bridge.py")
        run = subprocess.run([sys.executable, str(script), "info", "--netuid", "abc"],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertEqual(set(json.loads(run.stdout)), {"error"})
