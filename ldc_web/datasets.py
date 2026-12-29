"""Private capture-scoped SQLite storage and bounded, read-only serving."""
from __future__ import annotations

from contextlib import closing
import ctypes
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import tempfile

from ldc_api.store import _restrict_user_acl
from ldc_api import LenDenAPIError

LIMITS = {'snapshot': 5 * 1024 * 1024, 'identity': 10 * 1024 * 1024}
DB_LIMIT = 96 * 1024 * 1024
PROVENANCE_LIMIT = 5 * 1024 * 1024
NORMALIZED_LIMIT = 5 * 1024 * 1024
EXACT = 'exact-source-loan-id'
OBSERVATION = 'snapshot-local-observation-not-loan-identity'
APPLICATION_ID = 0x4C444350
SCHEMA_VERSION = 1
LIMITATIONS = [
    'Current balances describe only the latest supplied capture, not the entire account.',
    'Historical outcomes are dated evidence, not current delinquency or current losses.',
    'Captures are separate populations: never add their totals or infer cross-capture loan or borrower matches.',
    'Snapshot-local observation IDs are not stable source loan IDs or borrower identities.',
    'Source identities and historical zero defaults are not independently verified; unknown values remain unknown.',
]
SCHEMA = {
    'captures': """CREATE TABLE captures (
        capture_id INTEGER PRIMARY KEY, captured_at TEXT NOT NULL UNIQUE,
        row_count INTEGER NOT NULL CHECK(row_count BETWEEN 0 AND 10000),
        identity_kind TEXT NOT NULL, source_label TEXT NOT NULL,
        snapshot BLOB NOT NULL, identity BLOB NOT NULL, provenance BLOB,
        snapshot_sha256 TEXT NOT NULL, identity_sha256 TEXT NOT NULL,
        provenance_sha256 TEXT, imported_at TEXT NOT NULL)""",
    'observations': """CREATE TABLE observations (
        capture_id INTEGER NOT NULL REFERENCES captures(capture_id),
        observation_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSED')),
        normalized_json TEXT NOT NULL,
        PRIMARY KEY(capture_id, observation_id), UNIQUE(capture_id, ordinal))""",
    'identity_links': """CREATE TABLE identity_links (
        capture_id INTEGER NOT NULL, observation_id TEXT NOT NULL,
        source_loan_id TEXT, source_row INTEGER NOT NULL,
        identity_kind TEXT NOT NULL, link_json TEXT NOT NULL,
        PRIMARY KEY(capture_id, observation_id), UNIQUE(capture_id, source_row),
        FOREIGN KEY(capture_id, observation_id) REFERENCES observations(capture_id, observation_id))""",
}


class PortfolioUnavailable(Exception):
    """Unsafe or unavailable storage; deliberately contains no private details."""


class PortfolioPublicationIncomplete(PortfolioUnavailable):
    """Publication occurred, but final durability or cleanup could not be confirmed."""


