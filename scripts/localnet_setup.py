"""Prepare a throwaway local chain for end-to-end tests: a subnet, an owner, a validator and miners.

Wallets are test fixtures written under .work/localnet-wallets, without passwords. Never use them elsewhere.
Usage: .venv/bin/python scripts/localnet_setup.py [miners]   (chain at ws://127.0.0.1:9944)
"""
import asyncio, json, sys
from types import SimpleNamespace
import bittensor as bt
from bittensor.sp_core import Keypair

PATH = ".work/localnet-wallets"

def wallet(name):
    w = bt.Wallet(name, "default", PATH)
    try:
        w.coldkeypub; w.hotkey
    except Exception:
        w.create_new_coldkey(use_password=False, overwrite=True, suppress=True)
        w.create_new_hotkey(use_password=False, overwrite=True, suppress=True)
    return w

async def run(miners):
    alice = Keypair.create_from_uri("//Alice")
    funder = SimpleNamespace(coldkey=alice, coldkeypub=alice, hotkey=alice)
    names = ["owner", "validator"] + [f"miner{i}" for i in range(1, miners + 1)]
    wallets = {name: wallet(name) for name in names}
    async with bt.Client("ws://127.0.0.1:9944") as client:
        async def do(intent, who, label, **options):
            for attempt in range(8):
                try:
                    result = await client.execute(intent, who, **options)
                    result.raise_for_failure()
                    break
                except bt.ChainError as exc:
                    # Registrations go through the chain's encrypted submission, which needs a finalized block in between.
                    if "not yet finalized" not in str(exc) or attempt == 7:
                        raise
                    await asyncio.sleep(4)
            print("ok", label, file=sys.stderr)
        for name, w in wallets.items():
            await do(bt.Transfer(w.coldkeypub.ss58_address, bt.tao(5000 if name == "owner" else 1000)), funder, f"fund {name}")
        before = set(n for n, _ in await (await client.at()).query_map(bt.storage.SubtensorModule.NetworksAdded))
        await do(bt.RegisterSubnet(wallets["owner"].hotkey.ss58_address), wallets["owner"], "register subnet")
        after = set(n for n, _ in await (await client.at()).query_map(bt.storage.SubtensorModule.NetworksAdded))
        netuid = sorted(after - before)[0]
        try:
            await do(bt.StartCall(netuid), wallets["owner"], "start subnet")
        except Exception as exc:
            print("start call:", exc, file=sys.stderr)
        for name in names[1:]:
            await do(bt.BurnedRegister(netuid, wallets[name].hotkey.ss58_address), wallets[name], f"register {name}")
        try:
            await do(bt.AddStake(wallets["validator"].hotkey.ss58_address, netuid, bt.tao(500)), wallets["validator"], "stake validator")
        except Exception as exc:
            print("stake:", exc, file=sys.stderr)
    print(json.dumps({"netuid": netuid, "walletPath": PATH, "wallets": names}))

asyncio.run(run(int(sys.argv[1]) if len(sys.argv) > 1 else 2))
