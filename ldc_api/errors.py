"""Errors intentionally contain no upstream text, URLs or credential values."""

_MESSAGES = {
    'credentials': 'Credentials are missing or invalid.',
    'store': 'Encrypted credential storage failed.',
    'store_locked': 'Credential storage is busy.',
    'unsupported_platform': 'Windows user DPAPI is required for persistent credentials.',
    'input': 'Invalid operation input.',
    'origin': 'Only the approved HTTPS API origin is allowed.',
    'operation': 'Operation is not on the read-only allowlist.',
    'unauthorized': 'Authentication was rejected; explicit reauthentication is required.',
    'forbidden': 'Access was denied; no retry was attempted.',
    'rate_limited': 'The upstream service rate limited this request.',
    'http': 'The upstream service rejected this request.',
    'transport': 'The request did not complete; it was not replayed.',
    'body': 'The upstream response was empty or malformed.',
    'too_large': 'The upstream response exceeded the configured limit.',
    'application': 'The upstream service reported an application error.',
    'refresh': 'Token refresh failed; authenticate again explicitly.',
}


class LenDenAPIError(RuntimeError):
    def __init__(self, code: str, *, status_code: int = 0, retry_after: float | None = None):
        self.code = code if code in _MESSAGES else 'http'
        self.status_code = status_code
        self.retry_after = retry_after
        super().__init__(_MESSAGES[self.code])