def _regular(info, directory=False):
    return (not getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
            and (stat.S_ISDIR(info.st_mode) if directory else
                 stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def _directories(path):
    current = Path(path.anchor)
    result = []
    for part in path.parts[1:]:
        current /= part
        info = current.lstat()
        if not _regular(info, directory=True):
            raise PortfolioUnavailable
        result.append((current, info))
    return result


def _path(path, static_root):
    path = Path(path)
    if (not path.is_absolute() or '..' in path.parts
            or any(':' in part or part.rstrip(' .') != part for part in path.parts[1:])
            or path.resolve().is_relative_to(Path(static_root).resolve())):
        raise PortfolioUnavailable
    _directories(path.parent)
    return path


def _windows_access(descriptor, *, private, handle=None):
    """Inspect the opened object's owner/DACL, never a second pathname lookup."""
    import msvcrt
    from ctypes import wintypes
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    advapi.GetSecurityInfo.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    advapi.GetSecurityInfo.restype = wintypes.DWORD
    advapi.EqualSid.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    advapi.IsWellKnownSid.argtypes = [ctypes.c_void_p, ctypes.c_int]
    advapi.ConvertStringSidToSidW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p)]
    advapi.GetAce.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p)]
    token, security, installer = wintypes.HANDLE(), ctypes.c_void_p(), ctypes.c_void_p()
    try:
        # Windows system ancestors may be owned by the servicing identity,
        # rather than Administrators. It is trusted only for ancestors, never
        # for the private database or its immediate containing directory.
        if not private and not advapi.ConvertStringSidToSidW(
                'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', ctypes.byref(installer)):
            raise PortfolioUnavailable
        if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 8, ctypes.byref(token)):
            raise PortfolioUnavailable
        needed = wintypes.DWORD()
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(needed))
        buffer = ctypes.create_string_buffer(needed.value)
        if not advapi.GetTokenInformation(token, 1, buffer, needed, ctypes.byref(needed)):
            raise PortfolioUnavailable
        user = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0]
        owner, dacl = ctypes.c_void_p(), ctypes.c_void_p()
        if handle is None:
            handle = msvcrt.get_osfhandle(descriptor)
        if advapi.GetSecurityInfo(handle, 1, 5, ctypes.byref(owner), None, ctypes.byref(dacl), None, ctypes.byref(security)) or not owner or not dacl:
            raise PortfolioUnavailable
        def trusted(sid):
            return advapi.EqualSid(sid, user) or (not private and (
                advapi.IsWellKnownSid(sid, 22) or advapi.IsWellKnownSid(sid, 26)
                or advapi.EqualSid(sid, installer)))
        if not trusted(owner):
            raise PortfolioUnavailable
        # ACL header: revision, reserved, size, ACE count, reserved.
        count = ctypes.c_ushort.from_address(dacl.value + 4).value
        for index in range(count):
            ace = ctypes.c_void_p()
            if not advapi.GetAce(dacl, index, ctypes.byref(ace)):
                raise PortfolioUnavailable
            kind = ctypes.c_ubyte.from_address(ace.value).value
            flags = ctypes.c_ubyte.from_address(ace.value + 1).value
            if flags & 8:  # inherit-only ACE does not grant access to this object
                continue
            if kind == 1:  # deny ACE cannot broaden access
                continue
            if kind != 0:  # fail closed for object/callback/unknown grants
                raise PortfolioUnavailable
            mask = ctypes.c_uint32.from_address(ace.value + 4).value
            sid = ctypes.c_void_p(ace.value + 8)
            # Ancestors may allow creating unrelated siblings, but not deleting
            # existing children, changing ownership/DACLs, or generic write/all.
            dangerous = mask if private else mask & 0x500D0040
            if dangerous and not trusted(sid):
                raise PortfolioUnavailable
    finally:
        if installer:
            kernel.LocalFree(installer)
        if security:
            kernel.LocalFree(security)
        if token:
            kernel.CloseHandle(token)


