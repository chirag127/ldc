import asyncio
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

from cryptography.fernet import Fernet

from ldc_api.credentials import Credentials
from ldc_api.errors import LenDenAPIError
from ldc_api.posix_store import PosixCredentialStore


def credentials(token='synthetic-access'):
    return Credentials(mobile='9000000000', investor_id='synthetic',
                       access_token=token, refresh_token='synthetic-refresh')


@unittest.skipUnless(os.name == 'posix', 'POSIX filesystem and flock required')
class PosixStoreTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.key_directory = self.root / 'keys'
        self.data_directory = self.root / 'data'
        self.key_directory.mkdir(mode=0o700)
        self.data_directory.mkdir(mode=0o700)
        self.path = self.data_directory / 'session.fernet'
        self.key = self.key_directory / 'session.key'
        self.store = self.new_store()
        await self.store.provision_key()

    def new_store(self, **kwargs):
        return PosixCredentialStore(self.path, key_path=self.key, **kwargs)

    async def assert_error(self, awaitable, code='store'):
        with self.assertRaises(LenDenAPIError) as caught:
            await awaitable
        self.assertEqual(caught.exception.code, code)
        self.assertNotIn(str(self.root), str(caught.exception))
        self.assertNotIn('synthetic', str(caught.exception))

    async def test_roundtrip_private_ciphertext_and_atomic_failure(self):
        await self.store.save(credentials())
        original = self.path.read_bytes()
        for value in (credentials().mobile, credentials().access_token, credentials().refresh_token):
            self.assertNotIn(value.encode(), original)
        self.assertEqual(await self.new_store().load(), credentials())
        for path in (self.path, self.key, self.store._lock_path):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        with patch('ldc_api.posix_store.os.replace', side_effect=OSError('private')):
            await self.assert_error(self.store.save(credentials('replacement')))
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(await self.store.load(), credentials())
        self.assertEqual(list(self.data_directory.glob('.session-*')), [])

    async def test_key_provisioning_is_explicit_and_never_replaces_lost_key(self):
        original = self.key.read_bytes()
        await self.assert_error(self.store.provision_key())
        self.assertEqual(self.key.read_bytes(), original)
        self.key.unlink()
        await self.assert_error(self.store.save(credentials()))
        self.assertFalse(self.key.exists())
        await self.store.provision_key()
        await self.store.save(credentials())
        self.key.unlink()
        await self.assert_error(self.store.load())
        await self.assert_error(self.store.save(credentials('replacement')))
        await self.assert_error(self.store.provision_key())
        self.assertFalse(self.key.exists())

    async def test_wrong_key_malformed_ciphertext_and_plaintext_fail_closed(self):
        await self.store.save(credentials())
        original_key = self.key.read_bytes()
        self.key.write_bytes(Fernet.generate_key())
        await self.assert_error(self.store.load())
        self.key.write_bytes(original_key)
        for content in (b'', b'x' * 65537, b'not-fernet', credentials().model_dump_json().encode(),
                        Fernet(original_key).encrypt(b'{}')):
            with self.subTest(size=len(content)):
                self.path.write_bytes(content)
                await self.assert_error(self.store.load())

    async def test_claim_survives_restart_and_save_until_explicit_finish(self):
        await self.store.save(credentials())
        async with self.store.locked():
            self.store.begin_refresh_locked()
            with self.assertRaises(LenDenAPIError) as caught:
                self.store.begin_refresh_locked()
            self.assertEqual(caught.exception.code, 'refresh')
        restarted = self.new_store()
        await self.assert_error(restarted.load(), 'refresh')
        await restarted.save(credentials('replacement'))
        await self.assert_error(self.new_store().load(), 'refresh')
        async with restarted.locked():
            restarted.finish_refresh_locked()
        self.assertEqual((await self.new_store().load()).access_token, 'replacement')

    async def test_pending_claim_precedes_request_and_survives_cancellation(self):
        from ldc_api.auth import AuthOwner
        await self.store.save(credentials())
        owner = AuthOwner(credentials(), self.store)
        started = asyncio.Event()
        async def send(*args, **kwargs):
            self.assertTrue(self.store._refresh_claim.exists())
            started.set()
            await asyncio.Event().wait()
        task = asyncio.create_task(owner.refresh(send))
        await asyncio.wait_for(started.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await self.assert_error(self.new_store().load(), 'refresh')

    async def test_claim_file_and_parent_are_fsynced_before_success(self):
        await self.store.save(credentials())
        real_fsync = os.fsync
        synced = []
        def record(descriptor):
            synced.append(stat.S_IFMT(os.fstat(descriptor).st_mode))
            real_fsync(descriptor)
        with patch('ldc_api.posix_store.os.fsync', side_effect=record):
            async with self.store.locked():
                self.store.begin_refresh_locked()
        self.assertEqual(synced, [stat.S_IFREG, stat.S_IFDIR])
        synced.clear()
        with patch('ldc_api.posix_store.os.fsync', side_effect=record):
            await self.store.save(credentials('replacement'))
        self.assertEqual(synced, [stat.S_IFREG, stat.S_IFDIR])
        async with self.store.locked():
            with patch('ldc_api.posix_store.os.fsync', side_effect=record):
                self.store.finish_refresh_locked()
        self.assertEqual(synced[-1], stat.S_IFDIR)

    async def test_failed_claim_fsync_leaves_ambiguity(self):
        await self.store.save(credentials())
        with patch('ldc_api.posix_store.os.fsync', side_effect=OSError('private')):
            async with self.store.locked():
                with self.assertRaises(LenDenAPIError):
                    self.store.begin_refresh_locked()
        await self.assert_error(self.new_store().load(), 'refresh')

    async def test_rejects_unsafe_file_modes_without_repair(self):
        await self.store.save(credentials())
        for path in (self.key, self.path, self.store._lock_path):
            for mode in (0o400, 0o700, 0o640, 0o604, 0o660, 0o600 | stat.S_ISUID):
                with self.subTest(file=path.name, mode=mode):
                    path.chmod(mode)
                    await self.assert_error(self.new_store().load())
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
                    path.chmod(0o600)
        async with self.store.locked():
            self.store.begin_refresh_locked()
        self.store._refresh_claim.chmod(0o640)
        await self.assert_error(self.new_store().load())
        await self.assert_error(self.new_store().save(credentials()))

    async def test_rejects_symlink_nonregular_and_hardlinked_files(self):
        await self.store.save(credentials())
        for path in (self.key, self.path, self.store._lock_path, self.store._refresh_claim):
            existed = path.exists()
            original = path.read_bytes() if existed else b''
            if existed:
                path.unlink()
            target = path.with_name(path.name + '.target')
            target.write_bytes(original)
            target.chmod(0o600)
            for kind in ('symlink', 'directory', 'fifo', 'hardlink'):
                with self.subTest(file=path.name, kind=kind):
                    if kind == 'symlink':
                        path.symlink_to(target)
                    elif kind == 'directory':
                        path.mkdir(mode=0o700)
                    elif kind == 'fifo':
                        os.mkfifo(path, 0o600)
                    else:
                        os.link(target, path)
                    await self.assert_error(self.new_store().load())
                    if kind == 'directory':
                        path.rmdir()
                    else:
                        path.unlink()
            target.unlink()
            if existed:
                path.write_bytes(original)
                path.chmod(0o600)

    async def test_rejects_unsafe_and_symlinked_parent_directories(self):
        await self.store.save(credentials())
        for directory in (self.key_directory, self.data_directory):
            for mode in (0o500, 0o750, 0o707, 0o770):
                directory.chmod(mode)
                await self.assert_error(self.new_store().load())
                directory.chmod(0o700)
            moved = directory.with_name(directory.name + '-real')
            directory.rename(moved)
            directory.symlink_to(moved, target_is_directory=True)
            await self.assert_error(self.new_store().load())
            directory.unlink()
            moved.rename(directory)
        self.root.chmod(0o770)
        try:
            await self.assert_error(self.new_store().load())
        finally:
            self.root.chmod(0o700)

    @unittest.skipUnless(hasattr(os, 'geteuid') and os.geteuid() == 0, 'Requires isolated root chown')
    async def test_rejects_wrong_owner_files_and_private_parents(self):
        await self.store.save(credentials())
        for path in (self.key, self.path, self.store._lock_path, self.key_directory, self.data_directory):
            os.chown(path, 65534, -1)
            try:
                await self.assert_error(self.new_store().load())
            finally:
                os.chown(path, 0, -1)

    async def test_same_instance_timeout_and_cancellation_release(self):
        await self.store.save(credentials())
        self.store.lock_timeout = 0.05
        async with self.store.locked():
            await self.assert_error(self.store.load(), 'store_locked')
        held = asyncio.Event()
        async def holder():
            async with self.store.locked():
                held.set()
                await asyncio.Event().wait()
        task = asyncio.create_task(holder())
        await asyncio.wait_for(held.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(await self.store.load(), credentials())

    async def test_cross_process_flock_timeout_and_release(self):
        await self.store.save(credentials())
        script = ('import fcntl,sys; '
                  'f=open(sys.argv[1],"r+b"); '
                  'fcntl.flock(f,fcntl.LOCK_EX); '
                  'print("locked",flush=True); '
                  'sys.stdin.readline()')
        process = await asyncio.create_subprocess_exec(
            sys.executable, '-c', script, str(self.store._lock_path),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        try:
            self.assertEqual(await asyncio.wait_for(process.stdout.readline(), 2), b'locked\n')
            await self.assert_error(self.new_store(lock_timeout=0.05).load(), 'store_locked')
        finally:
            if process.returncode is None:
                process.stdin.write(b'\n')
                await process.stdin.drain()
                await asyncio.wait_for(process.communicate(), 2)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(await self.new_store().load(), credentials())

    async def test_locked_operations_require_current_task(self):
        with self.assertRaises(LenDenAPIError):
            self.store.save_locked(credentials())
        async with self.store.locked():
            async def outsider():
                self.store.save_locked(credentials())
            await self.assert_error(asyncio.create_task(outsider()))

    async def test_configuration_rejects_aliases_relative_paths_and_unbounded_timeout(self):
        cases = [dict(path=Path('relative')), dict(key_path=Path('relative')),
                 dict(key_path=self.path), dict(key_path=self.store._lock_path),
                 dict(key_path=self.store._refresh_claim),
                 dict(lock_timeout=0), dict(lock_timeout=float('inf')), dict(lock_timeout=float('nan'))]
        for override in cases:
            with self.subTest(override=override):
                with self.assertRaises(LenDenAPIError):
                    PosixCredentialStore(**{'path': self.path, 'key_path': self.key, **override})


if __name__ == '__main__':
    unittest.main()
