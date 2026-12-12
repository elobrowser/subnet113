"""JSON subprocess interface. Run with the repository's .venv/bin/python."""
import argparse
import asyncio
import json
import sys
from contextlib import redirect_stdout


class HelpRequested(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)

    def print_help(self, file=None):
        raise HelpRequested(self.format_help())


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate weight key: {key}")
        result[key] = value
    return result


def netuid_arg(text):
    number = int(text)
    if not 0 <= number <= 65535:
        raise ValueError("netuid outside u16 range")
    return number


def arguments(argv):
    parser = Parser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("info", "entries", "standing", "publish", "set-weights"):
        sub = commands.add_parser(name)
        sub.add_argument("--network", required=True)
        sub.add_argument("--netuid", type=netuid_arg, required=True)
        if name in ("publish", "set-weights"):
            sub.add_argument("--wallet", required=True)
            sub.add_argument("--hotkey", required=True)
            sub.add_argument("--wallet-path")
        if name == "entries":
            sub.add_argument("--at-block", type=int)
        if name == "info":
            sub.add_argument("--round-blocks", type=int)
            sub.add_argument("--baseline-hotkey")
            sub.add_argument("--origin-block", type=int)
        if name == "publish":
            sub.add_argument("--value", required=True)
            sub.add_argument("--reveal-after-blocks", type=int)
        if name == "set-weights":
            sub.add_argument("--weights", required=True)
    sub = commands.add_parser("sign")
    sub.add_argument("--wallet", required=True)
    sub.add_argument("--hotkey", required=True)
    sub.add_argument("--wallet-path")
    sub.add_argument("--message", required=True)
    return vars(parser.parse_args(argv))


def main(argv=None):
    try:
        with redirect_stdout(sys.stderr):
            args = arguments(argv)
            if __package__:
                from . import client
            else:
                import client
            command = args.pop("command")
            if command == "set-weights":
                args["weights"] = json.loads(args["weights"], object_pairs_hook=unique_keys)
            operation = getattr(client, command.replace("-", "_"))
            document = json.dumps(asyncio.run(operation(**args)), allow_nan=False)
    except HelpRequested as help_text:
        document = json.dumps({"help": str(help_text)})
    except Exception as exc:
        print(json.dumps({"error": str(exc) or type(exc).__name__}))
        return 1
    print(document)
    return 0


if __name__ == "__main__":
    sys.exit(main())