def _windows_parents(path):
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    paths = [Path(path.anchor), *[item[0] for item in _directories(path)]]
    for parent in paths:
        # No delete sharing while inspecting; open the directory itself, never a
        # reparse target. Path identity is checked again by the file opener.
        handle = kernel.CreateFileW(str(parent), 0x20000, 3, None, 3, 0x02200000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise PortfolioUnavailable
        try:
            _windows_access(None, private=parent == path, handle=handle)
        finally:
            kernel.CloseHandle(handle)


def _posix_access(info, *, private):
    if private:
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PortfolioUnavailable
    elif info.st_uid not in (0, os.geteuid()) or (info.st_mode & 0o022 and not (info.st_uid == 0 and info.st_mode & stat.S_ISVTX)):
        raise PortfolioUnavailable


def _open(path, *, private=False):
    if os.open in os.supports_dir_fd and hasattr(os, 'O_NOFOLLOW'):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        descriptor = os.open(path.anchor, flags)
        try:
            if private:
                _posix_access(os.fstat(descriptor), private=False)
            for index, part in enumerate(path.parts[1:-1], 1):
                child = os.open(part, flags, dir_fd=descriptor)
                os.close(descriptor)
                descriptor = child
                if private:
                    _posix_access(os.fstat(descriptor), private=index == len(path.parts) - 2)
            return os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
        finally:
            os.close(descriptor)
    parents = _directories(path.parent)
    before = path.lstat()
    if not _regular(before):
        raise PortfolioUnavailable
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_BINARY', 0))
    try:
        if not os.path.samestat(before, os.fstat(descriptor)):
            raise PortfolioUnavailable
        if private:
            if os.name == 'nt':
                _windows_access(descriptor, private=True)
                _windows_parents(path.parent)
            else:
                for parent, info in parents:
                    _posix_access(info, private=parent == path.parent)
        for parent, info in parents:
            after = parent.lstat()
            if not _regular(after, directory=True) or not os.path.samestat(info, after):
                raise PortfolioUnavailable
        after = path.lstat()
        if not _regular(after) or not os.path.samestat(before, after):
            raise PortfolioUnavailable
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _read(path, limit, *, private=False):
    with os.fdopen(_open(path, private=private), 'rb') as handle:
        before = os.fstat(handle.fileno())
        if private and os.name != 'nt':
            _posix_access(before, private=True)
        if not _regular(before) or before.st_size > limit:
            raise PortfolioUnavailable
        body = handle.read(limit + 1)
        after = os.fstat(handle.fileno())
        if len(body) > limit or len(body) != before.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise PortfolioUnavailable
        return body


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _constant(_):
    raise ValueError


def _json(body):
    value = json.loads(body, object_pairs_hook=_pairs, parse_constant=_constant)
    if not isinstance(value, dict):
        raise ValueError
    return value


def _digest(body):
    return hashlib.sha256(body).hexdigest()


def _timestamp(value):
    if not isinstance(value, str) or len(value) > 40:
        raise ValueError
    date = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if date.tzinfo is None:
        raise ValueError
    return date.astimezone(timezone.utc)


def _validate_database(connection):
    connection.execute('PRAGMA trusted_schema=OFF')
    connection.execute('PRAGMA query_only=ON')
    connection.execute('PRAGMA foreign_keys=ON')
    # Bound malicious schema/integrity queries as well as file size.
    remaining = 20000
    def progress():
        nonlocal remaining
        remaining -= 1
        return remaining <= 0
    connection.set_progress_handler(progress, 1000)
    if connection.execute('PRAGMA application_id').fetchone()[0] != APPLICATION_ID or connection.execute('PRAGMA user_version').fetchone()[0] != SCHEMA_VERSION:
        raise PortfolioUnavailable
    schema = connection.execute("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").fetchall()
    if dict(schema) != SCHEMA:
        raise PortfolioUnavailable
    if connection.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or connection.execute('PRAGMA foreign_key_check').fetchone() is not None:
        raise PortfolioUnavailable
    captures = connection.execute('SELECT capture_id, captured_at, row_count, identity_kind, length(snapshot), length(identity), length(provenance) FROM captures').fetchall()
    if not 1 <= len(captures) <= 2:
        raise PortfolioUnavailable
    dates = set()
    for capture_id, captured_at, count, kind, snapshot_size, identity_size, provenance_size in captures:
        date = _timestamp(captured_at)
        if date in dates or kind not in (EXACT, OBSERVATION) or not 0 <= count <= 10000:
            raise PortfolioUnavailable
        dates.add(date)
        if not 0 < snapshot_size <= LIMITS['snapshot'] or not 0 < identity_size <= LIMITS['identity'] or (provenance_size is not None and not 0 < provenance_size <= PROVENANCE_LIMIT):
            raise PortfolioUnavailable
        for table in ('observations', 'identity_links'):
            if connection.execute(f'SELECT count(*) FROM {table} WHERE capture_id=?', (capture_id,)).fetchone()[0] != count:
                raise PortfolioUnavailable
    return sorted(captures, key=lambda row: _timestamp(row[1]), reverse=True)


class PortfolioStore:
    def __init__(self, database: Path, *, static_root: Path):
        try:
            self.database = _path(database, static_root)
            # Pin one immutable, bounded image: SQLite never reopens a user path,
            # follows links, creates journals or observes partially replaced data.
            self._image = _read(self.database, DB_LIMIT, private=True)
            with closing(self._connection()) as connection:
                captures = _validate_database(connection)
                self._captures = {'current': captures[0], 'history': captures[1] if len(captures) == 2 else None}
                self._payloads = {}
                self._missing_provenance = False
                for row in captures:
                    values = {}
                    for kind in ('snapshot', 'identity', 'provenance'):
                        body, digest = connection.execute(f'SELECT {kind}, {kind}_sha256 FROM captures WHERE capture_id=?', (row[0],)).fetchone()
                        if kind == 'provenance' and body is None and digest is None:
                            values[kind] = None
                            self._missing_provenance = True
                            continue
                        if not isinstance(body, bytes) or _digest(body) != digest:
                            raise PortfolioUnavailable
                        values[kind] = _json(body)
                        if kind in LIMITS:
                            self._payloads[row[0], kind] = body
                    identity = values['identity']
                    normalized = _normalized(self._payloads[row[0], 'snapshot'], self._payloads[row[0], 'identity'])
                    _provenance(values['provenance'], row[1], row[3], row[2])
                    if (identity.get('schema') != 'ldc-private-ledger-links/v1'
                            or identity.get('capturedAt') != row[1]
                            or identity.get('identityKind') != row[3]
                            or normalized.get('capturedAt') != row[1]
                            or len(normalized.get('rows', [])) != row[2]
                            or len(identity.get('links', [])) != row[2]
                            or values['snapshot'].get('capturedAt') != row[1]
                            or (values['provenance'] is not None and values['provenance'].get('capturedAt') != row[1])):
                        raise PortfolioUnavailable
                    expected_rows = {item['id']: item for item in normalized['rows']}
                    expected_links = {item['normalizedId']: item for item in identity['links']}
                    if len(expected_rows) != row[2] or set(expected_rows) != set(expected_links):
                        raise PortfolioUnavailable
                    observations = connection.execute('SELECT observation_id, ordinal, status, normalized_json FROM observations WHERE capture_id=? ORDER BY ordinal', (row[0],)).fetchall()
                    for position, (observation_id, ordinal, status, text) in enumerate(observations, 1):
                        if ordinal != position or _json(text) != expected_rows.get(observation_id) or status != expected_rows[observation_id]['status'] or normalized['rows'][position - 1]['id'] != observation_id:
                            raise PortfolioUnavailable
                    links = connection.execute('SELECT observation_id, source_loan_id, source_row, identity_kind, link_json FROM identity_links WHERE capture_id=?', (row[0],)).fetchall()
                    for observation_id, source_id, source_row, kind, text in links:
                        link = expected_links.get(observation_id)
                        if link is None or _json(text) != link or source_id != link['sourceLoanId'] or source_row != link['sourceRow'] or kind != row[3]:
                            raise PortfolioUnavailable
            del self._image
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, RecursionError, sqlite3.Error, subprocess.SubprocessError, LenDenAPIError, PortfolioUnavailable):
            raise PortfolioUnavailable from None

    def _connection(self):
        connection = sqlite3.connect(':memory:')
        try:
            connection.deserialize(self._image)
            connection.execute('PRAGMA trusted_schema=OFF')
            connection.execute('PRAGMA query_only=ON')
            return connection
        except BaseException:
            connection.close()
            raise

    def manifest(self):
        def metadata(row):
            return {'capturedAt': row[1], 'rowCount': row[2]} if row else None
        limitations = list(LIMITATIONS)
        if self._missing_provenance:
            limitations.append('Original conversion provenance was not supplied for one or more captures; it has not been reconstructed or inferred.')
        return {'ok': True, 'current': metadata(self._captures['current']),
                'history': metadata(self._captures['history']), 'limitations': limitations}

    def read(self, role: str, kind: str) -> bytes:
        if role not in self._captures or kind not in LIMITS or self._captures[role] is None:
            raise PortfolioUnavailable
        return self._payloads[self._captures[role][0], kind]


