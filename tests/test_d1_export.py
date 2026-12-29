"""Synthetic D1 export tests; never open real portfolio records."""
from contextlib import closing
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

from ldc_web.datasets import PortfolioStore, PortfolioUnavailable, PortfolioPublicationIncomplete, _restrict
from test_datasets import saved_portfolio

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('d1_export', ROOT / 'scripts/export-portfolio-d1.py')
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)


class D1ExportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=Path.home() if os.name == 'nt' else None)
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.static = self.base / 'static'
        self.static.mkdir()
        self.database = self.base / 'portfolio.sqlite'
        saved_portfolio(self.database)
        self.output = self.base / 'export.sql'

    def export(self, output=None):
        return exporter.export_portfolio(self.database, output or self.output, static_root=self.static)

    def test_sql_roundtrip_preserves_bytes_manifest_and_generations(self):
        # Padding is valid JSON whitespace and deliberately crosses chunk boundaries.
        with closing(sqlite3.connect(self.database)) as database, database:
            for kind in ('snapshot', 'identity'):
                rows = database.execute(f'SELECT capture_id,{kind} FROM captures').fetchall()
                for capture, body in rows:
                    body += b' ' * (exporter.CHUNK_BYTES * 2)
                    database.execute(f'UPDATE captures SET {kind}=?,{kind}_sha256=? WHERE capture_id=?',
                                     (body, hashlib.sha256(body).hexdigest(), capture))
        store = PortfolioStore(self.database, static_root=self.static)
        generation = self.export()
        self.assertEqual(str(uuid.UUID(generation)), generation)
        with closing(sqlite3.connect(':memory:')) as target:
            target.executescript(self.output.read_text(encoding='utf-8'))
            target.executescript(Path(str(self.output) + '.activate.sql').read_text(encoding='utf-8'))
            self.assertEqual(json.loads(target.execute('SELECT manifest FROM ldc_generations').fetchone()[0]), store.manifest())
            for role in ('current', 'history'):
                for kind in ('snapshot', 'identity'):
                    original = store.read(role, kind)
                    rows = target.execute('SELECT ordinal,data FROM ldc_chunks WHERE generation=? AND role=? AND kind=? ORDER BY ordinal', (generation, role, kind)).fetchall()
                    self.assertEqual([row[0] for row in rows], list(range(len(rows))))
                    self.assertTrue(all(0 < len(row[1]) <= 24000 for row in rows))
                    self.assertEqual(b''.join(row[1] for row in rows), original)
                    self.assertEqual(target.execute('SELECT bytes,chunks,sha256 FROM ldc_payloads WHERE generation=? AND role=? AND kind=?', (generation, role, kind)).fetchone(), (len(original), len(rows), hashlib.sha256(original).hexdigest()))
            second = self.export(self.base / 'second.sql')
            target.executescript((self.base / 'second.sql').read_text(encoding='utf-8'))
            self.assertEqual(target.execute('SELECT generation FROM ldc_active').fetchone(), (generation,))
            target.executescript((self.base / 'second.sql.activate.sql').read_text(encoding='utf-8'))
            self.assertNotEqual(second, generation)
            self.assertEqual(target.execute('SELECT generation FROM ldc_active').fetchone(), (second,))
            self.assertEqual(target.execute('SELECT count(*) FROM ldc_generations').fetchone(), (2,))
            self.assertEqual(target.execute('SELECT count(*) FROM ldc_payloads WHERE generation=?', (generation,)).fetchone(), (4,))
        if os.name != 'nt':
            self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)

    def test_partial_load_and_continuing_importer_never_activate_incomplete_generation(self):
        store = PortfolioStore(self.database, static_root=self.static)
        previous, incoming = str(uuid.uuid4()), str(uuid.uuid4())
        with closing(sqlite3.connect(':memory:', isolation_level=None)) as target:
            target.executescript('\n'.join(exporter.statements(store, previous)))
            target.executescript('\n'.join(exporter.activation_statements(store, previous)))
            load = list(exporter.statements(store, incoming))
            omitted = next(i for i, sql in enumerate(load) if sql.startswith('INSERT INTO ldc_chunks'))
            # A failed statement need not stop the importer: all later writes still run.
            for index, sql in enumerate(load):
                if index == omitted:
                    with self.assertRaises(sqlite3.OperationalError):
                        target.execute(sql.replace('ldc_chunks', 'missing_table', 1))
                else:
                    target.execute(sql)
            target.executescript('\n'.join(exporter.activation_statements(store, incoming)))
            self.assertEqual(target.execute('SELECT generation FROM ldc_active').fetchone(), (previous,))
            target.execute(load[omitted])
            target.executescript('\n'.join(exporter.activation_statements(store, incoming)))
            self.assertEqual(target.execute('SELECT generation FROM ldc_active').fetchone(), (incoming,))
            before = target.execute('SELECT data FROM ldc_chunks WHERE generation=?', (previous,)).fetchall()
            # Replaying immutable inserts fails rather than replacing the old generation.
            with self.assertRaises(sqlite3.IntegrityError):
                target.execute(next(sql for sql in exporter.statements(store, previous) if sql.startswith('INSERT INTO ldc_generations')))
            self.assertEqual(target.execute('SELECT data FROM ldc_chunks WHERE generation=?', (previous,)).fetchall(), before)

    def test_activation_rejects_wrong_chunk_shape_and_missing_metadata(self):
        store = PortfolioStore(self.database, static_root=self.static)
        generation = str(uuid.uuid4())
        for damage in ('DELETE FROM ldc_payloads WHERE role=\'current\' AND kind=\'identity\'',
                       "UPDATE ldc_chunks SET data=X'00' WHERE role='current' AND kind='identity'",
                       "UPDATE ldc_chunks SET ordinal=-1 WHERE role='current' AND kind='identity'"):
            with self.subTest(damage=damage), closing(sqlite3.connect(':memory:')) as target:
                target.executescript('\n'.join(exporter.statements(store, generation)))
                target.execute(damage)
                target.executescript('\n'.join(exporter.activation_statements(store, generation)))
                self.assertEqual(target.execute('SELECT count(*) FROM ldc_active').fetchone(), (0,))

    def test_activation_path_collision_preserves_both_destinations(self):
        activation = Path(str(self.output) + '.activate.sql')
        activation.write_bytes(b'keep activation')
        with self.assertRaises(PortfolioUnavailable):
            self.export()
        self.assertFalse(self.output.exists())
        self.assertEqual(activation.read_bytes(), b'keep activation')

    def test_activation_publication_failure_leaves_only_inert_load(self):
        original = exporter._publish_sql
        def fail_activation(output, sql, **kwargs):
            if output.name.endswith('.activate.sql'):
                raise PortfolioUnavailable
            return original(output, sql, **kwargs)
        with patch.object(exporter, '_publish_sql', side_effect=fail_activation):
            with self.assertRaises(PortfolioPublicationIncomplete):
                self.export()
        with closing(sqlite3.connect(':memory:')) as target:
            target.executescript(self.output.read_text(encoding='utf-8'))
            self.assertEqual(target.execute('SELECT count(*) FROM ldc_active').fetchone(), (0,))

    def test_optional_history_and_missing_provenance(self):
        with closing(sqlite3.connect(self.database)) as database, database:
            database.execute('DELETE FROM identity_links WHERE capture_id=2')
            database.execute('DELETE FROM observations WHERE capture_id=2')
            database.execute('DELETE FROM captures WHERE capture_id=2')
            database.execute('UPDATE captures SET provenance=NULL,provenance_sha256=NULL')
        self.export()
        with closing(sqlite3.connect(':memory:')) as target:
            target.executescript(self.output.read_text())
            manifest = json.loads(target.execute('SELECT manifest FROM ldc_generations').fetchone()[0])
            self.assertIsNone(manifest['history'])
            self.assertTrue(any('not supplied' in item for item in manifest['limitations']))
            self.assertEqual(target.execute('SELECT DISTINCT role FROM ldc_payloads').fetchall(), [('current',)])

    def test_strict_validation_and_limits_precede_publication(self):
        with patch.dict('ldc_web.datasets.LIMITS', {'snapshot': 5, 'identity': 10}):
            with self.assertRaises(PortfolioUnavailable):
                self.export()
        self.assertFalse(self.output.exists())
        with closing(sqlite3.connect(self.database)) as database, database:
            database.execute("UPDATE captures SET identity_sha256='invalid'")
        with self.assertRaises(PortfolioUnavailable):
            self.export()
        self.assertFalse(self.output.exists())
        self.assertFalse(list(self.base.glob('.portfolio-d1-*')))

    def test_existing_output_and_unsafe_paths_are_refused(self):
        self.output.write_bytes(b'keep')
        with self.assertRaises(PortfolioUnavailable):
            self.export()
        self.assertEqual(self.output.read_bytes(), b'keep')
        for output in (Path('relative.sql'), self.static / 'export.sql', self.base / '..' / self.base.name / 'other.sql'):
            with self.assertRaises(PortfolioUnavailable):
                self.export(output)
        with self.assertRaises(PortfolioUnavailable):
            exporter.export_portfolio(Path('relative.sqlite'), self.base / 'other.sql', static_root=self.static)

    def test_links_are_refused(self):
        os.link(self.database, self.base / 'hard.sqlite')
        with self.assertRaises(PortfolioUnavailable):
            self.export()
        (self.base / 'hard.sqlite').unlink()
        try:
            self.output.symlink_to(self.base / 'absent.sql')
        except OSError:
            self.skipTest('Symbolic links require platform permission')
        with self.assertRaises(PortfolioUnavailable):
            self.export()
        self.assertFalse((self.base / 'absent.sql').exists())
        linked = self.base / 'linked'
        linked.symlink_to(self.base, target_is_directory=True)
        with self.assertRaises(PortfolioUnavailable):
            self.export(linked / 'other.sql')

    @unittest.skipIf(os.name == 'nt', 'POSIX permissions')
    def test_unsafe_permissions_are_not_silently_repaired(self):
        directory = self.base / 'public'
        directory.mkdir(mode=0o755)
        with self.assertRaises(PortfolioUnavailable):
            self.export(directory / 'export.sql')
        self.database.chmod(0o644)
        with self.assertRaises(PortfolioUnavailable):
            self.export()

    def test_racing_destination_is_never_overwritten(self):
        original = exporter.os.link
        def race(source, destination, **kwargs):
            self.output.write_bytes(b'winner')
            return original(source, destination, **kwargs)
        with patch.object(exporter.os, 'link', side_effect=race):
            with self.assertRaises(PortfolioUnavailable):
                self.export()
        self.assertEqual(self.output.read_bytes(), b'winner')
        self.assertFalse(list(self.base.glob('.portfolio-d1-*')))

    def test_post_publication_failure_reports_ambiguity(self):
        original = exporter.os.unlink
        def fail_temporary(path, *args, **kwargs):
            if Path(path).name.startswith('.portfolio-d1-'):
                raise OSError('private detail')
            return original(path, *args, **kwargs)
        with patch.object(exporter.os, 'unlink', side_effect=fail_temporary):
            with self.assertRaises(PortfolioPublicationIncomplete):
                self.export()
        self.assertTrue(self.output.exists())

    def test_cli_errors_are_sanitized(self):
        result = subprocess.run([sys.executable, str(ROOT / 'scripts/export-portfolio-d1.py'), '--portfolio-db', str(self.base / 'private-missing.sqlite'), '--output', str(self.output)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn(str(self.base), result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertIn('No records were printed', result.stderr)

    def test_sql_text_quotes_apostrophes_without_changing_manifest(self):
        store = PortfolioStore(self.database, static_root=self.static)
        manifest = store.manifest()
        manifest['limitations'].append("Synthetic 'quote'; DROP TABLE ldc_active; --")
        with patch.object(store, 'manifest', return_value=manifest), closing(sqlite3.connect(':memory:')) as target:
            target.executescript('\n'.join(exporter.statements(store, str(uuid.uuid4()))))
            self.assertEqual(json.loads(target.execute('SELECT manifest FROM ldc_generations').fetchone()[0]), manifest)
            self.assertEqual(target.execute('SELECT count(*) FROM ldc_active').fetchone(), (0,))
            target.executescript('\n'.join(exporter.activation_statements(store, target.execute('SELECT id FROM ldc_generations').fetchone()[0])))
            self.assertEqual(target.execute('SELECT count(*) FROM ldc_active').fetchone(), (1,))


if __name__ == '__main__':
    unittest.main()
