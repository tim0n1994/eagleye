#!/usr/bin/env python3
"""Pin the Eagleye user units to one release directory.

Each unit owns exactly one release drop-in, <unit>.service.d/<60 z>-release.conf,
and every deploy rewrites that file in place. Do not add another release
drop-in: by filename order it either becomes dead weight or silently wins over
the pinned one. Feature settings (environment files, model routes, ...) stay in
their own drop-ins, which sort before the release file and are never touched.

Commands come from the release file's own ExecStart= with the previous release
directory replaced, so wrappers such as the heavy-job gate survive.

    python3 -B deploy/thinkpad/pin-release.py --release DIR --previous DIR --db FILE --log DIR --apply
    python3 -B deploy/thinkpad/pin-release.py --restore LOG_DIR --previous DIR

Nothing is restarted here. Drain jobs, then restart each unit with a probe.
"""
import argparse
import datetime
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

UNITS = ('argus-eagleye', 'argus-eagleye-mcp', 'argus-eagleye-mcp-proxy',
         'argus-eagleye-kg-drain', 'argus-eagleye-outbox-drain')
FIXED_NAME = 'z' * 60 + '-release.conf'
OWNED_ENV = ('EAGLEYE_DB_PATH', 'EAGLEYE_HEAVY_LOCK')


def given(path):
    """Keep the operator's path as written; systemd stores it verbatim, symlinks included."""
    return Path(os.path.normpath(path))


def systemctl(*args):
    return subprocess.check_output(['systemctl', '--user', *args], text=True).strip()


def release_file(unit):
    return Path.home() / '.config/systemd/user' / (unit + '.service.d') / FIXED_NAME


def prop(unit, name):
    return systemctl('show', unit, '-p', name, '--value')


def current_argv(unit):
    match = re.search(r'argv\[\]=(.*?) ; ignore_errors=', prop(unit, 'ExecStart'))
    if not match:
        sys.exit(f'{unit}: cannot read ExecStart')
    return match.group(1)


def check_owned(unit, text):
    """Refuse to rewrite a release file that carries settings a deploy does not own."""
    for number, line in enumerate(text.splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith('#') or stripped == '[Service]':
            continue
        key, _, value = stripped.partition('=')
        if key in ('WorkingDirectory', 'ExecStart'):
            continue
        if key == 'Environment' and value.partition('=')[0] in OWNED_ENV:
            continue
        sys.exit(f'{FIXED_NAME}:{number}: {key}= is not deploy-owned; move it to a feature drop-in')


def pin(args):
    new, old, db = given(args.release), given(args.previous), given(args.db)
    if not (new / 'server.js').is_file():
        sys.exit(f'{new} is not a release directory')
    stamped = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    plan = []
    for unit in UNITS:
        path = release_file(unit)
        if prop(unit, 'WorkingDirectory') != str(old):
            sys.exit(f'{unit}: live release is not {old}')
        if prop(unit, 'NeedDaemonReload') != 'no':
            sys.exit(f'{unit}: pending daemon-reload; reload first')
        previous = path.read_text() if path.exists() else None
        argv = current_argv(unit)
        if previous is not None:
            check_owned(unit, previous)
            pinned = [line.split('=', 1)[1] for line in previous.splitlines()
                      if line.startswith('ExecStart=') and line != 'ExecStart=']
            if len(pinned) != 1:
                sys.exit(f'{unit}: {FIXED_NAME} must pin exactly one ExecStart')
            argv = pinned[0]
        if str(old) not in argv:
            sys.exit(f'{unit}: ExecStart does not reference {old}')
        lines = [
            f'# Release pin for {unit}: {new.name}, pinned {stamped}.',
            '# Rewritten in place by deploy/thinkpad/pin-release.py. Do not add more release drop-ins.',
            '[Service]',
            f'WorkingDirectory={new}',
            'ExecStart=',
            f'ExecStart={argv.replace(str(old), str(new))}',
            f'Environment=EAGLEYE_DB_PATH={db}',
        ]
        if previous is not None:
            lines += [line for line in previous.splitlines() if line.startswith('Environment=EAGLEYE_HEAVY_LOCK=')]
        plan.append((unit, path, previous, '\n'.join(lines) + '\n'))

    print(f'{len(plan)} units -> {new.name}')
    if not args.apply:
        print('DRY RUN: add --apply to rewrite the release files')
        return
    os.umask(0o077)
    args.log.mkdir(parents=True, exist_ok=True)
    for unit, path, previous, content in plan:
        if previous is not None:
            (args.log / f'{unit}.release.conf.before').write_text(previous)
        tmp = path.with_name(path.name + '.tmp')
        tmp.write_text(content)
        tmp.rename(path)
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    for unit, _, _, _ in plan:
        live = prop(unit, 'WorkingDirectory')
        if live != str(new) or str(new) not in current_argv(unit):
            sys.exit(f'{unit}: pin verification failed (WorkingDirectory={live})')
        print(unit, 'pinned')


def restore(args):
    backups = sorted(args.restore.glob('*.release.conf.before'))
    if not backups:
        sys.exit(f'no release file backups in {args.restore}')
    for backup in backups:
        shutil.copyfile(backup, release_file(backup.name[:-len('.release.conf.before')]))
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    for backup in backups:
        unit = backup.name[:-len('.release.conf.before')]
        live = prop(unit, 'WorkingDirectory')
        if args.previous and live != str(given(args.previous)):
            sys.exit(f'{unit}: restore verification failed (WorkingDirectory={live})')
        print(unit, live)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--release', type=Path, help='release directory to pin')
    parser.add_argument('--previous', type=Path, help='release directory currently live')
    parser.add_argument('--db', type=Path, help='live SQLite database (EAGLEYE_DB_PATH)')
    parser.add_argument('--log', type=Path, help='deployment log directory for the previous release files')
    parser.add_argument('--restore', type=Path, help='deployment log directory to restore from')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if args.restore:
        if args.apply or args.release or args.db or args.log:
            parser.error('--restore only combines with --previous')
        restore(args)
        return
    if not (args.release and args.previous and args.db and args.log):
        parser.error('--release, --previous, --db and --log are required')
    pin(args)


if __name__ == '__main__':
    main()

