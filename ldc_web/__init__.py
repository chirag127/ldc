"""Loopback-only read bridge; importing this package performs no I/O."""
from .server import create_app

__all__ = ['create_app']
