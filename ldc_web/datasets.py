"""Read-only, fixed-name saved datasets outside the website's static root."""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat

DATASETS = {'november': 'November', 'october': 'October'}
LIMITS = {'snapshot': 5 * 1024 * 1024, 'identity': 10 * 1024 * 1024}


class DatasetUnavailable(Exception):
    """A saved dataset cannot safely be served; never include filesystem details."""


def _regular(info, directory=False):
    return (not getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
            and (stat.S_ISDIR(info.st_mode) if directory else
                 stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def _directories(path):
    current = Path(path.anchor)
    result = []
    for part in path.parts[1:]:
        current /= part
        info = current.lstat()
        if not _regular(info, directory=True):
            raise DatasetUnavailable
        result.append((current, info))
    return result


def _reject_constant(_value):
    raise ValueError


class DatasetStore:
    def __init__(self, directory: Path, *, static_root: Path):
        directory = Path(directory)
        if not directory.is_absolute() or '..' in directory.parts:
            raise ValueError('Dataset directory must be absolute and outside the static root')
        try:
            _directories(directory)
            if directory.resolve().is_relative_to(static_root.resolve()):
                raise DatasetUnavailable
        except (OSError, DatasetUnavailable, RuntimeError):
            raise ValueError('Dataset directory must be a regular directory outside the static root') from None
        self.directory = directory

    def _open(self, path):
        # POSIX walks from the filesystem anchor with no-follow directory handles,
        # so neither a replaced ancestor nor a replaced leaf can redirect a read.
        if os.open in os.supports_dir_fd and hasattr(os, 'O_NOFOLLOW'):
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            descriptor = os.open(path.anchor, flags)
            try:
                for part in path.parts[1:-1]:
                    child = os.open(part, flags, dir_fd=descriptor)
                    os.close(descriptor)
                    descriptor = child
                return os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                               dir_fd=descriptor)
            finally:
                os.close(descriptor)
        # Windows has no dir_fd traversal. Reject reparse points (including
        # junctions), then compare the opened file and every ancestor again.
        parents = _directories(path.parent)
        before = path.lstat()
        if not _regular(before):
            raise DatasetUnavailable
        descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_BINARY', 0))
        try:
            if not os.path.samestat(before, os.fstat(descriptor)):
                raise DatasetUnavailable
            for parent, info in parents:
                after = parent.lstat()
                if not _regular(after, directory=True) or not os.path.samestat(info, after):
                    raise DatasetUnavailable
            after = path.lstat()
            if not _regular(after) or not os.path.samestat(before, after):
                raise DatasetUnavailable
            return descriptor
        except BaseException:
            os.close(descriptor)
            raise

    def read(self, dataset_id: str, kind: str) -> bytes:
        if dataset_id not in DATASETS or kind not in LIMITS:
            raise DatasetUnavailable
        try:
            descriptor = self._open(self.directory / dataset_id / (kind + '.json'))
            with os.fdopen(descriptor, 'rb') as handle:
                info = os.fstat(handle.fileno())
                limit = LIMITS[kind]
                if not _regular(info) or info.st_size > limit:
                    raise DatasetUnavailable
                body = handle.read(limit + 1)
                if len(body) > limit:
                    raise DatasetUnavailable
            value = json.loads(body, parse_constant=_reject_constant)
            if not isinstance(value, dict):
                raise DatasetUnavailable
            return body
        except (OSError, ValueError, UnicodeError, RecursionError):
            raise DatasetUnavailable from None

    def listing(self):
        datasets = []
        for dataset_id, label in DATASETS.items():
            try:
                for kind in LIMITS:
                    self.read(dataset_id, kind)
            except DatasetUnavailable:
                continue
            datasets.append({'id': dataset_id, 'label': label})
        return {'ok': True, 'datasets': datasets,
                'default': datasets[0]['id'] if datasets else None}
