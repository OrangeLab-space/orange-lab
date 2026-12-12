#!/usr/bin/env python3
"""Merge the deploy's SOUL fragments into the profiles this deploy manages.

`SOUL.md` is seeded once and then owned by the dashboard and the agent. Only the
block between the markers is rewritten, so edits outside it survive and an
addon that turns off removes its own instructions on the next start.
"""

import os
import tempfile

START = '<!-- orangelab:addons:start -->'
END = '<!-- orangelab:addons:end -->'

# Earlier deploys replaced the whole persona with a cluster-operator file. That
# file is deploy-owned, so swap it for the base once; later starts only merge
# the marked block.
LEGACY = '# OrangeLab cluster operator'


def split_block(text: str) -> tuple[str, str]:
    """Return the text before and after the marked block; unchanged when unbalanced."""
    start = text.find(START)
    if start == -1:
        return text.rstrip(), ''
    end = text.find(END, start)
    if end == -1:
        return text.rstrip(), ''
    return text[:start].rstrip(), text[end + len(END) :].strip()


def merge(base: str, fragments: str, target: str) -> str:
    try:
        with open(target, encoding='utf-8') as f:
            text = f.read()
    except FileNotFoundError:
        text = base
    if not text.strip():
        text = base
    if START not in text and LEGACY in text:
        text = base

    before, after = split_block(text)
    parts = [before] if before else []
    block = fragments.strip()
    if block:
        parts.append(f'{START}\n{block}\n{END}')
    if after:
        parts.append(after)
    return '\n\n'.join(parts).rstrip() + '\n'


def write(target: str, text: str, uid: int) -> None:
    directory = os.path.dirname(target)
    fd, temporary = tempfile.mkstemp(prefix='.SOUL.', suffix='.tmp', dir=directory)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
        os.chmod(temporary, 0o644)
        os.chown(temporary, uid, uid)
        os.replace(temporary, target)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def main() -> None:
    data_path = os.environ['DATA_PATH']
    seed_path = os.environ['SEED_PATH']
    uid = int(os.environ['USER_ID'])

    with open(os.path.join(seed_path, 'SOUL.md'), encoding='utf-8') as f:
        base = f.read().rstrip()
    fragments_path = os.path.join(seed_path, 'soul-fragments.md')
    try:
        with open(fragments_path, encoding='utf-8') as f:
            fragments = f.read()
    except FileNotFoundError:
        fragments = ''

    targets = [os.path.join(data_path, 'SOUL.md')]
    for name in os.environ.get('PROFILES', '').split(','):
        name = name.strip()
        if not name:
            continue
        profile = os.path.join(data_path, 'profiles', name)
        if os.path.isdir(profile):
            targets.append(os.path.join(profile, 'SOUL.md'))

    for target in targets:
        write(target, merge(base, fragments, target), uid)


if __name__ == '__main__':
    main()
