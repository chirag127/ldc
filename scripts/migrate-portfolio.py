"""Offline import into one new private portfolio database; never prints records."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ldc_web.datasets import PortfolioPublicationIncomplete, PortfolioUnavailable, migrate_portfolio


def main():
    parser = argparse.ArgumentParser(description='Import protected november/october captures into a NEW private portfolio.sqlite database. Requires Node for migration and bridge startup snapshot/linkage validation.')
    parser.add_argument('--dataset-dir', type=Path, required=True, help='Absolute protected november/october directories, each with snapshot.json, identity.json, and optional provenance.json')
    parser.add_argument('--output', type=Path, required=True, help='Absolute NEW database path outside the website root; parent must already exist')
    parser.add_argument('--static-root', type=Path, default=ROOT, help='Website static root (defaults to checkout)')
    args = parser.parse_args()
    try:
        migrate_portfolio(args.dataset_dir, args.output, static_root=args.static_root)
    except PortfolioPublicationIncomplete:
        parser.exit(2, 'Database publication occurred, but final durability or temporary-link cleanup could not be confirmed. Output may exist; do not overwrite it. Inspect storage before retrying. No records were printed.\n')
    except PortfolioUnavailable:
        parser.exit(1, 'Migration refused: check bounded capture artifacts, matching provenance, private paths, and a new output filename. No records were printed.\n')
    print('Private portfolio database published. Both captures preserved separately; no cross-capture joins.')


if __name__ == '__main__':
    main()
