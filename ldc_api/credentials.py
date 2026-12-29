"""Explicit credentials: importing this module never reads environment or disk."""
from __future__ import annotations

from pathlib import Path
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from dotenv import dotenv_values
from .errors import LenDenAPIError


class Credentials(BaseModel):
    model_config = ConfigDict(frozen=True, extra='ignore', hide_input_in_errors=True)
    mobile: str = Field(repr=False, pattern=r'^[0-9]{10,15}$')
    investor_id: str = Field(repr=False, min_length=1, max_length=128, pattern=r'^[A-Za-z0-9_-]+$')
    access_token: str = Field(repr=False, min_length=1, max_length=16384, pattern=r'^[!-~]+$')
    refresh_token: str = Field(repr=False, min_length=1, max_length=16384, pattern=r'^[!-~]+$')
    partner_code: str = Field(default='LDC', repr=False, min_length=1, max_length=64, pattern=r'^[A-Za-z0-9_-]+$')

    @classmethod
    def from_mapping(cls, values: dict) -> Credentials:
        try:
            return cls.model_validate(values)
        except (ValidationError, ValueError, TypeError):
            raise LenDenAPIError('credentials') from None

    @classmethod
    def from_dotenv(cls, path: str | Path) -> Credentials:
        """Explicit opt-in only; interpolation disabled, no os.environ mutation."""
        try:
            values = dotenv_values(path, interpolate=False)
            mapping = {key: values.get(env) for key, env in {
                'mobile': 'LENDEN_MOBILE_NUMBER', 'investor_id': 'LENDEN_INVESTOR_ID',
                'access_token': 'LENDEN_ACCESS_TOKEN', 'refresh_token': 'LENDEN_REFRESH_TOKEN',
                'partner_code': 'LENDEN_PARTNER_CODE',
            }.items()}
            if mapping['partner_code'] is None:
                mapping['partner_code'] = 'LDC'
            return cls.from_mapping(mapping)
        except OSError:
            raise LenDenAPIError('credentials') from None
