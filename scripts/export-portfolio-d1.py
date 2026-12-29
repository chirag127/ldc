"""Export a validated private portfolio to new local D1 SQL; never upload."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ldc_api import LenDenAPIError
from ldc_web.datasets import (PortfolioStore, PortfolioUnavailable,
                              PortfolioPublicationIncomplete, LIMITS,
                              _path, _directories, _regular, _posix_access,
                              _windows_parents, _restrict, _open)

CHUNK_BYTES = 24000
MAX_STATEMENT_BYTES = 100000
SCHEMA = (
    'CREATE TABLE IF NOT EXISTS ldc_generations(id TEXT PRIMARY KEY, manifest TEXT NOT NULL);',
    'CREATE TABLE IF NOT EXISTS ldc_payloads(generation TEXT, role TEXT, kind TEXT, bytes INTEGER, chunks INTEGER, sha256 TEXT, PRIMARY KEY(generation,role,kind));',
    'CREATE TABLE IF NOT EXISTS ldc_chunks(generation TEXT, role TEXT, kind TEXT, ordinal INTEGER, data BLOB, PRIMARY KEY(generation,role,kind,ordinal));',
    'CREATE TABLE IF NOT EXISTS ldc_active(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation TEXT);',
)


def quote(value):
    return "'" + value.replace("'", "''") + "'"


def statements(store, generation):
    manifest = store.manifest()
    yield from SCHEMA
    text = json.dumps(manifest, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    yield f'INSERT INTO ldc_generations VALUES ({quote(generation)},{quote(text)});'
    for role in ('current', 'history'):
        if manifest[role] is None:
            continue
        for kind, limit in LIMITS.items():
            body = store.read(role, kind)
            if not 0 < len(body) <= limit:
                raise PortfolioUnavailable
            count = (len(body) + CHUNK_BYTES - 1) // CHUNK_BYTES
            prefix = ','.join(map(quote, (generation, role, kind)))
            yield (f'INSERT INTO ldc_payloads VALUES ({prefix},{len(body)},{count},'
                   f'{quote(hashlib.sha256(body).hexdigest())});')
            for ordinal, offset in enumerate(range(0, len(body), CHUNK_BYTES)):
                chunk = body[offset:offset + CHUNK_BYTES]
                yield f"INSERT INTO ldc_chunks VALUES ({prefix},{ordinal},X'{chunk.hex()}');"


def activation_statements(store, generation):
    manifest = store.manifest()
    text = json.dumps(manifest, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    guards = [f'EXISTS (SELECT 1 FROM ldc_generations WHERE id={quote(generation)} AND manifest={quote(text)})']
    payloads = 0
    for role in ('current', 'history'):
        if manifest[role] is None:
            continue
        for kind in LIMITS:
            payloads += 1
            body = store.read(role, kind)
            count = (len(body) + CHUNK_BYTES - 1) // CHUNK_BYTES
            match = (f'generation={quote(generation)} AND role={quote(role)} '
                     f'AND kind={quote(kind)}')
            guards.append(f'EXISTS (SELECT 1 FROM ldc_payloads WHERE {match} '
                          f'AND bytes={len(body)} AND chunks={count} '
                          f'AND sha256={quote(hashlib.sha256(body).hexdigest())})')
            guards.append(f'(SELECT count(*) FROM ldc_chunks WHERE {match})={count}')
            guards.append(f'(SELECT count(*) FROM ldc_chunks WHERE {match} '
                          f'AND ordinal>=0 AND ordinal<{count} '
                          f'AND typeof(data)=\'blob\' AND length(data)=CASE WHEN ordinal={count - 1} '
                          f'THEN {len(body) - CHUNK_BYTES * (count - 1)} ELSE {CHUNK_BYTES} END)={count}')
    guards.append(f'(SELECT count(*) FROM ldc_payloads WHERE generation={quote(generation)})={payloads}')
    yield (f'INSERT INTO ldc_active SELECT 1,{quote(generation)} WHERE '
           + ' AND '.join(guards)
           + ' ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation;')


def export_portfolio(database, output, *, static_root=ROOT):
    try:
        output = _path(output, static_root)
        activation = output.with_name(output.name + '.activate.sql')
        for path in (output, activation):
            if os.path.lexists(path):
                raise PortfolioUnavailable
            private_parents(path.parent)
        store = PortfolioStore(database, static_root=static_root)
        generation = str(uuid.uuid4())
    except (OSError, ValueError, TypeError, RuntimeError, LenDenAPIError, PortfolioUnavailable):
        raise PortfolioUnavailable from None
    _publish_sql(output, statements(store, generation), static_root=static_root)
    try:
        _publish_sql(activation, activation_statements(store, generation), static_root=static_root)
    except (PortfolioUnavailable, OSError):
        raise PortfolioPublicationIncomplete from None
    return generation


def private_parents(path):
    parents = _directories(path)
    if os.name == 'nt':
        _windows_parents(path)
    else:
        _posix_access(Path(path.anchor).lstat(), private=False)
        for parent, info in parents:
            _posix_access(info, private=parent == path)
    return parents


def _publish_sql(output, sql, *, static_root=ROOT):
    temporary = None
    published = False
    try:
        output = _path(output, static_root)
        if os.path.lexists(output):
            raise PortfolioUnavailable
        parents = private_parents(output.parent)
        descriptor, name = tempfile.mkstemp(prefix='.portfolio-d1-', suffix='.sql', dir=output.parent)
        temporary = Path(name)
        try:
            _restrict(temporary)
            checked = _open(temporary, private=True)
            try:
                if not os.path.samestat(os.fstat(descriptor), os.fstat(checked)):
                    raise PortfolioUnavailable
            finally:
                os.close(checked)
            with os.fdopen(descriptor, 'w', encoding='utf-8', newline='\n') as handle:
                descriptor = None
                for statement in sql:
                    if len(statement.encode('utf-8')) > MAX_STATEMENT_BYTES:
                        raise PortfolioUnavailable
                    handle.write(statement)
                    handle.write('\n')
                handle.flush()
                os.fsync(handle.fileno())
        finally:
            if descriptor is not None:
                os.close(descriptor)
        private_parents(output.parent)
        for parent, info in parents:
            after = parent.lstat()
            if not _regular(after, directory=True) or not os.path.samestat(info, after):
                raise PortfolioUnavailable
        if os.link in os.supports_dir_fd and hasattr(os, 'O_NOFOLLOW'):
            descriptor = os.open(output.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(parents[-1][1], os.fstat(descriptor)):
                    raise PortfolioUnavailable
                os.link(temporary.name, output.name, src_dir_fd=descriptor,
                        dst_dir_fd=descriptor, follow_symlinks=False)
                published = True
                os.unlink(temporary.name, dir_fd=descriptor)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        else:
            os.link(temporary, output, follow_symlinks=False)
            published = True
            temporary.unlink()
        temporary = None
    except (OSError, ValueError, TypeError, RuntimeError, LenDenAPIError, PortfolioUnavailable):
        if published:
            raise PortfolioPublicationIncomplete from None
        raise PortfolioUnavailable from None
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                if published:
                    raise PortfolioPublicationIncomplete from None
                raise PortfolioUnavailable from None


class PrivateParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, 'Export refused: supply --portfolio-db and --output as absolute private paths. No records were printed.\n')


def main():
    parser = PrivateParser(description='Export private D1 load SQL and a separate .activate.sql file to NEW local paths. No uploads. Requires Node for strict snapshot/linkage validation.')
    parser.add_argument('--portfolio-db', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--static-root', type=Path, default=ROOT)
    args = parser.parse_args()
    try:
        export_portfolio(args.portfolio_db, args.output, static_root=args.static_root)
    except PortfolioPublicationIncomplete:
        parser.exit(2, 'At least one SQL file may have been published, but publication of both files, durability, or cleanup could not be confirmed. Do not import or overwrite an incomplete pair. Inspect storage before retrying with new filenames. No records were printed.\n')
    except PortfolioUnavailable:
        parser.exit(1, 'Export refused: check the validated private database, private paths and permissions, and a new output filename outside the web root. No records were printed.\n')
    print('Private load and .activate.sql files published locally. Import load first; verify success before separate activation. No upload performed.')


if __name__ == '__main__':
    main()
