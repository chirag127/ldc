"""Optional FastMCP integration for ldc_api."""
__all__ = ["create_server"]


def __getattr__(name):
    if name == "create_server":
        from .server import create_server
        return create_server
    raise AttributeError(name)
