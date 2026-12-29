"""Explicit loopback launcher; web assets and runtime belong to the source checkout."""
import argparse
from pathlib import Path
import uvicorn
from .server import create_app


def main():
    parser = argparse.ArgumentParser(description='Loopback read-only LDC web bridge. Pair using .runtime/web/bootstrap.secret (never a URL).')
    parser.add_argument('--port', type=int, default=4178)
    parser.add_argument('--root', type=Path, default=Path.cwd(), help='Source checkout containing index.html (default: current directory)')
    parser.add_argument('--credential-path', type=Path, default=None)
    parser.add_argument('--key-path', type=Path, default=None)
    parser.add_argument('--dataset-dir', type=Path, default=None,
                        help='Absolute private directory outside --root containing november/october snapshot.json and identity.json')
    parser.add_argument('--hosted', action='store_true', help='Require Cloudflare Access for https://ldc.chirag127.com; still bind only to loopback')
    parser.add_argument('--access-issuer', help='Exact https://TEAM.cloudflareaccess.com issuer (required with --hosted)')
    parser.add_argument('--access-audience', help='Exact Cloudflare Access application AUD tag (required with --hosted)')
    args = parser.parse_args()
    if args.hosted and (not args.access_issuer or not args.access_audience):
        parser.error('--hosted requires --access-issuer and --access-audience')
    if not args.hosted and (args.access_issuer is not None or args.access_audience is not None):
        parser.error('Access settings require --hosted')
    if not 1 <= args.port <= 65535:
        parser.error('port must be between 1 and 65535')
    if not (args.root / 'index.html').is_file():
        parser.error('root must contain the website index.html')
    try:
        app = create_app(root=args.root, port=args.port,
                         credential_path=args.credential_path, key_path=args.key_path,
                         hosted=args.hosted, access_issuer=args.access_issuer,
                         access_audience=args.access_audience, dataset_dir=args.dataset_dir)
    except Exception:
        parser.exit(1, 'Cannot initialize bridge: check Access settings, restricted storage, and the absolute private dataset directory outside root; POSIX requires explicit credential and key paths.\n')
    try:
        uvicorn.run(app, host='127.0.0.1', port=args.port, access_log=False,
                    proxy_headers=False, server_header=False, workers=1,
                    limit_concurrency=16, timeout_keep_alive=5,
                    h11_max_incomplete_event_size=16384, log_level='warning')
    finally:
        app.bootstrap_path.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
