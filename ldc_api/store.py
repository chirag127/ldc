"""User-scoped encrypted persistence; no plaintext fallback on any platform."""
from __future__ import annotations
import asyncio
import ctypes
import json
import os
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from .credentials import Credentials
from .errors import LenDenAPIError


def _dpapi(data: bytes, *, decrypt: bool) -> bytes:
    if os.name != 'nt':
        raise LenDenAPIError('unsupported_platform')
    from ctypes import wintypes
    class Blob(ctypes.Structure):
        _fields_ = [('cbData', wintypes.DWORD), ('pbData', ctypes.POINTER(ctypes.c_ubyte))]
    crypt = ctypes.WinDLL('crypt32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    function.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
    function.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    incoming = Blob(len(data), buffer)
    outgoing = Blob()
    try:
        if not function(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(outgoing)):
            raise LenDenAPIError('store')
        return ctypes.string_at(outgoing.pbData, outgoing.cbData)
    finally:
        ctypes.memset(buffer, 0, len(data))
        if outgoing.pbData:
            ctypes.memset(outgoing.pbData, 0, outgoing.cbData)
            kernel.LocalFree(outgoing.pbData)


def _restrict_user_acl(path: Path) -> None:
    """Protect the DACL from inheritance and grant only the current user access."""
    if os.name != 'nt':
        raise LenDenAPIError('unsupported_platform')
    from ctypes import wintypes
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    advapi.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    advapi.GetSecurityDescriptorDacl.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.BOOL), ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.BOOL)]
    advapi.SetNamedSecurityInfoW.argtypes = [wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    advapi.SetNamedSecurityInfoW.restype = wintypes.DWORD
    token = wintypes.HANDLE()
    sid_text = ctypes.c_void_p()
    descriptor = ctypes.c_void_p()
    try:
        if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 8, ctypes.byref(token)):
            raise LenDenAPIError('store')
        needed = wintypes.DWORD()
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(needed))
        if not needed.value:
            raise LenDenAPIError('store')
        buffer = ctypes.create_string_buffer(needed.value)
        if not advapi.GetTokenInformation(token, 1, buffer, needed, ctypes.byref(needed)):
            raise LenDenAPIError('store')
        sid = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0]
        if not advapi.ConvertSidToStringSidW(sid, ctypes.byref(sid_text)):
            raise LenDenAPIError('store')
        sddl = 'D:P(A;OICI;FA;;;' + ctypes.wstring_at(sid_text) + ')'
        if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(descriptor), None):
            raise LenDenAPIError('store')
        present, defaulted, dacl = wintypes.BOOL(), wintypes.BOOL(), ctypes.c_void_p()
        if not advapi.GetSecurityDescriptorDacl(descriptor, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)) or not present or not dacl:
            raise LenDenAPIError('store')
        if advapi.SetNamedSecurityInfoW(str(path), 1, 0x80000004, None, None, dacl, None):
            raise LenDenAPIError('store')
    finally:
        if descriptor:
            kernel.LocalFree(descriptor)
        if sid_text:
            kernel.LocalFree(sid_text)
        if token:
            kernel.CloseHandle(token)


class MemoryCredentialStore:
    def __init__(self, credentials: Credentials):
        self._credentials = credentials
        self._pending_refresh = False
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def locked(self):
        async with self._lock:
            yield self

    def load_locked(self) -> Credentials:
        if self._pending_refresh:
            raise LenDenAPIError('refresh')
        return self._credentials

    def begin_refresh_locked(self) -> None:
        if self._pending_refresh:
            raise LenDenAPIError('refresh')
        self._pending_refresh = True

    def finish_refresh_locked(self) -> None:
        self._pending_refresh = False

    def save_locked(self, credentials: Credentials) -> None:
        self._credentials = credentials

    async def load(self) -> Credentials:
        async with self.locked():
            return self.load_locked()

    async def save(self, credentials: Credentials) -> None:
        async with self.locked():
            self.save_locked(credentials)


class DPAPICredentialStore:
    def __init__(self, path: str | Path, *, lock_timeout: float = 5.0):
        self.path = Path(path)
        self.lock_timeout = lock_timeout
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def locked(self):
        if os.name != 'nt':
            raise LenDenAPIError('unsupported_platform')
        import msvcrt
        async with self._lock:
            handle = None
            acquired = False
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                _restrict_user_acl(self.path.parent)
                lock_path = self.path.with_suffix(self.path.suffix + '.lock')
                handle = open(lock_path, 'a+b')
                _restrict_user_acl(lock_path)
                if handle.seek(0, 2) == 0:
                    handle.write(b'0')
                    handle.flush()
                deadline = asyncio.get_running_loop().time() + self.lock_timeout
                while True:
                    handle.seek(0)
                    try:
                        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                        acquired = True
                        break
                    except OSError:
                        if asyncio.get_running_loop().time() >= deadline:
                            raise LenDenAPIError('store_locked') from None
                        await asyncio.sleep(0.025)
                yield self
            except OSError:
                raise LenDenAPIError('store') from None
            finally:
                if handle is not None:
                    try:
                        if acquired:
                            handle.seek(0)
                            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    finally:
                        handle.close()

    @property
    def _refresh_claim(self) -> Path:
        return self.path.with_suffix(self.path.suffix + '.refresh-pending')

    def begin_refresh_locked(self) -> None:
        try:
            with self._refresh_claim.open('xb') as stream:
                _restrict_user_acl(self._refresh_claim)
                stream.write(b'Uncertain refresh: explicit reauthentication required.\n')
                stream.flush()
                os.fsync(stream.fileno())
        except FileExistsError:
            raise LenDenAPIError('refresh') from None
        except OSError:
            raise LenDenAPIError('store') from None

    def finish_refresh_locked(self) -> None:
        try:
            self._refresh_claim.unlink()
        except OSError:
            raise LenDenAPIError('store') from None

    def load_locked(self) -> Credentials:
        if self._refresh_claim.exists():
            raise LenDenAPIError('refresh')
        try:
            with self.path.open('rb') as stream:
                encrypted = stream.read(65537)
            if not encrypted or len(encrypted) > 65536:
                raise LenDenAPIError('store')
            return Credentials.from_mapping(json.loads(_dpapi(encrypted, decrypt=True).decode('utf-8-sig')))
        except (OSError, ValueError, UnicodeError, LenDenAPIError):
            raise LenDenAPIError('store') from None

    def save_locked(self, credentials: Credentials) -> None:
        temporary = None
        try:
            encrypted = _dpapi(credentials.model_dump_json().encode('utf-8'), decrypt=False)
            fd, temporary = tempfile.mkstemp(prefix='.session-', suffix='.dpapi', dir=self.path.parent)
            with os.fdopen(fd, 'wb') as stream:
                _restrict_user_acl(Path(temporary))
                stream.write(encrypted)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.path)
            temporary = None
        except (OSError, ValueError):
            raise LenDenAPIError('store') from None
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass  # This file contains only encrypted bytes.

    async def load(self) -> Credentials:
        async with self.locked():
            return self.load_locked()

    async def save(self, credentials: Credentials) -> None:
        async with self.locked():
            self.save_locked(credentials)