def _restrict(path):
    if os.name == 'nt':
        _restrict_user_acl(path)
    else:
        path.chmod(0o700 if path.is_dir() else 0o600)


def _provenance(value, captured_at, identity_kind, count):
    if value is None:
        return
    if not isinstance(value, dict):
        raise PortfolioUnavailable
    counts = value.get('counts')
    if (value.get('schema') != 'ldc-local-conversion/v1' or value.get('capturedAt') != captured_at
            or value.get('identityKind') != identity_kind or not isinstance(counts, dict)
            or type(counts.get('records')) is not int or counts['records'] != count
            or any(type(number) is not int or number < 0 or number > 10000 for number in counts.values())):
        raise PortfolioUnavailable
    if 'limitations' in value and (not isinstance(value['limitations'], list)
            or len(value['limitations']) > 100 or any(not isinstance(item, str) or len(item) > 4096 for item in value['limitations'])):
        raise PortfolioUnavailable
    if 'inputs' in value and (not isinstance(value['inputs'], dict)
            or any(not isinstance(item, str) or len(item) > 32768 for item in value['inputs'].values())):
        raise PortfolioUnavailable


def _normalized(snapshot, identity):
    # Reuse the frontend's canonical snapshot and exact-linkage validators rather
    # than invent a second normalization contract. No input or errors are logged.
    root = Path(__file__).resolve().parents[1]
    script = '''
import { parseImport } from IMPORTS;
import { parsePrivateCrosswalk } from LINKS;
let text = ''; for await (const chunk of process.stdin) text += chunk;
try {
  const [snapshot, identity] = JSON.parse(text);
  const normalized = parseImport(snapshot);
  parsePrivateCrosswalk(identity, normalized);
  const { warnings, ...content } = normalized;
  process.stdout.write(JSON.stringify(content));
} catch { process.exitCode = 1; }
'''.replace('IMPORTS', json.dumps((root / 'src/imports.mjs').as_uri())).replace('LINKS', json.dumps((root / 'src/ui/private-ledger.mjs').as_uri()))
    result = subprocess.run(['node', '--input-type=module', '-e', script],
        input=json.dumps([snapshot.decode('utf-8'), identity.decode('utf-8')]).encode(),
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False)
    # Normalization adds explicit unknown fields; its bounded representation is
    # independent of the original source payload's byte limit.
    if result.returncode or len(result.stdout) > NORMALIZED_LIMIT:
        raise PortfolioUnavailable
    return _json(result.stdout)


