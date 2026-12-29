"""Synthetic saved dataset storage tests; never read real saved records."""
import json
import os
from pathlib import Path
import tempfile
import unittest

from ldc_web.datasets import DatasetStore, DatasetUnavailable, LIMITS


class DatasetTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.static = self.base / 'web'
        self.static.mkdir()
        self.directory = self.base / 'private'
        self.directory.mkdir()
        self.store = DatasetStore(self.directory, static_root=self.static)

    def populate(self, dataset_id='november'):
        directory = self.directory / dataset_id
        directory.mkdir(exist_ok=True)
        for kind in LIMITS:
            (directory / (kind + '.json')).write_text(
                json.dumps({'kind': kind, 'private': 'synthetic-only'}), encoding='utf-8')
        return directory

    def symlink(self, link, target, *, directory=False):
        try:
            link.symlink_to(target, target_is_directory=directory)
        except (OSError, NotImplementedError):
            self.skipTest('Creating symbolic links requires platform permission')

    def test_known_datasets_only_and_default_falls_back(self):
        self.populate('unlisted')
        self.assertEqual(self.store.listing(), {'ok': True, 'datasets': [], 'default': None})
        self.populate('october')
        self.assertEqual(self.store.listing(), {'ok': True, 'datasets': [
            {'id': 'october', 'label': 'October'}], 'default': 'october'})
        self.populate()
        self.assertEqual(self.store.listing()['default'], 'november')
        for dataset_id in ('november', 'october'):
            for kind in LIMITS:
                self.assertEqual(json.loads(self.store.read(dataset_id, kind)),
                                 {'kind': kind, 'private': 'synthetic-only'})
        for dataset_id, kind in [('unlisted', 'snapshot'), ('../private/november', 'identity'),
                                 ('november/..', 'snapshot'), ('november', '../identity'),
                                 ('november', 'snapshot.json'), ('NOVEMBER', 'snapshot')]:
            with self.subTest(dataset_id=dataset_id, kind=kind), self.assertRaises(DatasetUnavailable):
                self.store.read(dataset_id, kind)

    def test_absolute_existing_private_directory_required(self):
        for directory in (Path('private'), self.static, self.static / 'saved',
                          self.directory / '..' / 'private', self.base / 'missing'):
            with self.subTest(directory=directory), self.assertRaises(ValueError):
                DatasetStore(directory, static_root=self.static)
        file = self.base / 'file'
        file.write_text('{}', encoding='utf-8')
        with self.assertRaises(ValueError):
            DatasetStore(file, static_root=self.static)

    def test_missing_nonregular_and_invalid_json_are_not_listed(self):
        directory = self.populate()
        file = directory / 'identity.json'
        file.unlink()
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'identity')
        self.assertEqual(self.store.listing()['datasets'], [])
        file.mkdir()
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'identity')
        file.rmdir()
        for body in (b'not-json synthetic-private', b'[]', b'{"value":NaN}', b'\xff'):
            file.write_bytes(body)
            with self.subTest(body=body), self.assertRaises(DatasetUnavailable) as failure:
                self.store.read('november', 'identity')
            self.assertEqual(str(failure.exception), '')
            self.assertEqual(self.store.listing()['datasets'], [])

    def test_separate_size_limits_and_exact_boundary(self):
        directory = self.populate()
        for kind, limit in LIMITS.items():
            file = directory / (kind + '.json')
            # Trailing JSON whitespace is valid and counts toward the byte bound.
            with file.open('wb') as handle:
                handle.write(b'{}')
                handle.write(b' ' * (limit - 2))
            self.assertEqual(len(self.store.read('november', kind)), limit)
            with file.open('ab') as handle:
                handle.write(b' ')
            with self.assertRaises(DatasetUnavailable):
                self.store.read('november', kind)
            self.assertEqual(self.store.listing()['datasets'], [])
            file.write_text('{}', encoding='utf-8')

    def test_hardlinked_file_is_rejected(self):
        directory = self.populate()
        file = directory / 'identity.json'
        target = self.base / 'linked-record.json'
        try:
            os.link(file, target)
        except (OSError, NotImplementedError):
            self.skipTest('Hard links are not supported on this filesystem')
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'identity')
        self.assertEqual(self.store.listing()['datasets'], [])

    def test_symlink_file_is_rejected(self):
        directory = self.populate()
        file = directory / 'identity.json'
        file.unlink()
        target = self.base / 'private-record.json'
        target.write_text('{"private":"synthetic-only"}', encoding='utf-8')
        self.symlink(file, target)
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'identity')
        self.assertEqual(self.store.listing()['datasets'], [])

    def test_symlink_dataset_directory_is_rejected(self):
        target = self.populate('october')
        self.symlink(self.directory / 'november', target, directory=True)
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'snapshot')
        self.assertEqual(self.store.listing()['default'], 'october')

    def test_symlink_configured_directory_or_ancestor_is_rejected(self):
        link = self.base / 'linked'
        self.symlink(link, self.directory, directory=True)
        with self.assertRaises(ValueError):
            DatasetStore(link, static_root=self.static)
        self.populate()
        with self.assertRaises(ValueError):
            DatasetStore(link / 'november', static_root=self.static)

    def test_directory_replaced_by_symlink_after_configuration_is_rejected(self):
        self.populate()
        renamed = self.base / 'moved-private'
        self.directory.rename(renamed)
        self.symlink(self.directory, renamed, directory=True)
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'identity')
        self.assertEqual(self.store.listing()['datasets'], [])

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'FIFO files are POSIX only')
    def test_fifo_is_rejected_without_reading(self):
        directory = self.populate()
        file = directory / 'snapshot.json'
        file.unlink()
        os.mkfifo(file)
        with self.assertRaises(DatasetUnavailable):
            self.store.read('november', 'snapshot')


if __name__ == '__main__':
    unittest.main()
