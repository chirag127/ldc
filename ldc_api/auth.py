"""Single-flight token owner. Unverified JWT exp is only a scheduling hint."""
from __future__ import annotations
import asyncio
import base64
import hashlib
import json
import math
import secrets
import time
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from .credentials import Credentials
from .errors import LenDenAPIError
from .store import MemoryCredentialStore


def generate_x_ldc_key(mobile: str) -> str:
    # Required legacy upstream wire protocol, not a general encryption format.
    epoch = time.time_ns() // 1_000_000
    nonce = 100000 + secrets.randbelow(800000)
    plain = f'{epoch}&{mobile[:4]}&{nonce}&{mobile[4:8]}&WEB&{mobile[8:]}'.encode()
    key = hashlib.sha256(mobile.encode()).hexdigest()[:32].encode()
    padder = padding.PKCS7(128).padder()
    encryptor = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
    padded = padder.update(plain) + padder.finalize()
    return base64.b64encode(encryptor.update(padded) + encryptor.finalize()).decode('ascii')


def _expires_soon(token: str) -> bool:
    try:
        parts = token.split('.')
        if len(parts) != 3:
            return False
        claims = json.loads(base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4)))
        expiry = claims.get('exp')
        return type(expiry) in (int, float) and math.isfinite(expiry) and expiry <= time.time() + 60
    except (ValueError, TypeError, AttributeError):
        return False


class AuthOwner:
    def __init__(self, credentials: Credentials, store=None):
        self.credentials = credentials
        self.store = store if store is not None else MemoryCredentialStore(credentials)
        self._lock = asyncio.Lock()
        self._failure: LenDenAPIError | None = None

    def headers(self, credentials: Credentials | None = None) -> dict[str, str]:
        current = credentials or self.credentials
        return {'x-ldc-key': generate_x_ldc_key(current.mobile), 'Authorization': f'Token {current.access_token}'}

    async def prepare(self, send):
        if self._failure:
            raise self._failure
        async with self.store.locked():
            saved = self.store.load_locked()
            if any(getattr(saved, field) != getattr(self.credentials, field)
                   for field in ('mobile', 'investor_id', 'partner_code')):
                raise LenDenAPIError('credentials')
            self.credentials = saved
        if _expires_soon(self.credentials.access_token):
            await self.refresh(send, observed=self.credentials.access_token)
        return self.credentials

    async def refresh(self, send, *, observed: str | None = None):
        if observed is None:
            observed = self.credentials.access_token
        async with self._lock:
            if self._failure:
                raise self._failure
            if observed is not None and self.credentials.access_token != observed:
                return
            try:
                async with self.store.locked():
                    saved = self.store.load_locked()
                    if any(getattr(saved, field) != getattr(self.credentials, field)
                           for field in ('mobile', 'investor_id', 'partner_code')):
                        raise LenDenAPIError('credentials')
                    if saved.access_token != self.credentials.access_token:
                        self.credentials = saved
                        return
                    self.store.begin_refresh_locked()
                    payload = await send('POST', 'ios/common/generate-token', headers={
                        'x-ldc-key': generate_x_ldc_key(saved.mobile), 'x-lrt-key': saved.refresh_token,
                    })
                    token = payload.get('data')
                    if payload.get('success') != 1 or not isinstance(token, str) or not token:
                        raise LenDenAPIError('refresh')
                    replacement = Credentials.from_mapping({**saved.model_dump(), 'access_token': token})
                    self.store.save_locked(replacement)
                    self.store.finish_refresh_locked()
                    self.credentials = replacement
            except asyncio.CancelledError:
                self._failure = LenDenAPIError('refresh')
                raise
            except LenDenAPIError as error:
                self._failure = error
                raise
            except (OSError, ValueError, TypeError):
                self._failure = LenDenAPIError('store')
                raise self._failure from None
