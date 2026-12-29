"""Synthetic portfolio database tests; never inspect private records."""
from contextlib import closing
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from ldc_web.datasets import (DB_LIMIT, EXACT, OBSERVATION, LIMITS, PortfolioStore,
                              PortfolioPublicationIncomplete, PortfolioUnavailable,
                              _restrict, migrate_portfolio)

ROOT = Path(__file__).resolve().parents[1]


@lru_cache(maxsize=1)
def artifacts():
    result = {}
    for role, date, kind in [('current', '2025-11-03T00:00:00.000Z', OBSERVATION),
                             ('history', '2025-10-03T00:00:00.000Z', EXACT)]:
        loan_id = 'observation:' + 'a' * 24 + ':1' if kind == OBSERVATION else 'synthetic-loan'
        row = {'id': loan_id, 'status': 'OPEN', 'outstanding': 5}
        if kind == EXACT:
            row['outcome'] = {'npa': True, 'observedAt': date[:10], 'source': 'Synthetic dated evidence'}
        snapshot = {'schema': 'ldc-analysis/v1', 'source': 'synthetic', 'scope': 'portfolio',
                    'capturedAt': date, 'complete': False, 'loans': [row]}
        snapshot_body = (json.dumps(snapshot, indent=2) + '\n').encode()
        script = ('import { canonicalSnapshotContent } from ' + json.dumps((ROOT / 'src/imports.mjs').as_uri()) + ';'
                  'let s="";for await(const c of process.stdin)s+=c;process.stdout.write(canonicalSnapshotContent(JSON.parse(s)));')
        canonical = subprocess.run(['node', '--input-type=module', '-e', script], input=snapshot_body,
                                   capture_output=True, check=True).stdout.decode()
        link = {'normalizedId': loan_id, 'sourceLoanId': loan_id if kind == EXACT else None,
                'sourceRow': 1, 'sourceList': 'OPEN', 'sourceOutstanding': 5}
        if kind == EXACT:
            link['sourceStatus'] = 'NPA'
            link['sourceBorrowerName'] = 'Synthetic Private Name'
        else:
            link['identityKind'] = OBSERVATION
        identity = {'schema': 'ldc-private-ledger-links/v1', 'capturedAt': date,
                    'identityKind': kind, 'snapshotContent': canonical, 'links': [link]}
        provenance = {'schema': 'ldc-local-conversion/v1', 'capturedAt': date,
                      'identityKind': kind, 'counts': {'records': 1}, 'limitations': ['Synthetic limitation']}
        result[role] = {'snapshot': snapshot_body, 'identity': json.dumps(identity).encode(),
                        'provenance': json.dumps(provenance).encode()}
    return result


def source_captures(directory):
    for role, folder in [('current', 'november'), ('history', 'october')]:
        target = directory / folder
        target.mkdir(parents=True)
        for kind, body in artifacts()[role].items():
            (target / (kind + '.json')).write_bytes(body)


@lru_cache(maxsize=1)
def database_image():
    with tempfile.TemporaryDirectory(dir=Path.home() if os.name == 'nt' else None) as temporary:
        base = Path(temporary)
        static = base / 'static'
        static.mkdir()
        source_captures(base / 'source')
        output = base / 'portfolio.sqlite'
        migrate_portfolio(base / 'source', output, static_root=static)
        return output.read_bytes()


def saved_portfolio(output):
    _restrict(output.parent)
    output.write_bytes(database_image())
    _restrict(output)


class PortfolioTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir=Path.home() if os.name == 'nt' else None)
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.static = self.base / 'static'
        self.static.mkdir()
        self.source = self.base / 'source'
        source_captures(self.source)
        self.output = self.base / 'portfolio.sqlite'

    def migrate(self):
        migrate_portfolio(self.source, self.output, static_root=self.static)

    def symlink(self, link, target, directory=False):
        try:
            link.symlink_to(target, target_is_directory=directory)
        except OSError:
            self.skipTest('Symbolic links require platform permission')

    def test_exact_bytes_separate_scoped_observations_and_private_permissions(self):
        self.migrate()
        store = PortfolioStore(self.output, static_root=self.static)
        manifest = store.manifest()
        self.assertEqual(manifest['current'], {'capturedAt': '2025-11-03T00:00:00.000Z', 'rowCount': 1})
        self.assertEqual(manifest['history'], {'capturedAt': '2025-10-03T00:00:00.000Z', 'rowCount': 1})
        self.assertTrue(manifest['limitations'])
        for role in ('current', 'history'):
            for kind in LIMITS:
                self.assertEqual(store.read(role, kind), artifacts()[role][kind])
        with closing(sqlite3.connect(self.output)) as db, db:
            self.assertEqual(db.execute('SELECT count(*) FROM observations').fetchone()[0], 2)
            links = db.execute('SELECT source_loan_id, identity_kind FROM identity_links ORDER BY capture_id').fetchall()
            self.assertEqual(links, [(None, OBSERVATION), ('synthetic-loan', EXACT)])
            self.assertEqual(db.execute('SELECT provenance FROM captures WHERE capture_id=1').fetchone()[0], artifacts()['current']['provenance'])
        if os.name != 'nt':
            self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)

    def test_missing_provenance_is_explicit_and_never_invented(self):
        (self.source / 'november' / 'provenance.json').unlink()
        self.migrate()
        store = PortfolioStore(self.output, static_root=self.static)
        self.assertTrue(any('not supplied' in value for value in store.manifest()['limitations']))
        with closing(sqlite3.connect(self.output)) as db, db:
            self.assertEqual(db.execute('SELECT provenance, provenance_sha256 FROM captures WHERE capture_id=1').fetchone(), (None, None))
            self.assertEqual(db.execute('SELECT provenance FROM captures WHERE capture_id=2').fetchone()[0], artifacts()['history']['provenance'])
        self.assertEqual(store.read('current', 'identity'), artifacts()['current']['identity'])

    def test_latest_timestamp_not_directory_name_selects_current(self):
        for folder, role in [('november', 'history'), ('october', 'current')]:
            for kind, body in artifacts()[role].items():
                (self.source / folder / (kind + '.json')).write_bytes(body)
        self.migrate()
        self.assertEqual(PortfolioStore(self.output, static_root=self.static).read('current', 'snapshot'), artifacts()['current']['snapshot'])

    def test_existing_output_never_overwritten(self):
        self.output.write_bytes(b'existing')
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()
        self.assertEqual(self.output.read_bytes(), b'existing')

    def test_invalid_duplicate_or_mismatched_capture_is_atomic(self):
        target = self.source / 'november' / 'identity.json'
        original = target.read_bytes()
        invalid = [b'{}', b'{"schema":1,"schema":2}', original.replace(b'"sourceRow": 1', b'"sourceRow": 2')]
        for body in invalid:
            target.write_bytes(body)
            with self.assertRaises(PortfolioUnavailable):
                self.migrate()
            self.assertFalse(self.output.exists())
        target.write_bytes(original)
        for kind, body in artifacts()['history'].items():
            (self.source / 'november' / (kind + '.json')).write_bytes(body)
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()
        self.assertFalse(self.output.exists())

    def test_duplicate_rows_and_linkage_are_rejected(self):
        target = self.source / 'november' / 'snapshot.json'
        value = json.loads(target.read_bytes())
        value['loans'].append(value['loans'][0])
        target.write_text(json.dumps(value))
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()
        self.assertFalse(self.output.exists())

    def test_payload_and_database_size_caps(self):
        (self.source / 'november' / 'snapshot.json').write_bytes(b' ' * (LIMITS['snapshot'] + 1))
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()
        saved_portfolio(self.output)
        with patch('ldc_web.datasets.DB_LIMIT', 10):
            with self.assertRaises(PortfolioUnavailable):
                PortfolioStore(self.output, static_root=self.static)

    def test_exact_payload_boundaries_are_accepted(self):
        limits = {kind: max(len(artifacts()[role][kind]) for role in ('current', 'history')) for kind in LIMITS}
        with patch.dict('ldc_web.datasets.LIMITS', limits):
            self.migrate()
            store = PortfolioStore(self.output, static_root=self.static)
            self.assertEqual(store.read('current', 'snapshot'), artifacts()['current']['snapshot'])
        self.output.unlink()
        target = self.source / 'november' / 'identity.json'
        target.write_bytes(target.read_bytes() + b' ' * (limits['identity'] - target.stat().st_size + 1))
        with patch.dict('ldc_web.datasets.LIMITS', limits), self.assertRaises(PortfolioUnavailable):
            self.migrate()

    def test_serving_pins_one_validated_generation(self):
        saved_portfolio(self.output)
        store = PortfolioStore(self.output, static_root=self.static)
        self.output.write_bytes(b'not a database')
        self.assertEqual(store.read('current', 'identity'), artifacts()['current']['identity'])
        self.assertEqual(store.read('history', 'snapshot'), artifacts()['history']['snapshot'])
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(self.output, static_root=self.static)

    def test_unsafe_paths_and_links(self):
        saved_portfolio(self.output)
        for path in [Path('portfolio.sqlite'), self.static / 'portfolio.sqlite', self.base / '..' / self.base.name / 'portfolio.sqlite']:
            with self.assertRaises(PortfolioUnavailable):
                PortfolioStore(path, static_root=self.static)
        link = self.base / 'linked.sqlite'
        self.symlink(link, self.output)
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(link, static_root=self.static)
        ancestor = self.base / 'linked-directory'
        self.symlink(ancestor, self.source, directory=True)
        with self.assertRaises(PortfolioUnavailable):
            migrate_portfolio(ancestor, self.base / 'other.sqlite', static_root=self.static)

    def test_hardlinks_and_source_symlinks_rejected(self):
        saved_portfolio(self.output)
        link = self.base / 'hard.sqlite'
        os.link(self.output, link)
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(self.output, static_root=self.static)
        target = self.source / 'november' / 'snapshot.json'
        target.unlink()
        self.symlink(target, self.source / 'october' / 'snapshot.json')
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()

    def test_corrupt_schema_integrity_and_payload_hash_rejected(self):
        for modification in ['PRAGMA user_version=9', 'CREATE TABLE unexpected (secret TEXT)',
                             "UPDATE captures SET snapshot=x'7b7d' WHERE capture_id=1",
                             'DELETE FROM identity_links WHERE capture_id=1',
                             "UPDATE observations SET normalized_json='{}' WHERE capture_id=1"]:
            saved_portfolio(self.output)
            with closing(sqlite3.connect(self.output)) as db, db:
                db.execute(modification)
            with self.assertRaises(PortfolioUnavailable):
                PortfolioStore(self.output, static_root=self.static)
        self.output.write_bytes(b'not sqlite')
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(self.output, static_root=self.static)

    def test_one_capture_has_no_history_and_unknown_reads_fail(self):
        saved_portfolio(self.output)
        with closing(sqlite3.connect(self.output)) as db, db:
            db.execute('DELETE FROM identity_links WHERE capture_id=2')
            db.execute('DELETE FROM observations WHERE capture_id=2')
            db.execute('DELETE FROM captures WHERE capture_id=2')
        store = PortfolioStore(self.output, static_root=self.static)
        self.assertIsNone(store.manifest()['history'])
        for role, kind in [('history', 'snapshot'), ('november', 'snapshot'), ('current', '../identity')]:
            with self.assertRaises(PortfolioUnavailable):
                store.read(role, kind)

    def test_rehashed_snapshot_and_identity_semantics_are_rejected(self):
        for kind in ('snapshot', 'identity', 'provenance'):
            saved_portfolio(self.output)
            with closing(sqlite3.connect(self.output)) as db, db:
                body = db.execute(f'SELECT {kind} FROM captures WHERE capture_id=1').fetchone()[0]
                value = json.loads(body)
                if kind == 'snapshot':
                    value['loans'][0]['outstanding'] = 999
                elif kind == 'identity':
                    value['links'][0]['sourceLoanId'] = 'invented-stable-id'
                else:
                    value['counts'] = None
                body = json.dumps(value).encode()
                db.execute(f'UPDATE captures SET {kind}=?, {kind}_sha256=? WHERE capture_id=1',
                           (body, hashlib.sha256(body).hexdigest()))
            with self.assertRaises(PortfolioUnavailable):
                PortfolioStore(self.output, static_root=self.static)

    def test_malformed_nested_provenance_is_sanitized(self):
        target = self.source / 'november' / 'provenance.json'
        for counts in (None, [], 1, True, {'records': True}):
            value = json.loads(artifacts()['current']['provenance'])
            value['counts'] = counts
            target.write_text(json.dumps(value), encoding='utf-8')
            with self.assertRaises(PortfolioUnavailable):
                self.migrate()
            self.assertFalse(self.output.exists())
        result = subprocess.run([sys.executable, str(ROOT / 'scripts/migrate-portfolio.py'),
            '--dataset-dir', str(self.source), '--output', str(self.output),
            '--static-root', str(self.static)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn('Traceback', result.stderr)
        self.assertNotIn(str(self.base), result.stderr)

    @unittest.skipIf(os.name == 'nt', 'POSIX permission checks')
    def test_startup_rejects_shared_file_parent_and_untrusted_owner(self):
        saved_portfolio(self.output)
        self.output.chmod(0o644)
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(self.output, static_root=self.static)
        self.output.chmod(0o600)
        self.base.chmod(0o755)
        with self.assertRaises(PortfolioUnavailable):
            PortfolioStore(self.output, static_root=self.static)
        self.base.chmod(0o700)
        with patch('ldc_web.datasets.os.geteuid', return_value=self.output.stat().st_uid + 1):
            with self.assertRaises(PortfolioUnavailable):
                PortfolioStore(self.output, static_root=self.static)

    @unittest.skipUnless(os.name == 'nt', 'Windows DACL checks')
    def test_startup_rejects_null_windows_dacl(self):
        import ctypes
        from ctypes import wintypes
        saved_portfolio(self.output)
        advapi = ctypes.WinDLL('advapi32', use_last_error=True)
        advapi.SetNamedSecurityInfoW.argtypes = [wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD,
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        advapi.SetNamedSecurityInfoW.restype = wintypes.DWORD
        for target in (self.output, self.output.parent):
            self.assertEqual(advapi.SetNamedSecurityInfoW(str(target), 1, 0x80000004, None, None, None, None), 0)
            try:
                with self.assertRaises(PortfolioUnavailable):
                    PortfolioStore(self.output, static_root=self.static)
            finally:
                _restrict(target)

    def test_post_publication_cleanup_failure_is_explicit(self):
        original = Path.unlink
        def fail_temporary(path, *args, **kwargs):
            if path.name.startswith('.portfolio-') and self.output.exists():
                raise OSError('synthetic-private-path')
            return original(path, *args, **kwargs)
        # Exercise the portable publication branch so failure is after linking,
        # not a pre-publication fsync or descriptor traversal failure.
        with patch('ldc_web.datasets.os.link', wraps=os.link), patch.object(Path, 'unlink', fail_temporary):
            with self.assertRaises(PortfolioPublicationIncomplete):
                self.migrate()
        self.assertTrue(self.output.exists())
        for path in self.base.glob('.portfolio-*'):
            path.unlink()
        store = PortfolioStore(self.output, static_root=self.static)
        self.assertEqual(store.read('current', 'snapshot'), artifacts()['current']['snapshot'])
        with self.assertRaises(PortfolioUnavailable):
            self.migrate()

    def test_publication_failure_cleans_private_temporary_file(self):
        with patch('ldc_web.datasets.os.link', side_effect=OSError):
            with self.assertRaises(PortfolioUnavailable):
                self.migrate()
        self.assertFalse(self.output.exists())
        self.assertEqual(list(self.base.glob('.portfolio-*')), [])

    def test_cli_failure_does_not_echo_private_paths_or_payload(self):
        result = subprocess.run([sys.executable, str(ROOT / 'scripts/migrate-portfolio.py'),
            '--dataset-dir', str(self.source), '--output', str(self.static / 'forbidden.sqlite'),
            '--static-root', str(self.static)],
            capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(str(self.source), result.stdout + result.stderr)
        self.assertNotIn('synthetic-loan', result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
