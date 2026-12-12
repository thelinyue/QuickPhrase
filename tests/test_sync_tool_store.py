from unittest.mock import Mock

import pytest

from scripts.sync_tool_store import synchronize


@pytest.mark.parametrize('changes', [
    {'release_id': 2}, {'tag': 'v1.2.4'}, {'current_version': '1.2.2'},
    {'status': 'superseded', 'current_version': '1.2.3'},
])
def test_store_rejects_wrong_release_or_stale_archive(changes):
    store = Mock()
    store.request.return_value = {
        'release_id': 1, 'tag': 'v1.2.3', 'status': 'succeeded',
        'current_version': '1.2.3', **changes,
    }
    with pytest.raises(RuntimeError):
        synchronize(store, 1, 'v1.2.3')
