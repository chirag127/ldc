"""Explicit encrypted store selection; configuration never provisions keys."""
from pathlib import Path
import os

from .errors import LenDenAPIError
from .store import DPAPICredentialStore
from .posix_store import PosixCredentialStore


def credential_store(path=None, *, key_path=None, default_path=None):
    if os.name == 'nt':
        if key_path is not None:
            raise LenDenAPIError('input')
        selected = path if path is not None else default_path
        if selected is None:
            raise LenDenAPIError('input')
        return DPAPICredentialStore(Path(selected))
    if os.name == 'posix':
        if path is None or key_path is None:
            raise LenDenAPIError('input')
        return PosixCredentialStore(Path(path), key_path=Path(key_path))
    raise LenDenAPIError('unsupported_platform')
