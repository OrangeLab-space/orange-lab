#!/usr/bin/env python3
"""Merge deploy-owned models into `platforms.buzz.channel_overrides`.

Reads the current override map as JSON from stdin, drops the channel ids this
deploy wrote last time (recorded in the marker file), adds the entries in
`CHANNEL_MODELS`, prints the merged map, and records their channel ids.
"""

import json
import os
import sys


def read_json(text, fallback):
    try:
        value = json.loads(text)
    except ValueError:
        return fallback
    return value if isinstance(value, type(fallback)) else fallback


def main():
    marker = sys.argv[1]
    current = read_json(sys.stdin.read(), {})
    models = read_json(os.environ.get('CHANNEL_MODELS', '{}'), {})
    try:
        with open(marker) as file:
            owned = set(read_json(file.read(), []))
    except OSError:
        owned = set()
    operator = {key: value for key, value in current.items() if key not in owned}
    merged = dict(operator)
    for channel, model in models.items():
        entry = merged.get(channel)
        merged[channel] = {**(entry if isinstance(entry, dict) else {}), 'model': model}
    with open(marker, 'w') as file:
        json.dump(sorted(models), file)
    json.dump(merged, sys.stdout)


if __name__ == '__main__':
    main()
