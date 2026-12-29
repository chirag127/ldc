"""Explicit configuration boundaries; no credentials or key provisioning."""
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from ldc_api import DPAPICredentialStore, PosixCredentialStore, LenDenAPIError
from ldc_api.store_config import credential_store


class StoreConfigTests(unittest.TestCase):
    def test_windows_default_and_explicit_path_without_io(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch('ldc_api.store_config.os', SimpleNamespace(name='nt')):
                store = credential_store(default_path=root / 'default.dpapi')
                self.assertIsInstance(store, DPAPICredentialStore)
                self.assertEqual(store.path, root / 'default.dpapi')
                explicit = credential_store(root / 'chosen.dpapi', default_path=root / 'default.dpapi')
                self.assertEqual(explicit.path, root / 'chosen.dpapi')
                for options in ({}, {'key_path': root / 'key', 'default_path': root / 'default.dpapi'}):
                    with self.assertRaises(LenDenAPIError) as caught:
                        credential_store(**options)
                    self.assertEqual(caught.exception.code, 'input')
            self.assertEqual(list(root.iterdir()), [])

    def test_posix_requires_both_explicit_independent_paths_without_io(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session, key = root / 'session.enc', root / 'session.key'
            with patch('ldc_api.store_config.os', SimpleNamespace(name='posix')):
                for options in ({}, {'path': session}, {'key_path': key}, {'default_path': session, 'key_path': key}):
                    with self.assertRaises(LenDenAPIError) as caught:
                        credential_store(**options)
                    self.assertEqual(caught.exception.code, 'input')
                store = credential_store(session, key_path=key)
                self.assertIsInstance(store, PosixCredentialStore)
                self.assertEqual(store.path, session)
                self.assertEqual(store.key_path, key)
                for unsafe in (session, session.with_name(session.name + '.lock'), session.with_name(session.name + '.refresh-pending')):
                    with self.assertRaises(LenDenAPIError):
                        credential_store(session, key_path=unsafe)
                for relative_path, relative_key in (('relative.enc', key), (session, 'relative.key')):
                    with self.assertRaises(LenDenAPIError) as caught:
                        credential_store(relative_path, key_path=relative_key)
                    self.assertEqual(caught.exception.code, 'store')
            self.assertEqual(list(root.iterdir()), [])

    def test_unsupported_platform_fails_closed(self):
        with patch('ldc_api.store_config.os', SimpleNamespace(name='unsupported')):
            with self.assertRaises(LenDenAPIError) as caught:
                credential_store()
        self.assertEqual(caught.exception.code, 'unsupported_platform')


if __name__ == '__main__':
    unittest.main()
