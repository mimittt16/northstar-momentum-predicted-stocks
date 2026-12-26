"""Northstar Momentum sandbox entry.

The race itself is live paper trading on predicted.gg (node/bot.mjs runs on
our infrastructure during NYSE hours). All the grader sandbox needs is the
bind receipt: PREDICTED.json from the repository root, delivered unchanged
to /output/PREDICTED.json. No network, no secrets, standard library only.
"""

import json
import os
import sys


def deliver() -> int:
    root = os.environ.get("MAKEFUN_BOT_DIR", "/bot")
    out_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    source = os.path.join(root, "PREDICTED.json")
    try:
        with open(source, encoding="utf-8") as fh:
            receipt = json.load(fh)
    except (OSError, ValueError) as exc:
        print(f"bind receipt unreadable at {source}: {exc}", file=sys.stderr)
        return 1
    if not receipt.get("handle") or not receipt.get("order") or not receipt.get("receipt"):
        print("bind receipt is missing handle/order/receipt", file=sys.stderr)
        return 1
    os.makedirs(out_dir, exist_ok=True)
    target = os.path.join(out_dir, "PREDICTED.json")
    with open(target, "w", encoding="utf-8") as fh:
        json.dump(receipt, fh, indent=2)
        fh.write("\n")
    print(f"delivered bind receipt for @{receipt['handle']}")
    return 0


if __name__ == "__main__":
    sys.exit(deliver())
