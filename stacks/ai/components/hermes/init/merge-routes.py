#!/usr/bin/env python3
"""Merge deploy-owned (`profile-*`) routes into `gateway.profile_routes`.

Reads the current route list as JSON from stdin, drops entries whose `name`
starts with `profile-`, appends the routes in `PROFILE_ROUTES` with that
prefix, and prints the merged JSON list to stdout.
"""

import json
import os
import sys

ROUTE_PREFIX = 'profile-'


def main():
    try:
        current = json.load(sys.stdin)
    except ValueError:
        current = []
    operator = [
        route
        for route in (current if isinstance(current, list) else [])
        if isinstance(route, dict)
        and not str(route.get('name', '')).startswith(ROUTE_PREFIX)
    ]
    owned = [
        {**route, 'name': f'{ROUTE_PREFIX}{route["name"]}'}
        for route in json.loads(os.environ.get('PROFILE_ROUTES', '[]'))
    ]
    json.dump(operator + owned, sys.stdout)


if __name__ == '__main__':
    main()