def migrate_portfolio(directory: Path, output: Path, *, static_root: Path):
    """Import both protected generations; publish a new database, never overwrite."""
    temporary = None
    published = False
    try:
        directory, output = _path(directory, static_root), _path(output, static_root)
        _directories(directory)
        if os.path.lexists(output) or set(p.name for p in directory.iterdir()) != {'november', 'october'}:
            raise PortfolioUnavailable
        captures = []
        for label in ('november', 'october'):
            source = directory / label
            _directories(source)
            names = set(p.name for p in source.iterdir())
            if not {'snapshot.json', 'identity.json'} <= names or names - {'snapshot.json', 'identity.json', 'provenance.json'}:
                raise PortfolioUnavailable
            bodies = {kind: _read(source / (kind + '.json'), limit) for kind, limit in LIMITS.items()}
            bodies['provenance'] = _read(source / 'provenance.json', PROVENANCE_LIMIT) if 'provenance.json' in names else None
            values = {kind: _json(body) if body is not None else None for kind, body in bodies.items()}
            normalized = _normalized(bodies['snapshot'], bodies['identity'])
            captured_at = normalized['capturedAt']
            _timestamp(captured_at)
            identity, provenance = values['identity'], values['provenance']
            _provenance(provenance, captured_at, identity['identityKind'], len(normalized['rows']))
            captures.append((label, captured_at, bodies, normalized, identity))
        if _timestamp(captures[0][1]) == _timestamp(captures[1][1]):
            raise PortfolioUnavailable
        # The explicitly designated output parent becomes private before any data
        # is written. Reparse-point ancestors were rejected above.
        _restrict(output.parent)
        parents = _directories(output.parent)
        descriptor, name = tempfile.mkstemp(prefix='.portfolio-', suffix='.sqlite', dir=output.parent)
        temporary = Path(name)
        os.close(descriptor)
        _restrict(temporary)
        with closing(sqlite3.connect(temporary)) as connection:
            connection.execute('PRAGMA journal_mode=OFF')
            connection.execute('PRAGMA foreign_keys=ON')
            connection.execute(f'PRAGMA application_id={APPLICATION_ID}')
            connection.execute(f'PRAGMA user_version={SCHEMA_VERSION}')
            for statement in SCHEMA.values():
                connection.execute(statement)
            imported_at = datetime.now(timezone.utc).isoformat()
            with connection:
                for capture_id, (label, captured_at, bodies, normalized, identity) in enumerate(captures, 1):
                    connection.execute('INSERT INTO captures VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                        (capture_id, captured_at, len(normalized['rows']), identity['identityKind'], label,
                         bodies['snapshot'], bodies['identity'], bodies['provenance'],
                         _digest(bodies['snapshot']), _digest(bodies['identity']), _digest(bodies['provenance']) if bodies['provenance'] is not None else None, imported_at))
                    connection.executemany('INSERT INTO observations VALUES (?,?,?,?,?)',
                        ((capture_id, row['id'], index, row['status'], json.dumps(row, separators=(',', ':'), ensure_ascii=False)) for index, row in enumerate(normalized['rows'], 1)))
                    connection.executemany('INSERT INTO identity_links VALUES (?,?,?,?,?,?)',
                        ((capture_id, link['normalizedId'], link['sourceLoanId'], link['sourceRow'], identity['identityKind'], json.dumps(link, separators=(',', ':'), ensure_ascii=False)) for link in identity['links']))
            _validate_database(connection)
        PortfolioStore(temporary, static_root=static_root)
        with open(temporary, 'rb+') as handle:
            os.fsync(handle.fileno())
        for parent, info in parents:
            if not os.path.samestat(info, parent.lstat()) or not _regular(parent.lstat(), directory=True):
                raise PortfolioUnavailable
        # Hard-link publication is atomic and fails if the destination exists;
        # unlike replace/rename it cannot destroy a preexisting database.
        if os.link in os.supports_dir_fd and hasattr(os, 'O_NOFOLLOW'):
            # Keep publication anchored to the already-validated directory on
            # POSIX even if its pathname is renamed during the final step.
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
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, RecursionError, sqlite3.Error, subprocess.SubprocessError, LenDenAPIError, PortfolioUnavailable):
        if published:
            raise PortfolioPublicationIncomplete from None
        raise PortfolioUnavailable from None
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                # A cleanup error must never expose private pathnames or mask
                # the explicit post-publication state with an OS traceback.
                if published:
                    raise PortfolioPublicationIncomplete from None
                raise PortfolioUnavailable from None
