"""
Reusable in-memory mock Supabase client for backend unit tests.
"""


class MockTable:
    def __init__(self, name: str, data_store: dict, should_fail_theme: bool = False):
        self.name = name
        self.store = data_store
        self._should_fail_theme = should_fail_theme
        self._filters: list[tuple[str, str]] = []
        self._neq_filters: list[tuple[str, str]] = []
        self._in_filters: list[tuple[str, list]] = []
        self._order_by: tuple[str, bool] | None = None
        self._limit_n: int | None = None
        self._range_bounds: tuple[int, int] | None = None
        self._single_row: bool = False
        self._action = "select"
        self._action_data: dict | None = None
        self._on_conflict: str = "id"

    def select(self, *cols, count=None):
        self._action = "select"
        return self

    def eq(self, col: str, val):
        self._filters.append((col, str(val)))
        return self

    def neq(self, col: str, val):
        self._neq_filters.append((col, str(val)))
        return self

    def in_(self, col: str, values):
        self._in_filters.append((col, list(values)))
        return self

    def order(self, col: str, desc: bool = False):
        self._order_by = (col, desc)
        return self

    def range(self, start: int, end: int):
        self._range_bounds = (start, end)
        return self

    def single(self):
        self._single_row = True
        return self

    def limit(self, n: int):
        self._limit_n = n
        return self

    def delete(self):
        self._action = "delete"
        return self

    def update(self, data: dict):
        if self._should_fail_theme and "theme" in data:
            raise RuntimeError("Column 'theme' does not exist in 'users' table")
        self._action = "update"
        self._action_data = data
        return self

    def upsert(self, data: dict, on_conflict: str = "id"):
        if self._should_fail_theme and "theme" in data:
            raise RuntimeError("Column 'theme' does not exist in 'users' table")
        self._action = "upsert"
        self._action_data = data
        self._on_conflict = on_conflict or "id"
        return self

    def execute(self):
        rows = self.store.setdefault(self.name, [])
        filters = list(self._filters)
        neq_filters = list(self._neq_filters)
        in_filters = list(self._in_filters)
        order_by = self._order_by
        limit_n = self._limit_n
        range_bounds = self._range_bounds
        action = self._action
        action_data = self._action_data
        on_conflict = self._on_conflict
        self._filters.clear()
        self._neq_filters.clear()
        self._in_filters.clear()
        self._order_by = None
        self._limit_n = None
        self._range_bounds = None
        self._single_row = False

        def matches(row):
            for col, val in filters:
                if str(row.get(col)) != str(val):
                    return False
            for col, val in neq_filters:
                if str(row.get(col)) == str(val):
                    return False
            for col, vals in in_filters:
                if row.get(col) not in vals:
                    return False
            return True

        class Result:
            def __init__(self, data):
                self.data = data
                self.count = len(data)

        if action == "select":
            matched = [dict(r) for r in rows if matches(r)]
            if order_by:
                col, desc = order_by
                matched = sorted(
                    matched, key=lambda x: str(x.get(col, "")), reverse=desc
                )
            if range_bounds is not None:
                start, end = range_bounds
                matched = matched[start : end + 1]
            if limit_n is not None:
                matched = matched[:limit_n]
            return Result(matched)

        if action == "update":
            matched = []
            for r in rows:
                if matches(r):
                    r.update(action_data or {})
                    matched.append(dict(r))
            return Result(matched)

        if action == "delete":
            kept = [r for r in rows if not matches(r)]
            deleted = [dict(r) for r in rows if matches(r)]
            self.store[self.name] = kept
            return Result(deleted)

        if action == "upsert":
            data = dict(action_data or {})
            conflict_cols = [c.strip() for c in on_conflict.split(",") if c.strip()]
            for r in rows:
                if conflict_cols and all(
                    data.get(c) is not None and r.get(c) == data.get(c)
                    for c in conflict_cols
                ):
                    r.update(data)
                    return Result([dict(r)])
            rows.append(data)
            return Result([dict(data)])

        return Result([])


class MockStorageBucket:
    def __init__(self, name: str):
        self.name = name
        self.files = {}

    def upload(self, path: str, file, file_options=None):
        self.files[path] = file
        return {"Key": path}

    def get_public_url(self, path: str):
        return f"https://mock-supabase.co/storage/v1/object/public/{self.name}/{path}"


class MockStorage:
    def __init__(self):
        self.buckets = {}

    def from_(self, name: str):
        if name not in self.buckets:
            self.buckets[name] = MockStorageBucket(name)
        return self.buckets[name]


class MockAuthAdmin:
    def __init__(self):
        self.updated_users = {}

    def update_user_by_id(self, uid: str, attributes: dict):
        self.updated_users[uid] = attributes
        return {"id": uid}


class MockAuth:
    def __init__(self):
        self.admin = MockAuthAdmin()


class MockSupabaseAdmin:
    def __init__(self, data_store: dict, should_fail_theme: bool = False):
        self.store = data_store
        self.should_fail_theme = should_fail_theme
        self.storage = MockStorage()
        self.auth = MockAuth()
        self.supabase_url = "https://mock-supabase.co"

    def table(self, name: str):
        return MockTable(name, self.store, self.should_fail_theme)
